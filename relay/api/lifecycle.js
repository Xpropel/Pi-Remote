"use strict";
const { broadcast } = require("../wire");
const { DEFAULT_ACCOUNT } = require("../index");
const { UNREGISTERED_DEVICE } = require("../devices");
const { ReadFailure } = require("./replies");
const { DATA_LIMITS, isUpdateFrame } = require("./contract.mjs");

// Only a confirmed deletion or a later generation can retire a client's
// local drafts. Absence from a directory is never evidence of deletion.
function sessionCheck({ deviceId, ids, accessRevision }, { index, rooms, accountId }) {
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const device = index.getDeviceRow(accountId, deviceId);
  if (!device) throw new ReadFailure("no_device");
  const removed = [], restored = [], pending = [];
  const catalog = index.sessionCatalog(accountId, deviceId);
  for (const id of new Set(ids)) {
    const row = catalog.read(id);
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

function announce(rooms, config, accountId, deviceId, field, entries) {
  const viewers = [...rooms.viewers].filter(ws => ws._state?.accountId === accountId);
  if (!viewers.length || !entries.length) return;
  const accessRevision = rooms.sessionPolicy?.(accountId, deviceId)?.revision;
  if (!accessRevision) return;
  function deliver(items) {
    const data = { deviceId, accessRevision, removed: [], restored: [], pending: [], [field]: items };
    const frame = { type: "update", op: "sessions.check", data };
    if (!isUpdateFrame(frame)) return;
    const size = Buffer.byteLength(JSON.stringify(frame));
    if (items.length > 1 && size > config.viewerMaxBufferBytes) {
      const middle = Math.floor(items.length / 2);
      deliver(items.slice(0, middle));
      deliver(items.slice(middle));
    } else broadcast(viewers, frame, config);
  }
  for (let i = 0; i < entries.length; i += DATA_LIMITS.check) deliver(entries.slice(i, i + DATA_LIMITS.check));
}

module.exports = { sessionCheck, announce };
