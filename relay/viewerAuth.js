"use strict";
/** Viewer-channel authorization: admin gate (token or signature) and per-source login throttling. */
const { DEFAULT_CONFIG, positiveInt } = require("./config");
const { adminPayload, verifyP256 } = require("./pairing");
const { log, safeEqual } = require("./util");
const { ackFrame, send } = require("./wire");
const { signedAdmin } = require("./api/contract.mjs");

// Cap on tracked auth-failure sources (in memory only); evicts least recently active when full.
const AUTH_FAIL_SOURCES_MAX = 1000;

const ADMIN_REQUIRED = "admin_required";
const ADMIN_REQUIRED_TEXT = "Admin token required";

/**
 * Verify standalone admin token for management commands (pairings.create / devices.revoke).
 * Rejects unconditionally when adminToken is unset; uses constant-time comparison otherwise.
 */
function adminAuthorized(config, frame) {
  if (!config || !config.adminToken) return false;
  const supplied = typeof frame.adminToken === "string" ? frame.adminToken : "";
  return !!supplied && safeEqual(supplied, config.adminToken);
}

/** viewerRowSafe(viewerId) returns the roster row or null; it must not throw. */
function createAdminGate(config, viewerRowSafe) {
  const ADMIN_REPLAY_WINDOW_MS = 5 * 60 * 1000;
  const ADMIN_REPLAY_MAX = 2000;
  const adminSigReplay = new Map(); // `${signerId}\0${nonce}` -> expiresAt

  let nextExpiry = Infinity;
  // A management request has one proof. A key proof is bound to the
  // active identity, its current saved role, and one fresh request.
  // A viewerId on the operation itself is the target, not the signer.
  const adminProblem = (socket, frame) => {
    const { adminSig, adminBy, adminTs, adminNonce } = frame;
    if (frame.adminToken !== undefined) {
      return adminSig === undefined && adminBy === undefined && adminTs === undefined && adminNonce === undefined &&
        adminAuthorized(config, frame) ? null : ADMIN_REQUIRED;
    }
    const state = socket._state;
    if (state?.auth !== "key" || state.viewerId !== adminBy ||
        !signedAdmin.is({ adminSig, adminBy, adminTs, adminNonce })) return ADMIN_REQUIRED;
    const now = Date.now();
    if (Math.abs(now - adminTs) > ADMIN_REPLAY_WINDOW_MS) return ADMIN_REQUIRED;
    if (now >= nextExpiry) {
      nextExpiry = Infinity;
      for (const [key, expires] of adminSigReplay) {
        if (expires <= now) adminSigReplay.delete(key);
        else nextExpiry = Math.min(nextExpiry, expires);
      }
    }
    const key = `${adminBy}\0${adminNonce}`;
    if (adminSigReplay.has(key)) return ADMIN_REQUIRED;
    if (adminSigReplay.size >= ADMIN_REPLAY_MAX) return "busy";
    const row = viewerRowSafe(adminBy);
    if (row === undefined) return "server_error";
    if (!row || row.admin !== true || row.revokedAt || !row.signPub) return ADMIN_REQUIRED;
    if (!verifyP256(row.signPub, adminPayload(frame), adminSig)) return ADMIN_REQUIRED;
    // The peer clock can be ahead. Remember the proof for its entire
    // acceptance window. Never evict an unexpired proof to make space.
    const expires = Math.max(adminTs, now) + ADMIN_REPLAY_WINDOW_MS + 1;
    adminSigReplay.set(key, expires);
    nextExpiry = Math.min(nextExpiry, expires);
    return null;
  };
  const rejectAdminAny = (socket, frame) => {
    const code = adminProblem(socket, frame);
    if (!code) return false;
    const origId = frame.id ? String(frame.id) : null;
    log("management request rejected:", frame.type, code);
    send(socket, ackFrame(origId, false, { code, ...(code === ADMIN_REQUIRED && { error: ADMIN_REQUIRED_TEXT }) }), config);
    return true;
  };

  return { rejectAdminAny, adminProblem };
}

function createAuthThrottle(config) {
  /* ---------------- Viewer auth protection (per source) ----------------
   * Tracks failures per source and temporarily locks out brute-force attempts; cleared immediately on success.
   * Uses pairing.requestSource (trusts XFF only from loopback, taking the last hop). */
  const authFailMax = positiveInt(config.viewerAuthFailMax, DEFAULT_CONFIG.viewerAuthFailMax);
  const authFailWindowMs = positiveInt(config.viewerAuthFailWindowMs, DEFAULT_CONFIG.viewerAuthFailWindowMs);
  const authLockMs = positiveInt(config.viewerAuthLockMs, DEFAULT_CONFIG.viewerAuthLockMs);
  const authFailures = new Map(); // source -> { times: number[], lockedUntil, lastLog, lastLockLog }

  /** Remaining lockout time in ms; clears the record once expired. */
  function authLockLeft(source) {
    const record = authFailures.get(source);
    if (!record || !record.lockedUntil) return 0;
    const left = record.lockedUntil - Date.now();
    if (left > 0) return left;
    authFailures.delete(source);
    return 0;
  }

  function noteAuthFailure(source) {
    const now = Date.now();
    let record = authFailures.get(source);
    if (!record) record = { times: [], lockedUntil: 0, lastLog: 0, lastLockLog: 0 };
    else authFailures.delete(source); // Re-insert at Map tail so most recently active sources evict last
    record.times = record.times.filter((failedAt) => failedAt > now - authFailWindowMs);
    record.times.push(now);
    if (record.times.length >= authFailMax) {
      record.times = [];
      record.lockedUntil = now + authLockMs;
      log("viewer auth failures exceeded limit; locking source:", source, "durationMs:", authLockMs);
    } else if (!record.lastLog || now - record.lastLog > 5000) {
      record.lastLog = now;
      log("viewer auth failed:", source, "attempt", record.times.length, "in window");
    }
    authFailures.set(source, record);
    while (authFailures.size > AUTH_FAIL_SOURCES_MAX) authFailures.delete(authFailures.keys().next().value);
  }

  function noteAuthSuccess(source) {
    authFailures.delete(source);
  }

  function noteLockedReject(source, left) {
    const now = Date.now();
    const record = authFailures.get(source);
    if (!record) return;
    if (record.lastLockLog && now - record.lastLockLog <= 5000) return;
    record.lastLockLog = now;
    log("viewer auth source still locked; rejecting:", source, "remainingMs:", left);
  }

  return { authLockLeft, noteAuthFailure, noteAuthSuccess, noteLockedReject };
}

module.exports = { createAdminGate, createAuthThrottle };
