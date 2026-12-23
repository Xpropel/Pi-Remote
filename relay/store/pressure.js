"use strict";

/** Aggregate transcript cache accounting. Entry bytes are UTF-8 payload
 * sizes, independent of JS heap layout. This never deletes session data.
 * A soft target is deliberate for memory-only or not-yet-durable data. */
const fs = require("node:fs");
const { deflateRaw, inflateRawSync } = require("node:zlib");
const { promisify } = require("node:util");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const compress = promisify(deflateRaw);

function entryJson(entry) {
  if (!entry.packed) return entry.json;
  return inflateRawSync(entry.packed, { maxOutputLength: entry.bytes }).toString("utf8");
}

function savedBytes(entry) {
  return entry.packed ? entry.bytes - entry.packed.length : 0;
}

// A successful fsync only says what was durable at the time of writing.
// Recheck the file identity and size before dropping the in-memory copy.
// Tracking is advisory and must never cause a successful append to retry.
function stamp(stat) {
  if (!stat?.isFile() || stat.nlink !== 1) return null;
  const { dev, ino, size, mtimeMs, ctimeMs, mode } = stat;
  return { dev, ino, size, mtimeMs, ctimeMs, mode };
}

function fileStamp(file) {
  try { return stamp(typeof file === "number" ? fs.fstatSync(file) : fs.lstatSync(file)); }
  catch { return null; }
}

function unchanged(expected, actual) {
  return !!expected && !!actual && expected.dev === actual.dev && expected.ino === actual.ino &&
    expected.mtimeMs === actual.mtimeMs && expected.size === actual.size;
}

// A restore can reuse both the inode and the original modification time.
// A reader must check the change time too. Normal segment sealing, however,
// renames a successfully written file, which itself changes the ctime.
function sameVersion(expected, actual) {
  return unchanged(expected, actual) && expected.ctimeMs === actual.ctimeMs;
}

function recoverable(room) {
  if (room._backingChanged || !room._fileStamp?.size || !unchanged(room._fileStamp, fileStamp(room.file))) return false;
  return room.segs.every(seg => unchanged(seg.stamp, fileStamp(seg.file)));
}

function isUnsupportedDirSyncError(error) {
  return !!error && (
    ["EINVAL", "ENOTSUP", "ENOSYS", "EISDIR"].includes(error.code) ||
    (process.platform === "win32" && ["EPERM", "EACCES"].includes(error.code))
  );
}

function canReload(room) {
  return room.metaWritten && (room.dirSynced || room._dirSyncUnsupported) && !room.buf.length && !room.timer &&
    !room._syncPending && !room._writeFailures && !room._diskStateStale &&
    !room._indexFailed && !room.indexPartial && !room._encMetaNeedsFlush &&
    !room._indexing && !room._journal?.length && !room._staging &&
    !room.dropped && !room.fileCapped && !room.resetFailed && !room._rollbackPending &&
    !room._unsynced && recoverable(room);
}

class TranscriptBudget {
  constructor(store, limit, busy) {
    this.store = store;
    this.limit = Number.isSafeInteger(limit) && limit >= 0 ? limit : 96 * 1024 * 1024;
    this.busy = typeof busy === "function" ? busy : () => false;
    this.resident = 0;
    this.warm = 0;
    this.candidates = new Set();
    this.work = null;
    this.evicted = 0;
    this.compressed = 0;
    this.failures = 0;
  }

  forget(room) {
    this.resident -= room._cacheCharge || 0;
    room._cacheCharge = 0;
    this.candidates.delete(room);
  }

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
      if (!oldest || !this.store._dropPrewarmed(oldest.id)) break;
    }
  }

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
      if (!entry || entry.packed || entry.noGain || entry.bytes < 1024 || entry.bytes > 2 * 1024 * 1024) continue;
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
      room._cacheCharge -= gain;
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

class StoreRooms extends Map {
  constructor(budget) { super(); this.budget = budget; }
  set(id, room) {
    const prev = this.get(id);
    if (prev && prev !== room) this.budget.forget(prev);
    super.set(id, room);
    this.budget.update(room);
    return this;
  }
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
