"use strict";

/** Aggregate transcript cache accounting. Entry bytes are UTF-8 payload
 * sizes, independent of JS heap layout. This never deletes session data.
 * A soft target is deliberate for memory-only or not-yet-durable data. */
const fs = require("node:fs");
const { deflateRaw, inflateRawSync } = require("node:zlib");
const { promisify } = require("node:util");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const compress = promisify(deflateRaw);

/**
 * @typedef {Pick<fs.Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs" | "mode">} FileStamp
 * @typedef {{file: string, bytes: number, stamp: FileStamp | null}} Segment
 * @typedef {{k: "msg" | "remote", seq: number, bytes: number, json?: string, packed?: Buffer, noGain?: boolean, h?: string, text?: string}} CacheEntry
 * @typedef {import("./indexing").StoreRoom} StoreRoom
 * @typedef {Pick<StoreRoom,
 *   "id" | "file" | "segs" | "_fileStamp" | "_backingChanged" | "lastActivity" | "recent" | "recentBytes" |
 *   "_cacheCharge" | "_cacheSaved" | "metaWritten" | "dirSynced" | "_dirSyncUnsupported" | "buf" | "timer" |
 *   "_syncPending" | "_writeFailures" | "_diskStateStale" | "_encMetaNeedsFlush" | "_indexing" | "_journal" |
 *   "_staging" | "resetFailed" | "_rollbackPending" | "_unsynced" | "dropped" | "fileCapped" | "_indexFailed" | "indexPartial"
 * >} CacheRoom
 * @typedef {{
 *   rooms: Pick<StoreRooms, "get" | "delete">, persist: boolean, _closing: boolean, releaseHints(id: string): void,
 *   _prewarmed: ReadonlyMap<string, {room: Pick<CacheRoom, "id" | "lastActivity">}>,
 *   _dropPrewarmed?: (id: string) => boolean
 * }} CacheStore
 */

/** @param {CacheEntry} entry */
function entryJson(entry) {
  if (entry.packed) return inflateRawSync(entry.packed, { maxOutputLength: entry.bytes }).toString("utf8");
  if (entry.json === undefined) throw new Error("Missing transcript cache payload");
  return entry.json;
}

/** @param {CacheEntry} entry */
function savedBytes(entry) {
  return entry.packed ? entry.bytes - entry.packed.length : 0;
}

// A successful fsync only says what was durable at the time of writing.
// Recheck the file identity and size before dropping the in-memory copy.
// Tracking is advisory and must never cause a successful append to retry.
/** @param {fs.Stats | undefined} stat @returns {FileStamp | null} */
function stamp(stat) {
  if (!stat?.isFile() || stat.nlink !== 1) return null;
  const { dev, ino, size, mtimeMs, ctimeMs, mode } = stat;
  return { dev, ino, size, mtimeMs, ctimeMs, mode };
}

/** @param {string | number} file */
function fileStamp(file) {
  try { return stamp(typeof file === "number" ? fs.fstatSync(file) : fs.lstatSync(file)); }
  catch { return null; }
}

/** @param {FileStamp | null | undefined} expected @param {FileStamp | null | undefined} actual */
function unchanged(expected, actual) {
  return !!expected && !!actual && expected.dev === actual.dev && expected.ino === actual.ino &&
    expected.mtimeMs === actual.mtimeMs && expected.size === actual.size;
}

// A restore can reuse both the inode and the original modification time.
// A reader must check the change time too. Normal segment sealing, however,
// renames a successfully written file, which itself changes the ctime.
/** @param {FileStamp | null | undefined} expected @param {FileStamp | null | undefined} actual */
function sameVersion(expected, actual) {
  return !!expected && !!actual && expected.ctimeMs === actual.ctimeMs && unchanged(expected, actual);
}

// A rename back to the same path can change ctime. Only allow that
// transition after observing the file missing. Keep this eviction hint
// separate from the stamps used to validate reads and appends.
/** @type {WeakMap<FileStamp, FileStamp | null>} */
const returned = new WeakMap();

/** @param {string} file @param {FileStamp | null} expected */
function canReopen(file, expected) {
  if (!expected) return false;
  let stat;
  try { stat = fs.lstatSync(file, { throwIfNoEntry: false }); }
  catch { return false; }
  if (!stat) {
    returned.set(expected, null);
    return false;
  }
  const current = stamp(stat);
  const previous = returned.get(expected);
  if (previous === null && current && unchanged(expected, current)) {
    returned.set(expected, current);
    return true;
  }
  return sameVersion(previous ?? expected, current);
}

/** @param {CacheRoom} room */
function recoverable(room) {
  if (room._backingChanged || !room._fileStamp?.size || !canReopen(room.file, room._fileStamp)) return false;
  return room.segs.every(seg => canReopen(seg.file, seg.stamp));
}

/** @param {unknown} error */
function isUnsupportedDirSyncError(error) {
  return !!error && typeof error === "object" && "code" in error && typeof error.code === "string" && (
    ["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(error.code) ||
    (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code))
  );
}

/** @param {CacheRoom} room */
function canReload(room) {
  return room.metaWritten && (room.dirSynced || room._dirSyncUnsupported) && !room.buf.length && !room.timer &&
    !room._syncPending && !room._writeFailures && !room._diskStateStale &&
    !room._indexFailed && !room.indexPartial && !room._encMetaNeedsFlush &&
    !room._indexing && !room._journal?.length && !room._staging &&
    !room.dropped && !room.fileCapped && !room.resetFailed && !room._rollbackPending &&
    !room._unsynced && recoverable(room);
}

class TranscriptBudget {
  /** @param {import("../store").StoreState} store @param {number} [limit] @param {(id: string) => boolean} [busy] */
  constructor(store, limit, busy) {
    /** @type {CacheStore} */
    this.store = store;
    this.limit = limit !== undefined && Number.isSafeInteger(limit) && limit >= 0 ? limit : 96 * 1024 * 1024;
    this.busy = typeof busy === "function" ? busy : () => false;
    this.resident = 0;
    this.warm = 0;
    /** @type {Set<CacheRoom>} */
    this.candidates = new Set();
    /** @type {Promise<void> | null} */
    this.work = null;
    this.evicted = 0;
    this.compressed = 0;
    this.failures = 0;
  }

  /** @param {CacheRoom} room */
  forget(room) {
    this.resident -= room._cacheCharge || 0;
    room._cacheCharge = 0;
    this.candidates.delete(room);
  }

  /** @param {CacheRoom} room */
  touch(room) {
    if (!this.candidates.delete(room)) return;
    this.candidates.add(room);
  }

  trimWarm(incoming = 0) {
    const entries = this.store._prewarmed;
    while (this.limit && this.resident + this.warm + incoming > this.limit && entries.size) {
      let oldest;
      for (const { room } of entries.values()) {
        if (!oldest || room.lastActivity < oldest.lastActivity) oldest = room;
      }
      if (!oldest || !this.store._dropPrewarmed?.(oldest.id)) break;
    }
  }

  /** @param {CacheRoom} room */
  update(room) {
    // Scans and migrations build unloaded staging objects. Only account
    // them once transferred into the registry, never count them twice.
    if (this.store.rooms.get(room.id) !== room) return;
    const size = room.recentBytes - (room._cacheSaved || 0);
    this.resident += size - (room._cacheCharge || 0);
    room._cacheCharge = size;
    if (!this.limit) return;
    this.trimWarm();
    if (size && !this.candidates.has(room)) this.candidates.add(room);
    this.schedule();
  }

  schedule() {
    if (!this.limit || this.work || this.store._closing || this.resident <= this.limit || !this.candidates.size) return;
    // Let a synchronous batch finish. Use a single background compression
    // request at a time and do not spin when the remaining data is pinned.
    this.work = yieldTurn().then(() => this.trim()).catch(() => {
      this.failures++;
    }).finally(() => {
      this.work = null;
      this.schedule();
    });
  }

  async settle() {
    while (this.work) await this.work;
  }

  async trim() {
    let processed = 0;
    while (!this.store._closing && this.resident > this.limit && this.candidates.size) {
      const room = this.candidates.values().next().value;
      if (!room) break;
      this.candidates.delete(room);
      if (this.store.rooms.get(room.id) !== room) continue;
      if (this.store.persist && !this.busy(room.id) && canReload(room)) {
        this.store.rooms.delete(room.id);
        this.store.releaseHints(room.id);
        this.evicted++;
      } else {
        // When this is the only usable copy, reduce its physical size.
        // Preserve sequence numbers, original byte limits and all hashes.
        await this.pack(room);
      }
      if (++processed % 16 === 0) await yieldTurn();
    }
  }

  /** @param {CacheRoom} room */
  async pack(room) {
    const list = room.recent;
    const count = list.length;
    for (let i = 0; i < count; i++) {
      if (this.store._closing || this.store.rooms.get(room.id) !== room || list !== room.recent) return;
      if (this.resident <= this.limit) {
        this.candidates.add(room);
        return;
      }
      const entry = list[i];
      if (!entry || entry.json === undefined || entry.packed || entry.noGain || entry.bytes < 1024 || entry.bytes > 2 * 1024 * 1024) continue;
      let data;
      try { data = await compress(entry.json, { level: 1 }); }
      catch { this.failures++; continue; }
      // A write, reset, drop or migration can run while zlib is working.
      if (this.store._closing || this.store.rooms.get(room.id) !== room || room.recent !== list || list[i] !== entry) return;
      if (data.length >= entry.bytes * 0.9) { entry.noGain = true; continue; }
      // Copy out of zlib's potentially much larger output buffer.
      entry.packed = Buffer.allocUnsafeSlow(data.length);
      data.copy(entry.packed);
      entry.json = undefined;
      const gain = savedBytes(entry);
      room._cacheSaved = (room._cacheSaved || 0) + gain;
      room._cacheCharge = room.recentBytes - room._cacheSaved;
      this.resident -= gain;
      this.compressed++;
    }
  }

  stats() {
    return { residentBytes: this.resident + this.warm, warmBytes: this.warm, targetBytes: this.limit,
      overTarget: this.limit > 0 && this.resident + this.warm > this.limit,
      evicted: this.evicted, compressed: this.compressed, failures: this.failures };
  }
}

/** @extends {Map<string, StoreRoom>} */
class StoreRooms extends Map {
  /** @param {TranscriptBudget} budget */
  constructor(budget) { super(); this.budget = budget; }
  /** @param {string} id @param {StoreRoom} room */
  set(id, room) {
    const prev = this.get(id);
    if (prev && prev !== room) this.budget.forget(prev);
    super.set(id, room);
    this.budget.update(room);
    return this;
  }
  /** @param {string} id */
  delete(id) {
    const prev = this.get(id);
    if (prev) this.budget.forget(prev);
    return super.delete(id);
  }
  clear() {
    for (const room of this.values()) this.budget.forget(room);
    super.clear();
  }
}

module.exports = { TranscriptBudget, StoreRooms, entryJson, savedBytes, stamp, fileStamp, unchanged, sameVersion, recoverable, isUnsupportedDirSyncError };
