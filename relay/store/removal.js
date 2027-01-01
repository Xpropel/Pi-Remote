"use strict";

// Cleanup must enumerate every generation of the requested room. Normal
// cold reads stop at the first match and tolerate transient read errors,
// which would make a deletion report success with files still on disk.
const fs = require("node:fs");
const path = require("node:path");
const { fileErrorCode } = require("../util");
const { numberedActiveId, segmentAlias } = require("./fileNames");
const { ownsSegment } = require("./segmentOwnership");
const { deviceSegment, safeRoomId, UNCLASSIFIED_SEG, FIRST_BATCH_FILE, MIGRATION_ARTIFACT, MIGRATION_PAGE_FILE } = require("./codec");

/**
 * @import {Store} from "../store"
 * @import {Dirent, Stats} from "node:fs"
 * @typedef {Map<string, string[] | null>} RoomFiles
 * @import {SegmentSizes} from "./segmentOwnership"
 * @typedef {{deviceId?: string, recovering?: boolean}} Scope
 * @typedef {{file: string, stat: Stats}} Observation
 */

// Every path comes from the store root or a directory we just listed.
// A disappearing path makes this pass inconclusive. A stable retry can
// confirm the new layout without treating an I/O failure as an empty list.
/** @param {string} dir */
function list(dir) {
  return fs.readdirSync(dir, { withFileTypes: true });
}

/** @param {string} name */
function fileOwner(name) {
  if (name.startsWith(".incoming!")) return MIGRATION_PAGE_FILE.exec(name)?.[1];
  if (name.startsWith(".append!")) return FIRST_BATCH_FILE.exec(name)?.[1];
  if (name.startsWith(".migrate!")) return MIGRATION_ARTIFACT.exec(name)?.[1];
  return numberedActiveId(name) ?? /^(.+?)\.(?:\d{4}\.jsonl|jsonl|(?:ckpt|index)\.json(?:\.\d+\.[0-9a-f]+\.tmp)?)$/.exec(name)?.[1];
}

// A confirmed removal includes legacy flat and unclassified copies. A
// device-specific directory never belongs to a different device.
/** @param {string} root @param {string | undefined} dir @param {string} [deviceId] */
function inScope(root, dir, deviceId) {
  if (!deviceId || !dir || dir === root) return true;
  const segment = path.relative(root, dir).split(path.sep)[0];
  return segment === deviceSegment(deviceId) || segment === UNCLASSIFIED_SEG;
}

/**
 * @param {Store} store @param {ReadonlySet<string>} ids @param {string} [deviceId]
 * @param {Set<string>} [recovering] @returns {RoomFiles}
 */
function discover(store, ids, deviceId, recovering) {
  /** @type {RoomFiles} */
  const files = new Map();
  /** @param {string} dir @param {Dirent[]} entries */
  function collect(dir, entries) {
    // Removing the last file is exactly when an unsynced unlink leaves
    // an empty directory. It still needs the durability check on restart.
    recovering?.add(dir);
    /** @type {Map<string, SegmentSizes | null> | undefined} */
    let manifests;
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const id = fileOwner(entry.name);
      if (!id) continue;
      const alias = segmentAlias(entry.name, id);
      const requested = ids.has(id);
      if (!requested && (!alias || !ids.has(alias))) continue;
      if (alias && !ownsSegment(manifests ??= new Map(), dir, id, entry.name)) {
        if (requested) files.set(id, null);
        if (ids.has(alias)) files.set(alias, null);
        continue;
      }
      if (!requested) continue;
      const row = files.get(id);
      if (row === null) continue;
      const file = path.join(dir, entry.name);
      if (row) row.push(file);
      else files.set(id, [file]);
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

/** @param {Store} store @param {string} id @param {string} [deviceId] */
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
  store._encProbeCache.delete(id);
}

/** @param {Store} store @param {Iterable<string>} roomIds @param {Scope} [options] @returns {Set<string>} */
function dropMany(store, roomIds, { deviceId, recovering } = {}) {
  const ids = new Set([...roomIds].filter(safeRoomId));
  if (!ids.size || store._closed) return new Set();
  let files;
  // After a crash an earlier unlink can be visible without its directory
  // having reached stable storage. Recheck these directories on recovery.
  /** @type {Set<string> | undefined} */
  const recheck = recovering ? new Set() : undefined;
  try { files = discover(store, ids, deviceId, recheck); }
  catch { return new Set(); }
  for (const [id, paths] of files) if (paths === null) ids.delete(id);
  if (!ids.size) return new Set();
  return removeKnown(store, ids, files, deviceId, recheck, true);
}

/**
 * @param {Store} store @param {Set<string>} ids @param {RoomFiles} files
 * @param {string | undefined} deviceId @param {Set<string> | undefined} recheck
 * @param {boolean} verify @returns {Set<string>}
 */
function removeKnown(store, ids, files, deviceId, recheck, verify) {
  const done = new Set(ids);
  /** @type {Map<string, Set<string>>} */
  const dirty = new Map();
  for (const dir of recheck || []) dirty.set(dir, ids);
  for (const [dir, affected] of store._pendingDropDirs) {
    // Recovery already covers every requested id in this directory.
    // A previous partial retry must never narrow that set.
    if (dirty.has(dir) || !inScope(store.dir, dir, deviceId)) continue;
    if (!affected.isDisjointFrom(ids)) dirty.set(dir, affected);
  }
  /** @param {string} file @param {string} id */
  function remove(file, id) {
    try { fs.unlinkSync(file); }
    catch (error) {
      if (fileErrorCode(error) !== "ENOENT") done.delete(id);
      return;
    }
    const dir = path.dirname(file);
    const affected = dirty.get(dir);
    if (!affected) dirty.set(dir, new Set([id]));
    else if (!affected.has(id)) {
      // Never add a local change to a shared recovery set.
      if (store._pendingDropDirs.get(dir) === affected) dirty.set(dir, new Set(affected).add(id));
      else affected.add(id);
    }
  }
  for (const id of ids) {
    release(store, id, deviceId);
    // A failed unlink still needs its manifest after restart.
    const paths = files.get(id);
    if (!paths) continue;
    for (const file of paths) if (!file.endsWith(".index.json")) remove(file, id);
    if (done.has(id)) for (const file of paths) if (file.endsWith(".index.json")) remove(file, id);
  }
  // A volume-wide failure can leave hundreds of directories with the
  // same work. Merge each prior set once, even across repeated retries.
  /** @type {Map<Set<string>, Set<string>> | undefined} */
  let merged;
  for (const [dir, affected] of dirty) {
    try {
      store._fsyncDir(dir, { strict: true });
      store._pendingDropDirs.delete(dir);
    } catch (error) {
      if (fileErrorCode(error) === "ENOENT" && dir !== store.dir) {
        try {
          if (!fs.lstatSync(dir, { throwIfNoEntry: false })) {
            store._pendingDropDirs.delete(dir);
            continue;
          }
        } catch { /* Unverified disappearance must remain pending. */ }
      }
      let pending = affected;
      if (affected === ids) {
        done.clear();
        const prior = store._pendingDropDirs.get(dir);
        if (prior) {
          merged ??= new Map();
          pending = merged.get(prior) ?? (prior.isSubsetOf(ids) ? ids : prior.union(ids));
          merged.set(prior, pending);
        }
      } else if (done.size) {
        for (const id of affected) done.delete(id);
      }
      store._pendingDropDirs.set(dir, pending);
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
/** @param {Store} store @param {ReadonlyMap<string, Observation[]>} observations */
function expireObserved(store, observations) {
  /** @type {RoomFiles} */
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
