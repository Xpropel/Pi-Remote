"use strict";

const { prepareText, sendPrepared } = require("./wire");
const { success } = require("./api/replies");

// These are already pruned viewer projections. Never compare raw rooms,
// cache auth metadata, or derive one capability group's patch from another.
const KEYS = { rooms: "id", devices: "id", inbox: "key" };
const BUDGET = 16 * 1024 * 1024;
/**
 * @typedef {keyof typeof KEYS} Collection
 * @typedef {Record<string, unknown>} Row
 * @typedef {{rooms?: Row[], devices?: Row[], inbox?: Row[], cleanupPending?: boolean, type?: string, transportLimited?: boolean}} Projection
 * @typedef {{id: string, op: "roster.get"}} Request
 * @typedef {import("./wire").Outbound & {_rosterRev?: number}} Viewer
 * @typedef {ReturnType<typeof prepareText>} Payload
 * @typedef {Map<string, string>} Rows
 * @typedef {{users: number, rev: number, bytes: number, contentBytes: number, cleanupPending?: boolean,
 *   rooms?: Rows, devices?: Rows, inbox?: Rows}} Baseline
 * @typedef {{upsert: Row[], removed: string[], order?: string[]}} Change
 */
const collections = /** @type {Collection[]} */ (Object.keys(KEYS));

/**
 * @param {Projection} frame @param {number} rev @param {number} available
 * @param {boolean} measure Whether the caller can skip encoding the full snapshot.
 */
function project(frame, rev, available, measure) {
  if (frame.transportLimited) return null;
  /** @type {Baseline} */
  const snapshot = { cleanupPending: frame.cleanupPending, rev, users: 0, bytes: 0, contentBytes: 0 };
  for (const name of collections) {
    const key = KEYS[name];
    const input = frame[name];
    if (input === undefined && name === "inbox") continue;
    if (!Array.isArray(input)) return null;
    const rows = snapshot[name] = new Map();
    for (const row of input) {
      const id = row?.[key];
      if (typeof id !== "string" || !id || rows.has(id)) return null;
      // Preserve nested values at this revision even when the host edits
      // them in place. Cache cost and UTF-8 wire length are different.
      const value = JSON.stringify(row);
      if (typeof value !== "string") return null;
      snapshot.bytes += 96 + 2 * (value.length + id.length);
      if (snapshot.bytes > available) return null;
      if (measure) snapshot.contentBytes += Buffer.byteLength(value) + (rows.size ? 1 : 0);
      rows.set(id, value);
    }
  }
  return snapshot;
}

/** @param {Rows} before @param {Rows} after @param {Row[]} rows @returns {Change | undefined} */
function changes(before, after, rows) {
  /** @type {string[]} */
  const removed = [];
  const upsert = [];
  // A patch preserves the order of retained IDs, then appends new IDs.
  // Walk that order once without allocating it on every heartbeat.
  const keys = before.keys();
  function retained() {
    for (const id of keys) {
      if (after.has(id)) return id;
      removed.push(id);
    }
  }
  let expected = retained();
  let reordered = false;
  let i = 0;
  for (const [id, value] of after) {
    const prior = before.get(id);
    if (prior === undefined) {
      if (expected !== undefined) reordered = true;
    } else {
      if (expected !== id) reordered = true;
      expected = retained();
    }
    if (prior !== value) upsert.push(rows[i]);
    i++;
  }
  if (reordered) return { upsert, removed, order: [...after.keys()] };
  if (upsert.length || removed.length) return { upsert, removed };
}

/**
 * Return null for an unchanged projection, undefined for a full snapshot.
 * @param {Baseline} before @param {Baseline} after @param {Projection} frame @param {number} bytes
 */
function delta(before, after, frame, bytes) {
  /** @type {Partial<Record<Collection, Change>> & {kind: "changes", baseRev: number, rosterRev: number, cleanupPending?: boolean}} */
  const patch = { kind: "changes", baseRev: before.rev, rosterRev: after.rev };
  let changed = false;
  for (const name of collections) {
    const prior = before[name], next = after[name], rows = frame[name];
    if (!prior && !next) continue;
    if (!prior || !next || !rows) return;
    const change = changes(prior, next, rows);
    if (!change) continue;
    changed = true;
    patch[name] = change;
  }
  if (before.cleanupPending !== after.cleanupPending) {
    if (after.cleanupPending === undefined) return;
    patch.cleanupPending = after.cleanupPending;
    changed = true;
  }
  if (!changed) return null;
  const data = prepareText(JSON.stringify({ type: "update", op: "roster", data: patch }));
  return data.bytes < bytes ? data : undefined;
}

/** @param {Projection} frame @param {number} rosterRev */
function update(frame, rosterRev) {
  return { type: "update", op: "roster", data: { kind: "snapshot", ...frame, rosterRev } };
}

class RosterPublisher {
  /** @param {{viewerMaxBufferBytes: number}} config @param {number} [budget] */
  constructor(config, budget = BUDGET) {
    this.config = config;
    this.budget = budget;
    this.bytes = 0;
    this.sequence = 0;
    /** @type {WeakMap<Viewer, Baseline>} */
    this.baselines = new WeakMap();
  }

  /** @param {Viewer} socket */
  forget(socket) {
    const view = this.baselines.get(socket);
    if (!view) return;
    this.baselines.delete(socket);
    if (!--view.users) this.bytes -= view.bytes;
  }

  /**
   * Seed a complete base on login or an explicit read. Subsequent
   * broadcasts share one serialized change set per distinct base.
   * @param {Viewer[]} connections @param {Projection} frame @param {Request} [request]
   */
  publish(connections, frame, request) {
    if (!connections.length) return;
    const rosterRev = ++this.sequence;
    const login = frame.type === "auth_result";
    const incremental = !login && !request && connections.some(socket => this.baselines.has(socket));
    /** @type {Payload | undefined} */
    let full;
    function snapshot() {
      if (full === undefined) {
        full = prepareText(JSON.stringify(login ? { ...frame, rosterRev } : request ? success(request, { ...frame, rosterRev })
          : update(frame, rosterRev)));
      }
      return full;
    }

    const limit = this.config.viewerMaxBufferBytes;
    let next = !incremental && snapshot().bytes > limit
      ? null : project(frame, rosterRev, this.budget - this.bytes, incremental);
    let bytes = 0;
    if (next && incremental) {
      // Only serialize the empty envelope. contentBytes already accounts
      // for the encoded rows and commas inside the arrays. Oversized
      // projections must go through the transport's normal reduction.
      const empty = { ...frame, rooms: [], devices: [], inbox: frame.inbox && [] };
      bytes = Buffer.byteLength(JSON.stringify(update(empty, rosterRev))) + next.contentBytes;
      if (bytes > limit) next = null;
    }
    /** @type {Map<Baseline, Payload | null | undefined>} */
    const patches = new Map();
    for (const socket of connections) {
      const previous = this.baselines.get(socket);
      let payload;
      if (previous && next && incremental) {
        if (!patches.has(previous)) patches.set(previous, delta(previous, next, frame, bytes));
        payload = patches.get(previous);
        if (payload === null) continue;
      }
      this.forget(socket);
      if (!sendPrepared(socket, payload ?? snapshot(), this.config)) continue;
      socket._rosterRev = rosterRev;
      if (next) {
        if (!next.users++) this.bytes += next.bytes;
        this.baselines.set(socket, next);
      }
    }
  }
}

module.exports = { RosterPublisher };
