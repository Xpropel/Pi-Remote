"use strict";

const { hasCap, send } = require("./wire");
const { limits } = require("./protocol.json");

// Each viewer owns one watch. Several watches for the same file share
// one device operation, with a separate ID scoped to that device socket.
function watching(viewer, accountId, deviceId, sessionId) {
  return viewer._state?.accountId === accountId && viewer._preview?.deviceId === deviceId &&
    viewer._preview.id === sessionId;
}

function previewStatus(viewer, code, config) {
  const watch = viewer._preview;
  if (!watch?.requestId) return;
  send(viewer, {
    type: "session_preview_status", id: watch.requestId, sessionId: watch.id, deviceId: watch.deviceId,
    ...(code ? { state: "unavailable", code } : { state: "loading" }),
  }, config);
}

function updateWatchers(rooms, accountId, deviceId, id, code, config) {
  for (const viewer of rooms.viewers) {
    if (watching(viewer, accountId, deviceId, id)) previewStatus(viewer, code, config);
  }
}

function retire(socket, id, cancel = false) {
  const pending = socket?._previewRequests;
  const read = pending?.get(id);
  if (!read) return;
  clearTimeout(read.timer);
  pending.delete(id);
  if (cancel && read.cancellable) {
    send(socket, {
      type: "session_preview_cancel", deviceId: read.deviceId, sessionId: id, previewId: read.previewId,
    }, read.config);
  }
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
    if (watching(peer, device.accountId, device.id, watch.id)) return;
  }
  discardPreview(device.conn, watch.id);
}

function dropPreviewHost(socket, rooms, config) {
  for (const [id, read] of socket?._previewRequests || []) {
    retire(socket, id);
    updateWatchers(rooms, read.accountId, read.deviceId, id, "device_offline", config);
  }
}

function fetchPreview(device, id, rooms, config) {
  const socket = device.conn;
  if (!device.online || !socket || socket.readyState !== 1) return "device_offline";
  if (!hasCap(socket, "session.preview")) return "unsupported";
  const pending = socket._previewRequests ??= new Map();
  if (pending.has(id)) return;
  if (pending.size >= 256) return "busy";
  const previewId = String(socket._nextPreview = (socket._nextPreview || 0) + 1);
  const frame = { type: "session_preview", deviceId: device.id, sessionId: id, previewId };
  if (!send(socket, frame, config)) return "busy";
  const read = {
    accountId: device.accountId, deviceId: device.id, previewId, config,
    cancellable: hasCap(socket, "session.preview-status"),
  };
  // Bound only this file read. It never starts or stops a Pi session.
  read.timer = setTimeout(() => {
    if (pending.get(id) !== read) return;
    discardPreview(socket, id);
    if (device.conn === socket) updateWatchers(rooms, read.accountId, read.deviceId, id, "timeout", config);
  }, limits.sessionPreviewWaitMs);
  read.timer.unref?.();
  pending.set(id, read);
}

function acceptPreview(socket, id, frame) {
  if (frame.previewId !== undefined && socket._previewRequests?.get(id)?.previewId !== frame.previewId) return false;
  // A newer unsolicited update also supersedes an in-flight disk read.
  retire(socket, id, frame.previewId === undefined);
  return true;
}

module.exports = {
  watching, previewStatus, updateWatchers, discardPreview, stopPreview, dropPreviewHost, fetchPreview, acceptPreview,
};
