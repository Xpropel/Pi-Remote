"use strict";

const { check } = require("./access");
const { limits, hasTeamCredential } = require("./protocol/models.mjs");
const { workerProgress } = require("./protocol/events.mjs");

/** @typedef {import("./peers.mjs").Turn} Turn */
const FIRST_PREVIEW_MS = 8;
const PREVIEW_MS = 25;
const PREVIEW_SIZES = [4 * 1024, 16 * 1024, 64 * 1024, limits.responseBytes];

/** @param {Turn | null} turn */
function retire(turn) {
  if (!turn) return;
  if (turn.timer) clearTimeout(turn.timer);
  turn.timer = null;
  turn.buffer = null;
}

/** @param {Turn} turn @param {import("./peers.mjs").Cursor | null} [requested] */
function preview(turn, requested) {
  let offset = requested?.taskId === turn.taskId ? requested.offset : 0;
  // A client may have lost the local prefix or supplied a byte inside a
  // multi-byte character. A fresh prefix is preferable to corrupt text.
  if (!turn.buffer || offset > turn.bytes || (offset < turn.bytes && (turn.buffer[offset] & 0xc0) === 0x80)) offset = 0;
  return { taskId: turn.taskId, offset, text: turn.buffer?.toString("utf8", offset, turn.bytes) ?? "" };
}

/** @param {Turn} turn @param {string} text */
function progressHasCredential(turn, text) {
  // Every marker ends in a dot. A new one can start up to 37 ASCII
  // bytes earlier (kind, dot, 32-digit team ID), even across many
  // fragments. Check just that overlap before exposing more preview.
  if (!text.includes(".")) return false;
  const prefix = turn.buffer?.toString("utf8", Math.max(0, turn.bytes - 37), turn.bytes) ?? "";
  return hasTeamCredential(prefix + text);
}

/**
 * Append complete, validated UTF-8 to the worker's single bounded buffer.
 * @param {Turn} turn
 * @param {Record<string, unknown>} frame
 * @returns {"response_too_large" | "invalid_progress" | undefined}
 */
function append(turn, frame) {
  const bytes = typeof frame.text === "string" ? Buffer.byteLength(frame.text) : 0;
  const end = turn.bytes + bytes;
  if (end > limits.responseBytes) return "response_too_large";
  if (!workerProgress.is(frame) || frame.offset !== turn.bytes || progressHasCredential(turn, frame.text)) {
    return "invalid_progress";
  }
  // Small replies start at 4 KiB. Never allocate per viewer or per delta.
  if (!turn.buffer || turn.buffer.length < end) {
    const capacity = PREVIEW_SIZES.find(size => size >= end);
    check(capacity, "unavailable", 503);
    const next = Buffer.alloc(capacity);
    turn.buffer?.copy(next, 0, 0, turn.bytes);
    turn.buffer = next;
  }
  turn.buffer.write(frame.text, turn.bytes);
  turn.bytes = end;
}

module.exports = { append, preview, retire, FIRST_PREVIEW_MS, PREVIEW_MS };
