"use strict";
const { contentPage } = require("./contract.mjs");
const { ReadFailure } = require("./replies");
const { limits } = require("../protocol.json");
const { visibleSessions, pageStart } = require("../sessionPages");
const { inspectPage, mayRead } = require("../store/searchPrivacy");
const { validCiphertext } = require("../protectedPayload");
const { contentGrant } = require("./settings");

// Readers searching different terms in the same page can share the
// policy check. The term, response and cancellation remain independent.
const inspecting = new WeakMap();

function snapshot({ index, rooms, accountId }, device) {
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  return visibleSessions(index, rooms, accountId, device.id, device.platform);
}

function candidates(view, start, sealed) {
  // Close the SQLite iterator now. Neither an async file probe nor
  // network activity may keep a catalog read transaction open.
  const rows = [];
  let end = start;
  for (const row of view.store.scan(start, limits.bodySearchFilesMax, view.hidden)) {
    const position = end++;
    if (row.fileRevision && (sealed || !row.firstMessageEnc)) {
      rows.push({ id: row.id, cwd: row.cwd, path: row.path, fileRevision: row.fileRevision, clearedAt: row.clearedAt || 0, position });
    }
  }
  return { rows, end };
}

function inspect(scope, device, reader, page, submit) {
  let pending = inspecting.get(scope.store);
  if (!pending) inspecting.set(scope.store, pending = new Map());
  const id = JSON.stringify([scope.accountId, device.id, page.revision, page.start]);
  let batch = pending.get(id);
  if (!batch) {
    if (pending.size >= 4) throw new ReadFailure("busy", 250);
    const controller = new AbortController();
    const readers = new Set();
    batch = { controller, readers };
    pending.set(id, batch);
    inspectPage(scope, device, page.rows, controller.signal).then(
      checks => complete(null, checks),
      () => complete("server_error"),
    );
    function complete(code, checks) {
      if (pending.get(id) !== batch) return;
      pending.delete(id);
      for (const task of readers) {
        try {
          if (code) task.reader.fail(code);
          else task.submit(checks);
        } catch (error) {
          task.reader.fail(error instanceof ReadFailure ? error.code : "server_error");
        }
      }
    }
  }
  const task = { reader, submit };
  batch.readers.add(task);
  reader.cancel = () => {
    batch.readers.delete(task);
    if (batch.readers.size || pending.get(id) !== batch) return;
    pending.delete(id);
    batch.controller.abort();
  };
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
  job.verify?.();
  if (job.sealed && !validCiphertext(data.results.ct, 524288)) return;
  if (!job.sealed) {
    const directories = new Map();
    if (device.requiresSealedContent !== false) throw new ReadFailure("crypto_required");
    if (data.results.length > job.limit || data.results.length > consumed - data.skippedFiles) return;
    const allowed = new Map(job.files.slice(0, consumed).map(row => [row.id, row]));
    for (const hit of data.results) {
      const expected = allowed.get(hit.id);
      if (!expected || hit.clearedAt !== expected.clearedAt || hit.fileRevision !== expected.fileRevision ||
          expected.path !== hit.session || expected.cwd !== hit.cwd) return;
      if (!mayRead(scope, job.checks, hit.id, directories)) throw new ReadFailure("crypto_required");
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

function searchContent(scope, socket, params, reader) {
  const { host, accountId, config } = scope;
  const device = host.select(accountId, params.deviceId);
  const sealed = typeof params.query !== "string";
  if (!sealed && (scope.keyAuth || device.requiresSealedContent !== false || config.cryptoPlaintextRooms === "deny")) {
    throw new ReadFailure("crypto_required");
  }
  const verify = sealed ? contentGrant(socket, device) : null;
  if (sealed && !validCiphertext(params.query.ct, 4096)) throw new ReadFailure("bad_args");
  const view = snapshot(scope, device);
  const start = pageStart(params.cursor, view);
  const limit = params.limit ?? limits.bodySearchResultsMax;
  const page = { ...candidates(view, start, sealed), start, revision: view.revision };
  const owner = device.conn;
  function submit(checks) {
    const current = host.select(accountId, device.id);
    if (current !== device || current.conn !== owner) throw new ReadFailure("device_offline");
    if (device.accessFailed || scope.index.sessionPolicy(accountId, device.id)?.revision !== params.accessRevision) {
      throw new ReadFailure("access_changed");
    }
    if (!sealed && device.requiresSealedContent !== false) throw new ReadFailure("crypto_required");
    if (scope.rooms.catalogImports?.committing.has(device.id) ||
        page.revision !== snapshot(scope, device).revision) throw new ReadFailure("stale_cursor");

    const directories = new Map();
    const files = [];
    let end = page.end;
    for (const row of page.rows) {
      if (checks.get(row.id)?.deferred) { end = row.position; break; }
      if (sealed || mayRead(scope, checks, row.id, directories)) files.push(row);
    }
    const job = {
      verify, checks, files, limit, sealed, start, end, revision: page.revision, offsets: files.map(row => row.position),
    };
    const accept = finish.bind(null, scope, device, job);
    if (!sealed && !files.length) {
      return reader.reply(accept({ results: [], scannedFiles: 0, skippedFiles: 0, partialFiles: 0 }));
    }
    host.request({
      device, type: "content_search", result: "content_result", cancel: "content_cancel", timeout: 12000,
      params: { files: files.map(({ id, fileRevision, clearedAt }) => ({ id, fileRevision, clearedAt })), limit, query: params.query },
    }, reader, accept);
  }
  if (sealed || !scope.store.persist || !page.rows.length) return submit(new Map());
  inspect(scope, device, reader, page, submit);
}

module.exports = { searchContent };
