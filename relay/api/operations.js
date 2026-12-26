"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { hash } = require("node:crypto");
const { canonicalJson } = require("../pairing");
const { ensureParent, syncParent } = require("../metadata");
const { transaction, fileInfo } = require("../catalogDatabase");
const { ReadFailure } = require("./replies");
const { log } = require("../util");

const KEEP_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 60 * 1000;
const MAX_RECEIPTS = 50000;
const MAX_CACHED_BYTES = 2 * 1024 * 1024;

// The durable part is deliberately small. No plaintext key, credentials,
// device, paths or setting values reach the operation table. A commit
// without a final receipt is never retried implicitly after a restart.
function openLedger(file) {
  ensureParent(file);
  const prior = fileInfo(file);
  if (!prior) fs.closeSync(fs.openSync(file, "wx", 0o600));
  else if (process.platform !== "win32" && (prior.mode & 0o077)) fs.chmodSync(file, 0o600);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;");
    const version = db.prepare("PRAGMA user_version").get().user_version;
    if (!version && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      transaction(db, () => db.exec(`
        CREATE TABLE operations(
          ref TEXT PRIMARY KEY, intent TEXT NOT NULL, deadline INTEGER NOT NULL, outcome TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX expiry ON operations(deadline);
        PRAGMA application_id=1346982479;
        PRAGMA user_version=1;
      `));
      syncParent(file);
    } else if (version !== 1 || db.prepare("PRAGMA application_id").get().application_id !== 1346982479) {
      throw new Error("Unrecognized operation ledger");
    }
    return {
      db,
      expire: db.prepare(`DELETE FROM operations WHERE ref IN
        (SELECT ref FROM operations WHERE deadline<=? ORDER BY deadline LIMIT 512)`),
      read: db.prepare("SELECT intent, outcome FROM operations WHERE ref=?"),
      size: db.prepare("SELECT count(*) AS n FROM operations"),
      reserve: db.prepare("INSERT INTO operations VALUES(?,?,?,'pending')"),
      release: db.prepare("DELETE FROM operations WHERE ref=? AND outcome='pending'"),
      finish: db.prepare("UPDATE operations SET outcome=? WHERE ref=? AND outcome='pending'"),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

class Operations {
  constructor(directory) {
    this.file = path.join(directory, "operations.sqlite");
    this.active = new Map();
    this.completed = new Map();
    this.cached = 0;
  }

  // A duplicate can receive the original validated payload briefly. On
  // eviction, expiry or restart return an explicit already_applied so the
  // browser can fetch current data, with no second write to the computer.
  prune(now) {
    for (const [ref, item] of this.completed) {
      if (item.deadline > now && this.completed.size <= 128 && this.cached <= MAX_CACHED_BYTES) break;
      this.completed.delete(ref);
      this.cached -= item.bytes;
    }
  }

  run(socket, { op, params, idempotencyKey }, reader, execute) {
    const { accountId, auth, viewerId } = socket._state;
    const ref = hash("sha256", JSON.stringify([accountId, auth, auth === "key" ? viewerId : null, idempotencyKey]));
    const intent = hash("sha256", canonicalJson({ op, params }));
    const now = Date.now();
    this.prune(now);
    const active = this.active.get(ref);
    if (active) {
      if (active.intent !== intent) throw new ReadFailure("idempotency_conflict");
      if (active.readers.size >= 32) throw new ReadFailure("busy", 250);
      active.readers.add(reader);
      reader.cancel = () => active.readers.delete(reader);
      return;
    }
    const ledger = this.ledger ??= openLedger(this.file);
    const previous = ledger.read.get(ref);
    if (previous) {
      if (previous.intent !== intent) throw new ReadFailure("idempotency_conflict");
      const cached = this.completed.get(ref);
      if (cached) return reader.reply(cached.data);
      const outcome = previous.outcome;
      return reader.fail(outcome === "pending" ? "result_unknown" : outcome);
    }
    transaction(ledger.db, () => {
      ledger.expire.run(now);
      if (ledger.size.get().n >= MAX_RECEIPTS) throw new ReadFailure("busy", 60000);
      ledger.reserve.run(ref, intent, now + KEEP_MS);
    });

    const readers = new Set([reader]);
    reader.cancel = () => readers.delete(reader);
    this.active.set(ref, { intent, readers });
    try {
      execute({
        reply: data => this.finish(ref, "already_applied", data),
        fail: code => this.finish(ref, code),
      });
    } catch (error) {
      // Only a pre-dispatch failure can relinquish a reservation.
      if (this.active.delete(ref)) ledger.release.run(ref);
      throw error;
    }
  }

  finish(ref, outcome, data) {
    const entry = this.active.get(ref);
    if (!entry) return;
    this.active.delete(ref);
    try {
      if (this.ledger.finish.run(outcome, ref).changes !== 1) throw new Error("Missing reservation");
    } catch (error) {
      log("Operation receipt could not be saved", error.code || "storage");
      outcome = "result_unknown";
      data = null;
    }

    if (data) {
      const bytes = Buffer.byteLength(JSON.stringify(data));
      const now = Date.now();
      this.completed.set(ref, { deadline: now + CACHE_MS, data, bytes });
      this.cached += bytes;
      this.prune(now);
    }
    for (const reader of entry.readers) {
      if (data) reader.reply(data);
      else reader.fail(outcome);
    }
  }

  close() {
    this.active.clear();
    this.completed.clear();
    this.cached = 0;
    this.ledger?.db.close();
    this.ledger = null;
  }
}

module.exports = { Operations };
