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

module.exports = { SessionCleanup };
