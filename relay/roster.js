"use strict";

const { hasCap, send } = require("./wire");

// These are *already pruned* viewer projections. Never compare raw rooms,
// cache auth metadata, or derive one capability group's patch from another.
const KEYS = { rooms: "id", devices: "id", inbox: "key" };
const BUDGET = 16 * 1024 * 1024;

function project(frame, available) {
  const snapshot = { cleanupPending: frame.cleanupPending, users: 0, bytes: 0 };
  for (const [name, key] of Object.entries(KEYS)) {
    if (frame[name] === undefined && name === "inbox") continue;
    if (!Array.isArray(frame[name])) return null;
    const rows = snapshot[name] = new Map();
    for (const row of frame[name]) {
      const id = row?.[key];
      if (typeof id !== "string" || !id || rows.has(id)) return null;
      // Serialized rows don't change if the live nested data is mutated.
      const value = JSON.stringify(row);
      snapshot.bytes += 96 + 2 * (value.length + id.length);
      if (snapshot.bytes > available) return null;
      rows.set(id, value);
    }
  }
  return snapshot;
}

function changes(before, after, rows) {
  const removed = [];
  const upsert = [];
  // Map.set retains existing positions. Only send the full key order
  // when applying removes and appending new rows would get it wrong.
  const natural = [];
  for (const key of before.keys()) {
    if (after.has(key)) natural.push(key);
    else removed.push(key);
  }
  let i = 0;
  for (const [key, value] of after) {
    if (!before.has(key)) natural.push(key);
    if (before.get(key) !== value) upsert.push(rows[i]);
    i++;
  }
  i = 0;
  for (const key of after.keys()) {
    if (natural[i++] !== key) return { upsert, removed, order: [...after.keys()] };
  }
  return upsert.length || removed.length ? { upsert, removed } : null;
}

function delta(before, after, frame, full, bytes) {
  const patch = { type: "room_delta", baseRev: before.rev, rosterRev: after.rev };
  let changed = false;
  for (const name of Object.keys(KEYS)) {
    if (!!before[name] !== !!after[name]) return full;
    if (!after[name]) continue;
    const change = changes(before[name], after[name], frame[name]);
    if (!change) continue;
    changed = true;
    patch[name] = change;
  }
  if (before.cleanupPending !== after.cleanupPending) {
    if (after.cleanupPending === undefined) return full;
    patch.cleanupPending = after.cleanupPending;
    changed = true;
  }
  if (!changed) return null;
  const data = JSON.stringify(patch);
  return Buffer.byteLength(data) < bytes ? data : full;
}

class RosterPublisher {
  constructor(config, budget = BUDGET) {
    this.config = config;
    this.budget = budget;
    this.bytes = 0;
    this.sequence = 0;
    this.baselines = new WeakMap();
  }

  forget(socket) {
    const view = this.baselines.get(socket);
    if (!view) return;
    this.baselines.delete(socket);
    if (!--view.users) this.bytes -= view.bytes;
  }

  // Explicit list_rooms and auth_result always provide a complete base.
  // For a broadcast group, share both the new projection and each patch.
  publish(connections, frame, force = false) {
    let plain, full, bytes, next;
    const patches = new Map();
    for (const socket of connections) {
      if (!hasCap(socket, "room.delta")) {
        send(socket, plain ??= JSON.stringify(frame), this.config);
        continue;
      }
      if (next === undefined) {
        const rev = ++this.sequence;
        full = JSON.stringify({ ...frame, rosterRev: rev });
        bytes = Buffer.byteLength(full);
        // viewerFlow may reduce oversized rosters. Never compute deltas
        // against a full version the receiver did not actually get.
        next = bytes > this.config.viewerMaxBufferBytes ? null : project(frame, this.budget - this.bytes);
        if (next) next.rev = rev;
      }
      const previous = this.baselines.get(socket);
      let data = full;
      if (!next) data = plain ??= JSON.stringify(frame);
      else if (previous && !force) {
        if (!patches.has(previous)) patches.set(previous, delta(previous, next, frame, full, bytes));
        data = patches.get(previous);
        if (data === null) continue;
      }
      this.forget(socket);
      if (send(socket, data, this.config) && next) {
        if (!next.users++) this.bytes += next.bytes;
        this.baselines.set(socket, next);
      }
    }
  }
}

module.exports = { RosterPublisher };
