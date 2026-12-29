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

function* contents(file, stat, strict = false, admit, pauseBetweenReads = false, index) {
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
    if (index) {
      // The regular parser is faster for dense small records. Hash the
      // exact original bytes here, before any decoding or normalization.
      const hash = createHash("sha256").update(bytes.subarray(0, CHUNK));
      const first = hash.copy().digest("hex");
      index.next = { stat: fs.fstatSync(fd), first, digest: hash.update(bytes.subarray(CHUNK)).digest("hex") };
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

// Construct a checkpoint without modifying the one another caller may
// be using. Only commit() adopts the IDs from a completed continuation.
function checkpoint(file, stamp, next, previewOnly) {
  const { parsed, stat, digest, first, retained, linear } = next;
  const { id, cwd, timestamp, parentSession } = parsed.header;
  const header = { type: "session", id, cwd, timestamp, parentSession };
  const { entries, byId, leafId, name, endsWithNewline } = parsed;
  const models = linear?.models;
  const base = 4096 + stringsCost([file, id, cwd, timestamp, parentSession, leafId, name,
      models?.lastModel?.provider, models?.lastModel?.modelId, models?.lastThinkingLevel,
      models?.lastModelChange?.provider, models?.lastModelChange?.modelId]);
  let rows = retained?.rows || 0;
  if (linear) {
    // Dense medium previews read sequentially. Keep just the active
    // totals and IDs for the next append. Retain no raw message objects.
    if (!retained?.linear) rows = 0;
    // A static preview has no prefix digest and cannot authorize
    // append reuse. Its selected offsets need no ID set for the rest.
    for (const key of previewOnly ? [] : byId.keys()) {
      rows += 96 + 2 * key.length;
      if (key.length > 4096 || rows + base > INDEX_LIMIT) return;
    }
    linear.models = JSON.parse(JSON.stringify(models));
  } else {
    if (!parsed.streamed) return;
    for (let i = retained?.parsed.entries?.length || 0; i < entries.length; i++) {
      const e = entries[i], m = e.message;
      // A malformed metadata field could itself be a large object.
      rows += 512 + (e[position].images?.length || 0) * 96 +
        stringsCost([e.type, e.id, e.timestamp, e.parentId, e.provider, e.modelId, e.thinkingLevel,
          m?.role, m?.provider, m?.modelId, m?.thinkingLevel]);
      if (rows + base > INDEX_LIMIT) return;
      if (e.summary) e.summary = undefined;
    }
  }
  const weight = rows + base;
  if (weight > INDEX_LIMIT) return;
  return { stamp, stat, digest, first, rows, weight, usedAt: performance.now(),
    firstUser: linear ? undefined : next.firstUser, linear,
    parsed: { streamed: true, header, ...(!linear && { entries, byId }), leafId,
      name: JSON.parse(JSON.stringify(name)), endsWithNewline } };
}

class SessionIndexes {
  constructor(tag, policy, sources) {
    this.tag = tag;
    this.policy = policy;
    this.sources = sources;
    this.entries = new Map();
    this.bytes = 0;
    this.scratch = null;
  }
  static sequentialPreview(messages) {
    return messages > 128;
  }
  // Even before accounting for IDs or payload offsets, a complete
  // per-record index could never fit in the structural memory budget.
  static exceedsBudget(count) {
    return count * 512 + 4096 > INDEX_LIMIT;
  }
  static estimate(messages) {
    // This is an admission hint only. Account for the fixed metadata
    // and typical strings. Commit still charges every row and span.
    return 4096 + messages * (SessionIndexes.sequentialPreview(messages) ? 128 : 640);
  }
  // Do not churn every offset map when several terminals outnumber
  // the cache. A new medium log can displace a cold index on demand.
  canLearn(file, cost, batch) {
    if (this.entries.has(file)) return true;
    if (batch > INDEX_FILES || cost > INDEX_LIMIT) return false;
    if (this.entries.size < INDEX_FILES && this.bytes + cost <= INDEX_LIMIT) return true;
    return performance.now() - this.entries.values().next().value.usedAt >= 60000;
  }
  delete(file) {
    const current = this.entries.get(file);
    if (current) {
      this.entries.delete(file);
      this.bytes -= current.weight;
      if (!this.entries.size) this.scratch = null;
    }
  }
  // A dense log may not fit a complete offset map. After an explicit
  // preview keep only its active tail and the first question's position.
  // Never displace another index for a preview or retain message text.
  rememberPreview(entry, selected, available) {
    if (!selected || !entry.linear || entry.preview || selected.count !== entry.linear.messageCount) return;
    let cost = 256;
    if (cost + selected.entries.length * 512 > available) return;
    const point = row => {
      cost += 512 + (row[position].images?.length || 0) * 96 + stringsCost([row.id, row.timestamp]);
      return { type: "message", id: row.id, timestamp: row.timestamp, chars: row.chars,
        message: { role: row.message.role }, [position]: row[position] };
    };
    const entries = [];
    let firstUser;
    for (const row of selected.entries) {
      const meta = point(row);
      if (cost > available) return;
      if (row === selected.firstUser) firstUser = meta;
      entries.push(meta);
    }
    if (!firstUser && selected.firstUser) firstUser = point(selected.firstUser);
    if (cost > available) return;
    entry.preview = { entries, firstUser };
    entry.weight += cost;
  }
  begin(file, previousStamp, stamp, batch = 0) {
    const existing = this.entries.get(file);
    const prior = existing?.stamp === previousStamp ? existing : null;
    if (prior) {
      prior.usedAt = performance.now();
      this.entries.delete(file);
      this.entries.set(file, prior);
    }
    const index = { prior, unchanged: previousStamp === stamp, next: null, pool: this, batch };
    index.commit = () => {
      // An older preview can finish after this file was replaced or
      // removed. Its in-memory checkpoint must not replace a newer one.
      if (!index.next || this.entries.get(file) !== existing) return;
      if (index.unchanged && prior?.linear) {
        const before = prior.weight;
        this.rememberPreview(prior, index.preview, INDEX_LIMIT - this.bytes);
        this.bytes += prior.weight - before;
        if (this.bytes + CHUNK > INDEX_LIMIT) this.scratch = null;
        return;
      }
      const entry = checkpoint(file, stamp, index.next, index.unchanged);
      index.weight = entry?.weight ?? INDEX_LIMIT + 1;
      if (!entry) return;
      if (entry.linear && index.unchanged) {
        if (!existing && this.entries.size >= INDEX_FILES) return;
        this.rememberPreview(entry, index.preview, INDEX_LIMIT - this.bytes + (existing?.weight || 0) - entry.weight);
        if (!entry.preview) return;
      }
      if (batch && !existing && (entry.linear || entry.stat.size <= LARGE) &&
          !this.canLearn(file, entry.weight, batch)) return;
      const scratch = this.scratch;
      this.delete(file);
      if (entry.linear && !index.unchanged) {
        // Move the verified ID set only once the previous slot is retired.
        const ids = index.next.retained?.linear?.ids ?? new Set();
        for (const key of index.next.parsed.byId.keys()) ids.add(key);
        entry.linear.ids = ids;
      }
      while (this.entries.size >= INDEX_FILES || this.bytes + entry.weight > INDEX_LIMIT) {
        this.delete(this.entries.keys().next().value);
      }
      this.entries.set(file, entry);
      this.bytes += entry.weight;
      this.scratch = this.bytes + CHUNK <= INDEX_LIMIT ? scratch : null;
    };
    return index;
  }
}

// During discovery keep only the byte boundary of a dense, contiguous
// visible tail and the first question's position. Never build a table of
// offsets for an unopened history. A branch, gap or large record falls
// back to the regular preview. The selection is local to a file revision.
function previewWindow(parsed, branch, firstUser, budget, size) {
  const { entries } = parsed;
  // buildActiveBranch returns the original array only after checking
  // uniqueness, the root and selected leaf, and every parent link.
  if (!parsed.streamed || entries !== branch) return;
  let start, count = 0, omitted = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry.chars) continue;
    if (entry.chars > budget) { omitted = true; break; }
    count++;
    if (entry[position].length > CHUNK || SessionIndexes.exceedsBudget(count)) return;
    budget -= entry.chars;
    start = i;
  }
  if (!omitted || start === undefined) return;
  const offset = entries[start][position].offset;
  if (size - offset > LARGE || offset < size / 2) return;
  let first;
  if (firstUser && firstUser[position].offset < offset) {
    const point = firstUser[position];
    if (point.length >= CHUNK || typeof firstUser.id !== "string" || firstUser.id.length > 128) return;
    // Detach even a short ID from its decoded input line.
    const id = JSON.parse(JSON.stringify(firstUser.id));
    first = { type: "message", id, message: { role: "user" }, [position]: point };
  }
  return { offset, count, rows: entries.length - start, entryCount: entries.length, first };
}

// File growth is not evidence of append. Confirm every old byte from
// the already checked descriptor before reusing even one parent link.
// A mismatch simply falls back to the ordinary full parser.
function* prefixMatches(fd, prior, hash, pool) {
  if (!pool) return yield* verifyPrefix(fd, prior, hash, Buffer.allocUnsafe(CHUNK));
  // A group of busy terminals would otherwise allocate a full chunk
  // per write. Loan one scratch buffer per host. An in-flight buffer
  // never belongs to the cache, including on errors and cancellation.
  const bytes = pool.scratch || Buffer.allocUnsafe(CHUNK);
  pool.scratch = null;
  try { return yield* verifyPrefix(fd, prior, hash, bytes); }
  finally {
    bytes.fill(0);
    if (pool.entries.size && pool.bytes + CHUNK <= INDEX_LIMIT) pool.scratch = bytes;
  }
}

function* verifyPrefix(fd, prior, hash, buf) {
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

function continuesBranch(prior, entries, byId, leafId) {
  let parent = prior.parsed.leafId;
  for (const entry of entries) {
    if (entry.type === "leaf" || !entry.id || entry.parentId !== parent ||
        prior.linear.ids.has(entry.id) || byId.get(entry.id) !== entry) return false;
    parent = entry.id;
  }
  return parent === leafId;
}

function* scan(file, observed, options) {
  const { strict, textOf, clipPreview, perMessage, admit } = options;
  const index = strict ? null : options.index;
  const prior = index?.prior;
  if (index?.unchanged && prior && !prior.linear && sameVersion(observed, prior.stat)) {
    if (admit && !admit(prior.parsed.header)) return null;
    return prior.parsed;
  }
  // A first preview needs line offsets only. Hash a changing file when
  // it may benefit from reuse on a later append, never a static library.
  let hash = index && !index.unchanged ? createHash("sha256") : null;
  let retained, first, window, priorRows = 0;
  let entries = [], byId = new Map();
  const labels = new Map();
  let header, leafId = null, name = "", lineNo = 0, excerpt = false;
  const decoder = strict ? new TextDecoder("utf-8", { fatal: true }) : null;
  const consume = (bytes, offset, from = 0, to = bytes.length) => {
    lineNo++;
    const length = to - from;
    const raw = (decoder ? decoder.decode(bytes.subarray(from, to)) : bytes.toString("utf8", from, to)).trim();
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
    if (entries.length + priorRows >= MAX_ENTRIES) throw new Error("Too many session entries for a file preview");
    const { type, id, timestamp } = value;
    const entry = { type, id, timestamp, [position]: { offset, length } };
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
      if (!strict && (m.role === "user" || m.role === "assistant")) {
        if (length >= CHUNK && Array.isArray(m.content) && m.content.some(b => b?.type === "image")) {
          entry[position].images = imageSpans(bytes.subarray(from, to));
        }
        const text = clipPreview(textOf(m).trim(), perMessage);
        entry.chars = text.length;
        // The selected window is already bounded. Avoid decoding its
        // messages twice. rememberPreview retains only their positions.
        if (window) entry.previewText = text;
        // Only one excerpt is displayed. A different active branch
        // can reread its first question by position. Keep a detached
        // excerpt for large records to avoid decoding them twice.
        if (text && m.role === "user" && (!excerpt || length >= CHUNK)) {
          entry.summary = Buffer.from(clipPreview(text, 80)).toString();
          excerpt = true;
        }
      }
    }
    entries.push(entry);
  };
  let carry = [], span = 0, start = 0, last = 0;
  const fd = open(file, observed);
  let stat;
  try {
    // Keep the original nanosecond observation for both file checks.
    // Only the offset index needs numeric sizes and timestamps.
    stat = typeof observed.size === "bigint" ? fs.fstatSync(fd) : observed;
    if (admit && !admit(readHeader(fd, stat.size)?.header ?? null)) return null;
    if (options.window) {
      const actual = readHeader(fd, stat.size)?.header;
      if (actual?.type === "session" && actual.id === options.window.row.id) {
        window = options.window;
        header = actual;
        name = window.row.name || "";
        start = window.offset;
      }
    }
    const usable = !prior?.linear || (options.metadataOnly && (stat.size <= LARGE || prior.stat.size > LARGE) &&
      (index.reuseExcerpt || !prior.linear.hasFirstUser));
    if (hash && prior?.digest && usable && prior.parsed.endsWithNewline && stat.size > prior.stat.size &&
        stat.dev === prior.stat.dev && stat.ino === prior.stat.ino) {
      if (yield* prefixMatches(fd, prior, hash, index.pool)) {
        retained = prior;
        first = prior.first;
        ({ header, leafId, name } = prior.parsed);
        if (prior.linear) priorRows = prior.linear.entryCount;
        else {
          entries = prior.parsed.entries.slice();
          byId = new Map(prior.parsed.byId);
        }
        start = prior.stat.size;
      } else hash = null;
    }
    for (let pos = start; pos < stat.size;) {
      const data = Buffer.allocUnsafe(Math.min(CHUNK, stat.size - pos));
      const n = fs.readSync(fd, data, 0, data.length, pos);
      if (!n) throw new Error("Unexpected end of session file");
      const block = n === data.length ? data : data.subarray(0, n);
      if (hash) {
        hash.update(block);
        if (!pos && n === CHUNK) first = hash.copy().digest("hex");
      }
      last = data[n - 1];
      let line = 0;
      while (line < n) {
        const delimiter = block.indexOf(10, line);
        const end = delimiter < 0 ? n : delimiter;
        span += end - line;
        if (span > MAX_LINE) throw new Error("Session entry exceeds the 64 MiB line limit");
        // Decode complete lines directly from the read buffer. Only
        // split records need a list of fragments and a single join.
        if (delimiter < 0) { carry.push(data.subarray(line, end)); break; }
        if (carry.length) {
          carry.push(data.subarray(line, end));
          consume(Buffer.concat(carry, span), start);
          carry.length = 0;
        } else consume(data, start, line, end);
        span = 0;
        line = end + 1;
        start = pos + line;
        // As with the small-file parser, give dense records a chance
        // to meet the scheduler's time budget within a single chunk.
        if (lineNo % 128 === 0) yield;
      }
      pos += n;
      // Allow another request or a cancellation during a large image record.
      yield options.preview && span >= CHUNK;
    }
    if (span) consume(Buffer.concat(carry, span), start);
    check(fd, observed);
  } finally { fs.closeSync(fd); }
  if (window && (entries.length !== window.rows ||
      entries.reduce((count, entry) => count + (entry.chars ? 1 : 0), 0) !== window.count)) {
    return yield* scan(file, observed, { ...options, window: undefined });
  }
  if (retained?.linear && !continuesBranch(retained, entries, byId, leafId)) {
    // A new leaf, gap or duplicate ID requires the full parent walk.
    index.prior = null;
    return yield* scan(file, observed, options);
  }
  if (!header) throw new Error("Missing Pi session header");
  const parsed = { header, entries, byId, labels, name, leafId, endsWithNewline: last === 10, streamed: true };
  if (index) index.next = { parsed, stat, first, digest: hash?.digest("hex"), retained, window };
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

module.exports = { SessionIndexes, previewWindow, LARGE, sameVersion, check, open, readHeader, contents, readEntry, scan, collect, collectAsync };
