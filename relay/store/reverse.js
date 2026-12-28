"use strict";
const { sameVersion, fileStamp } = require("./pressure");
const fs = require("node:fs");

const BLOCK = 256 * 1024;
const MB = 1024 * 1024;
const REMOTE_PREFIX = Buffer.from('{"k":"remote",');

// The historical read window is independent from the serialized snapshot
// budget. Tail bytes already in memory, JSONL framing, dropped remote echoes
// and periodic checkpoints are not part of the requested result.
function snapshotReadLimit(maxBytes, cachedBytes) {
  // Older stores could append a 16 MiB aggregate after just 4 MiB of
  // growth. Allow its worst-case 5:1 framing ratio plus a leading
  // aggregate. Stop on the first full response even if I/O room remains.
  return Math.min(512 * MB, cachedBytes + 5 * maxBytes + 16 * MB);
}

// Read newest to oldest. Retain raw fragments until a complete record
// is available, then join once. A large line split across hundreds of
// blocks must not recopy its whole suffix on every read.
function readRecords(fd, size, before, after, budget, visit) {
  let position = size;
  let bytes = 0;
  const fragments = [];
  function line(first) {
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
      let record;
      try { record = JSON.parse(text); } catch { return true; }
      if (!record || (record.k !== "msg" && record.k !== "remote") || !Number.isSafeInteger(record.seq)) return true;
      if (record.seq >= before) return true;
      if (record.seq <= after) return false;
      if (budget.messagesOnly && record.k !== "msg") return true;
      record._line = text;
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
    let end = length;
    while (end > 0) {
      const nl = chunk.lastIndexOf(10, end - 1);
      if (nl < 0) break;
      if (!line(chunk.subarray(nl + 1, end))) return false;
      end = nl;
    }
    if (position === 0) return line(chunk.subarray(0, end));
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
function visitFile(segment, before, after, budget, visit) {
  const fd = fs.openSync(segment.file, "r");
  try {
    const opened = fileStamp(fd);
    if (!opened || opened.size !== segment.bytes || (segment.stamp && !sameVersion(segment.stamp, opened))) {
      throw new Error("Transcript segment changed before read");
    }
    const result = readRecords(fd, opened.size, before, after, budget, visit);
    if (!sameVersion(opened, fileStamp(fd)) || !sameVersion(opened, fileStamp(segment.file))) {
      throw new Error("Transcript segment changed during read");
    }
    return result;
  } finally {
    fs.closeSync(fd);
  }
}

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
