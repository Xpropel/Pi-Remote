"use strict";
const { randomBytes } = require("node:crypto");
const { send, hasCap } = require("./wire");
const { respond } = require("./api/replies");
const { limits } = require("./protocol.json");

// Each viewer owns one watch. Several viewers of the same revision share
// one computer read. A watch survives loading and unavailable states so
// re-indexing on the same computer can refresh it in place.
function watching(viewer, accountId, deviceId, sessionId) {
  return viewer._state?.accountId === accountId && viewer._preview?.deviceId === deviceId &&
    viewer._preview.id === sessionId;
}

function publish(viewer, config, code, session) {
  const watch = viewer._preview;
  if (!watch) return;
  if (session?.enc === 1 && !hasCap(viewer, "crypto.content")) code = "crypto_required";
  if (code && watch.started && watch.code === code) return;
  const target = { deviceId: watch.deviceId, sessionId: watch.id };
  const data = code ? { ...target, state: "unavailable", code }
    : session ? { ...target, state: "ready", session }
    : { ...target, state: "loading" };
  const ref = { op: "sessions.preview", id: watch.requestId };
  const type = watch.started ? "update" : "result";
  if (respond(viewer, ref, config, data, type)) {
    watch.started = true;
    watch.code = code;
    watch.state = data.state;
  }
}

function updateWatchers(rooms, accountId, deviceId, id, code, config, session) {
  for (const viewer of rooms.viewers) {
    if (watching(viewer, accountId, deviceId, id)) publish(viewer, config, code, session);
  }
}

function retire(socket, id, cancel) {
  const pending = socket?._previewRequests;
  const read = pending?.get(id);
  if (!read) return;
  clearTimeout(read.timer);
  pending.delete(id);
  if (cancel) send(socket, {
    type: "session_preview_cancel", deviceId: read.deviceId, sessionId: id, previewId: read.previewId,
  }, read.config);
}

function discardPreview(socket, id) {
  retire(socket, id, true);
}

function stopPreview(viewer, rooms, devices) {
  const watch = viewer._preview;
  viewer._preview = null;
  if (!watch) return;
  const device = devices.get(watch.deviceId);
  if (!device || device.accountId !== viewer._state?.accountId) return;
  for (const peer of rooms.viewers) {
    if (watching(peer, device.accountId, device.id, watch.id) && peer._preview.state === "loading") return;
  }
  discardPreview(device.conn, watch.id);
}

function dropPreviewHost(socket, rooms, config, device) {
  for (const id of socket?._previewRequests?.keys() || []) retire(socket, id, false);
  if (!device || device.conn !== socket) return;
  rooms.archiveCache?.drop(device);
  for (const viewer of rooms.viewers) {
    const watch = viewer._preview;
    if (!watch || watch.deviceId !== device.id || viewer._state?.accountId !== device.accountId) continue;
    watch.fileRevision = null;
    publish(viewer, config, "device_offline");
  }
}

function fetchPreview(device, id, rooms, config, fileRevision, policy = false) {
  const socket = device.conn;
  if (!device.online || !socket || socket.readyState !== 1) return "device_offline";
  const pending = socket._previewRequests ??= new Map();
  const current = pending.get(id);
  if (current && current.fileRevision === fileRevision && current.policy === policy) return;
  if (current) discardPreview(socket, id);
  if (pending.size >= 64) return "busy";
  const previewId = randomBytes(16).toString("hex");
  const frame = { type: "session_preview", deviceId: device.id, sessionId: id, previewId, fileRevision };
  if (!send(socket, frame, config)) return "busy";
  const read = { accountId: device.accountId, deviceId: device.id, previewId, fileRevision, policy, config };
  read.timer = setTimeout(() => {
    if (pending.get(id) !== read) return;
    discardPreview(socket, id);
    if (device.conn === socket) updateWatchers(rooms, read.accountId, read.deviceId, id, "timeout", config);
  }, limits.sessionPreviewWaitMs);
  read.timer.unref?.();
  pending.set(id, read);
}

function acceptPreview(socket, id, frame) {
  const read = socket._previewRequests?.get(id);
  if (!read || read.previewId !== frame.previewId || read.fileRevision !== frame.fileRevision ||
      frame.deviceId !== read.deviceId || socket._deviceId !== read.deviceId) return false;
  retire(socket, id, false);
  return true;
}

module.exports = {
  watching, publish, updateWatchers, discardPreview, stopPreview, dropPreviewHost, fetchPreview, acceptPreview,
};
