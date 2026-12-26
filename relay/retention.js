"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { log, safeId } = require("./util");
const { cancelResend } = require("./rooms");
const { fileOwner, expireObserved } = require("./store/removal");
const { sameDirectory } = require("./store/roomDirectory");

const directoryOptions = { bigint: true };
const current = dir => fs.lstatSync(dir, directoryOptions);

// A listing request yields its path and options. A plain yield marks a
// scheduling boundary. The CLI awaits each listing and yields between
// batches, while synchronous embedding applies the very same decisions.
function* expiry({ dataDir, accountsDir, retentionDays, rooms, store, now = Date.now(), dropRoom }) {
  const cutoff = now - retentionDays * 86400000;
  if (!Number.isFinite(cutoff) || !(retentionDays > 0)) return 0;
  const root = path.resolve(store?.dir || dataDir);
  const accounts = path.resolve(accountsDir || store?._accountsDir || path.join(root, "accounts"));
  const dirs = [{ dir: root, depth: 0 }];
  const versions = new Map();
  const observations = new Map();
  const uncertain = new Set();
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
      const entries = yield { dir, options: { withFileTypes: depth < 2 } };
      if (!sameDirectory(before, current(dir))) return 0;
      versions.set(dir, before);
      for (const entry of entries) {
        if (++work % 128 === 0) yield;
        const name = depth === 2 ? entry : entry.name;
        if (name.startsWith(".")) {
          // A migration or first write may still be staging or rolling
          // back. Its old active file cannot be expired independently.
          const id = /^\.(?:migrate|append|incoming)!([^!]+)!/.exec(name)?.[1];
          if (safeId(id)) protect(id);
          continue;
        }
        const file = path.join(dir, name);
        if (depth < 2 && entry.isDirectory()) {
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
          if (depth === 2) stat = fs.lstatSync(file);
          else if (entry.isFile()) stat = fs.statSync(file);
        } catch {}
        if (!stat?.isFile() || stat.nlink !== 1 || !Number.isFinite(stat.mtimeMs) || (body && stat.mtimeMs >= cutoff)) {
          protect(id);
          continue;
        }
        if (!observations.has(id)) observations.set(id, []);
        // x.0001.jsonl can also be the active file of "x.0001".
        const alias = body && name.length !== id.length + 6 ? name.slice(0, -6) : null;
        observations.get(id).push({ file, dir, stat, body, alias });
      }
      if (!sameDirectory(before, current(dir))) return 0;
    }

    const batch = new Map();
    const touched = new Set();
    const active = id => {
      const room = rooms.peek(id);
      if (room && (room.online || room.viewers.size || room.lastActivity > cutoff || rooms.shellHasArmedSchedule?.(room))) return true;
      return store?.hasPendingWrites?.(id) || store?.lastActivityOf?.(id, { memoryOnly: true }) > cutoff;
    };
    const commit = () => {
      if (!batch.size) return;
      // A restored segment may be new while all previously observed files
      // are unchanged. Recheck membership immediately before each batch.
      // An external change defers expiry in that directory to a later scan.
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
      const changed = new Set();
      for (const id of done) {
        if (!dropRoom) {
          const room = rooms.peek(id);
          if (room) cancelResend(room);
          rooms.map.delete(id);
        }
        for (const { dir } of batch.get(id)) {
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
        if (after.isDirectory() && prior.ino === after.ino && prior.dev === after.dev) versions.set(dir, after);
      }
      batch.clear();
    };
    for (const [id, entries] of observations) {
      if (!active(id) && entries.some(row => row.body) &&
          !entries.some(({ alias }) => alias && (active(alias) || uncertain.has(alias) || observations.has(alias)))) {
        batch.set(id, entries);
      }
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
  } catch (error) { log("retention sweep incomplete:", error.code || "io"); }
  return removed;
}

function sweepExpiredRooms(options) {
  const task = expiry(options);
  let step = task.next();
  while (!step.done) {
    const request = step.value;
    try { step = task.next(request && fs.readdirSync(request.dir, request.options)); }
    catch (error) { return task.throw(error).value; }
  }
  return step.value;
}

async function sweepInBackground(options) {
  const task = expiry(options);
  let entries;
  while (!options.rooms.shuttingDown && !options.store._closing) {
    const { value, done } = task.next(entries);
    if (done) return value;
    try { entries = value ? await fs.promises.readdir(value.dir, value.options) : await yieldTurn(); }
    catch (error) { return task.throw(error).value; }
  }
}

module.exports = { sweepExpiredRooms, sweepInBackground };
