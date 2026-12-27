"use strict";

const fs = require("node:fs");
const { limits } = require("../protocol.json");

// One filename index for cold room probes, first opens and archive reads.
// It contains no file contents, permissions or decisions about encryption.
// A writer publishing, recovering, migrating or deleting files enumerates
// the directory independently. Each reader still stats its selected files.
const stores = new WeakMap();
// One content page can touch an owned, a grouped and a pinned path
// per room plus the shared unclassified and flat folders. Cycling through
// that page should not eject its own first entries. The byte cap remains
// authoritative when even one workspace has a large filename index.
const maxDirs = limits.bodySearchFilesMax * 3 + 2;
const maxWeight = 4 * 1024 * 1024;
const statOptions = { bigint: true };
const syncOptions = { ...statOptions, throwIfNoEntry: false };

function sameDirectory(a, b) {
  return !!a && !!b && a.isDirectory() && b.isDirectory() && sameVersion(a, b);
}

function sameVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function cacheFor(store) {
  let index = stores.get(store);
  if (!index) stores.set(store, index = { dirs: new Map(), pending: new Map(), weight: 0 });
  return index;
}

function discard(index, dir) {
  const found = index.dirs.get(dir);
  if (!found) return;
  index.dirs.delete(dir);
  index.weight -= found.weight;
}

function cached(index, dir, version) {
  const saved = index.dirs.get(dir);
  if (!saved) return;
  if (!version.isDirectory() || !sameVersion(saved.version, version)) {
    discard(index, dir);
    return;
  }
  index.dirs.delete(dir);
  index.dirs.set(dir, saved);
  return saved.names;
}

// A large collection of UUID filenames costs more in string and array
// overhead than in characters. Keep sorted text plus one offset per name.
// No separators are needed, even for paths containing unusual characters.
class PackedNames {
  constructor(names) {
    this.length = names.length;
    const offsets = new Uint32Array(names.length + 1);
    for (let i = 0; i < names.length; i++) offsets[i + 1] = offsets[i] + names[i].length;
    this.offsets = offsets;
    this.text = names.join("");
    this.weight = offsets.byteLength + this.text.length * (/[^\u0000-\u00ff]/.test(this.text) ? 2 : 1);
  }

  at(i) {
    return i < this.length ? this.text.slice(this.offsets[i], this.offsets[i + 1]) : undefined;
  }
}

// readdir commonly returns lexically sorted names. Reuse the array as a
// binary search index instead of creating one entry and a sliced id per
// sibling. Filesystem ordering can differ from JS (notably on Windows).
function remember(store, dir, version, names) {
  const base = 512 + dir.length * 2;
  let characters = 0, sorted = true;
  for (let i = 0; i < names.length; i++) {
    if (i && names[i - 1] > names[i]) sorted = false;
    characters += names[i].length;
  }
  if (!sorted) names.sort();
  const index = cacheFor(store);
  discard(index, dir);
  if (store._closing || !version.isDirectory() || !version.ino || !version.mtimeNs || !version.ctimeNs) return names;
  let retained = names;
  let weight = base + 32 * names.length + 2 * characters;
  if (weight > 256 * 1024 && base + characters + 4 * (names.length + 1) <= maxWeight) {
    retained = new PackedNames(names);
    weight = base + retained.weight;
  }
  if (weight > maxWeight) return names;
  // Retain only the fields used for revalidation, not the full BigIntStats.
  const { dev, ino, mtimeNs, ctimeNs } = version;
  index.dirs.set(dir, { names: retained, version: { dev, ino, mtimeNs, ctimeNs }, weight });
  index.weight += weight;
  while (index.dirs.size > maxDirs || index.weight > maxWeight) discard(index, index.dirs.keys().next().value);
  return names;
}

function lowerBound(names, target) {
  let lo = 0, hi = names.length;
  while (lo < hi) {
    const mid = lo + ((hi - lo) >> 1);
    if (names.at(mid) < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// A file like a.0001.jsonl is both the active file for "a.0001" and a
// segment of "a". Resolve each id independently, preserving exact case.
// null requires ordinary migration recovery or denies plaintext access.
function selected(names, id) {
  if (!names.length) return [];
  // All staging tags start with a dot, immediately before "/" in ASCII.
  if (names.at(0) < "/") {
    for (const tag of [".migrate!", ".append!", ".incoming!"]) {
      const key = tag + id;
      const prefix = key + "!";
      if (names.at(lowerBound(names, prefix))?.startsWith(prefix) ||
          names.at(lowerBound(names, key)) === key) return null;
    }
  }
  const files = [];
  for (const suffix of [".jsonl", ".index.json", ".ckpt.json"]) {
    const name = id + suffix;
    if (names.at(lowerBound(names, name)) === name) files.push(name);
  }
  const prefix = id + ".";
  const end = prefix + ":";
  for (let i = lowerBound(names, prefix + "0000.jsonl"); i < names.length; i++) {
    const name = names.at(i);
    if (name >= end) break;
    if (name.length !== prefix.length + 10 || !/\.\d{4}\.jsonl$/.test(name)) continue;
    // Avoid retaining the whole packed directory on a room's segment.
    files.push(prefix + name.slice(-10, -6) + ".jsonl");
  }
  return files;
}

// A missing directory is common before the first write. An unverifiable
// listing must take the original uncached layout and recovery path.
function forRoom(store, dir, id) {
  try {
    const before = fs.lstatSync(dir, syncOptions);
    if (!before) return [];
    if (!before.isDirectory()) return null;
    let names = cached(cacheFor(store), dir, before);
    if (!names) {
      names = fs.readdirSync(dir);
      if (!sameDirectory(before, fs.lstatSync(dir, syncOptions))) return null;
      remember(store, dir, before, names);
    }
    return selected(names, id);
  } catch { return null; }
}

function wanted(job) {
  if (job.startup) return true;
  for (const signal of job.readers) if (!signal.aborted) return true;
  return false;
}

async function scan(store, dir, job) {
  const { version } = job;
  const names = await fs.promises.readdir(dir);
  if (!sameDirectory(version, await fs.promises.lstat(dir, statOptions))) {
    throw new Error("Changing transcript directory");
  }
  // A fully abandoned read cannot populate a cache or block the
  // next reader. Its original callers still settle the actual I/O.
  if (!wanted(job)) return [];
  if (store.prewarm || job.readers.size) return remember(store, dir, version, names);
  return names;
}

// Startup cleanup and archive privacy checks both need a fresh filename
// array. Share only concurrent reads of the same directory version. A
// startup walk never inherits the cancellation of a viewer request.
async function readNames(store, dir, version, signal) {
  const index = cacheFor(store);
  const pending = index.pending.get(dir);
  if (pending && sameDirectory(pending.version, version) && wanted(pending)) {
    if (signal) pending.readers.add(signal);
    else pending.startup = true;
    return pending.promise;
  }
  const job = { version, readers: new Set(signal ? [signal] : []), startup: !signal };
  job.promise = scan(store, dir, job);
  index.pending.set(dir, job);
  try { return await job.promise; }
  finally { if (index.pending.get(dir) === job) index.pending.delete(dir); }
}

async function forArchive(store, dir, signal) {
  let version;
  try { version = await fs.promises.lstat(dir, statOptions); }
  catch (error) {
    if (error.code === "ENOENT") return { names: [] };
    throw error;
  }
  if (!version.isDirectory()) throw new Error("Not a transcript directory");
  signal.throwIfAborted();
  const index = cacheFor(store);
  const names = cached(index, dir, version);
  if (names) return { version, names };
  return { version, names: await readNames(store, dir, version, signal) };
}

function release(store) {
  stores.delete(store);
}

module.exports = { sameDirectory, forRoom, forArchive, readNames, selected, remember, release };
