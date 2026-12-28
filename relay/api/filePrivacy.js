"use strict";

const { inspectPage, mayRead } = require("../store/searchPrivacy");
const { FILE_READ_MS } = require("./contract.mjs");
const { ReadFailure } = require("./replies");

/** @typedef {Awaited<ReturnType<typeof inspectPage>>} Checks */

// Probes retain only file identity and scan state. Sharing a probe must
// never share the user query, host response or authority to read a file.
const inspecting = new WeakMap();
const MAX_ACTIVE = 4;
const MAX_WAITERS = 128;

function inspect(scope, device, reader, key, rows, submit) {
  if (!scope.store?.persist || !rows.length) return submit(new Map());
  let state = inspecting.get(scope.store);
  if (!state) inspecting.set(scope.store, state = { active: 0, jobs: new Map() });
  const id = JSON.stringify([scope.accountId, device.id, device.platform, device.sessionPolicy?.revision, key]);
  let batch = state.jobs.get(id);
  if (!batch) {
    if (state.active >= MAX_ACTIVE) throw new ReadFailure("busy", 250);
    const controller = new AbortController();
    const readers = new Set();
    const timer = setTimeout(() => { controller.abort(); complete("timeout"); }, FILE_READ_MS.inspection);
    timer.unref?.();
    batch = { controller, readers, timer };
    state.jobs.set(id, batch);
    state.active++;
    // A cancelled operation may still be unwinding an fs call. Keep it
    // charged against the concurrency limit until the actual work ends.
    inspectPage(scope, device, rows, controller.signal).then(
      checks => finish(null, checks),
      () => finish("server_error"),
    );
    function finish(code, checks) {
      state.active--;
      complete(code, checks);
    }
    function complete(code, checks) {
      if (state.jobs.get(id) !== batch) return;
      clearTimeout(timer);
      state.jobs.delete(id);
      for (const task of readers) {
        try {
          if (code) task.reader.fail(code);
          else task.submit(checks);
        } catch (error) {
          task.reader.fail(error instanceof ReadFailure ? error.code : "server_error");
        }
      }
      readers.clear();
    }
  }
  if (batch.readers.size >= MAX_WAITERS) throw new ReadFailure("busy", 250);
  const task = { reader, submit };
  batch.readers.add(task);
  reader.cancel = () => {
    batch.readers.delete(task);
    if (batch.readers.size || state.jobs.get(id) !== batch) return;
    clearTimeout(batch.timer);
    state.jobs.delete(id);
    batch.controller.abort();
  };
}

function selectionKey(row) {
  return JSON.stringify([row.id, row.cwd, row.path, row.fileRevision, row.clearedAt || 0]);
}

function inspectFile(scope, device, reader, row, submit) {
  return inspect(scope, device, reader, ["file", selectionKey(row)], [row], submit);
}

function checkPlaintext(scope, checks, row) {
  if (!scope.store) return;
  if (!checks || !mayRead(scope, checks, row.id, new Map())) throw new ReadFailure("crypto_required");
}

module.exports = { inspect, inspectFile, checkPlaintext, selectionKey };
