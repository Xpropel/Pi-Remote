"use strict";
const { sameVersion, fileStamp } = require("./pressure");
const { validRecordBody } = require("./recovery");
const fs = require("node:fs");

const BLOCK = 256 * 1024;
const MB = 1024 * 1024;
const REMOTE_PREFIX = Buffer.from('{"k":"remote",');

/**
 * @typedef {import("./pressure").Segment} Segment
 * @typedef {{remaining: number, exhausted: boolean, messagesOnly: boolean}} ReadBudget
 * @typedef {{before: number, bytes: number}} CachedSuffix
 * @typedef {import("./recovery").Numbered} Numbered
 * @typedef {Numbered & import("./recovery").RecordBody & {_line: string}} ReadRecord
 * @typedef {(record: ReadRecord) => boolean} Visitor
 */

// Only a byte count survives a read. Replacing a segment's version
// releases its hint, and a different cache cutoff requires a new scan.
/** @type {WeakMap<import("./pressure").FileStamp, CachedSuffix>} */
const cachedSuffixes = new WeakMap();

/** @param {unknown} value @returns {value is Numbered} */
function numbered(value) {
  return !!value && typeof value === "object" && "k" in value && (value.k === "msg" || value.k === "remote") &&
    "seq" in value && Number.isSafeInteger(value.seq);
}

// Only deliver complete bodies to the snapshot projection. A missing
// record stays out of its coverage count so the snapshot reports a gap.
/** @param {Numbered} record @param {string} text @returns {record is ReadRecord} */
function attachLine(record, text) {
  if (!validRecordBody(record)) return false;
  // A stored field with the same name requires ordinary serialization.
  record._line = Object.hasOwn(record, "_line") ? "" : text;
  return true;
}

// The historical read window is independent from the serialized snapshot
// budget. Tail bytes already in memory, JSONL framing, dropped remote echoes
// and periodic checkpoints are not part of the requested result.
/** @param {number} maxBytes @param {number} cachedBytes */
function snapshotReadLimit(maxBytes, cachedBytes) {
  // Older stores could append a 16 MiB aggregate after just 4 MiB of
  // growth. Allow its worst-case 5:1 framing ratio plus a leading
  // aggregate. Stop on the first full response even if I/O room remains.
  return Math.min(512 * MB, cachedBytes + 5 * maxBytes + 16 * MB);
}

// Read newest to oldest. Retain raw fragments until a complete record
// is available, then join once. A large line split across hundreds of
// blocks must not recopy its whole suffix on every read.
/**
 * @param {number} fd @param {number} size
 * @param {number} before @param {number} after
 * @param {ReadBudget} budget @param {Visitor} visit @param {CachedSuffix} suffix
 */
function readRecords(fd, size, before, after, budget, visit, suffix) {
  // Charge skipped blocks to the same historical read window. Keep
  // the original block boundaries, including for split JSONL records.
  const skip = budget.remaining > 0 ? Math.min(suffix.bytes, budget.remaining) : 0;
  const uncachedEnd = size - skip;
  let position = size - Math.floor(skip / BLOCK) * BLOCK;
  budget.remaining -= size - position;
  let found = false;
  let bytes = 0;
  /** @type {Buffer[]} */
  const fragments = [];
  /** @param {Buffer} first @param {number} end */
  function line(first, end) {
    const length = first.length + bytes;
    if (!length) return true;
    try {
      // Alignment only needs messages. If the prefix straddles a block
      // boundary, fall through to the regular record parser.
      if (budget.messagesOnly && first.subarray(0, REMOTE_PREFIX.length).equals(REMOTE_PREFIX)) return true;
      if (length > 1024) {
        // No need to decode a large aggregate or already-cached record.
        const head = first.subarray(0, 96).toString("utf8");
        if (/^\{"k":"(?:ckpt|toolmeta|meta|drop)",/.test(head)) return true;
        const prefix = /^\{"k":"(?:msg|remote)","seq":(\d+),/.exec(head);
        if (prefix && Number(prefix[1]) >= before) return true;
      }
      const raw = fragments.length ? Buffer.concat([first, ...fragments.reverse()], length) : first;
      const text = raw.toString("utf8").trim();
      /** @type {unknown} */
      let record;
      try { record = JSON.parse(text); } catch { return true; }
      if (!numbered(record)) return true;
      if (record.seq >= before) return true;
      // The next reader may request a different base sequence or
      // delivery limit. Retain this entire record for that decision.
      if (!found) {
        suffix.bytes = size - (position + end + bytes);
        found = true;
      }
      if (record.seq <= after) return false;
      if (budget.messagesOnly && record.k !== "msg") return true;
      // A snapshot can show earlier neighbors. An alignment window
      // must not cross a malformed message to reach an older anchor.
      if (!attachLine(record, text)) return !budget.messagesOnly;
      return visit(record);
    } finally {
      fragments.length = 0;
      bytes = 0;
    }
  }
  while (position > 0 && budget.remaining > 0) {
    const length = Math.min(position, budget.remaining, BLOCK);
    const chunk = Buffer.allocUnsafe(length);
    position -= length;
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, chunk, read, length - read, position + read);
      if (!n) throw new Error("Transcript segment shortened during read");
      read += n;
    }
    budget.remaining -= length;
    // Ignore the already verified part of the first block.
    let end = Math.min(length, uncachedEnd - position);
    while (end > 0) {
      const nl = chunk.lastIndexOf(10, end - 1);
      if (nl < 0) break;
      if (!line(chunk.subarray(nl + 1, end), end)) return false;
      end = nl;
    }
    if (position === 0) {
      const result = line(chunk.subarray(0, end), end);
      if (!found) suffix.bytes = size;
      return result;
    }
    if (end > 0) {
      fragments.push(chunk.subarray(0, end));
      bytes += end;
    }
  }
  if (position > 0) budget.exhausted = true;
  return !budget.exhausted;
}

// A live snapshot may need older messages than the hot cache contains.
// Never splice a replacement segment into those recent messages.
/**
 * @param {Segment} segment @param {number} before @param {number} after
 * @param {ReadBudget} budget @param {Visitor} visit
 */
function visitFile(segment, before, after, budget, visit) {
  const fd = fs.openSync(segment.file, "r");
  try {
    const opened = fileStamp(fd);
    if (!opened || opened.size !== segment.bytes || (segment.stamp && !sameVersion(segment.stamp, opened))) {
      throw new Error("Transcript segment changed before read");
    }
    // Alignment reads skip remote rows, so their cutoffs cannot be
    // reused by a snapshot. Keep all version checks even on a hit.
    const stamp = budget.messagesOnly ? null : segment.stamp;
    const previous = stamp && cachedSuffixes.get(stamp);
    const suffix = { before, bytes: previous?.before === before ? previous.bytes : 0 };
    const result = readRecords(fd, opened.size, before, after, budget, visit, suffix);
    if (!sameVersion(opened, fileStamp(fd)) || !sameVersion(opened, fileStamp(segment.file))) {
      throw new Error("Transcript segment changed during read");
    }
    if (stamp && suffix.bytes) cachedSuffixes.set(stamp, suffix);
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * @param {readonly Segment[]} ranges
 * @param {number} before @param {number} after @param {number} maxBytes
 * @param {Visitor} visit
 * @param {{messagesOnly?: boolean}} [options]
 */
function visitReverse(ranges, before, after, maxBytes, visit, { messagesOnly = false } = {}) {
  const budget = { remaining: maxBytes, exhausted: false, messagesOnly };
  for (let i = ranges.length - 1; i >= 0; i--) {
    const segment = ranges[i];
    if (segment.bytes <= 0) continue;
    if (!visitFile(segment, before, after, budget, visit)) break;
  }
  return { scanned: maxBytes - budget.remaining, more: budget.exhausted };
}

module.exports = { visitReverse, snapshotReadLimit };
