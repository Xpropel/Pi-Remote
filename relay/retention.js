"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { log, safeId } = require("./util");
const { cancelResend } = require("./rooms");
const { fileOwner, expireObserved } = require("./store/removal");

// Synchronous embedding and the CLI use the same decisions. A small yield
// boundary keeps the CLI available to subscribers and shutdown signals.
// Only a complete catalog can establish that *all* segments are old.
function* expiry({ dataDir, accountsDir, retentionDays, rooms, store, now = Date.now(), dropRoom }) {
  const cutoff = now - retentionDays * 86400000;
  if (!Number.isFinite(cutoff) || !(retentionDays > 0)) return 0;
  const root = path.resolve(store?.dir || dataDir);
  const accounts = path.resolve(accountsDir || store?._accountsDir || path.join(root, "accounts"));
  const dirs = [{ dir: root, depth: 0 }];
  const observations = new Map();
  const uncertain = new Set();
  let work = 0;
  let removed = 0;
  try {
    for (const { dir, depth } of dirs) {
      if (depth && !fs.lstatSync(dir).isDirectory()) return 0;
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (++work % 128 === 0) yield;
        if (entry.name.startsWith(".")) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < 2 && file !== accounts) dirs.push({ dir: file, depth: depth + 1 });
          continue;
        }
        // Only a legacy flat file or a grouped workspace file is a
        // transcript. Skip symlinks and keep the room on any stat error.
        if (depth === 1) continue;
        const id = fileOwner(entry.name);
        if (!safeId(id) || uncertain.has(id)) continue;
        const body = entry.name.endsWith(".jsonl");
        let stat;
        try { if (entry.isFile()) stat = fs.statSync(file); } catch {}
        if (!stat?.isFile() || !Number.isFinite(stat.mtimeMs) || (body && stat.mtimeMs >= cutoff)) {
          uncertain.add(id);
          observations.delete(id);
          continue;
        }
        if (!observations.has(id)) observations.set(id, []);
        observations.get(id).push({ file, stat, body });
      }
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
      const done = dropRoom ? new Set([...batch.keys()].filter(id => dropRoom(id, rooms.peek(id)) !== false))
        : store?._pendingDropDirs ? expireObserved(store, batch)
        : new Set([...batch.keys()].filter(id => store.drop(id) !== false));
      for (const id of done) {
        if (!dropRoom) {
          const room = rooms.peek(id);
          if (room) cancelResend(room);
          rooms.map.delete(id);
        }
        for (const { file } of batch.get(id)) {
          const dir = path.dirname(file);
          if (dir !== root) touched.add(dir);
        }
        removed++;
        log("retention sweep removed:", id);
      }
      batch.clear();
    };
    for (const [id, entries] of observations) {
      if (!active(id) && entries.some(row => row.body)) batch.set(id, entries);
      if (++work % 64 === 0) { commit(); yield; }
    }
    commit();
    // Never traverse or prune other profiles, account metadata or unused
    // project directories. Only try the directories that lost files.
    for (const dir of touched) {
      if (++work % 64 === 0) yield;
      try { fs.rmdirSync(dir); } catch {}
      try { fs.rmdirSync(path.dirname(dir)); } catch {}
    }
  } catch (error) { log("retention sweep incomplete:", error.code || "io"); }
  return removed;
}

function sweepExpiredRooms(options) {
  const task = expiry(options);
  for (;;) {
    const step = task.next();
    if (step.done) return step.value;
  }
}

async function sweepInBackground(options) {
  const task = expiry(options);
  for (;;) {
    if (options.rooms.shuttingDown || options.store._closing) return;
    const step = task.next();
    if (step.done) return step.value;
    await new Promise(resolve => setImmediate(resolve));
  }
}

module.exports = { sweepExpiredRooms, sweepInBackground };
