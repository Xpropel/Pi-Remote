"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { fileErrorCode, log, safeId } = require("./util");
const { cancelResend } = require("./rooms");
const { fileOwner, expireObserved } = require("./store/removal");
const { activeFileName, numberedActiveId, segmentAlias } = require("./store/fileNames");
const { sameDirectory } = require("./store/roomDirectory");

/**
 * @import { BigIntStats, Dirent } from "node:fs"
 * @import { Store } from "./store"
 * @import { Rooms } from "./rooms"
 * @typedef {{dataDir: string, accountsDir?: string, retentionDays: number, rooms: Rooms, store: Store,
 *            now?: number, dropRoom?: (id: string, room: ReturnType<Rooms["peek"]>) => boolean | void}} Options
 * @typedef {import("./store/removal").Observation & {dir: string, body: boolean, alias: string | null}} FileEntry
 * @typedef {{dir: string, types: boolean}} Listing
 * @typedef {string[] | Dirent[]} Entries
 */

/** @param {string} dir */
const current = dir => fs.lstatSync(dir, { bigint: true });

// A listing request yields its path and options. A plain yield marks a
// scheduling boundary. The CLI awaits each listing and yields between
// batches, while synchronous embedding applies the very same decisions.
/** @param {Options} options @returns {Generator<Listing | undefined, number, Entries | undefined>} */
function* expiry({ dataDir, accountsDir, retentionDays, rooms, store, now = Date.now(), dropRoom }) {
  const cutoff = now - retentionDays * 86400000;
  if (!Number.isFinite(cutoff) || !(retentionDays > 0)) return 0;
  const root = path.resolve(store?.dir || dataDir);
  const accounts = path.resolve(accountsDir || store?._accountsDir || path.join(root, "accounts"));
  const dirs = [{ dir: root, depth: 0 }];
  /** @type {Map<string, BigIntStats>} */
  const versions = new Map();
  /** @type {Map<string, FileEntry[]>} */
  const observations = new Map();
  /** @type {Set<string>} */
  const uncertain = new Set();
  /** @type {Set<string>} */
  const distinct = new Set();
  /** @param {string} id */
  const protect = id => {
    uncertain.add(id);
    observations.delete(id);
  };
  let work = 0;
  let removed = 0;
  try {
    for (const { dir, depth } of dirs) {
      const before = current(dir);
      if (!before.isDirectory()) return 0;
      const entries = yield { dir, types: depth < 2 };
      if (!entries || !sameDirectory(before, current(dir))) return 0;
      versions.set(dir, before);
      for (const entry of entries) {
        if (++work % 128 === 0) yield;
        const name = typeof entry === "string" ? entry : entry.name;
        if (name.startsWith(".")) {
          // A migration or first write may still be staging or rolling
          // back. Its old active file cannot be expired independently.
          const id = /^\.(?:migrate|append|incoming)!([^!]+)!/.exec(name)?.[1];
          if (safeId(id)) protect(id);
          continue;
        }
        const file = path.join(dir, name);
        if (typeof entry !== "string" && entry.isDirectory()) {
          if (file !== accounts) dirs.push({ dir: file, depth: depth + 1 });
          continue;
        }
        // Only a flat file or a grouped workspace file is a transcript.
        if (depth === 1) continue;
        const id = fileOwner(name);
        if (!safeId(id) || uncertain.has(id)) continue;
        if (name.endsWith(".tmp")) { protect(id); continue; }
        const body = name.endsWith(".jsonl");
        let stat;
        try {
          if (typeof entry === "string") stat = fs.lstatSync(file);
          else if (entry.isFile()) stat = fs.statSync(file);
        } catch {}
        if (!stat?.isFile() || stat.nlink !== 1 || !Number.isFinite(stat.mtimeMs)) {
          protect(id);
          continue;
        }
        if (body && numberedActiveId(name)) distinct.add(file);
        if (body && stat.mtimeMs >= cutoff) { protect(id); continue; }
        const row = { file, dir, stat, body, alias: segmentAlias(name, id) };
        const previous = observations.get(id);
        if (previous) previous.push(row);
        else observations.set(id, [row]);
      }
      if (!sameDirectory(before, current(dir))) return 0;
    }

    /** @type {Map<string, FileEntry[]>} */
    const batch = new Map();
    /** @type {Set<string>} */
    const touched = new Set();
    /** @param {string} id */
    const active = id => {
      const room = rooms.peek(id);
      if (room && (room.online || room.viewers.size || room.lastActivity > cutoff || rooms.shellHasArmedSchedule?.(room))) return true;
      if (store?.hasPendingWrites?.(id)) return true;
      const last = store?.lastActivityOf?.(id, { memoryOnly: true });
      return last != null && last > cutoff;
    };
    /** @param {FileEntry[]} entries */
    const eligible = entries => {
      if (!entries.some(row => row.body)) return false;
      if (!entries.some(row => row.alias)) return true;
      // Keep an isolated numbered file even beside an old index. The
      // relay may still need to resume an interrupted rotation. Expiry
      // must never infer ownership from an index filename alone.
      /** @type {Set<string>} */
      const parents = new Set();
      for (const row of entries) if (row.body && !row.alias) parents.add(row.dir);
      for (const { dir, alias } of entries) {
        if (!alias) continue;
        if (!parents.has(dir)) return false;
        if (distinct.has(path.join(dir, activeFileName(alias)))) continue;
        if (active(alias) || uncertain.has(alias) || observations.has(alias)) return false;
      }
      return true;
    };
    const commit = () => {
      if (!batch.size) return;
      // A restored segment may be new while all previously observed files
      // are unchanged. Recheck membership immediately before each batch.
      // An external change defers expiry in that directory to a later scan.
      /** @type {Map<string, boolean>} */
      const checked = new Map();
      for (const [id, entries] of batch) {
        for (const { dir } of entries) {
          if (!checked.has(dir)) checked.set(dir, sameDirectory(versions.get(dir), current(dir)));
          if (!checked.get(dir)) { batch.delete(id); break; }
        }
      }
      if (!batch.size) return;
      const done = dropRoom ? new Set([...batch.keys()].filter(id => dropRoom(id, rooms.peek(id)) !== false))
        : store?._pendingDropDirs ? expireObserved(store, batch)
        : new Set([...batch.keys()].filter(id => store.drop(id) !== false));
      /** @type {Set<string>} */
      const changed = new Set();
      for (const id of done) {
        if (!dropRoom) {
          const room = rooms.peek(id);
          if (room) cancelResend(room);
          rooms.map.delete(id);
        }
        for (const { dir } of batch.get(id) || []) {
          changed.add(dir);
          if (dir !== root) touched.add(dir);
        }
        removed++;
        log("retention sweep removed:", id);
      }
      // The unlink and version refresh run in one turn. On the next
      // turn the previous observation is still required for every file.
      for (const dir of changed) {
        const after = current(dir), prior = versions.get(dir);
        if (prior && after.isDirectory() && prior.ino === after.ino && prior.dev === after.dev) versions.set(dir, after);
      }
      batch.clear();
    };
    for (const [id, entries] of observations) {
      if (!active(id) && eligible(entries)) batch.set(id, entries);
      if (++work % 64 === 0) { commit(); yield; }
    }
    commit();
    // Never traverse or prune other profiles, account metadata or unused
    // project directories. Only try the directories that lost files.
    for (const dir of touched) {
      if (++work % 64 === 0) yield;
      try {
        if (!sameDirectory(versions.get(dir), current(dir))) continue;
        fs.rmdirSync(dir);
        fs.rmdirSync(path.dirname(dir));
      } catch {}
    }
  } catch (error) { log("retention sweep incomplete:", fileErrorCode(error) || "io"); }
  return removed;
}

/** @param {Options} options */
function sweepExpiredRooms(options) {
  const task = expiry(options);
  let step = task.next();
  while (!step.done) {
    const request = step.value;
    try {
      step = task.next(request && (request.types ? fs.readdirSync(request.dir, { withFileTypes: true }) : fs.readdirSync(request.dir)));
    } catch (error) { step = task.throw(error); }
  }
  return step.value;
}

/** @param {Options} options */
async function sweepInBackground(options) {
  const task = expiry(options);
  /** @type {Entries | undefined} */
  let entries;
  while (!options.rooms.shuttingDown && !options.store._closing) {
    const { value, done } = task.next(entries);
    if (done) return value;
    try {
      if (!value) { await yieldTurn(); entries = undefined; }
      else entries = value.types ? await fs.promises.readdir(value.dir, { withFileTypes: true }) : await fs.promises.readdir(value.dir);
    } catch (error) {
      const result = task.throw(error);
      return result.done ? result.value : 0;
    }
  }
}

module.exports = { sweepExpiredRooms, sweepInBackground };
