"use strict";

const { limits } = require("./protocol.json");

/**
 * @import { SessionList, SessionRow } from "./api/contract.mjs"
 * @import { LiveSession } from "./catalogRows"
 * @import { View } from "./sessionPages"
 * @typedef {import("./catalogStore").Tag & {online: boolean}} Identity
 * @typedef {{accountId: string, deviceId: string, platform?: string, total: number, items: Identity[]}} Prefix
 * @typedef {Extract<SessionList, {kind: "changes"}>["changes"]} Changes
 */

// Other viewers may already have received all or part of this revision.
// Only the missing suffix needs a database read.
/** @param {View} view @param {Identity[]} cached @param {number} end */
function* identities(view, cached, end) {
  const known = Math.min(end, cached.length);
  for (let i = 0; i < known; i++) yield cached[i];
  if (known < end) yield* view.store.tags(known, end - known, view.hidden);
}

// Keep only the identities of *served* rows. A token changes whenever
// AccountIndex replaces a row. No old row, path, title, or preview is
// retained by the revision history, including after a purge.
class SessionChanges {
  constructor() {
    /** @type {Map<string, Prefix>} */
    this.windows = new Map();
    this.count = 0;
  }

  /** @param {string} revision */
  touch(revision, entry = this.windows.get(revision)) {
    if (!entry) return;
    this.windows.delete(revision);
    this.windows.set(revision, entry);
  }

  /**
   * @param {string} accountId @param {string} deviceId @param {View} view
   * @param {{start?: number, end: number, items?: Identity[]}} served
   */
  remember(accountId, deviceId, view, { start = 0, end, items }) {
    if (!end || end > limits.sessionWindowMax) return;
    const { revision, total, platform } = view;
    /** @type {Prefix} */
    const entry = this.windows.get(revision) || {
      accountId, deviceId, platform, total, items: [],
    };
    const known = entry.items.length;
    // A search continuation can start beyond the served list prefix.
    // Never fill that gap or treat a claimed depth as a delivered page.
    if (start > known) return;
    if (end > known) {
      if (items) entry.items = items;
      else {
        // A failed iterator must leave the previous prefix intact.
        const page = [];
        for (const { id, tag } of view.store.tags(known, end - known, view.hidden)) {
          page.push({ id, tag, online: view.online.has(id) });
        }
        entry.items.push(...page);
      }
    }
    this.touch(revision, entry);
    this.count += entry.items.length - known;
    while (this.windows.size > 32 || this.count > 2 * limits.sessionWindowMax) {
      const oldest = this.windows.entries().next();
      if (oldest.done) break;
      this.count -= oldest.value[1].items.length;
      this.windows.delete(oldest.value[0]);
    }
  }

  /**
   * @param {string} accountId @param {string} deviceId @param {View} view
   * @param {string} baseRevision @param {number} baseCount @param {number} limit
   * @param {(row: LiveSession, view: View) => SessionRow} project @param {number} budget
   * @returns {{end: number, items: Identity[], changes: Changes} | null}
   */
  diff(accountId, deviceId, view, baseRevision, baseCount, limit, project, budget) {
    const old = this.windows.get(baseRevision);
    if (!old || old.accountId !== accountId || old.deviceId !== deviceId || old.platform !== view.platform ||
        old.items.length < baseCount || baseCount > limits.sessionWindowMax) return null;
    // An exhausted list stays exhaustive. In a partial list, keep the
    // same depth and return a fresh continuation for the new ordering.
    const end = baseCount === old.total ? view.total : Math.min(baseCount, view.total);
    const max = Math.min(limit, limits.sessionChangesMax);
    if (end > limits.sessionWindowMax || Math.abs(baseCount - end) > max) return null;
    /** @type {Map<string, Identity>} */
    const left = new Map();
    for (let i = 0; i < baseCount; i++) left.set(old.items[i].id, old.items[i]);
    const edits = [];
    // Stage the new prefix during comparison. Only remember it after
    // the complete change set fits the viewer's response budget.
    const cached = this.windows.get(view.revision)?.items || [];
    const items = cached.length < end ? cached.slice() : cached;
    let cursor = 0;
    for (const row of identities(view, cached, end)) {
      const index = cursor++;
      const prior = left.get(row.id);
      left.delete(row.id);
      const online = view.online.has(row.id);
      const retained = prior && prior.tag === row.tag && prior.online === online;
      if (index >= cached.length) items.push(retained ? prior : { id: row.id, tag: row.tag, online });
      // Retained rows cannot reorder among themselves. Only a replaced
      // row can have a new timestamp, so indicate its final index once.
      if (retained) continue;
      if (edits.length >= max) return null;
      edits.push(index);
    }
    if (left.size > max || edits.length === end) return null;
    // A wide change already requires a regular page. For a small
    // change load only the edited bodies, in their new display order.
    /** @type {Changes["upsert"]} */
    const upsert = [];
    for (const row of view.store.readLive(edits.map(index => items[index].id))) {
      const session = project(row, view);
      // Only measure when it can save a subsequent read. The caller
      // checks the exact size of the complete response in all cases.
      if (upsert.length + 1 < edits.length) {
        budget -= Buffer.byteLength(JSON.stringify(session));
        if (budget < 0) return null;
      }
      upsert.push({ index: edits[upsert.length], session });
    }
    return { end, items, changes: { baseRevision, baseCount, removed: [...left.keys()], upsert } };
  }

  clear() {
    this.windows.clear();
    this.count = 0;
  }
}

module.exports = { SessionChanges };
