"use strict";

// A record here means the host already confirmed removal. Recovery only
// cleans relay-owned files. It must never send another delete to Pi.
const fs = require("node:fs");
const path = require("node:path");
const { safeKey } = require("./index");
const { readMetadata, writeMetadata, syncParent, sameRevision } = require("./metadata");
const { log, safeId } = require("./util");

const keyOf = (deviceId, id) => JSON.stringify([deviceId, id]);
const validDevice = value => typeof value === "string" && value.trim() === value &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);
const validRow = row => row && Object.keys(row).length === 3 &&
  validDevice(row.deviceId) && safeId(row.id) && Number.isSafeInteger(row.at) && row.at > 0;

/** @param {Record<string, unknown>} data
 * @returns {data is {v: 1, accountId: string, entries: {deviceId: string, id: string, at: number}[]}} */
function validJournal(data) {
  return data.v === 1 && typeof data.accountId === "string" && data.accountId.length > 0 &&
    Array.isArray(data.entries) && data.entries.every(validRow);
}

function journalFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid session cleanup file");
  return info;
}

class SessionCleanup {
  constructor(dir, accountId) {
    this.file = path.join(dir, safeKey(accountId), "pending-removals.json");
    this.accountId = accountId;
    this.pending = new Map();
    this.held = new Map();
    this.identity = undefined;
    this.latest = new Map();
    this.generation = 0;
    this.dirty = false;
    this.unavailable = false;
    this._load();
  }

  _load() {
    let source;
    try {
      source = journalFile(this.file);
      const doc = readMetadata(this.file, validJournal, this.unavailable);
      if (doc === undefined || (doc && doc.accountId !== this.accountId) || !sameRevision(source, journalFile(this.file))) {
        throw new Error("Journal changed");
      }
      this.identity = source;
      this.unavailable = false;
      for (const row of doc?.entries || []) this._add(row);
    } catch {
      this.unavailable = true;
    }
  }

  _add(row) {
    const key = keyOf(row.deviceId, row.id);
    if (this.pending.has(key)) return false;
    this.pending.set(key, row);
    this.held.set(row.id, (this.held.get(row.id) || 0) + 1);
    return true;
  }

  _save() {
    if (this.unavailable) return false;
    const progress = {
      verifyCurrent: () => {
        if (!sameRevision(this.identity, journalFile(this.file))) throw new Error("Journal changed");
      },
    };
    try {
      progress.verifyCurrent();
      if (!this.pending.size) {
        if (this.identity) fs.unlinkSync(this.file);
        this.identity = undefined;
        syncParent(this.file);
      } else {
        writeMetadata(this.file, { v: 1, accountId: this.accountId, entries: [...this.pending.values()] }, progress);
        this.identity = journalFile(this.file);
      }
      this.dirty = false;
      return true;
    } catch (error) {
      // After the rename a failed directory sync is uncertain. Retry
      // only against the file we installed, never an unrelated copy.
      if (progress.installed) {
        try {
          const changed = journalFile(this.file);
          if (changed && changed.ino === progress.staged.ino && changed.dev === progress.staged.dev) this.identity = changed;
        } catch {}
      }
      if (!this.dirty) log("could not save pending relay cleanup:", error.code || "io");
      this.dirty = true;
      return false;
    }
  }

  pendingIds(accountId, deviceId) {
    if (this.accountId !== accountId || !this.pending.size) return [];
    const ids = [];
    for (const entry of this.pending.values()) if (entry.deviceId === deviceId) ids.push(entry.id);
    return ids;
  }

  has(accountId, deviceId, id) {
    return accountId === this.accountId && this.pending.has(keyOf(deviceId, id));
  }

  holdsRoom(id) {
    return this.held.has(id);
  }

  begin(accountId, deviceId, ids) {
    const all = Array.isArray(ids) ? ids : [...ids];
    if (this.unavailable || accountId !== this.accountId || !validDevice(deviceId) || !all.every(safeId)) return false;
    const at = Date.now();
    let changed = false;
    for (const id of all) if (this._add({ deviceId, id, at })) changed = true;
    // A failed write still fences reads and dispatches in memory. No
    // irreversible cleanup is permitted until the journal is durable.
    return (!changed && !this.dirty) || this._save();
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
    for (const [key, row] of removed) {
      const remaining = this.held.get(row.id) - 1;
      if (remaining) this.held.set(row.id, remaining);
      else this.held.delete(row.id);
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
    if (this.dirty && !this._save()) return;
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
      try { if (!journalFile(file)) continue; }
      catch { failed = true; continue; }
      const doc = readMetadata(file, validJournal, this._scanUnavailable);
      if (doc === undefined || (doc && name !== safeKey(doc.accountId))) { failed = true; continue; }
      if (!doc) continue;
      if (!this.buckets.has(doc.accountId)) this._bucket(doc.accountId);
    }
    this._scanUnavailable = failed;
  }

  get storageBacklog() {
    let reads = Number(this._scanUnavailable), writes = 0;
    for (const bucket of this.buckets.values()) {
      if (bucket.unavailable) reads++;
      if (bucket.dirty) writes++;
    }
    return { reads, writes };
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

  pendingIds(accountId, deviceId) {
    return this.buckets.get(accountId)?.pendingIds(accountId, deviceId) || [];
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
