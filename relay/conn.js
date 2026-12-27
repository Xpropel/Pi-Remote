"use strict";
/** Shared connection helpers: auth timeout, binary/bad JSON rejection, rate limiting, keepalive */
const crypto = require("node:crypto");
const { performance } = require("node:perf_hooks");
const { log } = require("./util");
const { errorFrame, send } = require("./wire");
const { refuse } = require("./api/replies");

/** EMA smoothing factor for heartbeat RTT: 0.3 for the new sample, 0.7 for the prior value.
 *  Latency moves slowly; a small factor prevents single-round spikes from swinging the reading
 *  while still converging over a few 30s rounds. */
const HEARTBEAT_MS = 30000;
const LATENCY_EMA_ALPHA = 0.3;

// These are diagnostic categories only. Unknown metadata can contain
// free-form private text or a structured value with no string coercion.
// Correlate it by the relay-issued connection id, never by raw input.
const FRAME_LABELS = new Set([
  "auth", "query", "mutation", "command", "device_command", "subscribe", "unsubscribe",
  "event", "sync", "snapshot", "room_register", "session_manifest", "ping", "pong",
]);
function frameLabel(frame) {
  if (!frame || typeof frame !== "object") return "bad_json";
  return FRAME_LABELS.has(frame.type) ? frame.type : "other";
}

/* ---------------- Shared connection helpers ---------------- */
function attachCommon(ws, config, handlers) {
  ws._state = {
    connId: crypto.randomBytes(6).toString("hex"),
    authed: false,
    tokens: config.rateBurst,
    lastRefill: performance.now(),
    alive: true,
    // Device<->relay heartbeat RTT (measured by keepalive ping/pong): latencyMs is the smoothed
    // float (null before the first sample), _lastPongAt is the last pong timestamp, _pingSentAt
    // is the timestamp of the in-flight ping. Ephemeral per connection; never persisted.
    latencyMs: null,
    _lastPongAt: 0,
    _pingSentAt: 0,
    authTimer: (() => {
      const authTimeoutTimer = setTimeout(() => {
        if (!ws._state.authed) {
          send(ws, errorFrame("auth_timeout", "Authentication did not complete within 10 seconds"), config);
          ws.close(4001, "auth timeout");
        }
      }, 10000);
      authTimeoutTimer.unref();
      return authTimeoutTimer;
    })(),
  };
  ws.on("pong", data => {
    const state = ws._state;
    if (!state) return;
    state.alive = true;
    // Count RTT only for the pong answering our in-flight ping: _pingSentAt is set on send
    // and cleared on receipt. Unsolicited/late pongs update _lastPongAt without creating a
    // bogus sample (which would otherwise read 0ms or tens of seconds).
    const now = Date.now();
    state._lastPongAt = now;
    const sentAt = Number(state._pingSentAt) || 0;
    // A previous heartbeat can arrive while a new ping is outstanding.
    // It proves the peer is alive but cannot measure this ping's RTT.
    if (!sentAt || (data != null && String(data) !== state._pingTag)) return;
    state._pingSentAt = 0;
    const rtt = now - sentAt;
    // A clock correction or system sleep is not a network latency sample.
    if (!(rtt >= 0 && rtt < HEARTBEAT_MS)) return;
    state.latencyMs = state.latencyMs == null ? rtt : state.latencyMs + LATENCY_EMA_ALPHA * (rtt - state.latencyMs);
  });
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      send(ws, errorFrame("binary_not_allowed", "This service only accepts JSON text frames"), config);
      ws.close(4002, "binary not allowed");
      return;
    }
    // Parse before rate-limiting so failed parses still spend tokens; otherwise unauthenticated clients can spam bad_json.
    let parsedMessage = null;
    try {
      parsedMessage = JSON.parse(data.toString("utf8"));
    } catch {
      parsedMessage = null;
    }
    const state = ws._state;
    // Authenticated local connections (host extension) are not rate-limited: thinking/tool streams
    // easily exceed 20 msg/s, and throttling drops deltas and command_result frames. Viewers and
    // unauthenticated connections remain rate-limited.
    if (!state.stream) {
      // Refill by elapsed time. Clock adjustments cannot create either
      // token debt or free bursts of requests.
      const now = performance.now();
      const elapsed = Math.max(0, now - state.lastRefill);
      state.tokens = Math.min(config.rateBurst, state.tokens + elapsed / 1000 * config.ratePerSec);
      state.lastRefill = now;
      const cost = 1 + Math.floor(data.length / 65536);
      if (state.tokens < cost) {
        const type = parsedMessage?.type;
        if (state.authed && (type === "query" || type === "mutation")) {
          const retry = cost <= config.rateBurst ? Math.ceil((cost - state.tokens) * 1000 / config.ratePerSec) : undefined;
          refuse(ws, parsedMessage, config, "rate_limited", retry);
        } else {
          const id = typeof parsedMessage?.id === "string" ? parsedMessage.id.slice(0, 128) : undefined;
          send(ws, errorFrame("rate_limited", "Too many requests", { id }), config);
        }
        if (!state.rateLogged || now - state.rateLogged > 5000) {
          state.rateLogged = now;
          log("rate limit dropped:", "conn=" + state.connId, "type=" + frameLabel(parsedMessage),
            "authed=" + state.authed, "left=" + state.tokens.toFixed(1), "cost=" + cost, "len=" + data.length);
        }
        return;
      }
      state.tokens -= cost;
    }
    if (!parsedMessage || typeof parsedMessage !== "object") {
      send(ws, errorFrame("bad_json", "Invalid JSON"), config);
      return;
    }
    try {
      handlers.onMessage(parsedMessage, data.length, data);
    } catch (handlerError) {
      // Log internal error details (with stack) server-side; return only a stable code and generic message to clients.
      log("message handler error:", "conn=" + state.connId, "type=" + frameLabel(parsedMessage),
        handlerError && handlerError.stack ? String(handlerError.stack) : handlerError);
      send(ws, errorFrame("server_error", "Server error while processing message", { id: typeof parsedMessage.id === "string" ? parsedMessage.id : undefined }), config);
    }
  });
  ws.on("error", (socketError) => log("ws error:", socketError.message));
}

/**
 * One heartbeat sweep. Rejected or pre-attachCommon sockets lack _state and must be skipped so a
 * single missing property never aborts the sweep and starves healthy sockets (audit relay mid-7).
 * Per-socket errors are isolated to that socket.
 */
function keepaliveSweep(wss) {
  if (!wss || !wss.clients) return 0;
  // A suspended process may run the timer before reading queued pongs.
  // Give every peer one fresh challenge on resume, then count misses as usual.
  const now = Date.now();
  const resumed = wss._lastSweep != null && now - wss._lastSweep >= HEARTBEAT_MS * 2;
  wss._lastSweep = now;
  let checked = 0;
  for (const ws of wss.clients) {
    try {
      const state = ws && ws._state;
      if (!state) continue;
      // Two strikes: transient >1s event-loop jitter shouldn't kill a healthy connection in one sweep.
      if (!state.alive && !resumed) {
        state.misses = (state.misses || 0) + 1;
        if (state.misses >= 2) {
          ws.terminate();
          continue;
        }
      } else {
        state.misses = 0;
      }
      state.alive = false;
      state._pingSentAt = 0;
      state._pingRound = (state._pingRound || 0) + 1;
      state._pingTag = String(state._pingRound);
      const sentAt = Date.now();
      ws.ping(state._pingTag);
      // Record _pingSentAt only after ws.ping() succeeds; otherwise a thrown ping leaves a
      // dangling timestamp that turns a later pong into a bogus RTT sample.
      state._pingSentAt = sentAt;
      checked++;
    } catch (sweepError) {
      log("heartbeat check failed (skipping socket):", sweepError && sweepError.message);
    }
  }
  return checked;
}

function keepalive(wss) {
  const sweepTimer = setInterval(() => keepaliveSweep(wss), HEARTBEAT_MS);
  sweepTimer.unref();
  return sweepTimer;
}

module.exports = { attachCommon, keepalive, keepaliveSweep };
