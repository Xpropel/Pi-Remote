"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { isUtf8 } = require("node:buffer");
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

// An interrupted first rotation may leave only the sealed prefix,
// before either the index or the next active file could be published.
// New first records identify their room. Older files without evidence
// stay in place. Never read the entire segment just to decide this.
/** @param {string} file @param {string} id */
function markedFirstSegment(file, id) {
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile() || before.nlink !== 1) return false;
    const bytes = Buffer.allocUnsafe(Math.min(before.size, 4096));
    const fd = fs.openSync(file, "r");
    let length;
    try {
      if (!sameRevision(before, fs.fstatSync(fd))) return false;
      length = fs.readSync(fd, bytes, 0, bytes.length, 0);
    } finally { fs.closeSync(fd); }
    const end = bytes.subarray(0, length).indexOf(10);
    if (end < 0 || !sameRevision(before, fs.lstatSync(file))) return false;
    const line = bytes.subarray(0, end);
    if (!isUtf8(line)) return false;
    const record = /** @type {unknown} */ (JSON.parse(line.toString("utf8")));
    return isRecord(record) && record.k === "meta" && record.seq === 0 && record.room === id;
  } catch { return false; }
}

/** @param {string} dir @param {string} id @param {string} name */
function knownPrefix(dir, id, name) {
  return (name === id + ".0001.jsonl" && markedFirstSegment(path.join(dir, name), id)) ||
    ownsSegment(new Map(), dir, id, name);
}

module.exports = { ownsSegment, knownPrefix };
