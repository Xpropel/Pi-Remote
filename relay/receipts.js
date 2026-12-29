"use strict";
const { setImmediate: yieldToIO } = require("node:timers/promises");
const fs = require("node:fs");
const path = require("node:path");
const { hash } = require("node:crypto");
const { safeKey } = require("./index");
const { UNREGISTERED_DEVICE } = require("./devices");
const { readMetadata, sameRevision, syncDirectory, writeMetadata } = require("./metadata");
const { SendLedger, SendSnapshots, fileOf: ledgerFile, expiredLedger } = require("./sendLedger");
const { cleanCid } = require("./store");
const { sameDirectory } = require("./store/roomDirectory");
const { fileErrorCode, log } = require("./util");

const FINAL_FRAMES_TTL_MS = 10 * 60 * 1000;
const FINAL_FRAMES_MAX_PER_ROOM = 200;
const DISPOSITIONS = /** @type {const} */ (["failed", "delivered", "canceled", "unknown"]);
const SWEEP_MS = 60000;
// A large recovery can include many accounts and retired tasks.
const MAX_BATCH_TABLES = 32;
const FILE_NAME = /^([a-f0-9]{64})\.(?:json|sends)(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp)?$/;

/**
 * @typedef {{disposition: typeof DISPOSITIONS[number], at: number}} Outcome
 * @typedef {Outcome & {cid: string}} Receipt
 * @typedef {Map<string, Outcome>} Frames
 * @typedef {{finalFrames?: Frames | null}} Holder
 * @typedef {Holder & {id: string, accountId: string, deviceId?: string | null, replays?: {events: {has(cid: string): boolean}}}} Room
 * @typedef {{accountId: string, roomId: string, deviceId: string}} Target
 * @typedef {{file: string, finalFrames: Frames, unreadable: boolean, revision?: fs.Stats, validUntil: number}} Table
 * @typedef {Map<string, Table>} ReceiptBatch
 * @typedef {Table & {target: Target, roomId: string, deleted?: boolean, dirty?: boolean, state?: "unavailable" | "pending",
 *   acks?: Frames | null, ledger?: SendLedger}} Binding
 * @typedef {{now?: () => number, isDeleted?: (target: Target) => boolean | undefined, deferSweep?: boolean,
 *   onSaved?: (roomId: string, frames: Frames, acks: Map<string, string>) => void,
 *   onStateChange?: (roomId: string, frames: Frames) => void}} ReceiptOptions
 */

/** @param {unknown} value @returns {value is Outcome["disposition"]} */
function isDisposition(value) {
  return DISPOSITIONS.some(item => item === value);
}

/** @param {string} directory @param {string | null | undefined} deviceId @param {string} roomId */
function receiptFile(directory, deviceId, roomId) {
  const key = hash("sha256", JSON.stringify([deviceId || UNREGISTERED_DEVICE, roomId]));
  return directory + path.sep + key + ".json";
}

/** @param {Holder} room @param {number} now */
function pruneFinalFrames(room, now) {
  const table = room.finalFrames;
  if (!table) return;
  for (const [cid, entry] of table) {
    if (!entry || now - entry.at >= FINAL_FRAMES_TTL_MS) table.delete(cid);
  }
  while (table.size > FINAL_FRAMES_MAX_PER_ROOM) {
    const first = table.keys().next();
    if (first.done) break;
    table.delete(first.value);
  }
}

// A missing verdict can be corrected. Once an injection, cancellation
// or failure is known, duplicates cannot move its timestamp or rewrite it.
/** @param {Holder} room @param {string} cid @param {unknown} disposition @param {number} [now] */
function acceptsReceipt(room, cid, disposition, now = Date.now()) {
  return isDisposition(disposition) && canReplace(room, cid, disposition, now);
}

/** @param {Holder} room @param {string} cid @param {Outcome["disposition"]} disposition @param {number} now */
function canReplace(room, cid, disposition, now) {
  if (!room || !cleanCid(cid)) return false;
  const prior = room.finalFrames?.get(cid);
  return !prior || now - prior.at >= FINAL_FRAMES_TTL_MS ||
    (prior.disposition === "unknown" && disposition !== "unknown");
}

/** @param {Holder} room @param {string} cid @param {unknown} disposition @param {unknown} [at] */
function recordFinalFrame(room, cid, disposition, at) {
  if (!isDisposition(disposition) || !canReplace(room, cid, disposition, Date.now())) return false;
  const stamp = typeof at === "number" && Number.isFinite(at) ? Math.trunc(at) : Date.now();
  if (!Number.isSafeInteger(stamp) || stamp <= 0) return false;
  if (!room.finalFrames) room.finalFrames = new Map();
  room.finalFrames.delete(cid);
  room.finalFrames.set(cid, { disposition, at: stamp });
  pruneFinalFrames(room, Date.now());
  return true;
}

/** @param {Holder | null | undefined} room @param {number} [now] */
function finalFramesOf(room, now = Date.now()) {
  if (!room || !room.finalFrames) return [];
  pruneFinalFrames(room, now);
  return [...room.finalFrames].map(([cid, e]) => ({ cid, disposition: e.disposition, at: e.at }));
}

/** @param {string} file */
function unlink(file) {
  try { fs.unlinkSync(file); return true; }
  catch (error) { return fileErrorCode(error) === "ENOENT"; }
}

// Most catalog rows have never had a remote delivery. Avoid throwing
// twice for each absent pair, but never treat an I/O error as absence.
/** @param {string} file */
function unlinkPresent(file) {
  try { return !fs.lstatSync(file, { throwIfNoEntry: false }) || unlink(file); }
  catch { return false; }
}

// Only a bounded, complete and stable listing can rule out absent
// pairs in a large cleanup. An incomplete scan falls back to probing
// the exact names. Directory entries never supply paths for unlink.
/** @param {string} directory @param {number} limit */
function sparseReceipts(directory, limit) {
  const stat = () => fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  try {
    const before = stat();
    /** @type {{version: fs.BigIntStats | undefined, names: Set<string>}} */
    const listing = { version: before, names: new Set() };
    if (!before) return listing;
    if (!before.isDirectory()) return null;
    const reader = fs.opendirSync(directory);
    try {
      let entry;
      while ((entry = reader.readSync())) {
        if (limit-- <= 0) return null;
        const match = FILE_NAME.exec(entry.name);
        if (!match) return null;
        if (!entry.name.endsWith(".tmp")) listing.names.add(directory + path.sep + match[1] + ".json");
      }
    } finally { reader.closeSync(); }
    return sameDirectory(before, stat()) ? listing : null;
  } catch { return null; }
}

/** @param {Iterable<string>} files @param {Set<string>} deleting */
function removeFiles(files, deleting) {
  let saved = true;
  for (const [directory, group] of Map.groupBy(files, path.dirname)) {
    const limit = Math.min(512, Math.floor(group.length / 2));
    const present = group.length >= 128 ? sparseReceipts(directory, limit) : null;
    const removed = [];
    for (const file of group) {
      if (present && !present.names.has(file)) { removed.push(file); continue; }
      const complete = unlinkPresent(file);
      const sends = unlinkPresent(ledgerFile(file));
      if (complete && sends) removed.push(file);
      else { deleting.add(file); saved = false; }
    }
    // One directory sync commits every preceding unlink in that account.
    // Retry even when both files are absent. An earlier unlink may be
    // visible before the directory change reaches durable storage.
    let synced = true;
    try { syncDirectory(directory); }
    catch (error) { synced = fileErrorCode(error) === "ENOENT"; }
    // A directory replacement or an incomplete second listing cannot
    // confirm the initial absence. Retry any name that reappeared.
    const remaining = present && synced ? sparseReceipts(directory, limit) : null;
    if (present && (!remaining || present.version?.dev !== remaining.version?.dev ||
        present.version?.ino !== remaining.version?.ino)) synced = false;
    for (const file of removed) {
      if (synced && !remaining?.names.has(file)) deleting.delete(file);
      else { deleting.add(file); saved = false; }
    }
  }
  return saved;
}

/** @param {fs.Stats} a @param {fs.Stats} b */
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

// These records only contain short ASCII IDs, dispositions and times.
const MAX_RECEIPT_BYTES = FINAL_FRAMES_MAX_PER_ROOM * 256 + 1024;
/** @param {string} file */
function receiptStat(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_RECEIPT_BYTES)) {
    throw new Error("invalid receipt file");
  }
  return info;
}

/** @param {unknown} row @returns {row is Receipt} */
function validReceipt(row) {
  return !!row && typeof row === "object" && "cid" in row && typeof row.cid === "string" && !!cleanCid(row.cid) &&
    "disposition" in row && isDisposition(row.disposition) &&
    "at" in row && typeof row.at === "number" && Number.isSafeInteger(row.at) && row.at > 0;
}

/** @param {Record<string, unknown>} data @returns {data is {v?: 1, entries: Receipt[]}} */
function validReceiptTable(data) {
  if (!Array.isArray(data.entries) || data.entries.length > FINAL_FRAMES_MAX_PER_ROOM) return false;
  const seen = new Set();
  for (const row of data.entries) {
    if (!validReceipt(row) || seen.has(row.cid)) return false;
    seen.add(row.cid);
  }
  return true;
}

/** @param {string} file @param {number} size @param {number} cutoff */
function expiredReceipts(file, size, cutoff) {
  if (size > MAX_RECEIPT_BYTES) return false;
  const data = readMetadata(file, validReceiptTable, true);
  return data?.v === 1 && data.entries.every(row => row.at <= cutoff);
}

/** @param {string} directory @param {fs.Stats} parent @param {string} name @param {number} cutoff */
function removeExpired(directory, parent, name, cutoff) {
  const file = path.join(directory, name);
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.mtimeMs > cutoff) return;
    if (!name.endsWith(".tmp")) {
      const expired = name.endsWith(".sends") ? expiredLedger : expiredReceipts;
      if (!expired(file, info.size, cutoff)) return;
    }
    const current = fs.lstatSync(file);
    if (current.isFile() && sameFile(info, current) && info.size === current.size &&
        info.mtimeMs === current.mtimeMs && info.ctimeMs === current.ctimeMs &&
        sameFile(parent, fs.lstatSync(directory))) unlink(file);
  } catch { /* Leave inaccessible, malformed and changing files alone. */ }
}

/** Bound both directory reads and work between socket callbacks. A
 * partially read directory is closed on error, shutdown or early return.
 * @param {string} directory */
function* children(directory) {
  let dir;
  try {
    dir = fs.opendirSync(directory);
    let entry;
    while ((entry = dir.readSync())) yield entry;
  } catch (error) {
    const code = fileErrorCode(error);
    if (code !== "ENOENT") log("receipt sweep incomplete:", code || "io");
  } finally { dir?.closeSync(); }
}

/**
 * One terminal receipt file and an optional short-lived handoff log per
 * account/device/room. Only the receipt file can prove a terminal result.
 * No messages, command arguments, viewer identities, credentials or result bodies.
 * Failed writes retain only the receipt table for retry, never the room graph.
 */
class DeliveryReceipts {
  /** @param {string} accountsDir @param {ReceiptOptions} [options] */
  constructor(accountsDir, { now = Date.now, isDeleted, onSaved, onStateChange, deferSweep = false } = {}) {
    this.dir = accountsDir;
    this.now = now;
    this.sendSnapshots = new SendSnapshots();
    this.onSaved = onSaved;
    this.onStateChange = onStateChange;
    this.isDeleted = isDeleted;
    /** @type {WeakMap<Room, Binding>} */
    this.bound = new WeakMap();
    // A replacement with the same message ID needs its own durable
    // write. Weak membership follows the exact in-memory outcome and
    // never retains an expired receipt or the room containing it.
    /** @type {WeakSet<Outcome>} */
    this.savedFrames = new WeakSet();
    // A command may outlive its room. The old and new bindings must
    // share a table while either still exists, including during a purge.
    /** @type {Map<string, WeakRef<Binding>>} */
    this.records = new Map();
    /** @type {Map<string, Binding>} */
    this.pending = new Map();
    /** @type {Set<string>} */
    this.deleting = new Set();
    /** @type {Promise<void> | null} */
    this.sweeping = null;
    this.stopped = false;
    this.lastSweep = this.now();
    if (!deferSweep) this.sweep();
  }

  /** @param {string} accountId */
  _directory(accountId) {
    return path.join(this.dir, safeKey(accountId), "receipts");
  }

  /** @param {string} accountId @param {string | null | undefined} deviceId @param {string} roomId */
  _file(accountId, deviceId, roomId) {
    return receiptFile(this._directory(accountId), deviceId, roomId);
  }

  /** @param {Room} room */
  stateFor(room) {
    return this.bound.get(room)?.state;
  }

  /** @param {Binding} record @param {Binding["state"]} state */
  _setState(record, state) {
    if (state === record.state) return;
    record.state = state;
    this.onStateChange?.(record.roomId, record.finalFrames);
  }

  /** @param {Binding} record */
  _defer(record) {
    this.pending.set(record.file, record);
    this._setState(record, record.unreadable ? "unavailable" : "pending");
  }

  /** Re-registration on another device must never inherit the previous table.
   * @param {Room} room */
  attach(room) {
    const file = this._file(room.accountId, room.deviceId, room.id);
    const current = this.bound.get(room);
    if (current?.file === file && !current.deleted) return false;
    const existing = this.records.get(file)?.deref();
    const target = { accountId: room.accountId, deviceId: room.deviceId || UNREGISTERED_DEVICE, roomId: room.id };
    /** @type {Binding} */
    const record = existing || { file, target, roomId: room.id, finalFrames: new Map(), unreadable: false, validUntil: 0 };
    this.records.set(file, new WeakRef(record));
    this.bound.set(room, record);
    room.finalFrames = record.finalFrames;
    const removed = this.isDeleted ? this.isDeleted(target) : false;
    if (removed === undefined) {
      record.unreadable = true;
      this._defer(record);
    } else if (removed) {
      this.remove(room.accountId, room.deviceId, [room.id]);
    } else if (this.deleting.has(file)) {
      removeFiles([file], this.deleting);
    } else if (!existing && !this._restore(record)) {
      this._defer(record);
    }
    return true;
  }

  // A sync client may replace the table without restarting the relay.
  // Defer sends and acknowledgements until retry() verifies both copies.
  /** @param {Binding} record */
  _unchanged(record) {
    if (record.unreadable) return false;
    try {
      const disk = receiptStat(record.file);
      if (sameRevision(disk, record.revision)) return true;
      // The sweep may have removed a fully expired table.
      if (!disk && record.validUntil <= this.now()) {
        record.revision = undefined;
        return true;
      }
    } catch { /* An unverified table has the same recovery path. */ }
    record.unreadable = true;
    this._defer(record);
    return false;
  }

  /** @param {Table} record */
  _restore(record) {
    const retry = record.unreadable;
    record.unreadable = true;
    let raw, info;
    try {
      info = receiptStat(record.file);
      raw = readMetadata(record.file, validReceiptTable, retry);
      // The read and both file checks must agree, including on absence.
      if (raw === undefined || Boolean(raw) !== Boolean(info) || !sameRevision(info, receiptStat(record.file))) return false;
    } catch { return false; }
    const now = this.now();
    pruneFinalFrames(record, now);
    const prior = new Map(record.finalFrames);
    const entries = raw?.entries || [];
    for (const e of entries) {
      const existing = prior.get(e.cid);
      if (!existing || now - e.at >= FINAL_FRAMES_TTL_MS || existing.disposition === e.disposition) continue;
      if (existing.disposition === "unknown") prior.delete(e.cid);
      else if (e.disposition !== "unknown") return false;
    }
    record.revision = info;
    record.validUntil = 0;
    record.unreadable = false;
    for (const e of entries) {
      // A laptop can wake with its clock behind the last saved result.
      // Keep the original time, as the send ledger does. A rollback must
      // not make a completed delivery eligible for immediate dispatch.
      if (now - e.at >= FINAL_FRAMES_TTL_MS) continue;
      record.validUntil = Math.max(record.validUntil, e.at + FINAL_FRAMES_TTL_MS);
      if (!prior.has(e.cid)) {
        const frame = { disposition: e.disposition, at: e.at };
        record.finalFrames.set(e.cid, frame);
        this.savedFrames.add(frame);
      }
    }
    // If the initial read failed, give new live receipts priority during recovery.
    for (const [cid, value] of prior) {
      record.finalFrames.delete(cid);
      record.finalFrames.set(cid, value);
    }
    pruneFinalFrames(record, now);
    return true;
  }

  // Read only the specific binding recorded by a timer. Never resolve a
  // timer from a live room with the same id on a different device.
  // undefined means that a retry is useful. null means no matching final.
  /** @param {Target & {createdAt?: number}} entry @param {string} cid @param {ReceiptBatch} [batch] */
  lookup(entry, cid, batch) {
    if (!entry.deviceId || !cleanCid(cid)) return null;
    const removed = this.isDeleted ? this.isDeleted(entry) : false;
    if (removed === undefined) return undefined;
    if (removed) return null;
    const file = this._file(entry.accountId, entry.deviceId, entry.roomId);
    if (this.deleting.has(file)) return null;
    const pending = this.pending.get(file);
    if (pending) {
      pruneFinalFrames(pending, this.now());
      // A conflicting copy must be reconciled before a timer commits
      // a permanent verdict from the in-memory side of the conflict.
      if (pending.unreadable) return undefined;
      return pending.finalFrames.get(cid) ?? null;
    }
    // Reuse validated JSON only within one synchronous recovery pass.
    // A replacement or removal must take effect even between two timers.
    const cached = batch?.get(file);
    if (cached) {
      try {
        if (sameRevision(cached.revision, receiptStat(file))) {
          const receipt = cached.finalFrames.get(cid);
          return receipt && this.now() - receipt.at < FINAL_FRAMES_TTL_MS ? receipt : null;
        }
      } catch { return undefined; }
    }
    /** @type {Table} */
    const record = { file, finalFrames: new Map(), unreadable: true, validUntil: 0 };
    if (!this._restore(record)) return undefined;
    if (batch) {
      if (batch.size >= MAX_BATCH_TABLES) batch.clear();
      batch.set(file, record);
    }
    return record.finalFrames.get(cid) ?? null;
  }

  /** A receipt in memory is enough for viewers but not for retiring the
   * host's recovery copy. Retain the exact outcome, never a socket.
   * @param {Room} room @param {{cid: string, eventType: string}} ack @param {{defer?: boolean}} [options] */
  canAcknowledge(room, ack, { defer = true } = {}) {
    const record = this.bound.get(room);
    const known = record?.finalFrames.get(ack.cid);
    if (!record || !known || record.deleted || ack.eventType !== "remote_message_" + known.disposition ||
        this.now() - known.at >= FINAL_FRAMES_TTL_MS) return false;
    if (!this.pending.has(record.file) && !this.deleting.has(record.file) &&
        this._unchanged(record) && this.savedFrames.has(known)) return true;
    // A replay batch can check prior durable results before saving its
    // new ones. Only the ordered pass may enqueue pending confirmations.
    if (!defer) return false;
    const acks = record.acks ??= new Map();
    acks.set(ack.cid, known);
    if (acks.size > FINAL_FRAMES_MAX_PER_ROOM) {
      const first = acks.keys().next();
      if (!first.done) acks.delete(first.value);
    }
    return false;
  }

  /** @param {Room} room @param {Frames} table */
  isCurrent(room, table) {
    const record = this.bound.get(room);
    return !!record && !record.deleted && room.finalFrames === table && record.finalFrames === table;
  }

  /** @param {Room} room */
  unavailable(room) {
    const record = this.bound.get(room);
    return !!(record && !record.deleted && record.unreadable);
  }

  /** @param {Room} room @param {string} cid @param {boolean} [defer] */
  reserveSend(room, cid, defer = false) {
    const record = this.bound.get(room);
    if (!record || record.deleted || this.deleting.has(record.file) || !cleanCid(cid) || !this._unchanged(record)) {
      return { state: "unknown" };
    }
    const now = this.now();
    const final = record.finalFrames.get(cid);
    if (room.replays?.events.has(cid) || (final && now - final.at < FINAL_FRAMES_TTL_MS)) return { state: "final" };
    const ledger = record.ledger ??= new SendLedger(record.file, FINAL_FRAMES_TTL_MS, this.sendSnapshots);
    const claim = ledger.claim(cid, now, defer);
    if ("ready" in claim && claim.ready) {
      const current = () => this.bound.get(room) === record && !record.deleted && this._unchanged(record) &&
        !this.deleting.has(record.file) && !room.replays?.events.has(cid) &&
        (!record.finalFrames.has(cid) || record.finalFrames.get(cid) === final);
      return { ...claim, current };
    }
    return claim;
  }

  /** @param {Room} room */
  save(room) {
    const record = this.bound.get(room);
    if (!record || record.deleted) return;
    record.dirty = true;
    if (this.deleting.has(record.file)) this._defer(record);
    else this._write(record);
  }

  /** @param {Binding} record */
  _write(record) {
    const file = record.file;
    const entries = finalFramesOf(record, this.now());
    if (record.deleted || this.deleting.has(file) || !this._unchanged(record)) return;
    /** @type {import("./metadata").WriteProgress} */
    const progress = {
      verifyCurrent: () => {
        if (!this._unchanged(record)) throw new Error("receipts changed during write");
      },
    };
    try {
      if (entries.length) {
        writeMetadata(file, { v: 1, entries }, progress);
        const saved = receiptStat(file);
        if (!saved || !progress.staged || !sameFile(saved, progress.staged) || saved.size !== progress.staged.size ||
            saved.mtimeMs !== progress.staged.mtimeMs) throw new Error("saved receipts unavailable");
        record.revision = saved;
        for (const frame of record.finalFrames.values()) this.savedFrames.add(frame);
        record.validUntil = Math.max(...entries.map(entry => entry.at)) + FINAL_FRAMES_TTL_MS;
      } else {
        if (!unlink(file)) throw new Error("remove expired receipt failed");
        record.revision = undefined;
        record.validUntil = 0;
      }
      record.dirty = false;
      this.deleting.delete(file);
      this.pending.delete(file);
      this._setState(record, undefined);
    } catch (error) {
      if (progress.installed) record.unreadable = true;
      if (!this.pending.has(file)) log("receipt write failed; will retry:", fileErrorCode(error) || "io");
      this._defer(record);
      return;
    }
    if (record.acks?.size) {
      // A correction can replace an unknown result, and the same ID
      // can legitimately return after the original outcome expires.
      /** @type {Map<string, string>} */
      const acks = new Map();
      const now = this.now();
      for (const [cid, outcome] of record.acks) {
        if (record.finalFrames.get(cid) === outcome && now - outcome.at < FINAL_FRAMES_TTL_MS) {
          acks.set(cid, "remote_message_" + outcome.disposition);
        }
      }
      record.acks = null;
      if (!acks.size) return;
      try { this.onSaved?.(record.roomId, record.finalFrames, acks); }
      catch (error) { log("Could not acknowledge saved delivery receipts:", fileErrorCode(error) || "send"); }
    }
  }

  /** @param {string} accountId @param {string | null | undefined} deviceId @param {Iterable<string>} ids */
  remove(accountId, deviceId, ids) {
    const files = [];
    const directory = this._directory(accountId);
    for (const id of ids) {
      const file = receiptFile(directory, deviceId, id);
      const record = this.records.get(file)?.deref();
      this.records.delete(file);
      if (record) {
        record.deleted = true;
        record.finalFrames.clear();
        record.ledger?.clear();
        this.pending.delete(file);
        this._setState(record, undefined);
      }
      files.push(file);
    }
    return removeFiles(files, this.deleting);
  }

  get storageBacklog() {
    let reads = 0, writes = this.deleting.size;
    for (const record of this.pending.values()) {
      if (record.unreadable) reads++;
      if (record.dirty) writes++;
    }
    return { reads, writes };
  }

  get writePending() {
    if (this.deleting.size) return true;
    for (const record of this.pending.values()) if (record.dirty) return true;
    return false;
  }

  get readPending() {
    for (const record of this.pending.values()) if (record.unreadable) return true;
    return false;
  }

  /** @param {(roomId: string, frames: Frames, recovered: Receipt[]) => void} [onRecovered] */
  retry(onRecovered) {
    if (this.deleting.size) removeFiles(this.deleting, this.deleting);
    for (const record of this.pending.values()) {
      if (record.unreadable) {
        const removed = this.isDeleted ? this.isDeleted(record.target) : false;
        if (removed === undefined) continue;
        if (removed) {
          const { accountId, deviceId, roomId } = record.target;
          this.remove(accountId, deviceId, [roomId]);
          continue;
        }
        const known = new Map(record.finalFrames);
        if (!this._restore(record)) continue;
        const recovered = finalFramesOf(record, this.now()).filter(entry => known.get(entry.cid)?.disposition !== entry.disposition);
        onRecovered?.(record.roomId, record.finalFrames, recovered);
      }
      this._write(record);
    }
    if (this.now() - this.lastSweep >= SWEEP_MS) this.sweep();
  }

  sweep() {
    if (this.stopped || this.sweeping) return this.sweeping;
    this.lastSweep = this.now();
    this.sweeping = this._sweep().catch(error => {
      log("receipt sweep incomplete:", fileErrorCode(error) || "io");
    }).finally(() => { this.sweeping = null; });
    return this.sweeping;
  }

  stopSweeping() {
    this.stopped = true;
    return this.sweeping;
  }

  async _sweep() {
    let budget = 24;
    let until = performance.now() + 4;
    for (const _ of this._sweepSteps()) {
      if (--budget > 0 && performance.now() < until) continue;
      await yieldToIO();
      if (this.stopped) return;
      budget = 24;
      until = performance.now() + 4;
    }
  }

  *_sweepSteps() {
    this.sendSnapshots.clear();
    for (const [file, ref] of this.records) {
      const record = ref.deref();
      if (record) record.ledger?.sweep(this.lastSweep);
      else this.records.delete(file);
      yield;
    }
    const cutoff = this.lastSweep - FINAL_FRAMES_TTL_MS;
    for (const account of children(this.dir)) {
      yield;
      if (!account.isDirectory()) continue;
      const dir = path.join(this.dir, account.name, "receipts");
      let parent;
      try {
        if (!fs.lstatSync(path.dirname(dir)).isDirectory()) continue;
        parent = fs.lstatSync(dir);
        if (!parent.isDirectory()) continue;
      } catch { continue; }
      for (const file of children(dir)) {
        if (file.isFile() && FILE_NAME.test(file.name)) removeExpired(dir, parent, file.name, cutoff);
        yield;
      }
    }
  }
}

module.exports = { DeliveryReceipts, acceptsReceipt, recordFinalFrame, finalFramesOf, FINAL_FRAMES_TTL_MS, FINAL_FRAMES_MAX_PER_ROOM };
