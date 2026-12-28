"use strict";
const path = require("node:path");
const { hash } = require("node:crypto");
const { canonicalJson } = require("../pairing");
const { transaction } = require("../catalogDatabase");
const { openLedger, MAX_RECEIPTS } = require("../operationLedger");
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
const MAX_CACHED_BYTES = 2 * 1024 * 1024;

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
