"use strict";

// Session body search belongs to the computer. The relay supplies a page
// of visible *identities*. Only an acknowledged local file and its current
// authorization can supply content, never a client or relay-provided path.
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { requestId, isContentInput, isContentHits, contentPage, originalSearchOffsets } = require("./contract.generated.mjs");
const { PROTOCOL } = require("./attach-env.cjs");
const { openAckJson, sealAckText } = require("./attach-launch.cjs");
const { validId, contentMode, schedule, authorized } = require("./attach-library.cjs");
const { scanRows } = require("./attach-rows.cjs");
const history = require("./session-folders.cjs");
const limits = PROTOCOL.limits;
const MAX_ACTIVE = 2;
const READ_AHEAD = 4;
const SMALL = 64 * 1024;
const JOIN_WINDOW_MS = 100;
const BUDGET_MS = 8000;

class SearchError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function queryOk(frame, query) {
  return isContentInput({ deviceId: frame.deviceId, limit: frame.limit, query });
}

function validate(frame) {
  if (Object.keys(frame).length !== 6 || !Number.isSafeInteger(frame.limit) || !queryOk(frame, frame.query) ||
      !Array.isArray(frame.files) || frame.files.length > limits.bodySearchFilesMax) return false;
  const seen = new Set();
  for (const file of frame.files) {
    if (!file || typeof file !== "object" || Object.keys(file).length !== 3 ||
        !validId(file.id) || seen.has(file.id) || !Number.isSafeInteger(file.clearedAt) || file.clearedAt < 0 ||
        typeof file.fileRevision !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(file.fileRevision)) return false;
    seen.add(file.id);
  }
  return true;
}

// Match the ACK envelope used by session previews. A typed payload,
// device and fresh viewer binding prevent accepting another kind of sealed
// text as a search or using a prior response for a later query.
function openQuery(frame, mode) {
  if (typeof frame.query === "string") {
    if (mode.tag !== "plain") throw new SearchError("crypto_required");
    return { text: frame.query };
  }
  if (!mode.key) throw new SearchError("crypto_required");
  let query;
  try {
    query = openAckJson(mode.key, frame.query.ct);
  } catch { throw new SearchError("key_mismatch"); }
  if (query?.type !== "search.query" || Object.keys(query).length !== 4 ||
      query.deviceId !== frame.deviceId || typeof query.text !== "string" || !queryOk(frame, query.text) ||
      typeof query.binding !== "string" || !/^[0-9a-f]{32}$/.test(query.binding)) throw new SearchError("bad_args");
  return query;
}

function clip(text, start, length) {
  // Drop a clipped leading character without reducing space at the end
  // of a full-width match.
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  let end = start + length;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

function visibleText(message) {
  if (message?.role !== "user" && message?.role !== "assistant") return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  let text = "";
  for (const part of message.content) {
    if (part?.type !== "text" || typeof part.text !== "string" || !part.text) continue;
    text += (text ? "\n" : "") + part.text;
    if (text.length > limits.bodySearchEntryTextMax) break;
  }
  return text;
}

function resolve(ctl, file, scope, mode) {
  const { record } = authorized(ctl, scope, file.id, file.fileRevision, mode);
  if (!record?.row.cwd || record.row.cwd.length > 4096 || !record.row.path || record.row.path.length > 4096) return null;
  return record;
}

// Two viewers may be searching the same attachment-heavy histories.
// Only join a pending read before its first row. Each matcher keeps
// its own stop position, snippets, cancellation and response binding.
const opening = new WeakMap();

async function readRows(ctl, record, options, visit) {
  const size = record.row.sizeBytes;
  if (ctl.contentReads.size < 2 || size <= SMALL || size > limits.bodySearchLineMaxBytes ||
      size > options.maxBytes) return scanRows(record, options, visit);
  const selection = history.selection(ctl);
  let shared = opening.get(record);
  if (!shared || shared.socket !== ctl.ws || shared.batch !== ctl.manifestBatch || shared.selection !== selection ||
      shared.abort.signal.aborted || shared.deadline > options.deadline || options.deadline - shared.deadline > JOIN_WINDOW_MS) {
    shared = { socket: ctl.ws, batch: ctl.manifestBatch, selection, abort: new AbortController(),
      deadline: options.deadline, readers: new Set() };
    opening.set(record, shared);
    const leave = () => { if (opening.get(record) === shared) opening.delete(record); };
    let first = true;
    shared.pending = scanRows(record, { ...options, signal: shared.abort.signal }, (row, bytes) => {
      if (first) { first = false; leave(); }
      let more = false;
      for (const reader of shared.readers) {
        if (reader.stop) continue;
        if (reader.visit(row) === false) reader.stop = bytes;
        else more = true;
      }
      return more;
    }).finally(leave);
  }
  const reader = { visit, stop: 0 };
  shared.readers.add(reader);
  const cancel = () => {
    shared.readers.delete(reader);
    if (!shared.readers.size) {
      if (opening.get(record) === shared) opening.delete(record);
      shared.abort.abort();
    }
  };
  if (options.signal.aborted) cancel();
  else options.signal.addEventListener("abort", cancel, { once: true });
  try {
    const report = await shared.pending;
    return reader.stop ? { bytes: reader.stop, partial: true } : report;
  } finally {
    options.signal.removeEventListener("abort", cancel);
    shared.readers.delete(reader);
  }
}

async function scanOne(ctl, record, file, needle, scope, options) {
  const { row } = record;
  const snippets = [];
  let matchCount = 0, header = false, invalid = false, partial = false;
  const report = await readRows(ctl, record, options, entry => {
    if (!header) {
      if (entry?.type !== "session" || entry.id !== row.id) return false;
      // A project-scoped catalog publishes the pinned workspace spelling.
      // Accept a different spelling only through the same header and
      // source checks that admitted the file to that exact project.
      if (entry.cwd !== row.cwd && (scope.allowed?.get(record.project) !== row.cwd ||
          history.headerProject(record.file, scope, entry) !== record.project)) return false;
      header = true;
      return;
    }
    if (entry?.type === "session") { invalid = true; return false; }
    if (entry?.type !== "message") return;
    let text = visibleText(entry.message);
    if (text.length > limits.bodySearchEntryTextMax) {
      text = clip(text, 0, limits.bodySearchEntryTextMax);
      partial = true;
    }
    if (!text) return;
    text = text.replace(/\s+/g, " ");
    const lower = text.toLowerCase();
    const at = lower.indexOf(needle);
    if (at < 0) return;
    matchCount++;
    if (snippets.length < limits.bodySearchSnippetsPerSession) {
      const offset = originalSearchOffsets(text, lower);
      const start = offset(at);
      const end = offset(at + needle.length, true);
      const before = Math.max(0, Math.min(60, limits.bodySearchSnippetChars - (end - start)));
      const excerpt = clip(text, Math.max(0, start - before), limits.bodySearchSnippetChars).trim();
      if (excerpt) snippets.push({ text: excerpt, ...(validId(entry.id) && { entryId: entry.id }) });
    }
    if (matchCount === limits.bodySearchMatchesPerSession) return false;
  });
  if (!header || invalid) return { bytes: report.bytes, skipped: true };
  const hit = snippets.length ? {
    id: row.id, fileRevision: file.fileRevision, clearedAt: file.clearedAt, session: row.path, title: clip(row.name?.trim() || row.id, 0, 256),
    cwd: row.cwd, mtime: row.updatedAt, matchCount, snippets,
  } : null;
  return { bytes: report.bytes, partial: partial || report.partial, hit };
}

async function run(ctl, frame, signal) {
  const mode = contentMode(ctl);
  const { text, binding } = openQuery(frame, mode);
  const needle = text.replace(/\s+/g, " ").toLowerCase();
  const deadline = performance.now() + Math.min(BUDGET_MS, limits.bodySearchDeadlineMs);
  const checked = [];
  let remaining = limits.bodySearchBytesMax;
  let payload = Math.min(524288, ctl.manifestBatch?.pageBytes || 524288);
  if (mode.key) payload = Math.floor(payload * 0.75);
  payload -= 512;
  const scopeFor = files => files.length ? history.forRecords(ctl,
    files.map(file => ctl.publishedSessions.get(file.id))) : null;
  const scope = scopeFor(frame.files);
  let hits = 0, index = 0;
  // Position and pagination follow the offered order even if reads
  // finish out of order. Do not start more jobs than remaining hits.
  page: while (index < frame.files.length && hits < frame.limit) {
    signal.throwIfAborted();
    if (checked.length && (remaining <= 0 || performance.now() >= deadline)) break;
    const batch = [];
    let budget = remaining;
    do {
      const file = frame.files[index];
      const record = resolve(ctl, file, scope, mode);
      if (!record) {
        batch.push({ file, skipped: true, bytes: 0 });
        index++;
        continue;
      }
      const bytes = record.row.sizeBytes;
      // A first oversized file can supply a partial result. Keep large
      // rows isolated and reserve each small file's full size up front.
      if ((batch.length && bytes > SMALL) || (index && bytes > budget)) break;
      const data = scanOne(ctl, record, file, needle, scope, {
        signal, deadline, maxBytes: budget, maxLineBytes: limits.bodySearchLineMaxBytes,
        skipImageData: true, fullLineLimit: true,
      });
      batch.push(data.then(part => ({ file, ...part }), () => ({ file, skipped: true, bytes })));
      index++;
      budget -= bytes;
      if (bytes > SMALL) break;
    } while (index < frame.files.length && batch.length < READ_AHEAD && hits + batch.length < frame.limit &&
      budget > 0 && performance.now() < deadline);
    if (!batch.length) break;
    const parts = await Promise.all(batch);
    signal.throwIfAborted();
    for (const part of parts) {
      remaining -= part.bytes;
      if (part.hit) {
        payload -= Buffer.byteLength(JSON.stringify(part.hit)) + 1;
        if (payload < 0) {
          if (!checked.length) throw new SearchError("payload_too_large");
          break page;
        }
        hits++;
      }
      checked.push(part);
    }
  }
  signal.throwIfAborted();
  if (contentMode(ctl).tag !== mode.tag) throw new SearchError("key_mismatch");
  const freshScope = scopeFor(checked.map(part => part.file));
  let scannedFiles = 0, skippedFiles = 0, partialFiles = 0;
  const hitsOut = [];
  for (const part of checked) {
    if (part.skipped || !resolve(ctl, part.file, freshScope, mode)) { skippedFiles++; continue; }
    if (part.partial) partialFiles++;
    else scannedFiles++;
    if (part.hit) hitsOut.push(part.hit);
  }
  if (skippedFiles) schedule(ctl);
  if (!isContentHits(hitsOut)) throw new SearchError("internal");
  const results = mode.key ? {
    enc: 1, ct: sealAckText(mode.key, JSON.stringify({
      type: "search.results", deviceId: frame.deviceId, binding, results: hitsOut,
    })),
  } : hitsOut;
  const data = { scannedFiles, skippedFiles, partialFiles, results };
  if (!contentPage.is(data)) throw new SearchError("payload_too_large");
  return data;
}

function cancel(ctl, frame) {
  if (frame && frame.deviceId !== ctl.deviceId) return;
  for (const [id, read] of ctl.contentReads) {
    if (frame && (read.socket !== ctl.ws || frame.requestId !== id)) continue;
    ctl.contentReads.delete(id);
    read.controller.abort();
  }
}

async function search(ctl, frame) {
  const id = frame.requestId;
  const { deviceId } = ctl;
  if (!ctl.authed || frame.deviceId !== deviceId || !requestId.is(id)) return;
  const reply = status => ctl.send({ type: "content_result", deviceId, requestId: id, ...status });
  if (ctl.contentReads.has(id)) return;
  if (!validate(frame)) { reply({ ok: false, code: "bad_args" }); return; }
  if (ctl.contentReads.size >= MAX_ACTIVE) { reply({ ok: false, code: "busy" }); return; }
  const read = { socket: ctl.ws, controller: new AbortController() };
  ctl.contentReads.set(id, read);
  const current = () => ctl.authed && !ctl.closing && ctl.ws === read.socket && ctl.contentReads.get(id) === read;
  try {
    await yieldTurn();
    if (!current()) return;
    const data = await run(ctl, frame, read.controller.signal);
    if (current()) reply({ ok: true, data });
  } catch (error) {
    if (current()) reply({ ok: false, code: error instanceof SearchError ? error.code : "internal" });
  } finally {
    if (ctl.contentReads.get(id) === read) ctl.contentReads.delete(id);
  }
}

module.exports = { search, cancel };
