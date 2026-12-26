"use strict";
/** Viewer-channel authorization: admin gate (token or signature) and per-source login throttling. */
const { DEFAULT_CONFIG, positiveInt } = require("./config");
const { adminPayload, verifyP256 } = require("./pairing");
const { log, safeEqual } = require("./util");
const { ackFrame, send } = require("./wire");

// Cap on tracked auth-failure sources (in memory only); evicts least recently active when full.
const AUTH_FAIL_SOURCES_MAX = 1000;

const ADMIN_REQUIRED = "admin_required";
const ADMIN_REQUIRED_TEXT = "Admin token required";

/**
 * Verify standalone admin token for management commands (pair_create / device_revoke).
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

  /**
   * adminSig track (design §7): instead of the adminToken, a registered, admin-flagged,
   * non-revoked viewer signs the management frame with its VIK. The signed payload is
   * pinned in pairing.adminPayload and documented in protocol/v5.json (crypto.auth).
   * H-6: adminSig is ONLY accepted on a key-authenticated connection bound to the
   * signer's viewerId (never on viewerToken-only sockets), and supports optional
   * adminTs / adminNonce freshness & replay protection when present.
   */
  const adminSigAuthorized = (socket, frame) => {
    if (typeof frame.adminSig !== "string" || !frame.adminSig) return false;
    // The signer is named by the dedicated adminBy field, falling back to the
    // connection's bound viewerId. frame.viewerId is never the signer: on
    // viewer_revoke it names the revocation target instead.
    const st = socket._state;
    const bound = st && st.auth === "key" && st.viewerId ? st.viewerId : "";
    const claimed = typeof frame.adminBy === "string" ? frame.adminBy.trim() : "";
    const signerId = claimed || bound;
    if (!bound || signerId !== bound) return false;
    const hasReplayFields = frame.adminTs !== undefined || frame.adminNonce !== undefined;
    let replayKey = null;
    const now = Date.now();
    if (hasReplayFields) {
      if (typeof frame.adminTs !== "number" || !Number.isFinite(frame.adminTs) || Math.abs(now - frame.adminTs) > ADMIN_REPLAY_WINDOW_MS) {
        return false;
      }
      if (typeof frame.adminNonce !== "string" || frame.adminNonce.length < 8 || frame.adminNonce.length > 128) {
        return false;
      }
      for (const [k, exp] of adminSigReplay) {
        if (exp <= now) adminSigReplay.delete(k);
        else break;
      }
      replayKey = `${signerId}\0${frame.adminNonce}`;
      const existingExp = adminSigReplay.get(replayKey);
      if (existingExp && existingExp > now) return false;
    }
    const row = viewerRowSafe(signerId);
    if (!row || row.admin !== true || row.revokedAt || !row.signPub) return false;
    if (!verifyP256(row.signPub, adminPayload(frame), frame.adminSig)) return false;
    if (replayKey) {
      adminSigReplay.set(replayKey, now + ADMIN_REPLAY_WINDOW_MS);
      while (adminSigReplay.size > ADMIN_REPLAY_MAX) {
        const oldest = adminSigReplay.keys().next().value;
        if (oldest === undefined) break;
        adminSigReplay.delete(oldest);
      }
    }
    return true;
  };

  /** Dual-track admin gate for management frames: adminToken OR adminSig. On failure
   *  the ack shape and code are exactly the token track's (admin_required). */
  const authorizeAdmin = (socket, frame) => adminAuthorized(config, frame) || adminSigAuthorized(socket, frame);
  const rejectAdminAny = (socket, frame) => {
    if (authorizeAdmin(socket, frame)) return false;
    const origId = frame.id ? String(frame.id) : null;
    const label = frame.command ? `${frame.type} (${frame.command})` : frame.type;
    log("admin command rejected (neither adminToken nor adminSig passed):", label);
    send(socket, ackFrame(origId, false, { error: ADMIN_REQUIRED_TEXT, code: ADMIN_REQUIRED }), config);
    return true;
  };

  return { rejectAdminAny, authorizeAdmin };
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
