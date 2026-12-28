"use strict";

// A record here means the host already confirmed removal. Recovery only
// cleans relay-owned files. It must never send another delete to Pi.
const fs = require("node:fs");
const path = require("node:path");
const { safeKey } = require("./index");
const { readMetadata, writeMetadata, syncParent, sameRevision } = require("./metadata");
const { fileErrorCode, log, safeId } = require("./util");

/**
 * @import { Stats } from "node:fs"
 * @import { WriteProgress } from "./metadata"
 * @typedef {{deviceId: string, id: string, at: number}} Removal
 * @typedef {{v: 1, accountId: string, entries: Removal[]}} Journal
 * @typedef {{info: Stats | undefined, entries: Removal[]}} Saved
 * @typedef {(account: string, device: string, ids: string[]) => void} Resume
 */

/** @param {string} deviceId @param {string} id */
const keyOf = (deviceId, id) => JSON.stringify([deviceId, id]);
/** @param {unknown} value @returns {value is string} */
const validDevice = value => typeof value === "string" && value.trim() === value &&
  value.length > 0 && value.length <= 256 && !/[\x00-\x1f\x7f]/.test(value);

/** @param {unknown} row @returns {row is Removal} */
function validRow(row) {
  return !!row && typeof row === "object" && Object.keys(row).length === 3 &&
    "deviceId" in row && validDevice(row.deviceId) && "id" in row && safeId(row.id) &&
    "at" in row && typeof row.at === "number" && Number.isSafeInteger(row.at) && row.at > 0;
}

/** @param {Record<string, unknown>} data @returns {data is Journal} */
function validJournal(data) {
  if (data.v !== 1 || typeof data.accountId !== "string" || !data.accountId.trim() ||
      Object.keys(data).length !== 3 || !Array.isArray(data.entries)) return false;
  const seen = new Set();
  for (const row of data.entries) {
    if (!validRow(row)) return false;
    const key = keyOf(row.deviceId, row.id);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

/** @param {string} file */
function journalFile(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Invalid session cleanup file");
  return info;
}

/** @param {string} file @param {Stats | undefined} info @param {boolean} retry */
function readJournal(file, info, retry) {
  const doc = readMetadata(file, validJournal, retry);
  if (doc === undefined || !!doc !== !!info || !sameRevision(info, journalFile(file))) {
    throw new Error("Cleanup journal changed during read");
  }
  return doc;
}

/** @param {Removal[]} expected @param {Removal[]} rows */
function sameWork(expected, rows) {
  return expected.length === rows.length && expected.every(({ deviceId, id, at }, i) =>
    deviceId === rows[i].deviceId && id === rows[i].id && at === rows[i].at);
}

/** ctime may advance on rename. The staged file and content must still match.
 * @param {Stats | undefined} staged @param {Stats | undefined} saved */
function installed(staged, saved) {
  return !!staged && !!saved && staged.dev === saved.dev && staged.ino === saved.ino &&
    staged.size === saved.size && staged.mtimeMs === saved.mtimeMs;
}

class SessionCleanup {
  /** @param {string} dir @param {string} accountId @param {Saved} [discovered] */
  constructor(dir, accountId, discovered) {
    this.file = path.join(dir, safeKey(accountId), "pending-removals.json");
    this.accountId = accountId;
    /** @type {Map<string, Removal>} */
    this.pending = new Map();
    /** @type {Map<string, number>} */
    this.held = new Map();
    /** Last confirmed rows, including an empty initial file. @type {Saved | undefined} */
    this.saved = undefined;
    /** A rename or unlink succeeded but final verification failed. @type {Saved | undefined} */
    this.installing = undefined;
    /** @type {Map<string, string[]> | undefined} */
    this.groups = undefined;
    this.dirty = false;
    this.unavailable = false;
    if (discovered) {
      this.saved = discovered;
      for (const row of discovered.entries) this._add(row);
    } else this._load();
  }

  _load() {
    try {
      const info = journalFile(this.file);
      const doc = readJournal(this.file, info, this.unavailable);
      if (doc && doc.accountId !== this.accountId) throw new Error("Journal account changed");
      this.saved = { info, entries: doc?.entries || [] };
      this.unavailable = false;
      for (const row of this.saved.entries) this._add(row);
    } catch {
      this.unavailable = true;
    }
  }

  // No file access on idle ticks. Before resuming real work, allow a
  // replacement only when it restores the same verified set of removals.
  // In-memory additions after a failed write are not part of that set.
  _current() {
    if (!this.saved) return false;
    try {
      const info = journalFile(this.file);
      if (!sameRevision(this.saved.info, info)) {
        const writing = this.installing;
        if (!info && writing && !writing.info) {
          this.saved = writing;
        } else {
          const expected = writing && installed(writing.info, info) ? writing : this.saved;
          const doc = readJournal(this.file, info, true);
          if (!expected.info || !doc || doc.accountId !== this.accountId ||
              !sameWork(expected.entries, doc.entries)) throw new Error("Cleanup work changed");
          this.saved = { info, entries: expected.entries };
        }
      }
      this.installing = undefined;
      this.unavailable = false;
      return true;
    } catch {
      this.unavailable = true;
      return false;
    }
  }

  /** @param {Removal} row */
  _add(row) {
    const key = keyOf(row.deviceId, row.id);
    if (this.pending.has(key)) return false;
    this.pending.set(key, row);
    this.groups = undefined;
    this.held.set(row.id, (this.held.get(row.id) || 0) + 1);
    return true;
  }

  /** @param {Removal[]} [entries] */
  _save(entries = [...this.pending.values()]) {
    if (!this.saved) return false;
    /** @type {WriteProgress} */
    const progress = {
      verifyCurrent: () => {
        if (!this._current()) throw new Error("Journal changed");
      },
    };
    try {
      if (!this._current()) throw new Error("Journal changed");
      if (!entries.length) {
        if (this.saved.info) {
          fs.unlinkSync(this.file);
          this.installing = { info: undefined, entries };
        }
        syncParent(this.file);
        if (journalFile(this.file)) throw new Error("Cleanup journal is still present");
        this.saved = { info: undefined, entries };
      } else {
        writeMetadata(this.file, { v: 1, accountId: this.accountId, entries }, progress);
        const info = journalFile(this.file);
        if (!installed(progress.staged, info)) throw new Error("Saved cleanup journal unavailable");
        this.saved = { info, entries };
      }
      this.installing = undefined;
      this.dirty = false;
      return true;
    } catch (error) {
      if (progress.installed && progress.staged) this.installing = { info: progress.staged, entries };
      if (!this.dirty) log("could not save pending relay cleanup:", fileErrorCode(error) || "io");
      this.dirty = true;
      return false;
    }
  }

  _groups() {
    if (this.groups) return this.groups;
    /** @type {Map<string, string[]>} */
    const groups = new Map();
    for (const row of this.pending.values()) {
      const ids = groups.get(row.deviceId);
      if (ids) ids.push(row.id);
      else groups.set(row.deviceId, [row.id]);
    }
    this.groups = groups;
    return groups;
  }

  /** @param {string} accountId @param {string} deviceId */
  pendingIds(accountId, deviceId) {
    if (this.accountId !== accountId || !this.pending.size) return [];
    return this._groups().get(deviceId)?.slice() ?? [];
  }

  /** @param {string} accountId @param {string} deviceId @param {string} id */
  has(accountId, deviceId, id) {
    return accountId === this.accountId && this.pending.has(keyOf(deviceId, id));
  }

  /** @param {string} id */
  holdsRoom(id) {
    return this.held.has(id);
  }

  /** @param {string} accountId @param {string} deviceId @param {Iterable<string>} ids */
  begin(accountId, deviceId, ids) {
    const all = Array.isArray(ids) ? ids : [...ids];
    if (this.unavailable || accountId !== this.accountId || !validDevice(deviceId) || !all.every(safeId)) return false;
    const at = Date.now();
    let changed = false;
    for (const id of all) if (this._add({ deviceId, id, at })) changed = true;
    // A failed write still fences reads and dispatches in memory. No
    // irreversible cleanup is permitted until the journal is durable.
    return changed || this.dirty ? this._save() : !this.pending.size || this._current();
  }

  // Use the proposed journal for the write. Keep the original map and
  // retry order intact until the directory operation is confirmed.
  /** @param {string} deviceId @param {Iterable<string>} ids */
  finish(deviceId, ids) {
    /** @type {Map<string, Removal>} */
    const removed = new Map();
    for (const id of ids) {
      const key = keyOf(deviceId, id);
      const row = this.pending.get(key);
      if (row) removed.set(key, row);
    }
    if (!removed.size) return true;
    const remaining = [];
    if (removed.size < this.pending.size) {
      for (const [key, row] of this.pending) if (!removed.has(key)) remaining.push(row);
    }
    if (!this._save(remaining)) return false;
    this.groups = undefined;
    for (const [key, row] of removed) {
      this.pending.delete(key);
      const count = this.held.get(row.id) ?? 0;
      if (count > 1) this.held.set(row.id, count - 1);
      else this.held.delete(row.id);
    }
    return true;
  }

  /** @param {Resume} run */
  retry(run) {
    if (!this.saved) this._load();
    if (!this.saved || !this.pending.size) return;
    if (this.dirty ? !this._save() : !this._current()) return;
    for (const [deviceId, ids] of this._groups()) run(this.accountId, deviceId, ids.slice());
  }
}

class MultiAccountCleanup {
  /** @param {string} dir @param {string} defaultAccountId */
  constructor(dir, defaultAccountId) {
    this.dir = dir;
    /** @type {Map<string, SessionCleanup>} */
    this.buckets = new Map();
    const buckets = this.buckets;
    this.pending = {
      get size() {
        let total = 0;
        for (const bucket of buckets.values()) total += bucket.pending.size;
        return total;
      },
    };
    this._scanUnavailable = false;
    this._scanExisting();
    this._bucket(defaultAccountId);
  }

  /** @param {string} accountId */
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
      this._scanUnavailable = fileErrorCode(error) !== "ENOENT";
      return;
    }
    let failed = false;
    for (const name of names) {
      const file = path.join(this.dir, name, "pending-removals.json");
      try {
        const info = journalFile(file);
        if (!info) continue;
        const doc = readJournal(file, info, this._scanUnavailable);
        if (!doc || name !== safeKey(doc.accountId)) { failed = true; continue; }
        if (!this.buckets.has(doc.accountId)) {
          const saved = { info, entries: doc.entries };
          this.buckets.set(doc.accountId, new SessionCleanup(this.dir, doc.accountId, saved));
        }
      } catch { failed = true; }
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

  /** @param {string} accountId @param {string} deviceId */
  pendingIds(accountId, deviceId) {
    return this.buckets.get(accountId)?.pendingIds(accountId, deviceId) || [];
  }

  /** @param {string} accountId @param {string} deviceId @param {string} id */
  has(accountId, deviceId, id) {
    return !!this.buckets.get(accountId)?.has(accountId, deviceId, id);
  }

  /** @param {string} id */
  holdsRoom(id) {
    for (const bucket of this.buckets.values()) if (bucket.holdsRoom(id)) return true;
    return false;
  }

  /** @param {string} accountId @param {string} deviceId @param {Iterable<string>} ids */
  begin(accountId, deviceId, ids) {
    if (this._scanUnavailable || typeof accountId !== "string" || !accountId.trim()) return false;
    return this._bucket(accountId).begin(accountId, deviceId, ids);
  }

  /** @param {string} deviceId @param {Iterable<string>} ids @param {string} accountId */
  finish(deviceId, ids, accountId) {
    // One device receipt cannot complete matching work in another account.
    return this.buckets.get(accountId)?.finish(deviceId, ids) ?? false;
  }

  /** @param {Resume} run */
  retry(run) {
    if (this._scanUnavailable) this._scanExisting();
    for (const bucket of this.buckets.values()) bucket.retry(run);
  }
}

// Backup and upgrade checks must use the same rules without creating a
// live recovery queue. No identifier or parser error goes into the report.
/** @param {string} file @param {string} accountFolder */
function inspectCleanupJournal(file, accountFolder) {
  const doc = readJournal(file, journalFile(file), true);
  if (!doc || safeKey(doc.accountId) !== accountFolder) throw new Error("Invalid cleanup journal");
  return doc.entries.length;
}

module.exports = { SessionCleanup, MultiAccountCleanup, inspectCleanupJournal };
