"use strict";

// Cleanup must enumerate every generation of the requested room. Normal
// cold reads stop at the first match and tolerate transient read errors,
// which would make a deletion report success with files still on disk.
const fs = require("node:fs");
const path = require("node:path");
const { deviceSegment, safeRoomId, UNCLASSIFIED_SEG, FIRST_BATCH_FILE, MIGRATION_ARTIFACT, MIGRATION_PAGE_FILE } = require("./codec");

function list(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function fileOwner(name) {
  if (name.startsWith(".incoming!")) return MIGRATION_PAGE_FILE.exec(name)?.[1];
  if (name.startsWith(".append!")) return FIRST_BATCH_FILE.exec(name)?.[1];
  if (name.startsWith(".migrate!")) return MIGRATION_ARTIFACT.exec(name)?.[1];
  return /^(.+?)\.(?:\d{4}\.jsonl|jsonl|(?:ckpt|index)\.json(?:\.\d+\.[0-9a-f]+\.tmp)?)$/.exec(name)?.[1];
}

// A confirmed removal includes legacy flat and unclassified copies. A
// device-specific directory never belongs to a different device.
function inScope(root, dir, deviceId) {
  if (!deviceId || !dir || dir === root) return true;
  const segment = path.relative(root, dir).split(path.sep)[0];
  return segment === deviceSegment(deviceId) || segment === UNCLASSIFIED_SEG;
}

function discover(store, ids, deviceId, recovering) {
  const files = new Map();
  function collect(dir, entries) {
    if (entries.length) recovering?.add(dir);
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const id = fileOwner(entry.name);
      if (!id || !ids.has(id)) continue;
      if (!files.has(id)) files.set(id, []);
      files.get(id).push(path.join(dir, entry.name));
    }
  }
  const root = store.dir;
  const devices = list(root);
  collect(root, devices);
  for (const device of devices) {
    if (!device.isDirectory()) continue;
    const parent = path.join(root, device.name);
    if (!inScope(root, parent, deviceId) || path.resolve(parent) === store._accountsDir) continue;
    for (const workspace of list(parent)) {
      if (!workspace.isDirectory()) continue;
      const dir = path.join(parent, workspace.name);
      if (path.resolve(dir) !== store._accountsDir) collect(dir, list(dir));
    }
  }
  return files;
}

function release(store, id, deviceId) {
  const room = store.rooms.get(id);
  if (!inScope(store.dir, room?.dir || store._roomDirs.get(id), deviceId)) return;
  store.migrations?.cancel(id);
  store.sources?.cancel(id);
  if (room) {
    store._clearRetry(room);
    store.rooms.delete(id);
  }
  store._dropPrewarmed(id);
  store._cancelIndexJob(id);
  store._roomDirs.delete(id);
  store._capProbeCache.delete(id);
  store._encProbeCache.delete(id);
}

function dropMany(store, roomIds, { deviceId, recovering } = {}) {
  const ids = new Set([...roomIds].filter(safeRoomId));
  if (!ids.size || store._closed) return new Set();
  let files;
  // After a crash an earlier unlink can be visible without its directory
  // having reached stable storage. Recheck these directories on recovery.
  const recheck = recovering ? new Set() : undefined;
  try { files = discover(store, ids, deviceId, recheck); }
  catch { return new Set(); }
  return removeKnown(store, ids, files, deviceId, recheck, true);
}

function removeKnown(store, ids, files, deviceId, recheck, verify) {
  const done = new Set(ids);
  const dirty = new Map();
  for (const dir of recheck || []) dirty.set(dir, ids);
  for (const [dir, affected] of store._pendingDropDirs) {
    if (inScope(store.dir, dir, deviceId) && [...affected].some(id => ids.has(id))) dirty.set(dir, new Set(affected));
  }
  for (const id of ids) {
    release(store, id, deviceId);
    for (const file of files.get(id) || []) {
      try { fs.unlinkSync(file); }
      catch (error) {
        if (error.code !== "ENOENT") done.delete(id);
        continue;
      }
      const dir = path.dirname(file);
      if (!dirty.has(dir)) dirty.set(dir, new Set());
      dirty.get(dir).add(id);
    }
  }
  for (const [dir, affected] of dirty) {
    try {
      store._fsyncDir(dir, { strict: true });
      store._pendingDropDirs.delete(dir);
    } catch (error) {
      if (error.code === "ENOENT") { store._pendingDropDirs.delete(dir); continue; }
      store._pendingDropDirs.set(dir, affected);
      for (const id of affected) done.delete(id);
    }
  }
  if (verify && done.size) {
    try { for (const id of discover(store, done, deviceId).keys()) done.delete(id); }
    catch { return new Set(); }
  }
  return done;
}

// Unlike an explicit deletion, retention may only remove files observed
// to be old. Never discover a replacement and delete it after a yield.
function expireObserved(store, observations) {
  const files = new Map();
  for (const [id, entries] of observations) {
    if (!safeRoomId(id)) continue;
    const unchanged = entries.every(({ file, stat }) => {
      if (fileOwner(path.basename(file)) !== id) return false;
      try {
        const current = fs.lstatSync(file);
        return current.isFile() && current.dev === stat.dev && current.ino === stat.ino &&
          current.size === stat.size && current.mtimeMs === stat.mtimeMs && current.ctimeMs === stat.ctimeMs;
      } catch { return false; }
    });
    if (unchanged) files.set(id, entries.map(entry => entry.file));
  }
  return removeKnown(store, new Set(files.keys()), files, undefined, undefined, false);
}

module.exports = { discover, dropMany, fileOwner, expireObserved };
