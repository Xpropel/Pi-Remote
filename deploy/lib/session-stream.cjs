"use strict";

// Index large Pi files one JSONL record at a time. Keep branch links and
// offsets, not tool outputs or images. The generator lets a directory scan
// yield between chunks while synchronous file operations use the same parser.
const fs = require("node:fs");
const { createHash } = require("node:crypto");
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
  const precise = typeof stat.size === "bigint";
  const current = fs.fstatSync(fd, precise ? { bigint: true } : undefined);
  if (!sameVersion(current, stat) || (precise && (!current.isFile() || current.nlink !== 1n ||
      current.mtimeNs !== stat.mtimeNs || current.ctimeNs !== stat.ctimeNs || current.birthtimeNs !== stat.birthtimeNs))) {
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

// A shared or project-specific directory may also contain unrelated
// JSONL. Inspect only a bounded first line before admitting the rest of a
// file. An approved small file can reuse the prefix and open descriptor.
function readHeader(fd, size) {
  const maximum = Math.min(64 * 1024, size);
  let end = Math.min(512, maximum);
  let bytes = Buffer.allocUnsafe(end);
  let offset = 0;
  while (offset < maximum) {
    const read = fs.readSync(fd, bytes, offset, end - offset, offset);
    if (!read) return null;
    const newline = bytes.subarray(offset, offset + read).indexOf(10);
    const length = offset + (newline >= 0 ? newline : read);
    offset += read;
    if (newline >= 0 || offset === size) {
      let header;
      try { header = JSON.parse(bytes.toString("utf8", 0, length).replace(/^\uFEFF/, "")); }
      catch { return null; }
      return header && typeof header === "object" ? { header, bytes, offset } : null;
    }
    if (offset === end && end < maximum) {
      end = maximum;
      const larger = Buffer.allocUnsafe(end);
      bytes.copy(larger, 0, 0, offset);
      bytes = larger;
    }
  }
  return null;
}

function* contents(file, stat, strict = false, admit, pauseBetweenReads = false) {
  const fd = open(file, stat);
  try {
    const size = Number(stat.size);
    const first = admit ? readHeader(fd, size) : null;
    if (admit && !admit(first?.header ?? null)) return null;
    let offset = first?.offset ?? 0;
    const bytes = first?.bytes.length === size ? first.bytes : Buffer.allocUnsafe(size);
    if (offset && first.bytes !== bytes) first.bytes.copy(bytes, 0, 0, offset);
    while (offset < size) {
      const n = fs.readSync(fd, bytes, offset, Math.min(CHUNK, size - offset), offset);
      if (!n) throw new Error("Session changed during read");
      offset += n;
      if (offset < size) yield pauseBetweenReads;
    }
    check(fd, stat);
    return strict ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) : bytes.toString("utf8");
  } finally { fs.closeSync(fd); }
}

// Text previews replace images with a placeholder. Remember the byte
// ranges of large, unescaped data strings only after the full record has
// parsed successfully. Raw exports, edits and forks always use every byte.
const DATA_FIELD = Buffer.from('"data":"');

function imageSpans(bytes) {
  const spans = [];
  let start = 0;
  while (spans.length < 32) {
    const field = bytes.indexOf(DATA_FIELD, start);
    if (field < 0) break;
    const from = field + DATA_FIELD.length;
    const to = bytes.indexOf(34, from);
    if (to < 0) break;
    if (to - from >= 64 * 1024 && !bytes.subarray(from, to).includes(92)) spans.push({ from, to });
    start = to + 1;
  }
  return spans;
}

function readEntry(fd, meta, forPreview = false) {
  if (!meta?.[position]) return meta;
  const { offset, length, images } = meta[position];
  const spans = forPreview && images;
  const skipped = spans ? spans.reduce((n, { from, to }) => n + to - from, 0) : 0;
  const bytes = Buffer.allocUnsafe(length - skipped);
  let at = 0, written = 0;
  const readTo = end => {
    while (at < end) {
      const read = fs.readSync(fd, bytes, written, end - at, offset + at);
      if (!read) throw new Error("Session file was truncated while reading");
      at += read;
      written += read;
    }
  };
  if (spans) for (const { from, to } of spans) {
    readTo(from);
    at = to;
  }
  readTo(length);
  let row;
  try { row = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("Session file changed while reading"); }
  if (row.id !== meta.id || row.type !== meta.type) throw new Error("Session record changed while reading");
  return row;
}

// Reuse only structural metadata, in this attach process, for recently
// changed or explicitly previewed files. Limit both row overhead and
// strings. Never retain prompt excerpts, labels, images or tool bodies.
const INDEX_LIMIT = 8 * 1024 * 1024;
const INDEX_FILES = 8;

function stringsCost(fields) {
  let cost = 0;
  for (const value of fields) {
    if (value == null || typeof value === "number" || typeof value === "boolean") continue;
    if (typeof value !== "string" || value.length > 4096) return Infinity;
    cost += value.length * 2;
  }
  return cost;
}

class SessionIndexes {
  constructor(tag) {
    this.tag = tag;
    this.entries = new Map();
    this.bytes = 0;
  }
  delete(file) {
    const current = this.entries.get(file);
    if (current) {
      this.entries.delete(file);
      this.bytes -= current.weight;
    }
  }
  begin(file, previousStamp, stamp) {
    const existing = this.entries.get(file);
    const prior = existing?.stamp === previousStamp ? existing : null;
    if (prior) {
      this.entries.delete(file);
      this.entries.set(file, prior);
    }
    const index = { prior, unchanged: previousStamp === stamp, next: null };
    index.commit = () => {
      // An older preview can finish after this file was replaced or
      // removed. Its in-memory checkpoint must not replace a newer one.
      if (!index.next || this.entries.get(file) !== existing) return;
      const { parsed, stat, digest, first, retained } = index.next;
      const { id, cwd, timestamp, parentSession } = parsed.header;
      const header = { type: "session", id, cwd, timestamp, parentSession };
      const { entries, byId, leafId, name, endsWithNewline } = parsed;
      let rows = retained?.rows || 0;
      const base = 4096 + stringsCost([file, id, cwd, timestamp, parentSession, leafId, name]);
      for (let i = retained?.parsed.entries.length || 0; i < entries.length; i++) {
        const e = entries[i], m = e.message;
        // A malformed metadata field could itself be a large object.
        rows += 512 + (e[position].images?.length || 0) * 96 + stringsCost([e.type, e.id, e.timestamp, e.parentId, e.provider, e.modelId, e.thinkingLevel,
          m?.role, m?.provider, m?.modelId, m?.thinkingLevel]);
        if (rows + base > INDEX_LIMIT) return;
        if (e.summary) e.summary = undefined;
      }
      const weight = rows + base;
      if (weight > INDEX_LIMIT) return;
      this.delete(file);
      while (this.entries.size >= INDEX_FILES || this.bytes + weight > INDEX_LIMIT) this.delete(this.entries.keys().next().value);
      this.entries.set(file, { stamp, stat, digest, first, rows, weight,
        parsed: { streamed: true, header, entries, byId, leafId, name: JSON.parse(JSON.stringify(name)), endsWithNewline } });
      this.bytes += weight;
    };
    return index;
  }
}

// File growth is not evidence of append. Confirm every old byte from
// the already checked descriptor before reusing even one parent link.
// A mismatch simply falls back to the ordinary full parser.
function* prefixMatches(fd, prior, hash) {
  const buf = Buffer.allocUnsafe(CHUNK);
  for (let offset = 0; offset < prior.stat.size;) {
    const n = fs.readSync(fd, buf, 0, Math.min(buf.length, prior.stat.size - offset), offset);
    if (!n) throw new Error("Session file changed while checking previous content");
    hash.update(n === buf.length ? buf : buf.subarray(0, n));
    // A common replacement rewrites the header. A cheap negative
    // check avoids reading a second full log in that case.
    if (!offset && prior.first && n === CHUNK && prior.first !== hash.copy().digest("hex")) return false;
    offset += n;
    yield;
  }
  return hash.copy().digest("hex") === prior.digest;
}

function* scan(file, stat, { strict, textOf, clipPreview, perMessage, index, admit }) {
  if (strict) index = null;
  const prior = index?.prior;
  if (index?.unchanged && prior && sameVersion(stat, prior.stat)) {
    if (admit && !admit(prior.parsed.header)) return null;
    return prior.parsed;
  }
  // A first preview needs line offsets only. Hash a changing file when
  // it may benefit from reuse on a later append, never a static library.
  let hash = index && !index.unchanged ? createHash("sha256") : null;
  let retained, first;
  let entries = [], byId = new Map();
  const labels = new Map();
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
    if (!index && type === "label" && value.targetId) {
      if (value.label) labels.set(value.targetId, { label: value.label, timestamp });
      else labels.delete(value.targetId);
    }
    if (type === "model_change") Object.assign(entry, { provider: value.provider, modelId: value.modelId || value.model });
    if (type === "thinking_level_change") entry.thinkingLevel = value.thinkingLevel || value.level;
    if (type === "message" && value.message) {
      const m = value.message;
      entry.message = { role: m.role, provider: m.provider, modelId: m.modelId || m.model, thinkingLevel: m.thinkingLevel };
      if (m.role === "user" || m.role === "assistant") {
        if (!strict && bytes.length >= CHUNK && Array.isArray(m.content) && m.content.some(b => b?.type === "image")) {
          entry[position].images = imageSpans(bytes);
        }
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
    if (admit && !admit(readHeader(fd, stat.size)?.header ?? null)) return null;
    if (hash && prior?.digest && prior.parsed.endsWithNewline && stat.size > prior.stat.size &&
        stat.dev === prior.stat.dev && stat.ino === prior.stat.ino) {
      if (yield* prefixMatches(fd, prior, hash)) {
        retained = prior;
        first = prior.first;
        ({ header, leafId, name } = prior.parsed);
        entries = prior.parsed.entries.slice();
        byId = new Map(prior.parsed.byId);
        start = prior.stat.size;
      } else hash = null;
    }
    for (let pos = start; pos < stat.size;) {
      const data = Buffer.allocUnsafe(Math.min(CHUNK, stat.size - pos));
      const n = fs.readSync(fd, data, 0, data.length, pos);
      if (!n) throw new Error("Unexpected end of session file");
      if (hash) {
        hash.update(n === data.length ? data : data.subarray(0, n));
        if (!pos && n === CHUNK) first = hash.copy().digest("hex");
      }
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
  const parsed = { header, entries, byId, labels, name, leafId, endsWithNewline: last === 10, streamed: true };
  if (index) index.next = { parsed, stat, first, digest: hash?.digest("hex"), retained };
  return parsed;
}

function collect(iterator) {
  for (;;) {
    const step = iterator.next();
    if (step.done) return step.value;
  }
}

// A yielded true explicitly hands control back between costly stages.
async function collectAsync(iterator, current = () => true, turnMs = 7) {
  let started = performance.now();
  try {
    for (;;) {
      const step = iterator.next();
      if (step.done) return step.value;
      if (step.value === true || performance.now() - started >= turnMs) {
        await nextTurn();
        if (!current()) throw new Error("Session scan superseded");
        started = performance.now();
      }
    }
  } finally { iterator.return(); }
}

module.exports = { SessionIndexes, LARGE, sameVersion, check, open, readHeader, contents, readEntry, scan, collect, collectAsync };
