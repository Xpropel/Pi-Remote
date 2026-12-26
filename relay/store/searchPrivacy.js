"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { stamp, sameVersion } = require("./pressure");
const { encMetaOf, safeRoomId, ROOM_FILE_MAX_BYTES } = require("./codec");
const { limits } = require("../protocol.json");
const { projectKey } = require("../sessionAccess");

// A plaintext search, preview or export cannot rely on the host preference
// alone. Previous generations can be encrypted, even with a plain first
// record. Inspect each relevant directory once for a whole catalog page.
// Normal room opens retain their independent recovery and checkpoint path.
const chunkSize = 128 * 1024;
const maxEntries = 512;
const cache = new WeakMap();
const listingBudget = 4 * 1024 * 1024;
const directoryLimit = 128;
const statOptions = { bigint: true };
const syncOptions = { bigint: true, throwIfNoEntry: false };
const marker = Buffer.from('"enc"');
const overlap = marker.length + 64;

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

function knownProtected(store, rooms, id) {
  const room = rooms.peek(id);
  if (room?.sealing || room?.contentKeyHost) return true;
  const loaded = store.rooms.get(id);
  return !!(loaded && (loaded._indexing || loaded._indexFailed || loaded.indexPartial ||
    loaded._writeConflict || encMetaOf(loaded.metaExtra)));
}

function currentFile(file) {
  try { return stamp(fs.lstatSync(file, { throwIfNoEntry: false })); } catch { return null; }
}

function sameDirectory(a, b) {
  return a && b && a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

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

async function bounded(items, signal, run) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(items.length, 4) }, async () => {
    while (next < items.length) {
      signal.throwIfAborted();
      await run(items[next++]);
    }
  }));
}

// No body is parsed, copied to strings or stored in the probe cache.
// Carry only a short suffix for fields that straddle a read boundary.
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
    if (versions.size > maxEntries) versions.delete(versions.keys().next().value);
    return plain ? before : null;
  } catch {
    signal.throwIfAborted();
    return null;
  } finally {
    if (handle) await handle.close();
  }
}

function locate(groups, dir, id, proof) {
  let rows = groups.get(dir);
  if (!rows) groups.set(dir, rows = new Map());
  rows.set(id, proof);
}

function filenameId(name) {
  if (name.endsWith(".jsonl")) return name.slice(0, -6).replace(/\.\d{4}$/, "");
  if (name.endsWith(".index.json")) return name.slice(0, -11);
  if (name.endsWith(".ckpt.json")) return name.slice(0, -10);
  return null;
}

// Repeated single-file previews used to enumerate all siblings three
// times per read. Only retain names, never authority or message bytes.
// Each hit requires the same directory identity and nanosecond stamps.
// Every selected file is still checked separately, including on cache hits.
function forgetListing(index, dir) {
  const entry = index.dirs.get(dir);
  if (!entry) return;
  index.dirs.delete(dir);
  index.weight -= entry.weight;
}

function rememberListing(index, dir, entry) {
  forgetListing(index, dir);
  index.dirs.set(dir, entry);
  index.weight += entry.weight;
  while (index.dirs.size > directoryLimit || index.weight > listingBudget) {
    forgetListing(index, index.dirs.keys().next().value);
  }
}

function offer(dir, proof, name, files) {
  if (!name) proof.protected = true;
  else files.push({ file: path.join(dir, name), proof });
}

async function listDirectory(dir, rows, files, index, signal) {
  let before, names;
  try {
    before = await fs.promises.lstat(dir, statOptions);
    if (!before.isDirectory()) throw new Error("Not a transcript directory");
    const saved = index.dirs.get(dir);
    if (saved && sameDirectory(saved.before, before)) {
      rememberListing(index, dir, saved);
      for (const [id, proof] of rows) {
        proof.directories.push([dir, before]);
        const matches = saved.names.get(id);
        if (Array.isArray(matches)) for (const name of matches) offer(dir, proof, name, files);
        else if (matches !== undefined) offer(dir, proof, matches, files);
      }
      return;
    }
    forgetListing(index, dir);
    names = await fs.promises.readdir(dir);
    if (!sameDirectory(before, await fs.promises.lstat(dir, statOptions))) throw new Error("Changing transcript directory");
  } catch (error) {
    forgetListing(index, dir);
    if (!before && error.code === "ENOENT") names = [];
    else {
      for (const proof of rows.values()) proof.protected = true;
      return;
    }
  }
  signal.throwIfAborted();
  for (const proof of rows.values()) proof.directories.push([dir, before]);
  if (!before) return;
  let entry = { before, names: new Map(), weight: 256 + 2 * dir.length };
  function add(id, name) {
    const proof = rows.get(id);
    if (proof) offer(dir, proof, name, files);
    if (!entry) return;
    entry.weight += 128 + 2 * (id.length + name.length);
    if (entry.weight > listingBudget) { entry = null; return; }
    const prior = entry.names.get(id);
    if (prior === undefined) entry.names.set(id, name);
    else if (Array.isArray(prior)) prior.push(name);
    else entry.names.set(id, [prior, name]);
  }
  for (let i = 0; i < names.length; i++) {
    if (i && !(i % 2048)) {
      await yieldTurn();
      signal.throwIfAborted();
    }
    const name = names[i];
    const id = filenameId(name);
    if (!id) {
      if (name.startsWith(".migrate!")) add(name.split("!")[1], "");
      continue;
    }
    add(id, name);
    // An ID ending in ".0001" can be both a segment of the shorter ID
    // and the exact file of the longer one.
    if (name.endsWith(".jsonl")) {
      const literal = name.slice(0, -6);
      if (literal !== id) add(literal, name);
    }
  }
  if (entry) rememberListing(index, dir, entry);
}

async function inspectPage({ store, rooms, accountId }, device, rows, signal) {
  const checks = new Map();
  if (!store.persist || !rows.length) return checks;
  let index = cache.get(store);
  if (!index) cache.set(store, index = { dirs: new Map(), weight: 0, versions: new Map() });
  const { versions } = index;
  const groups = new Map();
  const { id: deviceId, platform } = device;
  for (const row of rows) {
    const id = row.id;
    const proof = { directories: [], files: [], pending: [], bytes: 0, protected: false };
    checks.set(id, proof);
    const project = projectKey(row.cwd, platform);
    if (!safeRoomId(id) || !project || knownProtected(store, rooms, id)) {
      proof.protected = true;
      continue;
    }
    const target = { deviceId, accountId, platform, cwd: row.cwd, project };
    // Include flat, unclassified, grouped and exact native locations.
    // A currently pinned file can still be finishing its first flush.
    for (const dir of [store._ownedDir(target), store._groupedDir(target),
      store._groupedDir(null), store.dir, store._roomDirs.get(id)]) {
      if (dir) locate(groups, dir, id, proof);
    }
  }
  const files = [];
  await bounded([...groups], signal, ([dir, group]) => listDirectory(dir, group, files, index, signal));
  function observe({ file, proof }, version) {
    if (!version) { proof.protected = true; return; }
    const cached = versions.get(file);
    if (cached && sameVersion(cached.version, version)) {
      if (!cached.plain) proof.protected = true;
      else proof.files.push([file, version]);
      return;
    }
    proof.pending.push([file, version]);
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
    for (const [file, version] of proof.pending) work.push({ proof, file, version });
    proof.pending = null;
  }
  await bounded(work, signal, async ({ file, version, proof }) => {
    if (proof.protected) return;
    if (!await inspect(file, version, versions, signal)) proof.protected = true;
    else proof.files.push([file, version]);
  });
  return checks;
}

function mayRead(scope, checks, id, directories) {
  if (knownProtected(scope.store, scope.rooms, id)) return false;
  const proof = checks.get(id);
  return !scope.store.persist || !!proof && !proof.protected && !proof.pending && stable(proof, directories);
}

module.exports = { inspectPage, mayRead, knownProtected };
