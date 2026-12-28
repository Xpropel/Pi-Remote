"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { hash } = require("node:crypto");
const { canonicalJson } = require("../pairing");
const { ensureParent, syncParent } = require("../metadata");
const { transaction, fileInfo } = require("../catalogDatabase");
const { ReadFailure } = require("./replies");
const { fileErrorCode, log } = require("../util");

/**
 * @import { MutationFrame, MutationMap } from "./contract.mjs"
 * @import { Reader, Viewer } from "./queries"
 * @import { Sink } from "./host"
 * @typedef {MutationFrame<"profile.update" | "models.update" | "mcp.update" |
 *   "sessions.delete" | "sessions.rename" | "sessions.fork">} Edit
 * @typedef {MutationMap[Edit["op"]]["data"]} Payload
 * @typedef {{op: Edit["op"], intent: string, readers: Set<Reader>}} Pending
 * @typedef {{deadline: number, data: Payload, bytes: number}} Cached
 * @typedef {{external: number, recountAt: number}} Capacity
 */

const KEEP_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 60 * 1000;
const MAX_RECEIPTS = 50000;
const MAX_CACHED_BYTES = 2 * 1024 * 1024;

// The durable part is deliberately small. No plaintext key, credentials,
// device, paths or setting values reach the operation table. A commit
// without a final receipt is never retried implicitly after a restart.
/** @param {string} file */
function openLedger(file) {
  ensureParent(file);
  const prior = fileInfo(file);
  if (!prior) fs.closeSync(fs.openSync(file, "wx", 0o600));
  else if (process.platform !== "win32" && (prior.mode & 0o077)) fs.chmodSync(file, 0o600);
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      transaction(db, () => db.exec(`
        CREATE TABLE operations(
          ref TEXT PRIMARY KEY, intent TEXT NOT NULL, deadline INTEGER NOT NULL, outcome TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX expiry ON operations(deadline);
        PRAGMA application_id=1346982479;
        PRAGMA user_version=1;
      `));
      syncParent(file);
    } else if (version !== 1 || db.prepare("PRAGMA application_id").get()?.application_id !== 1346982479) {
      throw new Error("Unrecognized operation ledger");
    }
    return {
      db,
      expire: db.prepare(`DELETE FROM operations WHERE ref IN
        (SELECT ref FROM operations INDEXED BY expiry WHERE deadline<=?
         AND ref NOT IN (SELECT value FROM json_each(?)) ORDER BY deadline LIMIT 512)`),
      read: db.prepare("SELECT intent, outcome FROM operations WHERE ref=?"),
      counters: db.prepare(`SELECT total_changes() AS writes, data_version AS external,
        EXISTS(SELECT 1 FROM operations INDEXED BY expiry WHERE deadline<=?) AS due FROM pragma_data_version`),
      size: db.prepare("SELECT count(*) AS n FROM operations"),
      reserve: db.prepare("INSERT INTO operations VALUES(?,?,?,'pending')"),
      release: db.prepare("DELETE FROM operations WHERE ref=? AND outcome='pending'"),
      finish: db.prepare("UPDATE operations SET outcome=?, deadline=max(deadline,?) WHERE ref=? AND outcome='pending'"),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

// Every local statement that inserts a receipt advances total_changes
// by at least one. Counting updates and deletes as potential inserts is
// conservative. Any other connection's commit requires a fresh count.
// Called inside the same immediate transaction as the reservation.
/**
 * @param {ReturnType<typeof openLedger>} ledger @param {Capacity | null} known
 * @param {ReadonlyMap<string, Pending>} active @param {number} now
 */
function capacity(ledger, known, active, now) {
  const counters = ledger.counters.get(now);
  if (!counters) throw new ReadFailure("server_error");
  const { writes, external, due } = counters;
  if (typeof writes !== "number" || typeof external !== "number" || (due !== 0 && due !== 1)) {
    throw new ReadFailure("server_error");
  }
  // A machine can correct its clock while a computer is applying an
  // edit. Only enumerate live reservations if something really expired.
  if (due) ledger.expire.run(now, active.size ? JSON.stringify([...active.keys()]) : "[]");
  if (known && known.external === external && writes < known.recountAt) return known;
  const size = ledger.size.get()?.n;
  if (typeof size !== "number") throw new ReadFailure("server_error");
  if (size >= MAX_RECEIPTS) throw new ReadFailure("busy", 60000);
  return { external, recountAt: writes + MAX_RECEIPTS - size };
}

class Operations {
  /** @type {ReturnType<typeof openLedger> | null} */
  ledger = null;
  /** @type {Capacity | null} */
  capacity = null;

  /** @param {string} directory */
  constructor(directory) {
    this.file = path.join(directory, "operations.sqlite");
    /** @type {Map<string, Pending>} */
    this.active = new Map();
    /** @type {Map<string, Cached>} */
    this.completed = new Map();
    this.lastPrune = 0;
    this.cached = 0;
  }

  // A duplicate can receive the original validated payload briefly. On
  // eviction, expiry or restart return an explicit already_applied so the
  // browser can fetch current data, with no second write to the computer.
  /** @param {number} now */
  prune(now) {
    // An earlier wall clock invalidates the ordering of short-lived
    // bodies. Keep durable receipts and require a fresh read instead.
    if (now < this.lastPrune) {
      this.completed.clear();
      this.cached = 0;
    }
    this.lastPrune = now;
    for (const [ref, item] of this.completed) {
      if (item.deadline > now && this.completed.size <= 128 && this.cached <= MAX_CACHED_BYTES) break;
      this.completed.delete(ref);
      this.cached -= item.bytes;
    }
  }

  /**
   * @template {Edit} T
   * @param {Viewer} socket @param {T} frame @param {Reader} reader
   * @param {(result: Sink<MutationMap[T["op"]]["data"]>) => void} execute
   */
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
      const outcome = previous.outcome;
      if (typeof outcome !== "string") throw new ReadFailure("server_error");
      if (outcome === "already_applied" && cached) return reader.reply(cached.data);
      return reader.fail(outcome === "pending" ? "result_unknown" : outcome);
    }
    // Publish the estimate only after the transaction commits.
    this.capacity = transaction(ledger.db, () => {
      const estimate = capacity(ledger, this.capacity, this.active, now);
      ledger.reserve.run(ref, intent, now + KEEP_MS);
      return estimate;
    });

    const readers = new Set([reader]);
    reader.cancel = () => readers.delete(reader);
    const entry = { op, intent, readers };
    this.active.set(ref, entry);
    try {
      execute({
        reply: data => this.finish(ref, entry, "already_applied", data),
        fail: code => this.finish(ref, entry, code),
      });
    } catch (error) {
      // Only a pre-dispatch failure can relinquish a reservation.
      if (this.active.get(ref) === entry) {
        this.active.delete(ref);
        ledger.release.run(ref);
      }
      throw error;
    }
  }

  /** @param {string} ref @param {Pending} entry @param {string} outcome @param {Payload} [data] */
  finish(ref, entry, outcome, data) {
    if (this.active.get(ref) !== entry || !this.ledger) return;
    this.active.delete(ref);
    const now = Date.now();
    try {
      if (this.ledger.finish.run(outcome, now + KEEP_MS, ref).changes !== 1) throw new Error("Missing reservation");
    } catch (error) {
      log("Operation receipt could not be saved", fileErrorCode(error) || "storage");
      outcome = "result_unknown";
      data = undefined;
    }

    if (data) {
      const bytes = Buffer.byteLength(JSON.stringify(data));
      this.completed.set(ref, { deadline: now + CACHE_MS, data, bytes });
      this.cached += bytes;
      this.prune(now);
    }
    const batch = data && entry.readers.size > 1 ? { op: entry.op, value: data } : undefined;
    for (const reader of entry.readers) {
      if (data) reader.reply(data, batch);
      else reader.fail(outcome);
    }
  }

  close() {
    this.active.clear();
    this.completed.clear();
    this.cached = 0;
    this.ledger?.db.close();
    this.ledger = null;
    this.capacity = null;
  }
}

module.exports = { Operations };
