"use strict";
/** Commands: timeout table, allowlists and error messages, viewer -> local -> viewer wait and dedupe */
const crypto = require("node:crypto");
const { log } = require("./util");
const { send, ackFrame } = require("./wire");
const { commands } = require("./protocol.json");

/* ---------------- Command timeout table (relay is sole authority; forwarded to extension and viewer) ---------------- */
const SESSION_OP_COMMANDS = new Set(["new_session", "switch_session", "fork", "clone", "navigate_tree"]);
const SLOW_READ_COMMANDS = new Set(["export_session", "get_entries", "get_projection", "get_tree", "get_session_stats", "get_file", "get_image"]);
/** Mutating system operations (device.ops): attach executes them fire-and-track,
 *  so the command timeout only covers the acceptance reply, never the work.
 *  get_pi_update_info and get_operation_status are the read-only members of
 *  the ops group (see READONLY_DEVICE_COMMANDS); deliberately not in this set. */
const DEVICE_OPERATION_COMMANDS = new Set(["harness_restart", "update_pi", "restart_host", "update_components"]);

function commandTimeoutMs(command, args, harnessStartTimeoutMs) {
  // Single source of truth for harness_start: cfg.harnessStartTimeoutMs (previously hardcoded to 10000 here, so config only half-applied)
  if (command === "harness_start") {
    const configured = Number(harnessStartTimeoutMs);
    return Number.isFinite(configured) && configured > 0 ? configured : 10000;
  }
  if (command === "compact" || command === "regenerate") return 120000;
  // navigate_tree with summarize waits for a model call; 30s would time out before the summary returns.
  if (command === "navigate_tree" && (args?.summarize === true || args?.enc === 1)) return 120000;
  if (command === "bash") {
    if (args?.enc === 1) return 135000;
    const seconds = Math.max(1, Math.min(120, Number(args && args.timeout) || 30));
    return (seconds + 15) * 1000;
  }
  // Directory listing is a local readdir (normally a few ms); use 8s instead of 15s so the UI reports hangs sooner (P9 C)
  if (command === "list_dirs") return 8000;
  // System operations (device.ops): the update check queries the npm registry
  // from the device side, so it gets 20s; the mutating ops only wait for the
  // acceptance reply (progress is tracked via get_operation_status), pinned
  // at 15s. The status read itself is a local attach answer: 10s.
  if (command === "get_pi_update_info") return 20000;
  if (command === "get_operation_status") return 10000;
  if (DEVICE_OPERATION_COMMANDS.has(command)) return 15000;
  if (SESSION_OP_COMMANDS.has(command) || SLOW_READ_COMMANDS.has(command)) return 30000;
  if (command === "abort") return 20000;
  return 15000;
}

/** Message-sending commands: args.cid (msg.cid) is validated here; other args are forwarded verbatim */
const MESSAGE_COMMANDS = new Set(["prompt", "steer", "follow_up"]);
/** Remote message events carrying cid: echo, delivered, failed */
const REMOTE_MESSAGE_EVENTS = new Set(["remote_message", "remote_message_delivered", "remote_message_failed", "remote_message_canceled", "remote_message_unknown"]);

// Room and computer endpoints have different authority. A room write
// never targets a computer's arbitrary "most recent" running session.
// This inventory is also shipped with the extension for parity checks.
const MUTATING_ROOM_COMMANDS = new Set(commands.room.write);
const ROOM_COMMANDS = new Set([...commands.room.read, ...MUTATING_ROOM_COMMANDS]);
const READONLY_DEVICE_COMMANDS = new Set(commands.device.read);
const ADMIN_ONLY_COMMANDS = new Set([...commands.device.admin, ...commands.room.admin]);
const DEVICE_COMMANDS = new Set([...commands.device.read, ...commands.device.write, ...commands.device.admin]);

const DEVICE_ERRORS = {
  no_device: "This device has never connected",
  device_offline: "Device not connected: open the attach window on your computer first",
  device_no_active_session: "This device has no running sessions. Start or create one first.",
  session_not_found: "This session does not exist on this device",
  cwd_not_allowed: "This directory isn't on this device's allowlist",
};

const HARNESS_BUSY = "Another session is starting. Please wait.";
const HARNESS_ARGS = "Invalid arguments: provide either cwd or sessionId (not both)";

/** low-20: reconciliation window after relay timeout. The device may just be slow;
 *  late results must still run onResult (e.g., server copy purge after delete) and
 *  remain fetchable via dedupeKey retries. Entries are dropped only after the window closes. */
const COMMAND_RECONCILE_GRACE_MS = 60 * 1000;

/* ---------------- Command routing (viewer -> local -> viewer) ---------------- */
/** CommandEntry = { wireId, room, command, local, timeoutMs, waiters:[{ws, origId, timer}], done, result, at, key } */

/** Stable serialization (sorted object keys): identical arguments produce the same dedupe fingerprint regardless of key order. */
function stableJson(value) {
  if (value === null || typeof value !== "object") {
    const text = JSON.stringify(value);
    return text === undefined ? "null" : text;
  }
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + stableJson(value[key])).join(",") + "}";
}

/** Argument fingerprint: hash only, never putting message bodies or large base64 payloads into dedupe keys (keys enter logs/Maps). */
function argsDigest(args) {
  let text = "{}";
  try {
    text = stableJson(args == null ? {} : args);
  } catch {
    text = "{}";
  }
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/**
 * Dedupe key = scope + command + args digest + client key (audit relay low-10).
 * Binding only (scope, dedupeKey) would return the previous result if a client reused the key
 * for a different command or arguments. Retries of the same logical request keep the same
 * command and args, so the fingerprint stays stable and dedupe/replay semantics are unchanged.
 * Full contract (hits, in-flight, timeout reconciliation, split with cid): protocol/relay-sync.md section 3.
 */
function dedupeKeyOf(scope, command, args, key) {
  return String(scope || "") + "|" + String(command || "") + "|" + argsDigest(args) + "|" + String(key || "");
}

function finishWaiter(waiter) {
  if (waiter.timer) clearTimeout(waiter.timer);
  waiter.timer = null;
}

// Budget the serialized result payload separately from the 2,000 compact
// command records. Never let a large write response turn a retry into a new write.
const DEDUPE_RESULT_MAX_BYTES = 256 * 1024;
const DEDUPE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DEDUPE_ENTRY_MAX = 2000;
const EVICTED_RESULT = {
  ok: false,
  code: "result_unknown",
  error: "The command finished but its result is no longer cached. Check the session before retrying.",
};

function repeatableRead(command) {
  return /^(get_|list_)/.test(command) || SLOW_READ_COMMANDS.has(command) ||
    command === "queue_get";
}

/** Completed entries retain neither the room graph, the host socket, nor post-hook closures. */
function rememberCommandResult(rooms, entry, result, config) {
  if (!entry.key || rooms.dedupe.get(entry.key) !== entry) return;
  const read = repeatableRead(entry.command);
  let size = Infinity;
  try { size = Buffer.byteLength(JSON.stringify(result)); } catch {}
  rooms.dedupe.delete(entry.key);
  if (size > DEDUPE_RESULT_MAX_BYTES) {
    if (read) return;
    result = EVICTED_RESULT;
    size = 0;
  }
  rooms.dedupe.set(entry.key, {
    wireId: entry.wireId, done: true, result, at: Date.now(), waiters: [], read, resultBytes: size,
    accessDevice: entry.deviceId || entry.room?.deviceId,
  });
  pruneDedupe(rooms, config);
}

/** A viewer that disconnected first will retry the original key on this same relay.
 * Release socket references and hooks, but keep a small negative result for writes
 * whose execution the host can no longer confirm. Only reads are safe to reissue. */
function hostDisconnected(rooms, entry, config) {
  const result = { ok: false, code: "result_unknown", error: "Host connection closed; command result is unknown" };
  settleEntry(entry);
  for (const waiter of entry.waiters) {
    finishWaiter(waiter);
    send(waiter.ws, ackFrame(waiter.origId, false, {
      room: entry.room && entry.room.id, deviceId: entry.deviceId, code: result.code, error: result.error,
    }), config);
  }
  entry.waiters = [];
  rooms.commandWaiters.delete(entry.wireId);
  if (!entry.key || rooms.dedupe.get(entry.key) !== entry) return;
  rooms.dedupe.delete(entry.key);
  if (repeatableRead(entry.command)) return;
  rooms.dedupe.set(entry.key, { wireId: entry.wireId, done: true, result, at: Date.now(), waiters: [] });
}

function settleEntry(entry) {
  if (!entry) return;
  // A late result can arrive after the settle hook ran and armed a new
  // reconciliation timer. Release it even though the hook must not run again.
  if (entry._orphanTimer) {
    clearTimeout(entry._orphanTimer);
    entry._orphanTimer = null;
  }
  if (entry._reconcileTimer) {
    clearTimeout(entry._reconcileTimer);
    entry._reconcileTimer = null;
  }
  if (entry._settled) return;
  entry._settled = true;
  if (typeof entry.onSettle === "function") {
    try { entry.onSettle(); } catch (settleError) { log("command settle error:", settleError.message); }
  }
}

/**
 * Post-timeout reconciliation window (low-20). Because the device has no reliable cancel frame,
 * the relay cannot pretend the command didn't run. Instead, late results are still accepted by
 * wireId (running onResult and updating the dedupe table) and entries are cleaned up only after
 * the window closes, so commandWaiters doesn't leak forever.
 */
function armReconcileCleanup(rooms, entry) {
  if (!rooms || !entry) return;
  if (entry._reconcileTimer) clearTimeout(entry._reconcileTimer);
  // Keep the window at least as long as a full command timeout so retries on 120s commands aren't evicted early.
  const grace = Math.max(COMMAND_RECONCILE_GRACE_MS, Number(entry.timeoutMs) || 0);
  entry._reconcileTimer = setTimeout(() => {
    entry._reconcileTimer = null;
    if (rooms.commandWaiters.get(entry.wireId) !== entry) return;
    // A retry attached a waiter during the window: keep the entry and restart the timer.
    if (entry.waiters.length) return armReconcileCleanup(rooms, entry);
    if (!entry.done) log("command reconcile window expired with no result, cleaning up:", entry.room && entry.room.id, entry.wireId, entry.command);
    rooms.commandWaiters.delete(entry.wireId);
    if (entry.key && rooms.dedupe.get(entry.key) === entry) rooms.dedupe.delete(entry.key);
  }, grace);
  if (entry._reconcileTimer.unref) entry._reconcileTimer.unref();
}

function armWaiter(rooms, entry, waiter, config) {
  // A reconnect can attach a new waiter long after the original viewer left.
  if (entry._orphanTimer) {
    clearTimeout(entry._orphanTimer);
    entry._orphanTimer = null;
  }
  waiter.timer = setTimeout(() => {
    waiter.timer = null;
    const waiterIndex = entry.waiters.indexOf(waiter);
    if (waiterIndex >= 0) entry.waiters.splice(waiterIndex, 1);
    entry._timedOut = true;
    log("command timeout:", entry.room && entry.room.id, entry.wireId, entry.command);
    send(waiter.ws, ackFrame(waiter.origId, false, {
      room: entry.room && entry.room.id,
      deviceId: entry.deviceId,
      error: "Local execution timed out (" + entry.timeoutMs / 1000 + "s)",
      code: "timeout",
    }), config);
    // low-20: timeout only means "the relay stopped waiting"; the device may still be running.
    // Keep all entries for the reconcile window so late results still run onResult and keyed
    // retries can still retrieve them; armReconcileCleanup removes them after the window closes.
    // Deleting unkeyed entries immediately previously dropped late delete confirmations and
    // resurrected purged server copies.
    if (!entry.waiters.length) {
      settleEntry(entry);
      armReconcileCleanup(rooms, entry);
    }
  }, entry.timeoutMs);
  waiter.timer.unref();
}

function pruneDedupe(rooms, config) {
  const cutoff = Date.now() - config.dedupeTtlMs;
  let bytes = 0;
  for (const [dedupeKey, entry] of rooms.dedupe) {
    if (!entry.done || entry.waiters.length) continue;
    if (entry.at < cutoff) {
      rooms.dedupe.delete(dedupeKey);
      if (rooms.commandWaiters.get(entry.wireId) === entry) rooms.commandWaiters.delete(entry.wireId);
    } else bytes += entry.resultBytes || 0;
  }
  if (bytes > DEDUPE_CACHE_MAX_BYTES) {
    for (const [key, entry] of rooms.dedupe) {
      if (!entry.done || !entry.resultBytes || entry.waiters.length) continue;
      bytes -= entry.resultBytes;
      if (entry.read) rooms.dedupe.delete(key);
      else {
        entry.result = EVICTED_RESULT;
        entry.resultBytes = 0;
      }
      if (bytes <= DEDUPE_CACHE_MAX_BYTES) break;
    }
  }
  // Only evict completed entries: zero waiters does not mean the command finished (it may still run
  // after a viewer disconnects), and evicting an in-flight entry would let a retry execute twice (audit relay mid-8).
  // One host disconnect can finish many commands behind another
  // host's pending requests. Keep the insertion-order cursor moving.
  if (rooms.dedupe.size <= DEDUPE_ENTRY_MAX) return;
  for (const [dedupeKey, entry] of rooms.dedupe) {
    if (!entry.done || entry.waiters.length) continue;
    rooms.dedupe.delete(dedupeKey);
    if (rooms.commandWaiters.get(entry.wireId) === entry) rooms.commandWaiters.delete(entry.wireId);
    if (rooms.dedupe.size <= DEDUPE_ENTRY_MAX) break;
  }
}

module.exports = { rememberCommandResult, DEDUPE_CACHE_MAX_BYTES, commandTimeoutMs, MESSAGE_COMMANDS, REMOTE_MESSAGE_EVENTS, DEVICE_COMMANDS, READONLY_DEVICE_COMMANDS, ADMIN_ONLY_COMMANDS, ROOM_COMMANDS, MUTATING_ROOM_COMMANDS, DEVICE_OPERATION_COMMANDS, DEVICE_ERRORS, HARNESS_BUSY, HARNESS_ARGS, COMMAND_RECONCILE_GRACE_MS, finishWaiter, hostDisconnected, settleEntry, armWaiter, armReconcileCleanup, pruneDedupe, stableJson, argsDigest, dedupeKeyOf };
