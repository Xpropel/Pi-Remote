"use strict";

const { inspectPage, mayRead } = require("../store/searchPrivacy");
const { FILE_READ_MS } = require("./contract.mjs");
const { ReadFailure } = require("./replies");

/**
 * @import { Location, Device, Scope } from "../store/searchPrivacy"
 * @import { SearchPage } from "./content"
 * @typedef {Awaited<ReturnType<typeof inspectPage>>} Checks
 * @typedef {Pick<import("./queries").Reader, "cancel" | "fail">} Reader
 * @typedef {Pick<import("../catalogRows").LiveSession, "id" | "cwd" | "path" | "fileRevision" | "clearedAt">} Selection
 * @typedef {{rows: Location[]}} Files
 * @typedef {{active: number, pages: Map<string, Batch<SearchPage>>, files: Map<string, Batch<Files>>}} State
 */

/**
 * @template {Files} T
 * @typedef {{controller: AbortController, timer: NodeJS.Timeout, plan: T,
 *   readers: Set<{reader: Reader, submit: (checks: Checks, plan: T) => void}>}} Batch
 */

// Share only file identities and scan state while an inspection is active.
// Every reader retains its own query, result limit, cancellation and checks
// against the current connection and catalog before dispatch and reply.
/** @type {WeakMap<Scope["store"], State>} */
const inspecting = new WeakMap();
const MAX_ACTIVE = 4;
const MAX_WAITERS = 128;

/** @param {Scope} scope */
function stateFor(scope) {
  let state = inspecting.get(scope.store);
  if (!state) inspecting.set(scope.store, state = { active: 0, pages: new Map(), files: new Map() });
  return state;
}

/**
 * @template {Files} T
 * @param {Scope} scope @param {Device} device @param {State} state
 * @param {Map<string, Batch<T>>} jobs @param {string} id @param {T} plan
 */
function start(scope, device, state, jobs, id, plan) {
  if (state.active >= MAX_ACTIVE) throw new ReadFailure("busy", 250);
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); complete("timeout"); }, FILE_READ_MS.inspection);
  timer.unref?.();
  /** @type {Batch<T>} */
  const batch = { controller, readers: new Set(), timer, plan };
  jobs.set(id, batch);
  state.active++;
  // Keep an aborted batch charged until its last file operation unwinds.
  inspectPage(scope, device, plan.rows, controller.signal).then(
    checks => finish(checks),
    () => finish("server_error"),
  );
  return batch;

  /** @param {Checks | "server_error"} result */
  function finish(result) {
    state.active--;
    complete(result);
  }
  /** @param {Checks | "server_error" | "timeout"} result */
  function complete(result) {
    if (jobs.get(id) !== batch) return;
    clearTimeout(timer);
    jobs.delete(id);
    for (const task of batch.readers) {
      try {
        if (typeof result === "string") task.reader.fail(result);
        else task.submit(result, plan);
      } catch (error) {
        task.reader.fail(error instanceof ReadFailure ? error.code : "server_error");
      }
    }
    batch.readers.clear();
  }
}

/**
 * @template {Files} T
 * @param {Scope} scope @param {Device} device @param {Reader} reader @param {State} state
 * @param {Map<string, Batch<T>>} jobs @param {string | [string, number]} key
 * @param {() => T} load @param {(checks: Checks, plan: T) => void} submit
 */
function share(scope, device, reader, state, jobs, key, load, submit) {
  const id = JSON.stringify([scope.accountId, device.id, device.platform, device.sessionPolicy?.revision, key]);
  let found = jobs.get(id);
  if (!found) {
    const plan = load();
    if (!plan.rows.length) return submit(new Map(), plan);
    found = start(scope, device, state, jobs, id, plan);
  }
  const batch = found;
  if (batch.readers.size >= MAX_WAITERS) throw new ReadFailure("busy", 250);
  const task = { reader, submit };
  batch.readers.add(task);
  reader.cancel = () => {
    batch.readers.delete(task);
    if (batch.readers.size || jobs.get(id) !== batch) return;
    clearTimeout(batch.timer);
    jobs.delete(id);
    batch.controller.abort();
  };
}

/**
 * @param {Scope} scope @param {Device} device @param {Reader} reader
 * @param {string} revision @param {number} offset
 * @param {() => SearchPage} load @param {(checks: Checks, page: SearchPage) => void} submit
 */
function inspectSearch(scope, device, reader, revision, offset, load, submit) {
  if (!scope.store?.persist) return submit(new Map(), load());
  const state = stateFor(scope);
  return share(scope, device, reader, state, state.pages, [revision, offset], load, submit);
}

/** @param {Selection} row */
function selectionKey(row) {
  return JSON.stringify([row.id, row.cwd, row.path, row.fileRevision, row.clearedAt || 0]);
}

/**
 * @param {Scope} scope @param {Device} device @param {Reader} reader
 * @param {Selection} row @param {(checks: Checks) => void} submit
 */
function inspectFile(scope, device, reader, row, submit) {
  if (!scope.store?.persist) return submit(new Map());
  const state = stateFor(scope);
  return share(scope, device, reader, state, state.files, selectionKey(row),
    () => ({ rows: [{ id: row.id, cwd: row.cwd }] }), submit);
}

/** @param {Scope} scope @param {Checks | null} checks @param {{id: string}} row */
function checkPlaintext(scope, checks, row) {
  if (!scope.store) return;
  if (!checks || !mayRead(scope, checks, row.id, new Map())) throw new ReadFailure("crypto_required");
}

module.exports = { inspectSearch, inspectFile, checkPlaintext, selectionKey };
