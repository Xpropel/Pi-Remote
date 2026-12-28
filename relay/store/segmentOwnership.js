"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { isRecord, readMetadata, sameRevision } = require("../metadata");
const { MANIFEST_VERSION } = require("./codec");
const { MAX_MANIFEST_READ } = require("./recovery");

/** @typedef {Map<string, number>} SegmentSizes */

// A legacy room named "a.0001" and a sealed part of "a" used the
// same filename. Only a matching segment index identifies the shorter
// owner. Read each relevant index once per directory. Keep the original
// and leave either removal pending when ownership cannot be confirmed.
/** @param {string} dir @param {string} id @returns {SegmentSizes | null} */
function segmentSizes(dir, id) {
  try {
    const file = path.join(dir, id + ".index.json");
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1 || before.size > MAX_MANIFEST_READ) return null;
    const doc = readMetadata(file, data => data.v === MANIFEST_VERSION && data.room === id, true);
    if (!doc || !Array.isArray(doc.segments) || !sameRevision(before, fs.lstatSync(file))) return null;
    /** @type {SegmentSizes} */
    const sizes = new Map();
    for (const row of doc.segments) {
      if (!isRecord(row) || typeof row.file !== "string" || typeof row.bytes !== "number" ||
          !Number.isSafeInteger(row.bytes) || row.bytes < 0 || sizes.has(row.file)) return null;
      sizes.set(row.file, row.bytes);
    }
    return sizes;
  } catch { return null; }
}

/** @param {Map<string, SegmentSizes | null>} cache @param {string} dir @param {string} id @param {string} name */
function ownsSegment(cache, dir, id, name) {
  let sizes = cache.get(id);
  if (sizes === undefined) {
    sizes = segmentSizes(dir, id);
    cache.set(id, sizes);
  }
  const bytes = sizes?.get(name);
  if (bytes === undefined) return false;
  try {
    const current = fs.lstatSync(path.join(dir, name));
    return current.isFile() && current.nlink === 1 && current.size === bytes;
  } catch { return false; }
}

// Recovery can encounter a single numbered file with no active log.
/** @param {string} dir @param {string} id @param {string} name */
function knownPrefix(dir, id, name) {
  return ownsSegment(new Map(), dir, id, name);
}

module.exports = { ownsSegment, knownPrefix };
