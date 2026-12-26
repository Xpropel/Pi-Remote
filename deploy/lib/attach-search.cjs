"use strict";

// Session body search belongs to the computer. The relay supplies a page
// of visible *identities*. Only an acknowledged local file and its current
// authorization can supply content, never a client or relay-provided path.
const { setImmediate: yieldTurn } = require("node:timers/promises");
const { requestId, isContentInput, isContentHits, contentPage } = require("./contract.generated.mjs");
const { PROTOCOL } = require("./attach-env.cjs");
const { openAckJson, sealAckText } = require("./attach-launch.cjs");
const { validId, contentMode, schedule, authorized } = require("./attach-library.cjs");
const { scanRows } = require("./attach-rows.cjs");
const history = require("./session-folders.cjs");
const limits = PROTOCOL.limits;
const MAX_ACTIVE = 2;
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
  if (start && /[\uDC00-\uDFFF]/.test(text.charAt(start))) start--;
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

async function scanOne(record, file, needle, options) {
  const { row } = record;
  const snippets = [];
  let matchCount = 0, header = false, invalid = false, partial = false;
  const report = await scanRows(record, options, entry => {
    if (!header) {
      if (entry?.type !== "session" || entry.id !== row.id || entry.cwd !== row.cwd) return false;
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
      const before = Math.min(60, limits.bodySearchSnippetChars - needle.length);
      // A folded character can occupy multiple code units. In that rare
      // case use folded text so the selected excerpt still contains the hit.
      const source = lower.length === text.length ? text : lower;
      const excerpt = clip(source, Math.max(0, at - before), limits.bodySearchSnippetChars).trim();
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
  const scope = history.folders(ctl);
  let hits = 0;
  for (const file of frame.files) {
    signal.throwIfAborted();
    if (hits >= frame.limit || (checked.length && (remaining <= 0 || performance.now() >= deadline))) break;
    const record = resolve(ctl, file, scope, mode);
    if (!record) {
      checked.push({ file, skipped: true });
      continue;
    }
    // An oversized first file can still give a useful partial result.
    // Otherwise leave it intact for the next page.
    if (checked.length && record.row.sizeBytes > remaining) break;
    let part;
    try {
      part = await scanOne(record, file, needle, {
        signal, deadline, maxBytes: remaining, maxLineBytes: limits.bodySearchLineMaxBytes,
      });
    } catch {
      signal.throwIfAborted();
      checked.push({ file, skipped: true });
      remaining -= record.row.sizeBytes;
      continue;
    }
    remaining -= part.bytes;
    if (part.hit) {
      payload -= Buffer.byteLength(JSON.stringify(part.hit)) + 1;
      if (payload < 0) {
        if (!checked.length) throw new SearchError("payload_too_large");
        break;
      }
      hits++;
    }
    checked.push({ file, ...part });
  }
  signal.throwIfAborted();
  if (contentMode(ctl).tag !== mode.tag) throw new SearchError("key_mismatch");
  const freshScope = history.folders(ctl);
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
