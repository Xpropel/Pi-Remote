"use strict";

// Discover candidates and orphaned writer temporaries in one walk. Keep
// startup I/O out of the constructor and let viewers use the store while
// the walk is running. No transcript contents are read here.
const fs = require("node:fs");
const path = require("node:path");
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { MIGRATION_PAGE_FILE, CKPT_TMP_RE, CKPT_TMP_MAX_AGE_MS, safeRoomId } = require("./codec");
const { reserved } = require("./migration");
const { numberedActiveId } = require("./fileNames");
const { sameDirectory, remember, readNames } = require("./roomDirectory");

/**
 * @import { BigIntStats } from "node:fs"
 * @import { StoreState } from "../store"
 * @typedef {{dir: string, level: number}} Directory
 * @typedef {{id: string, dir: string | null, size: number, mtimeMs: number}} Candidate
 */

/** @type {{bigint: true}} */
const statOptions = { bigint: true };

/** @param {string} dir @param {string} name @param {number} cutoff @param {BigIntStats} parent */
function cleanup(dir, name, cutoff, parent) {
  if (!name.endsWith(".tmp")) return false;
  const page = MIGRATION_PAGE_FILE.test(name);
  if (!page && !CKPT_TMP_RE.test(name)) return false;
  const file = path.join(dir, name);
  if (page && reserved(file)) return false;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mtimeMs > cutoff) return false;
    // An asynchronous walk can outlive the directory it listed.
    const now = fs.lstatSync(dir, statOptions);
    if (!now.isDirectory() || now.dev !== parent.dev || now.ino !== parent.ino) return false;
    fs.unlinkSync(file);
    return true;
  } catch { return false; }
}

/** @param {StoreState} store @param {string} dir @param {number} level @param {Directory[]} dirs */
async function list(store, dir, level, dirs) {
  const before = await fs.promises.lstat(dir, statOptions);
  if (!before.isDirectory() || store._closing) return;
  let names;
  if (level === 2) {
    // Most installations have many small transcripts in a single
    // workspace. Only the two parent levels need Dirent objects.
    names = await readNames(store, dir, before);
    return store._closing ? undefined : { names, before };
  } else {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    names = [];
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const sub = path.join(dir, entry.name);
        if (path.resolve(sub) !== store._accountsDir) dirs.push({ dir: sub, level: level + 1 });
      }
      names.push(entry.name);
    }
  }
  if (store._closing || !sameDirectory(before, await fs.promises.lstat(dir, statOptions))) return;
  // Only remember complete, verified listings. If cleanup removes a
  // temporary file the directory version will invalidate this entry.
  if (store.prewarm && level !== 1) remember(store, dir, before, names);
  return { names, before };
}

/** @this {StoreState} @returns {Promise<Candidate[]>} */
async function prewarmCandidates() {
  const dirs = [{ dir: this.dir, level: 0 }];
  /** @type {Map<string, Candidate>} */
  const rows = new Map();
  /** @type {Set<string>} */
  const small = new Set();
  const cutoff = Date.now() - CKPT_TMP_MAX_AGE_MS;
  let work = 0, removed = 0;
  for (let cursor = 0; cursor < dirs.length; cursor++) {
    if (this._closing) return [];
    const { dir, level } = dirs[cursor];
    let listing;
    try { listing = await list(this, dir, level, dirs); }
    catch { continue; }
    if (!listing || this._closing) continue;
    const { names, before } = listing;
    for (const name of names) {
      if (++work >= 128) {
        work = 0;
        await yieldTurn();
        if (this._closing) return [];
      }
      if (name.endsWith(".tmp") && cleanup(dir, name, cutoff, before)) removed++;
      if (!this.prewarm || level === 1 || !name.endsWith(".jsonl")) continue;
      const numbered = numberedActiveId(name);
      const base = numbered ?? name.slice(0, -6);
      const id = numbered ?? base.replace(/\.\d{4}$/, "");
      if (!safeRoomId(id)) continue;
      let stat;
      try { stat = fs.lstatSync(path.join(dir, name)); } catch { continue; }
      if (!stat.isFile() || stat.nlink !== 1) continue;
      let row = rows.get(id);
      if (!row) {
        // Sorted names put sealed parts before their active file. A
        // small standalone transcript needs no candidate object. Keep
        // only its id if it can still cause a cross-directory collision.
        if (base === id && stat.size < this.prewarmMinBytes) {
          if (cursor + 1 < dirs.length) small.add(id);
          continue;
        }
        row = { id, dir: small.has(id) ? null : dir, size: 0, mtimeMs: 0 };
        rows.set(id, row);
      }
      // Resolve ambiguous paths with the normal locator before opening.
      if (row.dir !== dir) row.dir = null;
      row.size += stat.size;
      row.mtimeMs = Math.max(row.mtimeMs, stat.mtimeMs);
    }
  }
  if (removed) console.warn("[store] removed " + removed + " orphaned temp file(s) from an abnormal exit");
  return [...rows.values()].filter(row => row.size >= this.prewarmMinBytes)
    .sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id));
}

module.exports = { prewarmCandidates };
