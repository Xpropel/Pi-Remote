"use strict";

// Index large Pi files one JSONL record at a time. Keep branch links and
// offsets, not tool outputs or images. The generator lets a directory scan
// yield between chunks while synchronous file operations use the same parser.
const fs = require("node:fs");
const { setImmediate: nextTurn } = require("node:timers/promises");
const CHUNK = 256 * 1024;
const LARGE = 2 * 1024 * 1024;
const MAX_LINE = 64 * 1024 * 1024; // Same single-entry ceiling as the bridge.
const MAX_ENTRIES = 250000;
const position = Symbol("file position");

function sameVersion(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function check(fd, stat) {
  if (!sameVersion(fs.fstatSync(fd), stat)) {
    throw Object.assign(new Error("The selected session file has changed. Refresh the list and try again."),
      { code: "session_switched", _structured: true });
  }
}

// Open exactly the regular file whose revision was observed. In particular
// never block on a FIFO swapped in between a path check and a read.
function open(file, stat) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try { check(fd, stat); }
  catch (e) { fs.closeSync(fd); throw e; }
  return fd;
}

function* contents(file, stat, strict = false) {
  const fd = open(file, stat);
  try {
    const bytes = Buffer.allocUnsafe(stat.size);
    for (let offset = 0; offset < stat.size;) {
      const n = fs.readSync(fd, bytes, offset, Math.min(CHUNK, stat.size - offset), offset);
      if (!n) throw new Error("Session changed during read");
      offset += n;
      if (offset < stat.size) yield;
    }
    check(fd, stat);
    return new TextDecoder("utf-8", { fatal: strict, ignoreBOM: true }).decode(bytes);
  } finally { fs.closeSync(fd); }
}

function readEntry(fd, meta) {
  if (!meta?.[position]) return meta;
  const { offset, length } = meta[position];
  const bytes = Buffer.allocUnsafe(length);
  for (let n = 0; n < length;) {
    const read = fs.readSync(fd, bytes, n, length - n, offset + n);
    if (!read) throw new Error("Session file was truncated while reading");
    n += read;
  }
  let row;
  try { row = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("Session file changed while reading"); }
  if (row.id !== meta.id || row.type !== meta.type) throw new Error("Session record changed while reading");
  return row;
}

function* scan(file, stat, { strict, textOf, clipPreview, perMessage }) {
  const entries = [], byId = new Map(), labels = new Map();
  let header, leafId = null, name = "", lineNo = 0;
  const consume = (bytes, offset) => {
    lineNo++;
    const raw = (strict ? new TextDecoder("utf-8", { fatal: true }).decode(bytes) : bytes.toString("utf8")).trim();
    if (!raw) return;
    let value;
    try { value = JSON.parse(raw); } catch { /* Report line number only. */ }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      if (strict) throw new Error("Invalid session entry on line " + lineNo);
      return;
    }
    if (!header) {
      if (value.type !== "session" || typeof value.id !== "string" || !value.id) throw new Error("Missing Pi session header");
      header = value;
      leafId = header.leafId || null;
      return;
    }
    if (strict && value.type === "session") throw new Error("Multiple session headers");
    if (entries.length >= MAX_ENTRIES) throw new Error("Too many session entries for a file preview");
    const { type, id, timestamp } = value;
    const entry = { type, id, timestamp, [position]: { offset, length: bytes.length } };
    if (Object.hasOwn(value, "parentId")) entry.parentId = value.parentId;
    if (type === "leaf") leafId = value.leafId || value.leaf || leafId;
    if (typeof id === "string" && id) {
      byId.set(id, entry);
      leafId = id;
    }
    if (type === "session_info" && value.name) name = String(value.name).trim();
    if (type === "label" && value.targetId) {
      if (value.label) labels.set(value.targetId, { label: value.label, timestamp });
      else labels.delete(value.targetId);
    }
    if (type === "model_change") Object.assign(entry, { provider: value.provider, modelId: value.modelId || value.model });
    if (type === "thinking_level_change") entry.thinkingLevel = value.thinkingLevel || value.level;
    if (type === "message" && value.message) {
      const m = value.message;
      entry.message = { role: m.role, provider: m.provider, modelId: m.modelId || m.model, thinkingLevel: m.thinkingLevel };
      if (m.role === "user" || m.role === "assistant") {
        const text = clipPreview(textOf(m).trim(), perMessage);
        entry.chars = text.length;
        // A substring can retain its entire backing string.
        if (text && m.role === "user") entry.summary = Buffer.from(clipPreview(text, 80)).toString();
      }
    }
    entries.push(entry);
  };
  let carry = [], span = 0, start = 0, last = 0;
  const fd = open(file, stat);
  try {
    for (let pos = 0; pos < stat.size;) {
      const data = Buffer.allocUnsafe(Math.min(CHUNK, stat.size - pos));
      const n = fs.readSync(fd, data, 0, data.length, pos);
      if (!n) throw new Error("Unexpected end of session file");
      last = data[n - 1];
      let line = 0;
      while (line < n) {
        const delimiter = data.subarray(0, n).indexOf(10, line);
        const end = delimiter < 0 ? n : delimiter;
        const part = data.subarray(line, end);
        span += part.length;
        if (span > MAX_LINE) throw new Error("Session entry exceeds the 64 MiB line limit");
        if (delimiter < 0) { carry.push(part); break; }
        consume(carry.length ? Buffer.concat([...carry, part], span) : part, start);
        carry = [];
        span = 0;
        line = end + 1;
        start = pos + line;
      }
      pos += n;
      yield;
    }
    if (span) consume(Buffer.concat(carry, span), start);
    check(fd, stat);
  } finally { fs.closeSync(fd); }
  if (!header) throw new Error("Missing Pi session header");
  return { header, entries, byId, labels, name, leafId, endsWithNewline: last === 10, streamed: true };
}

function collect(iterator) {
  for (;;) {
    const step = iterator.next();
    if (step.done) return step.value;
  }
}

async function collectAsync(iterator, current = () => true) {
  let started = performance.now();
  try {
    for (;;) {
      const step = iterator.next();
      if (step.done) return step.value;
      if (performance.now() - started >= 7) {
        await nextTurn();
        if (!current()) throw new Error("Session scan superseded");
        started = performance.now();
      }
    }
  } finally { iterator.return(); }
}

module.exports = { LARGE, sameVersion, check, open, contents, readEntry, scan, collect, collectAsync };
