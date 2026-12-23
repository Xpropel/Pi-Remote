"use strict";

// A record here means the host already confirmed removal. Recovery only
// cleans relay-owned files. It must never send another delete to Pi.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { safeKey } = require("./index");
const { readMetadata, syncParent } = require("./metadata");
const { log, safeId } = require("./util");

const keyOf = (deviceId, id) => JSON.stringify([deviceId, id]);
const validDevice = value => typeof value === "string" && value.trim() === value &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const validRow = row => row && Object.keys(row).length === 3 &&
  validDevice(row.deviceId) && safeId(row.id) && Number.isSafeInteger(row.at) && row.at > 0;

class SessionCleanup {
  constructor(dir, accountId) {
    this.file = path.join(dir, safeKey(accountId), "pending-removals.json");
    this.accountId = accountId;
    this.pending = new Map();
    this.latest = new Map();
    this.generation = 0;
    this.dirty = false;
    this.unavailable = false;
    this._load();
  }

  _load() {
    const doc = readMetadata(this.file, data => data.v === 1 && data.accountId === this.accountId &&
      Array.isArray(data.entries) && data.entries.every(validRow), this.unavailable);
    this.unavailable = doc === undefined;
    for (const row of doc?.entries || []) {
      const key = keyOf(row.deviceId, row.id);
      if (!this.pending.has(key)) this.pending.set(key, row);
    }
  }

  _save() {
    if (this.unavailable) return false;
    const temp = this.file + "." + crypto.randomBytes(8).toString("hex") + ".tmp";
    let fd;
    try {
      if (!this.pending.size) {
        try { fs.unlinkSync(this.file); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      } else {
        const body = JSON.stringify({ v: 1, accountId: this.accountId, entries: [...this.pending.values()] });
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        fd = fs.openSync(temp, "wx", 0o600);
        fs.writeFileSync(fd, body);
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        fs.renameSync(temp, this.file);
      }
      syncParent(this.file);
      this.dirty = false;
      return true;
    } catch (error) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (error.code !== "EEXIST") try { fs.unlinkSync(temp); } catch {}
      if (!this.dirty) log("could not save pending relay cleanup:", error.code || "io");
      this.dirty = true;
      return false;
    }
  }

  has(accountId, deviceId, id) {
    return accountId === this.accountId && this.pending.has(keyOf(deviceId, id));
  }

  holdsRoom(id) {
    for (const row of this.pending.values()) if (row.id === id) return true;
    return false;
  }

  begin(accountId, deviceId, ids) {
    if (this.unavailable || accountId !== this.accountId || !validDevice(deviceId) ||
        ![...ids].every(safeId)) return false;
    let changed = false;
    for (const id of ids) {
      const key = keyOf(deviceId, id);
      if (this.pending.has(key)) continue;
      this.pending.set(key, { deviceId, id, at: Date.now() });
      changed = true;
    }
    // Still stop live timers and try the cleanup if this disk is full.
    // Keep unfinished work in memory and withhold a successful result.
    if (changed || this.dirty) this._save();
    return true;
  }

  finish(deviceId, ids) {
    const removed = new Map();
    for (const id of ids) {
      const key = keyOf(deviceId, id);
      const row = this.pending.get(key);
      if (!row) continue;
      removed.set(key, row);
      this.pending.delete(key);
    }
    if (removed.size && !this._save()) {
      for (const [key, row] of removed) this.pending.set(key, row);
      return false;
    }
    // A host may report its manifest removal before its command reply.
    // Remember the generation only long enough for that reply to arrive.
    for (const key of removed.keys()) {
      this.latest.delete(key);
      this.latest.set(key, ++this.generation);
      if (this.latest.size > 4096) this.latest.delete(this.latest.keys().next().value);
    }
    return true;
  }

  completedSince(deviceId, id, generation) {
    return (this.latest.get(keyOf(deviceId, id)) || 0) > generation;
  }

  retry(run) {
    if (this.unavailable) this._load();
    if (this.unavailable) return;
    if (this.dirty) this._save();
    const groups = new Map();
    for (const row of this.pending.values()) {
      if (!groups.has(row.deviceId)) groups.set(row.deviceId, []);
      groups.get(row.deviceId).push(row.id);
    }
    for (const [deviceId, ids] of groups) run(this.accountId, deviceId, ids);
  }
}

class MultiAccountCleanup {
  constructor(dir, defaultAccountId) {
    this.dir = dir;
    this.defaultAccountId = defaultAccountId;
    this.buckets = new Map();
    this.latest = new Map();
    this.generation = 0;
    this._scanUnavailable = false;
    this._bucket(defaultAccountId);
    this._scanExisting();
  }

  _bucket(accountId) {
    let bucket = this.buckets.get(accountId);
    if (!bucket) {
      bucket = new SessionCleanup(this.dir, accountId);
      this.buckets.set(accountId, bucket);
    }
    return bucket;
  }

  _scanExisting() {
    let names;
    try {
      names = fs.readdirSync(this.dir, { withFileTypes: true }).filter(item => item.isDirectory()).map(item => item.name);
    } catch (error) {
      this._scanUnavailable = error.code !== "ENOENT";
      return;
    }
    let failed = false;
    for (const name of names) {
      const file = path.join(this.dir, name, "pending-removals.json");
      const doc = readMetadata(file, data => data.v === 1 && typeof data.accountId === "string" &&
        data.accountId.length > 0 && name === safeKey(data.accountId) &&
        Array.isArray(data.entries) && data.entries.every(validRow), this._scanUnavailable);
      if (doc === undefined) { failed = true; continue; }
      if (!doc) continue;
      if (!this.buckets.has(doc.accountId)) this._bucket(doc.accountId);
    }
    this._scanUnavailable = failed;
  }

  get unavailable() {
    if (this._scanUnavailable) return true;
    for (const bucket of this.buckets.values()) if (bucket.unavailable) return true;
    return false;
  }

  get dirty() {
    for (const bucket of this.buckets.values()) if (bucket.dirty) return true;
    return false;
  }

  get pending() {
    const buckets = this.buckets;
    return {
      get size() {
        let total = 0;
        for (const bucket of buckets.values()) total += bucket.pending.size;
        return total;
      },
    };
  }

  has(accountId, deviceId, id) {
    return !!this.buckets.get(accountId)?.has(accountId, deviceId, id);
  }

  holdsRoom(id) {
    for (const bucket of this.buckets.values()) if (bucket.holdsRoom(id)) return true;
    return false;
  }

  begin(accountId, deviceId, ids) {
    if (this._scanUnavailable || typeof accountId !== "string" || !accountId.trim()) return false;
    return this._bucket(accountId).begin(accountId, deviceId, ids);
  }

  finish(deviceId, ids, accountId) {
    let ok = true;
    const targets = accountId ? [this.buckets.get(accountId)].filter(Boolean) : [...this.buckets.values()];
    for (const bucket of targets) {
      const before = bucket.generation;
      if (!bucket.finish(deviceId, ids)) { ok = false; continue; }
      if (bucket.generation > before) {
        const gen = ++this.generation;
        for (const id of ids) {
          const key = keyOf(deviceId, id);
          this.latest.delete(key);
          this.latest.set(key, gen);
          if (this.latest.size > 4096) this.latest.delete(this.latest.keys().next().value);
        }
      }
    }
    return ok;
  }

  completedSince(deviceId, id, generation) {
    return (this.latest.get(keyOf(deviceId, id)) || 0) > generation;
  }

  retry(run) {
    if (this._scanUnavailable) this._scanExisting();
    for (const bucket of this.buckets.values()) bucket.retry(run);
  }
}

module.exports = { SessionCleanup, MultiAccountCleanup };
