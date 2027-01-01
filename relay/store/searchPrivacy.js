"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { forArchive, selected, sameDirectory } = require("./roomDirectory");
const { stamp, sameVersion } = require("./pressure");
const { encMetaOf, safeRoomId, ROOM_FILE_MAX_BYTES } = require("./codec");
const { limits } = require("../protocol.json");
const { projectKey, validate } = require("../sessionAccess");
const { sourceFor } = require("../sessionSources");

/**
 * @import { FileStamp } from "./pressure"
 * @import { Services } from "../api/queries"
 * @import { BigIntStats } from "node:fs"
 * @typedef {Pick<Services, "store" | "rooms"> & {accountId: string}} Scope
 * @typedef {Pick<import("../api/host").Computer, "id" | "platform" | "sessionPolicy">} Device
 * @typedef {{id: string, cwd: string}} Location
 * @typedef {[file: string, stamp: FileStamp]} Observed
 * @typedef {{directories: [string, BigIntStats | undefined][], files: Observed[], bytes: number,
 *   protected: boolean, ready?: boolean, deferred?: boolean, pending?: Observed[]}} Proof
 * @typedef {Map<string, Proof>} Checks
 * @typedef {Map<string, {version: FileStamp, plain: boolean}>} Versions
 * @typedef {{file: string, proof: Proof}} Candidate
 */

// A plaintext search, preview or export cannot rely on the host preference
// alone. Previous generations can be encrypted, even with a plain first
// record. Inspect each relevant directory once for a whole catalog page.
// Normal room opens retain their independent recovery and checkpoint path.
const chunkSize = 128 * 1024;
const maxEntries = 512;
/** @type {WeakMap<Scope["store"], Versions>} */
const cache = new WeakMap();
/** @type {{bigint: true, throwIfNoEntry: false}} */
const syncOptions = { bigint: true, throwIfNoEntry: false };
const marker = Buffer.from('"enc"');
const overlap = marker.length + 64;

/** @param {Buffer} bytes */
function encryptedRecord(bytes) {
  let start = bytes.indexOf(marker);
  while (start >= 0) {
    // Store-generated records are compact. Accommodate hand-formatted
    // metadata too. A string value equal to "enc" is not a field.
    let i = start + marker.length;
    while (i < bytes.length && bytes[i] <= 32) i++;
    if (bytes[i] === 58) {
      i++;
      while (i < bytes.length && bytes[i] <= 32) i++;
      if (bytes[i] !== 48) return true;
    }
    if (i - start >= overlap) return true;
    start = bytes.indexOf(marker, start + marker.length);
  }
  return false;
}

/** @param {Scope["store"]} store @param {Scope["rooms"]} rooms @param {string} id */
function knownProtected(store, rooms, id) {
  const room = rooms.peek(id);
  if (room?.sealing || room?.contentKeyHost) return true;
  const loaded = store.rooms.get(id);
  return !!(loaded && (loaded._indexing || loaded._indexFailed || loaded.indexPartial ||
    loaded._writeConflict || encMetaOf(loaded.metaExtra)));
}

/** @param {string} file */
function currentFile(file) {
  try { return stamp(fs.lstatSync(file, { throwIfNoEntry: false })); } catch { return null; }
}

/** @param {Proof} proof @param {Map<string, boolean>} checked */
function stable(proof, checked) {
  for (const [directory, before] of proof.directories) {
    if (!checked.has(directory)) {
      let ok = false;
      try {
        const now = fs.lstatSync(directory, syncOptions);
        ok = before ? sameDirectory(before, now) : !now;
      } catch {}
      checked.set(directory, ok);
    }
    if (!checked.get(directory)) return false;
  }
  return proof.files.every(([file, version]) => sameVersion(version, currentFile(file)));
}

/** @template T @param {T[]} items @param {AbortSignal} signal @param {(item: T) => Promise<void>} run */
async function bounded(items, signal, run) {
  let next = 0;
  // Do not release a concurrency slot while sibling reads or handles
  // are still unwinding a cancelled batch.
  const workers = await Promise.allSettled(Array.from({ length: Math.min(items.length, 4) }, async () => {
    while (next < items.length) {
      signal.throwIfAborted();
      await run(items[next++]);
    }
  }));
  const error = workers.find(result => result.status === "rejected");
  if (error) throw error.reason;
}

// No body is parsed, copied to strings or stored in the probe cache.
// Carry only a short suffix for fields that straddle a read boundary.
/** @param {string} file @param {FileStamp} before @param {Versions} versions @param {AbortSignal} signal */
async function inspect(file, before, versions, signal) {
  let handle;
  try {
    handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!sameVersion(before, stamp(await handle.stat()))) return null;
    const buf = Buffer.allocUnsafe(Math.min(chunkSize, before.size) + overlap);
    let position = 0, carry = 0, plain = true;
    while (position < before.size) {
      signal.throwIfAborted();
      const size = Math.min(chunkSize, before.size - position);
      const { bytesRead } = await handle.read(buf, carry, size, position);
      if (!bytesRead) return null;
      const len = carry + bytesRead;
      if (encryptedRecord(buf.subarray(0, len))) { plain = false; break; }
      carry = Math.min(len, overlap);
      buf.copy(buf, 0, len - carry, len);
      position += bytesRead;
    }
    if (!sameVersion(before, stamp(await handle.stat()))) return null;
    versions.delete(file);
    versions.set(file, { version: before, plain });
    if (versions.size > maxEntries) {
      const oldest = versions.keys().next();
      if (!oldest.done) versions.delete(oldest.value);
    }
    return plain ? before : null;
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

/** @param {Map<string, Checks>} groups @param {string} dir @param {string} id @param {Proof} proof */
function locate(groups, dir, id, proof) {
  let rows = groups.get(dir);
  if (!rows) groups.set(dir, rows = new Map());
  rows.set(id, proof);
}

/**
 * @param {Scope["store"]} store @param {string} dir @param {Checks} rows
 * @param {Candidate[]} files @param {AbortSignal} signal
 */
async function listDirectory(store, dir, rows, files, signal) {
  let listing;
  try { listing = await forArchive(store, dir, signal); }
  catch {
    for (const proof of rows.values()) proof.protected = true;
    return;
  }
  signal.throwIfAborted();
  for (const [id, proof] of rows) {
    proof.directories.push([dir, listing.version]);
    const names = selected(listing.names, id);
    if (!names) proof.protected = true;
    else for (const name of names) files.push({ file: path.join(dir, name), proof });
  }
}

/**
 * @param {Scope} scope @param {Device} device @param {Location[]} rows @param {AbortSignal} signal
 * @returns {Promise<Checks>}
 */
async function inspectPage({ store, rooms, accountId }, device, rows, signal) {
  /** @type {Checks} */
  const checks = new Map();
  if (!store.persist || !rows.length) return checks;
  const saved = cache.get(store);
  /** @type {Versions} */
  const versions = saved ?? new Map();
  if (!saved) cache.set(store, versions);
  /** @type {Map<string, Checks>} */
  const groups = new Map();
  const { id: deviceId, platform } = device;
  // This page has one computer and one source policy. Only reuse paths
  // for the exact cwd spelling: older grouped layouts use the literal cwd.
  /** @type {Map<string, string[] | null>} */
  const locations = new Map();
  const unclassified = store._groupedDir(null);
  /** @param {string} cwd */
  function directories(cwd) {
    const project = projectKey(cwd, platform);
    if (!project) return null;
    const source = device.sessionPolicy && sourceFor(validate(device.sessionPolicy), project);
    if (source === null) return null;
    const target = { deviceId, accountId, platform, cwd, project, source };
    return [store._ownedDir(target), store._groupedDir(target), unclassified, store.dir];
  }
  for (const { id, cwd } of rows) {
    /** @type {Proof} */
    const proof = { directories: [], files: [], bytes: 0, protected: false };
    checks.set(id, proof);
    if (!safeRoomId(id) || knownProtected(store, rooms, id)) {
      proof.protected = true;
      continue;
    }
    let dirs = locations.get(cwd);
    if (dirs === undefined) locations.set(cwd, dirs = directories(cwd));
    if (!dirs) { proof.protected = true; continue; }
    for (const dir of dirs) if (dir) locate(groups, dir, id, proof);
    // An individual pinned file can still be finishing its first flush.
    const pinned = store._roomDirs.get(id);
    if (pinned) locate(groups, pinned, id, proof);
  }
  /** @type {Candidate[]} */
  const files = [];
  await bounded([...groups], signal, ([dir, group]) => listDirectory(store, dir, group, files, signal));
  /** @param {Candidate} source @param {FileStamp | undefined | null} version */
  function observe({ file, proof }, version) {
    if (!version) { proof.protected = true; return; }
    const cached = versions.get(file);
    if (cached && sameVersion(cached.version, version)) {
      if (!cached.plain) proof.protected = true;
      else proof.files.push([file, version]);
      return;
    }
    (proof.pending ??= []).push([file, version]);
    proof.bytes += version.size;
  }
  const cold = [];
  // A warm page need not allocate an async request for every cache
  // hit. Keep this opportunistic pass small even on network filesystems.
  // Slow lookups and unclassified files always use the bounded pool.
  const until = performance.now() + 1;
  for (const source of files) {
    if (source.proof.protected) continue;
    if (versions.has(source.file) && performance.now() < until) observe(source, currentFile(source.file));
    else cold.push(source);
  }
  if (cold.length) await bounded(cold, signal, async source => {
    if (source.proof.protected) return;
    let version;
    try { version = stamp(await fs.promises.lstat(source.file)); } catch {}
    observe(source, version);
  });

  // Cold checks consume the same byte budget as the computer. Leave an
  // entire file for the next cursor rather than treating an unexamined
  // tail as readable. As with host search the first file may be larger.
  let available = limits.bodySearchBytesMax;
  const work = [];
  for (const proof of checks.values()) {
    if (proof.protected) continue;
    if (proof.bytes > Math.max(store.maxRoomFileBytes || 0, ROOM_FILE_MAX_BYTES)) {
      proof.protected = true;
      continue;
    }
    if (proof.bytes > available && available < limits.bodySearchBytesMax) {
      proof.deferred = true;
      break;
    }
    available -= proof.bytes;
    if (proof.pending) {
      for (const [file, version] of proof.pending) work.push({ proof, file, version });
      proof.pending = undefined;
    }
    proof.ready = true;
  }
  await bounded(work, signal, async ({ file, version, proof }) => {
    if (proof.protected) return;
    if (!await inspect(file, version, versions, signal)) proof.protected = true;
    else proof.files.push([file, version]);
  });
  return checks;
}

/** @param {Pick<Scope, "store" | "rooms">} scope @param {Checks} checks @param {string} id @param {Map<string, boolean>} directories */
function mayRead(scope, checks, id, directories) {
  if (knownProtected(scope.store, scope.rooms, id)) return false;
  const proof = checks.get(id);
  return !scope.store.persist || !!proof?.ready && !proof.protected && stable(proof, directories);
}

module.exports = { inspectPage, mayRead, knownProtected };
