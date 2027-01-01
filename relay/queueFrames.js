"use strict";
const { ackFrame } = require("./wire");

/**
 * @typedef {{maxPayloadBytes?: number, viewerMaxBufferBytes?: number}} Limits
 * @typedef {{text?: string, textLen?: number, truncated?: boolean, error?: string}} Preview
 * @typedef {{items: Preview[], rev: number, at?: number}} Snapshot
 * @typedef {{room?: {id: string}, deviceId?: string, waiters: {origId?: string}[]}} Request
 */

// Queue listings are short previews. A full-text edit fetch is separate.
const MAX_PREVIEW_BYTES = 256 * 1024;

/** @param {Limits} config */
function queueBudget(config) {
  return Math.min(MAX_PREVIEW_BYTES, config?.maxPayloadBytes || Infinity, config?.viewerMaxBufferBytes || Infinity);
}

/** @param {string} text @param {number} limit */
function queuePreview(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
}

/** @param {Preview} row @param {number} cap */
function shorten(row, cap) {
  const text = typeof row.text === "string" && row.text.length > cap ? row.text : null;
  const error = typeof row.error === "string" && row.error.length > cap ? row.error : null;
  if (!text && !error) return row;
  const next = { ...row };
  if (text) {
    next.text = queuePreview(text, cap);
    next.truncated = true;
    next.textLen = row.textLen ?? text.length;
  }
  if (error) next.error = queuePreview(error, cap);
  return next;
}

// Reject only candidates whose text alone cannot fit. Each UTF-16
// unit costs at least one byte in JSON, including paired surrogates.
/** @param {Preview[]} rows @param {number} budget */
function textExceedsBudget(rows, budget) {
  for (const row of rows) {
    if (typeof row.text === "string") budget -= row.text.length;
    if (typeof row.error === "string") budget -= row.error.length;
    if (budget < 0) return true;
  }
  return false;
}

// Keep checking candidates in order. Truncation adds metadata, so a
// shorter preview can cost more bytes than the preceding one.
/** @param {Preview[]} items @param {number} budget @param {(rows: Preview[]) => string} encode */
function fit(items, budget, encode) {
  let rows = items;
  for (let cap = 2048; ; cap = cap ? Math.floor(cap / 2) : -1) {
    if (!textExceedsBudget(rows, budget)) {
      const frame = encode(rows);
      if (Buffer.byteLength(frame) <= budget) return { rows, frame };
    }
    if (cap < 0) return { rows, frame: null };
    rows = items.map(item => shorten(item, cap));
  }
}

/** @param {string} room @param {Snapshot} snapshot @param {Limits} config */
function remoteQueueFrame(room, snapshot, config) {
  const event = { type: "remote_queue_state", rev: snapshot.rev, items: snapshot.items,
    ...(Number.isFinite(snapshot.at) && { at: snapshot.at }) };
  const result = fit(snapshot.items, queueBudget(config), items =>
    JSON.stringify({ type: "room_event", room, event: { ...event, items } }));
  event.items = result.rows;
  // Retain all IDs for cancellation even if the metadata alone is too
  // large. An empty queue would incorrectly report that the work is gone.
  const frame = result.frame ?? JSON.stringify({ type: "error", room, code: "payload_too_large",
    message: "The queue exceeds the viewer limit. Open the session in Pi." });
  return { event, frame };
}

/** Account for all outstanding request IDs and the extra retry marker.
 * @param {Request} entry @param {Limits} config */
function readBudget(entry, config) {
  let overhead = 0;
  for (const { origId } of entry.waiters) {
    const envelope = ackFrame(origId, true, { room: entry.room?.id, deviceId: entry.deviceId, data: 0, dedup: true });
    overhead = Math.max(overhead, Buffer.byteLength(JSON.stringify(envelope)) - 1);
  }
  return (config.viewerMaxBufferBytes || Infinity) - overhead;
}

/** @param {Request} entry @param {unknown} data @param {Limits} config */
function queueReadResult(entry, data, config) {
  const large = { ok: false, code: "payload_too_large" };
  const invalid = { ok: false, code: "invalid_response" };
  if (!data || typeof data !== "object") return invalid;
  const budget = readBudget(entry, config);
  // A single item may be used to replace a prompt. Do not fit its text
  // to a list budget or acknowledge a read with a shortened body.
  if ("item" in data) return Buffer.byteLength(JSON.stringify(data)) <= budget ? { ok: true, data } : large;
  if (!("items" in data) || !Array.isArray(data.items) || !("rev" in data) ||
      !data.items.every(row => row && typeof row === "object")) return invalid;
  const { rev, items } = data;
  const result = fit(items, Math.min(budget, queueBudget(config)), rows => JSON.stringify({ rev, items: rows }));
  if (!result.frame) return large;
  return { ok: true, data: { rev, items: result.rows } };
}

module.exports = { queuePreview, queueBudget, remoteQueueFrame, queueReadResult };
