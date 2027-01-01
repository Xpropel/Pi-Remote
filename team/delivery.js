"use strict";

const { WebSocket } = require("ws");
const { viewerEvent, progressData, progressRecipient } = require("./protocol/events.mjs");
const { preview } = require("./preview");

/**
 * @typedef {import("./peers.mjs").Viewer} Viewer
 * @typedef {{prefix: Buffer, tail?: string, packet?: Buffer}} Shared
 */

// Accommodate a full JSON-escaped reply. Backpressure applies to the bytes
// about to be queued as well as the existing backlog, independently per peer.
const BACKLOG = 1536 * 1024;
const SHARE_PREVIEW_BYTES = 2048;
// Keep ordinary chunks in one frame. Splitting adds a second write and
// forces some receivers to join buffers. Reserve it for near-limit bodies.
const FRAGMENT_BYTES = 128 * 1024;

/**
 * @template T
 * @param {WebSocket} socket
 * @param {import("./protocol/schema.mjs").Schema<T>} schema
 * @param {NoInfer<T>} frame
 */
function send(socket, schema, frame) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (!schema.is(frame)) { socket.close(1011); return false; }
  const text = JSON.stringify(frame);
  return canQueue(socket, Buffer.byteLength(text)) && sendText(socket, text);
}

/** @param {WebSocket} socket @param {number} bytes */
function canQueue(socket, bytes) {
  if (socket.readyState !== WebSocket.OPEN) return false;
  if (socket.bufferedAmount + bytes <= BACKLOG) return true;
  socket.terminate();
  return false;
}

/** @param {WebSocket} socket @param {string | Buffer} data */
function sendText(socket, data) {
  try { socket.send(data, { binary: false }); return true; }
  catch { socket.terminate(); return false; }
}

// A prefix belongs to one preview at one offset in one flush. Every
// recipient is charged for the complete message before the first write.
/**
 * @param {WebSocket} socket
 * @param {Shared} shared
 * @param {import("./protocol/schema.mjs").Infer<typeof progressRecipient>} recipient
 */
function sendPreview(socket, shared, recipient) {
  const tail = JSON.stringify(recipient).slice(1);
  if (!canQueue(socket, shared.prefix.length + Buffer.byteLength(tail))) return false;
  if (shared.prefix.length >= FRAGMENT_BYTES) {
    // A text message with two WebSocket fragments. Each viewer receives
    // one JSON event. The large immutable body is shared across sequences
    // and the short tail belongs only to this viewer. Never interleave
    // sends between fragments or reuse a socket after a partial failure.
    try {
      socket.send(shared.prefix, { binary: false, fin: false });
      socket.send(tail, { binary: false, fin: true });
      return true;
    } catch { socket.terminate(); return false; }
  }
  // Smaller deltas are cheaper to send as one frame. Keep just the last
  // immutable packet for adjacent viewers with identical watch and seq.
  if (!shared.packet || shared.tail !== tail) {
    shared.packet = Buffer.concat([shared.prefix, Buffer.from(tail)]);
    shared.tail = tail;
  }
  return sendText(socket, shared.packet);
}

/** @param {Viewer} a @param {Viewer} b */
function byPreview(a, b) {
  return (a.cursor?.offset ?? 0) - (b.cursor?.offset ?? 0) || a.watchId - b.watchId || a.seq - b.seq;
}

/** @param {Viewer} viewer @param {import("./peers.mjs").Notice} frame */
function event(viewer, frame) {
  return send(viewer.socket, viewerEvent, { ...frame, seq: ++viewer.seq });
}

/**
 * @param {string} projectId
 * @param {import("./peers.mjs").Turn} turn
 * @param {boolean} single
 */
function previewBatch(projectId, turn, single) {
  // Validate and encode a shared suffix once even if every subscriber has
  // a different sequence. Keep at most one offset within the batch. The
  // caller checks authorization before each synchronous publish.
  /** @type {ReturnType<typeof preview> | undefined} */
  let part;
  /** @type {Shared | undefined} */
  let shared;
  // Group only large bursts. A long conversation with short deltas
  // should not pay for sorting on every update.
  const order = turn.bytes - (turn.publishedBytes || 0) >= SHARE_PREVIEW_BYTES ? byPreview : null;
  turn.publishedBytes = turn.bytes;
  /** @param {Viewer} viewer */
  function publish(viewer) {
    const offset = viewer.cursor?.taskId === turn.taskId ? viewer.cursor.offset : 0;
    if (part?.offset !== offset) {
      part = preview(turn, viewer.cursor);
      shared = undefined;
    }
    if (!part.text) return;
    if (turn.bytes - part.offset < SHARE_PREVIEW_BYTES || single) {
      if (!event(viewer, { type: "progress", watchId: viewer.watchId, projectId, threadId: turn.thread, ...part })) return;
    } else {
      if (!shared) {
        const data = { type: "progress", projectId, threadId: turn.thread, ...part };
        if (!progressData.is(data)) return viewer.socket.close(1011);
        shared = { prefix: Buffer.from(JSON.stringify(data).slice(0, -1) + ",") };
      }
      const recipient = { seq: ++viewer.seq, watchId: viewer.watchId };
      if (!progressRecipient.is(recipient)) return viewer.socket.close(1011);
      // Join two JSON objects at their outer braces. JSON.stringify
      // escapes *all* values, including model-supplied text, before joining.
      if (!sendPreview(viewer.socket, shared, recipient)) return;
    }
    viewer.cursor = { taskId: turn.taskId, offset: turn.bytes };
  }
  return { order, publish };
}

module.exports = { send, event, previewBatch };
