"use strict";

const { limits } = require("./protocol.json");

// Keep only the identities of *served* rows. A token changes whenever
// AccountIndex replaces a row. No old row, path, title, or preview is
// retained by the revision history, including after a purge.
class SessionChanges {
  constructor() {
    this.windows = new Map();
    this.tags = new WeakMap();
    this.count = 0;
  }

  _tag(row) {
    let tag = this.tags.get(row);
    if (!tag) this.tags.set(row, tag = Symbol());
    return tag;
  }

  remember(accountId, deviceId, view, end) {
    if (!end || end > limits.sessionWindowMax) return;
    const { revision, rows, platform } = view;
    const entry = this.windows.get(revision) || {
      accountId, deviceId, platform, total: rows.length, items: [],
    };
    // Extend the same baseline as later pages arrive. Multiple readers
    // can reuse a shorter prefix of it without retaining a second copy.
    this.windows.delete(revision);
    this.count -= entry.items.length;
    while (entry.items.length < end) {
      const row = rows[entry.items.length];
      if (row.id.length > 256) return;
      entry.items.push({ id: row.id, tag: this._tag(row), online: view.online.has(row.id) });
    }
    this.windows.set(revision, entry);
    this.count += entry.items.length;
    while (this.windows.size > 32 || this.count > 2 * limits.sessionWindowMax) {
      const oldest = this.windows.keys().next().value;
      this.count -= this.windows.get(oldest).items.length;
      this.windows.delete(oldest);
    }
  }

  diff(accountId, deviceId, view, baseRevision, baseCount, limit, project) {
    const old = this.windows.get(baseRevision);
    if (!old || old.accountId !== accountId || old.deviceId !== deviceId || old.platform !== view.platform ||
        old.items.length < baseCount || baseCount > limits.sessionWindowMax) return null;
    // An exhausted list stays exhaustive. In a partial list, keep the
    // same depth and return a fresh continuation for the new ordering.
    const end = baseCount === old.total ? view.rows.length : Math.min(baseCount, view.rows.length);
    const max = Math.min(limit, limits.sessionChangesMax);
    if (end > limits.sessionWindowMax || Math.abs(baseCount - end) > max) return null;
    const left = new Map();
    for (let i = 0; i < baseCount; i++) left.set(old.items[i].id, old.items[i]);
    const upsert = [];
    for (let index = 0; index < end; index++) {
      const row = view.rows[index];
      const prior = left.get(row.id);
      left.delete(row.id);
      // Retained rows cannot reorder among themselves. Only a replaced
      // row can have a new timestamp, so indicate its final index once.
      if (prior && prior.tag === this._tag(row) && prior.online === view.online.has(row.id)) continue;
      if (upsert.length >= max) return null;
      upsert.push({ index, session: project(row, view, true) });
    }
    if (left.size > max || upsert.length === end) return null;
    return { end, changes: { baseRevision, baseCount, removed: [...left.keys()], upsert } };
  }

  clear() {
    this.windows.clear();
    this.count = 0;
  }
}

module.exports = { SessionChanges };
