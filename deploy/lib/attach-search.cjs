"use strict";

// Session body search belongs to the computer. The relay supplies a page
// of visible *identities*. Only an acknowledged local file and its current
// authorization can supply content, never a client or relay-provided path.
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { requestId, isContentInput, isContentHits, contentPage, originalSearchOffsets, readContentSearch } = require("./contract.generated.mjs");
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

/**
 * @import { ContentSearch, ContentHit, ContentPage, CatalogPage } from "./contract.generated.mjs"
 * @import { Report, Source, ScanOptions } from "./attach-rows.cjs"
 * @typedef {ContentSearch["files"][number]} Candidate
 * @typedef {Source & {id: string, project: string, row: CatalogPage["sessions"][number]}} Session
 * @typedef {{socket: unknown, controller: AbortController, offered: ReadonlySet<string>}} Read
 * @typedef {Omit<import("../attach.cjs").AttachController, "contentReads" | "publishedSessions" | "manifestBatch"> & {
 *   contentReads: Map<string, Read>, publishedSessions: ReadonlyMap<string, Session>,
 *   manifestBatch: {pageBytes: number} | null
 * }} Controller
 * @typedef {ReturnType<typeof history.forRecords> & {allowed?: ReadonlyMap<string, string>}} Scope
 * @typedef {ReturnType<typeof contentMode>} Mode
 * @typedef {ScanOptions & {signal: AbortSignal, deadline: number, maxBytes: number}} Options
 * @typedef {ReturnType<typeof prepareText>} Prepared
 * @typedef {(entry: unknown, bytes: number, prepared?: Prepared) => boolean | void} Visit
 * @typedef {{visit: Visit, stop: number}} Matcher
 * @typedef {{socket: unknown, batch: Controller["manifestBatch"], selection: ReturnType<typeof history.selection>,
 *   abort: AbortController, readers: Set<Matcher>, deadline: number, pending: Promise<Report>}} Shared
 * @typedef {{bytes: number, skipped?: boolean, partial?: boolean, hit?: ContentHit | null}} Scan
 * @typedef {Scan & {file: Candidate}} Outcome
 * @typedef {{ok: true, data: ContentPage} | {ok: false, code: string}} Result
 */

class SearchError extends Error {
  /** @param {string} code */
  constructor(code) {
    super(code);
    this.code = code;
  }
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function object(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Match the ACK envelope used by session previews. A typed payload,
// device and fresh viewer binding prevent accepting another kind of sealed
// text as a search or using a prior response for a later query.
/** @param {ContentSearch} frame @param {Mode} mode @returns {{text: string, binding?: string}} */
function openQuery(frame, mode) {
  if (typeof frame.query === "string") {
    if (mode.tag !== "plain") throw new SearchError("crypto_required");
    return { text: frame.query };
  }
  if (!mode.key) throw new SearchError("crypto_required");
  /** @type {unknown} */
  let query;
  try {
    query = openAckJson(mode.key, frame.query.ct);
  } catch { throw new SearchError("key_mismatch"); }
  if (!object(query) || query.type !== "search.query" || Object.keys(query).length !== 4 ||
      query.deviceId !== frame.deviceId || typeof query.text !== "string" ||
      !isContentInput({ deviceId: frame.deviceId, limit: frame.limit, query: query.text }) ||
      typeof query.binding !== "string" || !/^[0-9a-f]{32}$/.test(query.binding)) throw new SearchError("bad_args");
  return { binding: query.binding, text: query.text };
}

/** @param {string} text @param {number} start @param {number} length */
function clip(text, start, length) {
  // Drop a clipped leading character without reducing space at the end
  // of a full-width match.
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
  let end = start + length;
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
  return text.slice(start, end);
}

/** @param {unknown} message */
function visibleText(message) {
  if (!object(message) || (message.role !== "user" && message.role !== "assistant")) return "";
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

/** @param {unknown} message */
function prepareText(message) {
  let text = visibleText(message);
  if (!text) return null;
  const partial = text.length > limits.bodySearchEntryTextMax;
  if (partial) text = clip(text, 0, limits.bodySearchEntryTextMax);
  // Match one or more whitespace characters without rewriting a single
  // ordinary space between words. Keep the offsets in normalized text.
  text = text.replace(/\s{2,}|[^\S ]/g, " ");
  return { text, lower: text.toLowerCase(), partial };
}

/** @param {Controller} ctl @param {Candidate} file @param {Scope | null} scope @param {Mode} mode */
function resolve(ctl, file, scope, mode) {
  const found = authorized(ctl, scope, file.id, file.fileRevision, mode);
  if (!("record" in found)) return null;
  /** @type {Session} */
  const record = found.record;
  if (!record?.row.cwd || record.row.cwd.length > 4096 || !record.row.path || record.row.path.length > 4096) return null;
  return record;
}

// Two viewers may be searching the same histories.
// Only join a pending read before its first row. Each matcher keeps
// its own stop position, snippets, cancellation and response binding.
/** @type {WeakMap<Session, Shared>} */
const opening = new WeakMap();

// The frame validator already collected each offered identity. Do not
// create a shared read or another abort controller for disjoint searches.
/** @param {Controller} ctl @param {string} id @param {AbortSignal} signal */
function overlaps(ctl, id, signal) {
  for (const other of ctl.contentReads.values()) {
    if (other.controller.signal !== signal && other.offered.has(id)) return true;
  }
  return false;
}

/** @param {Controller} ctl @param {Session} record @param {Options} options @param {Visit} visit */
async function readRows(ctl, record, options, visit) {
  const size = record.row.sizeBytes;
  if (ctl.contentReads.size < 2 || size > limits.bodySearchLineMaxBytes ||
      size > options.maxBytes || !overlaps(ctl, record.id, options.signal)) return scanRows(record, options, visit);
  const selection = history.selection(ctl);
  let shared = opening.get(record);
  if (!shared || shared.socket !== ctl.ws || shared.batch !== ctl.manifestBatch || shared.selection !== selection ||
      shared.abort.signal.aborted || shared.deadline > options.deadline || options.deadline - shared.deadline > JOIN_WINDOW_MS) {
    const abort = new AbortController();
    /** @type {Set<Matcher>} */
    const readers = new Set();
    const leave = () => { if (opening.get(record)?.readers === readers) opening.delete(record); };
    let first = true;
    const pending = scanRows(record, { ...options, signal: abort.signal }, (row, bytes) => {
      // Only the current row is shared. Each search retains its own
      // match count, excerpts, byte limit and stopping position.
      const prepared = !first && readers.size > 1 && object(row) && row.type === "message" ? prepareText(row.message) : undefined;
      if (first) { first = false; leave(); }
      let more = false;
      for (const reader of readers) {
        if (reader.stop) continue;
        if (reader.visit(row, bytes, prepared) === false) reader.stop = bytes;
        else more = true;
      }
      return more;
    }).finally(leave);
    shared = { socket: ctl.ws, batch: ctl.manifestBatch, selection, abort, readers, pending, deadline: options.deadline };
    opening.set(record, shared);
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

/**
 * @param {Controller} ctl @param {Session} record @param {Candidate} file
 * @param {string} needle @param {Scope | null} scope @param {Options} options @returns {Promise<Scan>}
 */
async function scanOne(ctl, record, file, needle, scope, options) {
  const { row } = record;
  /** @type {ContentHit["snippets"]} */
  const snippets = [];
  let matchCount = 0, header = false, invalid = false, partial = false;
  const report = await readRows(ctl, record, options, (entry, _bytes, prepared) => {
    if (!header) {
      if (!object(entry) || entry.type !== "session" || entry.id !== row.id) return false;
      // A project-scoped catalog publishes the pinned workspace spelling.
      // Accept a different spelling only through the same header and
      // source checks that admitted the file to that exact project.
      if (entry.cwd !== row.cwd && (!scope || scope.allowed?.get(record.project) !== row.cwd ||
          history.headerProject(record.file, scope, entry) !== record.project)) return false;
      header = true;
      return;
    }
    if (!object(entry)) return;
    if (entry.type === "session") { invalid = true; return false; }
    if (entry.type !== "message") return;
    const body = prepared === undefined ? prepareText(entry.message) : prepared;
    if (!body) return;
    if (body.partial) partial = true;
    const { text, lower } = body;
    const at = lower.indexOf(needle);
    if (at < 0) return;
    matchCount++;
    if (snippets.length < limits.bodySearchSnippetsPerSession) {
      const offset = originalSearchOffsets(text, lower);
      const start = offset(at);
      const end = offset(at + needle.length, true);
      const before = Math.max(0, Math.min(60, limits.bodySearchSnippetChars - (end - start)));
      const excerpt = clip(text, Math.max(0, start - before), limits.bodySearchSnippetChars).trim();
      if (excerpt) snippets.push({ text: excerpt, ...(typeof entry.id === "string" && validId(entry.id) && { entryId: entry.id }) });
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

/** @param {Controller} ctl @param {ContentSearch} frame @param {AbortSignal} signal @returns {Promise<ContentPage>} */
async function run(ctl, frame, signal) {
  const mode = contentMode(ctl);
  const { text, binding } = openQuery(frame, mode);
  const needle = text.replace(/\s+/g, " ").toLowerCase();
  const deadline = performance.now() + Math.min(BUDGET_MS, limits.bodySearchDeadlineMs);
  /** @type {Outcome[]} */
  const checked = [];
  let remaining = limits.bodySearchBytesMax;
  let payload = Math.min(524288, ctl.manifestBatch?.pageBytes || 524288);
  if (mode.key) payload = Math.floor(payload * 0.75);
  payload -= 512;
  /** @param {Candidate[]} files */
  const scopeFor = files => files.length ? history.forRecords(ctl,
    files.map(file => ctl.publishedSessions.get(file.id))) : null;
  const scope = scopeFor(frame.files);
  let hits = 0, index = 0;
  // Position and pagination follow the offered order even if reads
  // finish out of order. Do not start more jobs than remaining hits.
  page: while (index < frame.files.length && hits < frame.limit) {
    signal.throwIfAborted();
    if (checked.length && (remaining <= 0 || performance.now() >= deadline)) break;
    /** @type {(Outcome | Promise<Outcome>)[]} */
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
  /** @type {ContentPage["results"]} */
  const results = mode.key ? {
    enc: 1, ct: sealAckText(mode.key, JSON.stringify({
      type: "search.results", deviceId: frame.deviceId, binding, results: hitsOut,
    })),
  } : hitsOut;
  const data = { scannedFiles, skippedFiles, partialFiles, results };
  if (!contentPage.is(data)) throw new SearchError("payload_too_large");
  return data;
}

/** @param {Controller} ctl @param {{deviceId: string, requestId: string}} [frame] */
function cancel(ctl, frame) {
  if (frame && frame.deviceId !== ctl.deviceId) return;
  for (const [id, read] of ctl.contentReads) {
    if (frame && (read.socket !== ctl.ws || frame.requestId !== id)) continue;
    ctl.contentReads.delete(id);
    read.controller.abort();
  }
}

/** @param {Controller} ctl @param {unknown} input */
async function search(ctl, input) {
  if (!object(input)) return;
  const id = input.requestId;
  const { deviceId } = ctl;
  if (!ctl.authed || input.deviceId !== deviceId || !requestId.is(id)) return;
  /** @param {Result} status */
  const reply = status => ctl.send({ type: "content_result", deviceId, requestId: id, ...status });
  if (ctl.contentReads.has(id)) return;
  const decoded = readContentSearch(input);
  if (!decoded) { reply({ ok: false, code: "bad_args" }); return; }
  const { frame, offered } = decoded;
  if (ctl.contentReads.size >= MAX_ACTIVE) { reply({ ok: false, code: "busy" }); return; }
  const read = { socket: ctl.ws, controller: new AbortController(), offered };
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
