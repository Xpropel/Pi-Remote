"use strict";
const { setImmediate: yieldToIO } = require("node:timers/promises");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { safeKey } = require("./index");
const { UNREGISTERED_DEVICE } = require("./devices");
const { readMetadata, sameRevision, syncDirectory, writeMetadata } = require("./metadata");
const { SendLedger, fileOf: ledgerFile, expiredLedger } = require("./sendLedger");
const { cleanCid } = require("./store");
const { log } = require("./util");

const FINAL_FRAMES_TTL_MS = 10 * 60 * 1000;
const FINAL_FRAMES_MAX_PER_ROOM = 200;
const DISPOSITIONS = new Set(["failed", "delivered", "canceled", "unknown"]);
const SWEEP_MS = 60000;

function pruneFinalFrames(room, now) {
  const table = room.finalFrames;
  if (!table) return;
  for (const [cid, entry] of table) {
    if (!entry || now - entry.at >= FINAL_FRAMES_TTL_MS) table.delete(cid);
  }
  while (table.size > FINAL_FRAMES_MAX_PER_ROOM) table.delete(table.keys().next().value);
}

// A missing verdict can be corrected. Once an injection, cancellation
// or failure is known, duplicates cannot move its timestamp or rewrite it.
function acceptsReceipt(room, cid, disposition, now = Date.now()) {
  if (!room || !cleanCid(cid) || !DISPOSITIONS.has(disposition)) return false;
  const prior = room.finalFrames?.get(cid);
  return !prior || now - prior.at >= FINAL_FRAMES_TTL_MS ||
    (prior.disposition === "unknown" && disposition !== "unknown");
}

function recordFinalFrame(room, cid, disposition, at) {
  if (!acceptsReceipt(room, cid, disposition)) return false;
  if (!room.finalFrames) room.finalFrames = new Map();
  const stamp = typeof at === "number" && Number.isFinite(at) ? at : Date.now();
  room.finalFrames.delete(cid);
  room.finalFrames.set(cid, { disposition, at: stamp });
  pruneFinalFrames(room, Date.now());
  return true;
}

function finalFramesOf(room, now = Date.now()) {
  if (!room || !room.finalFrames) return [];
  pruneFinalFrames(room, now);
  return [...room.finalFrames].map(([cid, e]) => ({ cid, disposition: e.disposition, at: e.at }));
}

function unlink(file) {
  try { fs.unlinkSync(file); return true; }
  catch (error) { return error.code === "ENOENT"; }
}

// Most catalog rows have never had a remote delivery. Avoid throwing
// twice for each absent pair, but never treat an I/O error as absence.
function unlinkPresent(file) {
  try { return !fs.lstatSync(file, { throwIfNoEntry: false }) || unlink(file); }
  catch { return false; }
}

function removeFiles(files, deleting) {
  const directories = new Map();
  let saved = true;
  for (const file of files) {
    const directory = path.dirname(file);
    let removed = directories.get(directory);
    if (!removed) directories.set(directory, removed = []);
    const complete = unlinkPresent(file);
    const sends = unlinkPresent(ledgerFile(file));
    if (complete && sends) removed.push(file);
    else { deleting.add(file); saved = false; }
  }
  // One directory sync commits every preceding unlink in that account.
  // Retry even when both files are absent. An earlier unlink may be
  // visible before the directory change reaches durable storage.
  for (const [directory, removed] of directories) {
    let synced = true;
    try { syncDirectory(directory); }
    catch (error) { synced = error.code === "ENOENT"; }
    for (const file of removed) {
      if (synced) deleting.delete(file);
      else deleting.add(file);
    }
    if (!synced) saved = false;
  }
  return saved;
}

const FILE_NAME = /^[a-f0-9]{64}\.(?:json|sends)(?:\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp)?$/;
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

// These records only contain short ASCII IDs, dispositions and times.
const MAX_RECEIPT_BYTES = FINAL_FRAMES_MAX_PER_ROOM * 256 + 1024;
function receiptStat(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > MAX_RECEIPT_BYTES)) {
    throw new Error("invalid receipt file");
  }
  return info;
}

function validReceipt(row) {
  return !!cleanCid(row?.cid) && DISPOSITIONS.has(row.disposition) && Number.isSafeInteger(row.at) && row.at > 0;
}

function expiredReceipts(file, size, cutoff) {
  if (size > MAX_RECEIPT_BYTES) return false;
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  return data?.v === 1 && Array.isArray(data.entries) && data.entries.every(row => validReceipt(row) && row.at <= cutoff);
}

function removeExpired(directory, parent, name, cutoff) {
  const file = path.join(directory, name);
  try {
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.mtimeMs > cutoff) return;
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
 * partially read directory is closed on error, shutdown or early return. */
function* children(directory) {
  let dir;
  try {
    dir = fs.opendirSync(directory);
    let entry;
    while ((entry = dir.readSync())) yield entry;
  } catch (error) {
    if (error.code !== "ENOENT") log("receipt sweep incomplete:", error.code || "io");
  } finally { dir?.closeSync(); }
}

/**
 * One terminal receipt file and an optional short-lived handoff log per
 * account/device/room. Only the receipt file can prove a terminal result.
 * No messages, command arguments, viewer identities, credentials or result bodies.
 * Failed writes retain only the receipt table for retry, never the room graph.
 */
class DeliveryReceipts {
  constructor(accountsDir, { now = Date.now, isDeleted, onSaved, onStateChange, deferSweep = false } = {}) {
    this.dir = accountsDir;
    this.now = now;
    this.onSaved = onSaved;
    this.onStateChange = onStateChange;
    this.isDeleted = isDeleted;
    this.bound = new WeakMap();
    // A command may outlive its room. The old and new bindings must
    // share a table while either still exists, including during a purge.
    this.records = new Map();
    this.pending = new Map();
    this.deleting = new Set();
    this.sweeping = null;
    this.stopped = false;
    if (!deferSweep) this.sweep();
  }

  _file(accountId, deviceId, roomId) {
    const key = crypto.createHash("sha256").update(JSON.stringify([deviceId || UNREGISTERED_DEVICE, roomId])).digest("hex");
    return path.join(this.dir, safeKey(accountId), "receipts", key + ".json");
  }

  stateFor(room) {
    return this.bound.get(room)?.state;
  }

  _setState(record, state) {
    if (state === record.state) return;
    record.state = state;
    this.onStateChange?.(record.roomId, record.finalFrames);
  }

  _defer(record) {
    this.pending.set(record.file, record);
    this._setState(record, record.unreadable ? "unavailable" : "pending");
  }

  /** Re-registration on another device must never inherit the previous table. */
  attach(room) {
    const file = this._file(room.accountId, room.deviceId, room.id);
    const current = this.bound.get(room);
    if (current?.file === file && !current.deleted) return false;
    const existing = this.records.get(file)?.deref();
    const target = { accountId: room.accountId, deviceId: room.deviceId || UNREGISTERED_DEVICE, roomId: room.id };
    const record = existing || { file, target, roomId: room.id, finalFrames: new Map(), unreadable: false };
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

  _restore(record) {
    const retry = record.unreadable;
    record.unreadable = true;
    let raw, info;
    try {
      info = receiptStat(record.file);
      raw = readMetadata(record.file, v => Array.isArray(v.entries) &&
        v.entries.length <= FINAL_FRAMES_MAX_PER_ROOM && v.entries.every(validReceipt), retry);
      if (raw === undefined || !sameRevision(info, receiptStat(record.file))) return false;
    } catch { return false; }
    const now = this.now();
    pruneFinalFrames(record, now);
    const prior = new Map(record.finalFrames);
    const entries = raw?.entries || [];
    const seen = new Set();
    for (const e of entries) {
      if (seen.has(e.cid)) return false;
      seen.add(e.cid);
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
      if (!prior.has(e.cid)) record.finalFrames.set(e.cid, { disposition: e.disposition, at: e.at });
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
  lookup(entry, cid) {
    if (!entry.deviceId || !cleanCid(cid)) return null;
    const removed = this.isDeleted ? this.isDeleted(entry) : false;
    if (removed === undefined) return undefined;
    if (removed) return null;
    const file = this._file(entry.accountId, entry.deviceId, entry.roomId);
    if (this.deleting.has(file)) return null;
    const pending = this.pending.get(file);
    if (pending) {
      pruneFinalFrames(pending, this.now());
      const result = pending.finalFrames.get(cid);
      return result || (pending.unreadable ? undefined : null);
    }
    const record = { file, finalFrames: new Map(), unreadable: true };
    return this._restore(record) ? record.finalFrames.get(cid) || null : undefined;
  }

  /** A receipt in memory is enough for viewers but not for retiring the
   * host's recovery copy. Keep only the cid and type, never a socket. */
  canAcknowledge(room, ack, { defer = true } = {}) {
    const record = this.bound.get(room);
    const known = record?.finalFrames.get(ack.cid);
    if (!known || record.deleted || ack.eventType !== "remote_message_" + known.disposition) return false;
    if (!this.pending.has(record.file) && !this.deleting.has(record.file) && this._unchanged(record)) return true;
    // A replay batch can check prior durable results before saving its
    // new ones. Only the ordered pass may enqueue pending confirmations.
    if (!defer) return false;
    const acks = record.acks ??= new Map();
    acks.set(ack.cid, ack.eventType);
    if (acks.size > FINAL_FRAMES_MAX_PER_ROOM) acks.delete(acks.keys().next().value);
    return false;
  }

  isCurrent(room, table) {
    const record = this.bound.get(room);
    return !!record && !record.deleted && room.finalFrames === table && record.finalFrames === table;
  }

  unavailable(room) {
    const record = this.bound.get(room);
    return !!(record && !record.deleted && record.unreadable);
  }

  reserveSend(room, cid, defer = false) {
    const record = this.bound.get(room);
    if (!record || record.deleted || this.deleting.has(record.file) || !cleanCid(cid) || !this._unchanged(record)) {
      return { state: "unknown" };
    }
    const now = this.now();
    const final = record.finalFrames.get(cid);
    if (room.replays?.events.has(cid) || (final && now - final.at < FINAL_FRAMES_TTL_MS)) return { state: "final" };
    const ledger = record.ledger ??= new SendLedger(record.file, FINAL_FRAMES_TTL_MS);
    const claim = ledger.claim(cid, now, defer);
    if (claim.ready) {
      claim.current = () => this.bound.get(room) === record && !record.deleted && this._unchanged(record) &&
        !this.deleting.has(record.file) && !room.replays?.events.has(cid) &&
        (!record.finalFrames.has(cid) || record.finalFrames.get(cid) === final);
    }
    return claim;
  }

  save(room) {
    const record = this.bound.get(room);
    if (!record || record.deleted) return;
    record.dirty = true;
    if (this.deleting.has(record.file)) this._defer(record);
    else this._write(record);
  }

  _write(record) {
    const file = record.file;
    const entries = finalFramesOf(record, this.now());
    if (record.deleted || this.deleting.has(file) || !this._unchanged(record)) return;
    const progress = {
      verifyCurrent: () => {
        if (!this._unchanged(record)) throw new Error("receipts changed during write");
      },
    };
    try {
      if (entries.length) {
        writeMetadata(file, { v: 1, entries }, progress);
        const saved = receiptStat(file);
        if (!saved || !sameFile(saved, progress.staged) || saved.size !== progress.staged.size ||
            saved.mtimeMs !== progress.staged.mtimeMs) throw new Error("saved receipts unavailable");
        record.revision = saved;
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
      if (!this.pending.has(file)) log("receipt write failed; will retry:", error.code || "io");
      this._defer(record);
      return;
    }
    if (record.acks?.size) {
      const acks = record.acks;
      record.acks = null;
      try { this.onSaved?.(record.roomId, record.finalFrames, acks); }
      catch (error) { log("Could not acknowledge saved delivery receipts:", error.code || "send"); }
    }
  }

  remove(accountId, deviceId, ids) {
    const files = [];
    for (const id of ids) {
      const file = this._file(accountId, deviceId, id);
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

  get writePending() {
    for (const record of this.pending.values()) if (record.dirty) return true;
    return false;
  }

  get readPending() {
    for (const record of this.pending.values()) if (record.unreadable) return true;
    return false;
  }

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
      log("receipt sweep incomplete:", error.code || "io");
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
