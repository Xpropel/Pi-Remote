"use strict";
/** Protocol v5 and framing: version, capabilities, handshake, error frames, acks, snapshots, and backpressure-aware send */
const PROTOCOL = require("./protocol.json");
const { log } = require("./util");
const { DEFAULT_CONFIG } = require("./config");

/** Relay version (used by /healthz). Deployments only ship relay/, so server package.json does not stay in sync; keep it pinned here. */
const RELAY_VERSION = "5.0.0";

/* ---------------- Protocol v5: version, capabilities, error codes (table in relay/protocol.json) ---------------- */
/**
 * Capabilities implemented by this relay and returned during handshake. Peers send new frames/fields based on this list,
 * so only include completed capabilities (add a new entry in the same commit that lands it).
 * Note: session.files / fs.browse are declared by attach and merely forwarded by the relay, so they are excluded here
 * (the relay forwards device-side features to viewers via room_list.devices[].features).
 */
const RELAY_CAPS = ["command.lookup", "crypto.auth", "crypto.content", "crypto.dialog", "device.ops", "device.qr-link", "device.token", "dialog.multiselect", "dialog.observe", "dialog.respond", "err.v5", "health", "mcp.settings", "msg.receipts", "prefs.confirm", "prefs.sync", "profile.settings", "room.activity", "room.attention", "room.delta", "room.dialogs", "room.inbox", "room.label", "room.schedule", "room.storage", "session.batch", "session.content", "session.changes", "session.cleanup", "session.launch", "session.pages", "session.preview", "session.preview-status", "session.purge", "session.resync", "session.search", "shell.input", "sync.v3", "usage.activity.v1", "usage.cancel", "viewer.controllers", "viewer.endpoints", "viewer.live-replay"];
const CODE_RE = /^[a-z][a-z0-9_]*$/;

/**
 * @typedef {{viewerLagBytes?: number, viewerMaxBufferBytes?: number}} WireLimits
 * @typedef {{droppable?: boolean, stream?: string}} SendOptions
 * @typedef {{deliver: (text: string, bytes: number, droppable: boolean, stream?: string) => boolean,
 *   stop: () => void, leave: () => void, readonly pendingBytes: number}} ViewerFlow
 * @typedef {Pick<import("ws").WebSocket, "readyState" | "bufferedAmount" | "send" | "terminate"> & {
 *   _viewerFlow?: ViewerFlow, _oversizeDropped?: number, _oversizeLogged?: number,
 *   _dropped?: number, _dropLogged?: number}} Outbound
 * @typedef {{proto?: unknown, type?: unknown, caps?: unknown, client?: Record<string, unknown>}} Hello
 * @typedef {{id?: string, room?: string, deviceId?: string}} Address
 * @typedef {Address & {type: "error", code: string, message: string, retryable?: true}} WireError
 * @typedef {{room?: string, deviceId?: string, error?: string, code?: string, data?: unknown, dedup?: boolean}} ReplyFields
 * @typedef {ReplyFields & {type: "ack", ok: boolean, id?: string, retryable?: true}} Ack
 * @typedef {{rev: string | null, seq: number, items: readonly string[], truncated?: boolean, snapshotPending?: boolean,
 *   historyIncomplete?: boolean, writePending?: boolean, writeConflict?: boolean, fileCapped?: boolean, fileWarned?: boolean,
 *   dropped?: number, delta?: boolean, baseSeq?: number, enc?: number, keyInfo?: unknown}} Snapshot
 */

/** Whether the peer declared this capability during handshake (new frames/fields are sent only to declaring peers) */
/** @param {{_state?: {caps?: ReadonlySet<string>}} | null | undefined} ws @param {string} cap */
function hasCap(ws, cap) {
  return !!(ws && ws._state && ws._state.caps && ws._state.caps.has(cap));
}

/** Version selection happens once, before credentials or pairing codes are
 * processed. Capabilities describe optional functions of an admitted peer. */
/** @param {Hello} hello */
function parseHello(hello) {
  if (helloVersionError(hello)) throw new TypeError("Expected a v5 handshake");
  const proto = PROTOCOL.proto;
  const caps = new Set();
  if (Array.isArray(hello.caps)) {
    for (const capability of hello.caps) {
      if (typeof capability === "string" && Object.prototype.hasOwnProperty.call(PROTOCOL.caps, capability)) caps.add(capability);
    }
  }
  /** @type {Record<string, string>} */
  const client = {};
  const rawClient = hello.client && typeof hello.client === "object" ? hello.client : {};
  for (const field of ["kind", "version", "platform", "deviceType", "appKind", "browser", "label"]) {
    const value = rawClient[field];
    if (typeof value === "string" && value.trim()) {
      const limit = field === "label" ? 64 : 32;
      client[field] = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, limit);
    }
  }
  return { proto, caps, client };
}

// Treat the presence of two credential fields as ambiguous even if one
// is empty or malformed. A key challenge cannot fall back to a token on
// the same connection.
/** @param {Record<string, unknown>} frame @param {"local" | "viewer"} role */
function singleCredential(frame, role) {
  const selected = ["token", "deviceToken", "keyFp"].filter(field => Object.hasOwn(frame, field));
  if (selected.length !== 1 || Object.hasOwn(frame, "adminToken")) return false;
  const method = selected[0];
  if (role !== "local" && method === "deviceToken") return false;
  if (method !== "keyFp" && Object.hasOwn(frame, "clientNonce")) return false;
  return typeof frame[method] === "string" && frame[method].length > 0;
}

/** @param {Hello | null | undefined} hello */
function helloVersionError(hello) {
  if (hello?.proto === PROTOCOL.proto) return null;
  return { code: "unsupported_protocol", message: PROTOCOL.errors.unsupported_protocol.message };
}

/** @param {Outbound & Pick<import("ws").WebSocket, "close">} ws @param {Hello} hello @param {WireLimits} config */
function rejectIncompatible(ws, hello, config) {
  const error = helloVersionError(hello);
  if (!error) return false;
  const type = hello.type === "pair" ? "pair_result" : hello.type === "pair_request" ? "pair_request_result" : "auth_result";
  send(ws, { type, ok: false, code: error.code, error: error.message, proto: PROTOCOL.proto }, config);
  try { ws.close(4003, "unsupported protocol"); } catch {}
  return true;
}

/** @param {{proto: number, client?: Record<string, string>}} state */
function helloText(state) {
  const client = state.client || {};
  return `proto=${state.proto} client=${[client.kind, client.version, client.platform].filter(Boolean).join("/") || "-"}`;
}

/** @param {string} code */
function errorDef(code) {
  /** @type {Readonly<Record<string, {message: string, retryable: boolean}>>} */
  const errors = PROTOCOL.errors;
  return Object.hasOwn(errors, code) ? errors[code] : null;
}

/**
 * Failure code: relay-originated codes are in the table; well-formed codes from extensions/attach pass through,
 * while missing (old extensions) or malformed codes become "internal" (preserving the message verbatim).
 */
/** @param {unknown} code */
function failureCode(code) {
  return typeof code === "string" && CODE_RE.test(code) ? code : "internal";
}

/** Query/protocol failure: {type:"error", id?, room?, deviceId?, code, message, retryable?}; message defaults to table text */
/** @param {string} code @param {string | null} [message] @param {Address} [extra] */
function errorFrame(code, message, extra) {
  const normalizedCode = failureCode(code);
  const definition = errorDef(normalizedCode);
  /** @type {WireError} */
  const out = { type: "error", code: normalizedCode, message: message || (definition || PROTOCOL.errors.internal).message };
  if (extra?.id) out.id = extra.id;
  if (extra?.room) out.room = extra.room;
  if (extra?.deviceId) out.deviceId = extra.deviceId;
  if (definition && definition.retryable) out.retryable = true;
  return out;
}

/**
 * Send one frame (object or pre-serialized string).
 * @param {Outbound} ws @param {unknown} frame @param {WireLimits} [config] @param {SendOptions} [sendOptions]
 */
function send(ws, frame, config, sendOptions) {
  if (!ws || ws.readyState !== 1) return false;
  let text;
  try { text = typeof frame === "string" ? frame : JSON.stringify(frame); }
  catch { return false; }
  return typeof text === "string" && sendPrepared(ws, prepareText(text), config, sendOptions);
}

/** One immutable string and its exact wire size, shared across recipients.
 * @param {string} data @returns {Readonly<{data: string, bytes: number}>}
 */
function prepareText(data) {
  return { data, bytes: Buffer.byteLength(data, "utf8") };
}

/**
 * Backpressure: droppable frames are skipped once bufferedAmount exceeds viewerLagBytes (streaming deltas only).
 * The hard cap checks "buffered + frame bytes" (checking buffered alone misses the frame being queued, letting slow viewers
 * spike by tens of MB); frames exceeding viewerMaxBufferBytes are rejected and logged, and connections are dropped only
 * when already buffered bytes exceed the hard cap.
 * @param {Outbound} ws @param {ReturnType<typeof prepareText>} payload
 * @param {WireLimits} [config] @param {SendOptions} [sendOptions]
 */
function sendPrepared(ws, payload, config, sendOptions) {
  if (!ws || ws.readyState !== 1) return false;
  const { data, bytes } = payload;
  const lag = config?.viewerLagBytes || DEFAULT_CONFIG.viewerLagBytes;
  const max = config?.viewerMaxBufferBytes || DEFAULT_CONFIG.viewerMaxBufferBytes;
  if (ws._viewerFlow) return ws._viewerFlow.deliver(data, bytes, !!sendOptions?.droppable, sendOptions?.stream);
  const buffered = Number(ws.bufferedAmount) || 0;
  if (buffered > max) {
    log("send buffer exceeded hard cap; terminating slow connection:", buffered);
    try { ws.terminate(); } catch {}
    return false;
  }
  // This frame must not push the queue over the hard cap: reject it (caller treats as send failure) without growing the backlog.
  if (buffered + bytes > max) {
    ws._oversizeDropped = (ws._oversizeDropped || 0) + 1;
    if (!ws._oversizeLogged || Date.now() - ws._oversizeLogged > 5000) {
      ws._oversizeLogged = Date.now();
      log("send buffer would exceed hard cap; rejecting frame:", "buffered=" + buffered, "frame=" + bytes, "max=" + max, "droppedTotal=" + ws._oversizeDropped);
    }
    return false;
  }
  if (sendOptions && sendOptions.droppable && buffered > lag) {
    ws._dropped = (ws._dropped || 0) + 1;
    if (!ws._dropLogged || Date.now() - ws._dropLogged > 5000) {
      ws._dropLogged = Date.now();
      log("viewer backlogged; skipping streaming frame:", "buffered=" + buffered, "skippedTotal=" + ws._dropped);
    }
    return false;
  }
  try {
    ws.send(data);
    return true;
  } catch {
    return false;
  }
}

/** Serialize once when broadcasting the same payload to multiple connections */
/**
 * @param {Set<Outbound> | readonly Outbound[]} conns @param {unknown} frame
 * @param {WireLimits} [config] @param {SendOptions} [sendOptions]
 */
function broadcast(conns, frame, config, sendOptions) {
  const recipients = conns instanceof Set ? [...conns] : (conns || []);
  if (!recipients.length) return;
  let data;
  try {
    data = typeof frame === "string" ? frame : JSON.stringify(frame);
  } catch {
    // Match send's fallback contract (R-6): log and skip unserializable frames instead of throwing
    // from timer/setImmediate paths and leaving the broadcast half-delivered.
    log("broadcast serialization failed, skipping broadcast");
    return;
  }
  if (typeof data !== "string") return;
  const payload = prepareText(data);
  for (const connection of recipients) sendPrepared(connection, payload, config, sendOptions);
}

/** @param {string | undefined} origId @param {boolean} ok @param {ReplyFields} [extra] */
function ackFrame(origId, ok, extra) {
  /** @type {Ack} */
  const out = { type: "ack", ok: !!ok };
  if (origId) out.id = origId;
  if (extra && extra.room) out.room = extra.room;
  if (!ok) {
    // err.v5: failures always include code, and retryable ones also include retryable:true; error remains human-readable text
    const code = failureCode(extra && extra.code);
    const def = errorDef(code);
    out.error = (extra && extra.error) || (def || PROTOCOL.errors.internal).message;
    out.code = code;
    if (def && def.retryable) out.retryable = true;
  }
  if (extra && extra.deviceId) out.deviceId = extra.deviceId;
  if (extra && "data" in extra) out.data = extra.data;
  if (extra && extra.dedup) out.dedup = true;
  return out;
}

/** Snapshot frame: body (rev/seq/truncated/messages) comes from the store; busy is sampled at send time.
 *  Offline rooms may still carry a stale busy flag from their last state, so snapshots never report busy (subscribed may still carry true). */
/** @param {Snapshot | null | undefined} snapshot */
function snapshotBodyFrom(snapshot) {
  if (!snapshot) return `"rev":null,"seq":0,"truncated":false,"messages":[]`;
  let body = `"rev":${JSON.stringify(snapshot.rev)},"seq":${snapshot.seq},"truncated":${!!snapshot.truncated}`;
  // Cap state (sparse; only store-produced snapshots carry these): the UI
  // shows a dedicated "stopped saving at the storage cap" notice instead of
  // folding the cap into the generic truncated meaning.
  if (typeof snapshot.snapshotPending === "boolean") body += `,"snapshotPending":${snapshot.snapshotPending}`;
  if (snapshot.historyIncomplete) body += `,"historyIncomplete":true`;
  if (snapshot.writePending) body += `,"writePending":true`;
  if (snapshot.writeConflict) body += `,"writeConflict":true`;
  if (snapshot.fileCapped) body += `,"fileCapped":true`;
  if (snapshot.fileWarned) body += `,"fileWarned":true`;
  if (typeof snapshot.dropped === "number" && snapshot.dropped > 0) body += `,"dropped":${snapshot.dropped}`;
  if (snapshot.delta) body += `,"delta":true,"baseSeq":${snapshot.baseSeq}`;
  // Enc rooms (design section 7): the frame carries an enc header with the room
  // key info. Callers are responsible for never handing an enc snapshot to a
  // connection that did not declare crypto.content (viewer gate in viewer.js).
  if (snapshot.enc === 1 && snapshot.keyInfo) body += `,"enc":1,"keyInfo":${JSON.stringify(snapshot.keyInfo)}`;
  return body + `,"messages":[${snapshot.items.join(",")}]`;
}
/** @param {{id: string, online: boolean, busy: boolean, turnStopped?: boolean}} room @param {string} body */
function snapshotFrame(room, body) {
  const busy = !!(room.online && room.busy);
  // Latest turn was stopped by the user so reconnecting clients do not report it as done/error (sparse; ignored by older clients)
  const stopped = room.online && room.turnStopped ? `"turnStopped":true,` : "";
  return `{"type":"snapshot","room":${JSON.stringify(room.id)},"busy":${busy},${stopped}${body}}`;
}

module.exports = { singleCredential, RELAY_VERSION, RELAY_CAPS, hasCap, parseHello, helloVersionError, rejectIncompatible, helloText, failureCode, errorFrame, send, prepareText, sendPrepared, broadcast, ackFrame, snapshotBodyFrom, snapshotFrame };
