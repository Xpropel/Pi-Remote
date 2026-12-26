"use strict";
const { contentPage } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { limits } = require("../protocol.json");
const { visibleSessions, pageStart } = require("../sessionPages");

function snapshot({ index, rooms, accountId }, device) {
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  return visibleSessions(index, rooms, accountId, device.id, device.platform);
}

function candidates(scope, view, start, sealed) {
  const files = [], offsets = [];
  let end = start;
  for (const row of view.store.scan(start, limits.bodySearchFilesMax, view.hidden)) {
    const position = end++;
    // Migrated metadata is useful for display. The computer must first
    // confirm a file version before its content can be searched.
    if (!row.fileRevision) continue;
    if (!sealed && (row.firstMessageEnc || scope.store.encInfo(row.id))) continue;
    files.push({ id: row.id, fileRevision: row.fileRevision, clearedAt: row.clearedAt || 0 });
    offsets.push(position);
  }
  return { files, offsets, end };
}

// An untrusted computer must never advance a cursor beyond the offered
// candidates. For sealed results membership is checked by the two clients
// holding the content key. The relay has access to counts only.
function finish(scope, device, job, data) {
  if (!contentPage.is(data) || job.sealed === Array.isArray(data.results)) return;
  const consumed = data.scannedFiles + data.partialFiles + data.skippedFiles;
  if ((consumed === 0 && job.files.length) || consumed > job.files.length) return;
  const view = snapshot(scope, device);
  if (job.revision !== view.revision) throw new ReadFailure("stale_cursor");
  if (!job.sealed) {
    if (device.requiresSealedContent !== false) throw new ReadFailure("crypto_required");
    if (data.results.length > job.limit || data.results.length > consumed - data.skippedFiles) return;
    const allowed = new Map(job.files.slice(0, consumed).map(row => [row.id, row]));
    for (const hit of data.results) {
      const expected = allowed.get(hit.id);
      if (!expected || hit.clearedAt !== expected.clearedAt || hit.fileRevision !== expected.fileRevision ||
          view.store.read(hit.id)?.path !== hit.session) return;
      if (scope.store.encInfo(hit.id)) throw new ReadFailure("crypto_required");
      allowed.delete(hit.id);
    }
  }
  // Count ignored catalog rows only through the first unconsumed file.
  // The next page resumes at that file even when there were no matches.
  const end = job.offsets[consumed] ?? job.end;
  const skippedFiles = data.skippedFiles + end - job.start - consumed;
  const nextCursor = end < view.total ? view.revision + "." + end : null;
  return {
    ...data, skippedFiles, deviceId: device.id, revision: view.revision, nextCursor, totalFiles: view.total,
    truncated: !!(nextCursor || skippedFiles || data.partialFiles),
  };
}

function searchContent(scope, params, reader) {
  const { host, accountId, config } = scope;
  const device = host.select(accountId, params.deviceId);
  const sealed = typeof params.query !== "string";
  if (!sealed && (scope.keyAuth || device.requiresSealedContent !== false || config.cryptoPlaintextRooms === "deny")) {
    throw new ReadFailure("crypto_required");
  }
  const view = snapshot(scope, device);
  const start = pageStart(params.cursor, view);
  const limit = params.limit ?? limits.bodySearchResultsMax;
  const job = { ...candidates(scope, view, start, sealed), limit, sealed, start, revision: view.revision };
  host.request({
    device, type: "content_search", result: "content_result", cancel: "content_cancel", timeout: 12000,
    params: { files: job.files, limit, query: params.query },
  }, reader, finish.bind(null, scope, device, job));
}

module.exports = { searchContent };
