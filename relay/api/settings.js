"use strict";

const { ReadFailure } = require("./replies");
const { allows, projectKey } = require("../sessionAccess");
const { broadcast } = require("../wire");

// These settings belong to one exact project. Browsable directories,
// descendants and a similarly named project are not substitutes.
function projectTarget(device, workspace) {
  if (workspace === undefined) return null;
  const project = projectKey(workspace, device.platform);
  const dir = project && device.projects.find(value => projectKey(value, device.platform) === project);
  if (!dir || !allows(device.sessionPolicy, dir)) throw new ReadFailure("cwd_not_allowed");
  return dir;
}

// Both active endpoints must report their own account content key. A
// different key holder in the same account cannot vouch for this pair.
function requireContentKey(socket, device) {
  const viewer = socket._state;
  const computer = device.conn._state;
  if (viewer.auth !== "key" || computer.auth !== "key" || !viewer.ackFp || !computer.ackFp) {
    throw new ReadFailure("crypto_required");
  }
  if (viewer.ackFp !== computer.ackFp) throw new ReadFailure("key_mismatch");
  return viewer.ackFp;
}

// Content reads can outlive a key change on either connection. Even
// when both have rotated together, discard a reply to the old request.
function contentGrant(socket, device) {
  const owner = device.conn;
  const initial = requireContentKey(socket, device);
  return () => {
    if (device.conn !== owner) throw new ReadFailure("device_offline");
    if (requireContentKey(socket, device) !== initial) throw new ReadFailure("key_mismatch");
  };
}

function checkPage(input, data, rows) {
  const start = input.cursor ? Number(input.cursor.split(".")[1]) : 0;
  const end = start + rows.length;
  if (end > data.total || rows.length > (input.limit ?? 50)) return false;
  if (!data.nextCursor) return end === data.total;
  return rows.length > 0 && end < data.total && Number(data.nextCursor.split(".")[1]) === end;
}

// Even a successful write must never push the form to other viewers.
// They invalidate the affected scope and reload it only if open.
function publishChange({ rooms, config, accountId }, op, { deviceId, revision, workspace }) {
  const peers = [...rooms.viewers].filter(peer => peer._state?.accountId === accountId);
  const data = workspace === undefined ? { deviceId, revision } : { deviceId, workspace, revision };
  broadcast(peers, { type: "update", op, data }, config);
}

module.exports = { projectTarget, requireContentKey, contentGrant, checkPage, publishChange };
