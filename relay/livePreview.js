"use strict";

const { randomBytes } = require("node:crypto");
const { limits } = require("./protocol.json");
const { send, hasCap } = require("./wire");
const { sealedMessage } = require("./roomProtection");
const { validCiphertext } = require("./protectedPayload");

const MIN_GAP_MS = 150;
const RESPONSE_MS = 3500;

// A sealed delta is an independent ciphertext, never a piece of a
// plaintext string. Pull one bounded projection from the owner in its
// normal event order. Only waiting sockets and a nonce live at the relay.
function cancel(room) {
  const job = room.livePull;
  if (!job) return;
  if (job.timer) clearTimeout(job.timer);
  job.viewers.clear();
  room.livePull = null;
}

function reset(room, writing = undefined) {
  cancel(room);
  room.liveWriting = writing;
}

function observe(room, event) {
  const type = event.type;
  if (type === "message_start" && event.message?.role === "assistant") reset(room, true);
  else if (type === "message_update") room.liveWriting = true;
  else if ((type === "message_end" && event.message?.role === "assistant") ||
      type === "turn_end" || type === "agent_settled" || type === "agent_end") reset(room, false);
}

function active(room) {
  return room.online && !room.sealing && room.contentKeyHost && room.local?.readyState === 1 &&
    room.local._state?.ackFp && (room.liveWriting ?? room.busy);
}

function watching(viewer, room) {
  return viewer._room === room && room.viewers.has(viewer) && viewer.readyState === 1 &&
    viewer._state?.auth === "key" && viewer._state.ackFp && hasCap(viewer, "crypto.content");
}

function leave(viewer, room) {
  const job = room.livePull;
  if (job?.viewers.delete(viewer) && !job.viewers.size) cancel(room);
}

function request(viewer, room, config) {
  if (!active(room) || !watching(viewer, room)) return;
  if (room.livePull) {
    room.livePull.viewers.add(viewer);
    return;
  }
  const job = room.livePull = {
    host: room.local, instance: room.instance, epoch: room.epoch,
    viewers: new Set([viewer]), requestId: null, timer: null,
  };
  const start = () => {
    if (room.livePull !== job) return;
    if (!active(room) || room.local !== job.host || room.epoch !== job.epoch || room.instance !== job.instance) {
      cancel(room);
      return;
    }
    job.requestId = randomBytes(16).toString("hex");
    room.lastLivePull = performance.now();
    if (!send(job.host, { type: "live_preview_request", room: room.id, requestId: job.requestId }, config)) {
      cancel(room);
      return;
    }
    job.timer = setTimeout(() => { if (room.livePull === job) cancel(room); }, RESPONSE_MS);
    job.timer.unref();
  };
  const delay = (room.lastLivePull ?? -Infinity) + MIN_GAP_MS - performance.now();
  if (delay <= 0) return start();
  job.timer = setTimeout(start, delay);
  job.timer.unref();
}

function receive(host, room, frame, config) {
  const job = room?.livePull;
  if (!job?.requestId || job.requestId !== frame.requestId || host !== job.host || room.local !== host ||
      host._room !== room || room.id !== frame.room) return;
  try {
    const { message, partial } = frame;
    if (frame.ok !== true || !active(room) || room.epoch !== job.epoch || room.instance !== job.instance ||
        (partial !== undefined && typeof partial !== "boolean") || message?.role !== "assistant" ||
        message.echoH !== undefined || !sealedMessage(message) || !validCiphertext(message.ct, limits.livePreviewCtMax)) return;
    const encoded = JSON.stringify({
      type: "room_event", room: room.id,
      event: { type: "live_preview", resume: true, message, ...(partial && { partial: true }) },
    });
    for (const viewer of job.viewers) {
      if (watching(viewer, room)) send(viewer, encoded, config);
    }
  } finally {
    cancel(room);
  }
}

module.exports = { request, receive, leave, reset, observe };
