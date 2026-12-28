"use strict";
/** Recovery metadata is optional. Store a few recent alignment anchors
 * separately so a single large response never forces whole messages
 * into each checkpoint and each sealed segment's manifest. */
const { hashOf, HMAC_HEX_RE, CKPT_TAIL_HASHES, packedSeqsValid, unpackSeqs } = require("./codec");
const MANIFEST_STATE_BYTES = 4 * 1024 * 1024;
const MAX_MANIFEST_READ = 8 * 1024 * 1024;
const sizes = new WeakMap();

// A successful retry only writes the retained suffix. Once the retry
// buffer drops rows, the live view can no longer stand in for the file.
// Keep earlier recovery points and let readers scan forward from them.
function canSaveState(room) {
  return !room.dropped && !room.fileCapped && !room._indexFailed && !room.indexPartial;
}

function noteHash(room, hash) {
  if (!room.firstMsgHash) room.firstMsgHash = hash;
  room.lastMsgHash = hash;
  room._hashTail.push(hash);
  if (room._hashTail.length > CKPT_TAIL_HASHES) room._hashTail.shift();
}

function validHashes(record) {
  const hashes = record.tailHashes;
  if (hashes === undefined) return true;
  return Array.isArray(hashes) && hashes.length > 0 &&
    hashes.length <= Math.min(record.msgCount, CKPT_TAIL_HASHES) &&
    hashes.at(-1) === record.lastHash &&
    hashes.every(h => typeof h === "string" && (/^[a-f0-9]{12}$/.test(h) || HMAC_HEX_RE.test(h)));
}

function loadHashes(record) {
  if (record.tailHashes) return record.tailHashes.slice();
  const out = [];
  for (let i = record.recent.length - 1; i >= 0 && out.length < CKPT_TAIL_HASHES; i--) {
    const entry = record.recent[i];
    if (entry.k !== "msg") continue;
    try {
      const m = JSON.parse(entry.j);
      const h = m.enc === 1 ? m.h : hashOf(m);
      if (!h) break;
      out.push(h);
    } catch { break; }
  }
  return out.reverse();
}

// A legacy checkpoint can cover millions of settled echoes. Keep only
// the newest IDs in memory, but test pending rows against the full history
// so an older settled echo cannot be restored as a pending send.
function restoreSuperseded(record, limit) {
  let ranges = record.superseded;
  const all = unpackSeqs(ranges, record.maxSeq, limit);
  if (all) return { ids: all, has: seq => all.has(seq) };
  if (!packedSeqsValid(ranges, record.maxSeq)) throw new Error("invalid or oversized superseded ranges");
  // The writer produces sorted, disjoint ranges. Preserve the old Set
  // semantics for overlapping or out-of-order ranges without mutating a
  // manifest entry that may be serialized again.
  if (ranges.some(([start], i) => i && start <= ranges[i - 1][1])) {
    const ordered = [];
    let last = 0;
    for (const [start, end] of ranges.slice().sort((a, b) => a[0] - b[0])) {
      if (end <= last) continue;
      ordered.push([Math.max(start, last + 1), end]);
      last = end;
    }
    ranges = ordered;
  }
  let first = ranges.length;
  let left = limit;
  while (first > 0 && left > 0) {
    const [start, end] = ranges[--first];
    left -= end - start + 1;
  }
  // Overlaps alone can exceed the packed count. Preserve the original
  // insertion order when the distinct IDs all fit.
  const trimmed = first > 0 || left < 0;
  const tail = trimmed ? ranges.slice(first) : record.superseded;
  if (left < 0) tail[0] = [tail[0][0] - left, tail[0][1]];
  const ids = unpackSeqs(tail, record.maxSeq);
  function has(seq) {
    if (!trimmed) return ids.has(seq);
    let lo = 0, hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (ranges[mid][1] < seq) lo = mid + 1;
      else hi = mid;
    }
    return lo < ranges.length && ranges[lo][0] <= seq;
  }
  return { ids, has };
}

// Avoid building a second multi-megabyte string for a state that is
// already known not to fit (especially a large pending remote queue).
function pendingBytes(state, limit) {
  let bytes = 0;
  for (const pending of state.pending) {
    const value = pending.ct || pending.text;
    if (typeof value === "string") bytes += Buffer.byteLength(value);
    if (bytes > limit) return bytes;
  }
  return bytes;
}

// Keep every segment's offsets. Older aggregate copies can be dropped:
// the newest complete entry includes the entire prefix, and on a miss
// readers can still scan the original JSONL. Never truncate a state.
function boundManifest(entries) {
  let free = MANIFEST_STATE_BYTES;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    const state = entry?.state;
    if (!state) continue;
    let size = sizes.get(state);
    if (size === undefined) {
      if (pendingBytes(state, free) > free) {
        entry.state = null;
        continue;
      }
      size = Buffer.byteLength(JSON.stringify(state));
      sizes.set(state, size);
    }
    if (size > free) entry.state = null;
    else free -= size;
  }
}

module.exports = { canSaveState, noteHash, validHashes, loadHashes, restoreSuperseded, boundManifest, pendingBytes, MAX_MANIFEST_READ };
