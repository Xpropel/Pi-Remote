"use strict";
const { prepareText, sendPrepared } = require("../wire");
const { DEFAULT_ACCOUNT } = require("../index");
const { UNREGISTERED_DEVICE } = require("../devices");
const { ReadFailure } = require("./replies");
const { DATA_LIMITS, isUpdateFrame } = require("./contract.mjs");

/**
 * @import { QueryMap, SessionCheck } from "./contract.mjs"
 * @import { Outbound, WireLimits } from "../wire"
 * @typedef {Pick<import("./queries").Services, "index" | "rooms"> & {accountId: string}} Scope
 * @typedef {{viewers: Iterable<Outbound & {_state?: {accountId?: string}}>,
 *   sessionPolicy?: (accountId: string, deviceId: string) => {revision?: string | null, fenced?: boolean} | null | undefined
 * }} Audience
 * @typedef {SessionCheck["removed"] | SessionCheck["restored"]} Changes
 */

// Only a confirmed deletion or a later generation can retire a client's
// local drafts. Absence from a directory is never evidence of deletion.
/** @param {QueryMap["sessions.check"]["params"]} params @param {Scope} scope @returns {SessionCheck} */
function sessionCheck({ deviceId, ids, accessRevision }, { index, rooms, accountId }) {
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const device = index.getDeviceRow(accountId, deviceId);
  if (!device) throw new ReadFailure("no_device");
  /** @type {SessionCheck["restored"]} */
  const restored = [];
  const removed = [], pending = [];
  const catalog = index.sessionCatalog(accountId, deviceId);
  const unique = ids.length > 1 ? [...new Set(ids)] : ids;
  const states = unique.length > 1 ? catalog.readStates(unique) : null;
  for (const id of unique) {
    const row = states ? states.get(id) : catalog.read(id);
    if (!row && device.sessionPolicy?.fenced) continue;
    if (rooms.cleanup?.has(accountId, deviceId, id)) {
      pending.push(id);
      continue;
    }
    if (row?.deleted) {
      const live = rooms.peek(id);
      if (live?.online && (live.deviceId || UNREGISTERED_DEVICE) === deviceId &&
          (live.accountId || DEFAULT_ACCOUNT) === accountId) restored.push([id, row.updatedAt]);
      else removed.push(id);
    } else if (row?.clearedAt) restored.push([id, row.clearedAt]);
  }
  return { deviceId, accessRevision, removed, restored, pending };
}

// A manifest may restore many more sessions than a single update permits.
// Postpone the lookup until a viewer needs it, then keep at most one page.
/**
 * @param {Audience} rooms @param {WireLimits} config @param {string} accountId @param {string} deviceId
 * @param {"removed" | "restored"} field @param {readonly string[]} ids @param {Scope["index"]} index
 */
function announce(rooms, config, accountId, deviceId, field, ids, index) {
  if (!ids.length) return;
  const viewers = [...rooms.viewers].filter(ws => ws._state?.accountId === accountId && ws.readyState === 1);
  if (!viewers.length) return;
  const policy = rooms.sessionPolicy?.(accountId, deviceId);
  const accessRevision = policy?.revision;
  if (!accessRevision) return;
  const catalog = field === "restored" || policy.fenced ? index.sessionCatalog(accountId, deviceId) : null;
  /** @param {Changes} items */
  function deliver(items) {
    if (!items.length) return;
    const data = { deviceId, accessRevision, removed: [], restored: [], pending: [], [field]: items };
    const frame = { type: "update", op: "sessions.check", data };
    if (!isUpdateFrame(frame)) return;
    const payload = prepareText(JSON.stringify(frame));
    if (items.length > 1 && config.viewerMaxBufferBytes && payload.bytes > config.viewerMaxBufferBytes) {
      const middle = Math.floor(items.length / 2);
      deliver(items.slice(0, middle));
      deliver(items.slice(middle));
    } else for (const ws of viewers) sendPrepared(ws, payload, config);
  }
  for (let i = 0; i < ids.length; i += DATA_LIMITS.check) {
    const keys = ids.slice(i, i + DATA_LIMITS.check);
    const states = catalog?.readStates(keys);
    if (field === "removed") {
      deliver(states ? keys.filter(id => states.get(id)?.deleted) : keys);
    } else {
      /** @type {SessionCheck["restored"]} */
      const restored = [];
      for (const id of keys) {
        const row = states?.get(id);
        if (row && !row.deleted && row.clearedAt) restored.push([id, row.clearedAt]);
      }
      deliver(restored);
    }
  }
}

module.exports = { sessionCheck, announce };
