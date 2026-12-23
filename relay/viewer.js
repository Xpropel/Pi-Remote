"use strict";
/** viewer channel (7002): web UI + WebSocket */
const http = require("node:http");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { MessageDispatch } = require("./messageDispatch");
const { cleanCid } = require("./store");
const { DEFAULT_ACCOUNT } = require("./index");
const PROTOCOL = require("./protocol.json");
const { safeEqual, safeId, log, keyFingerprint } = require("./util");
const { ROOT, DEFAULT_CONFIG, normalizeAccount, positiveInt, warnAdminTokenSeparation } = require("./config");
const { RELAY_CAPS, hasCap, parseHello, helloVersionError, helloText, errorFrame, send, broadcast, ackFrame, snapshotBodyFrom, snapshotFrame } = require("./wire");
const { PrefsStore, cleanPrefsSubset, PREFS_EDIT_RE } = require("./prefs");
const { createViewerBudget, installViewerFlow } = require("./viewerFlow");
const { attachCommon, keepalive } = require("./conn");
const { PAIR_CODES_MAX, newPairCode, formatPairCode, normalizePairCode, pairCheckDigits, pairCheckDigitsV2, pairSourceBlocked, notePairFailure, requestSource, b64buf, authPayload, p256PubKey, verifyP256, cleanViewerPubKeys, adminPayload } = require("./pairing");
const { ackTrackerOf, isAckFp } = require("./acktrack");
const { commandTimeoutMs, MESSAGE_COMMANDS, DEVICE_COMMANDS, READONLY_DEVICE_COMMANDS, ADMIN_ONLY_COMMANDS, DIRECT_DEVICE_COMMANDS, FALLBACK_DEVICE_COMMANDS, DEVICE_OPERATION_COMMANDS, INACTIVE_SESSION_COMMANDS, DEVICE_ERRORS, HARNESS_BUSY, HARNESS_ARGS, COMMAND_RECONCILE_GRACE_MS, finishWaiter, settleEntry, armWaiter, pruneDedupe, dedupeKeyOf } = require("./commands");
const { MAX_DEVICE_NAME, UNREGISTERED_DEVICE, normPath, canonicalCwd, cwdAllowed, underRoots, boundAccount } = require("./devices");
const { replaySessionArchives, requestPreview } = require("./sessionArchive");
const { purgeSessions } = require("./purge");
const { inspectLiveHistory, cancelResend, restartResend, queryKey, sendCachedAssistant, sendCachedAutoRetry, sendCachedUiPrompt, sendCachedDialogs, sendCachedExtStatus, sendCachedCompaction, sendCachedTools, sendCachedToolEnds, sendCachedTaskList, sendCachedAgentState, sendCachedRemoteQueue, pushDialogGate, clearRoomTurnEnd, broadcastRoomAttention, devicesViewFor, snapshotBodyWithFinalFrames } = require("./rooms");
const { makeServeWeb, healthBody } = require("./web");
const { isAllowedPrivateSource, isLoopbackIp } = require("./access");
const { SttStore, createSttHttpHandler } = require("./stt");
const { createControllerMeta, buildControllersSnapshot, resolveDeploymentAccess, createControllersBroadcaster } = require("./controllers");

// Cap on tracked auth-failure sources (in memory only); evicts least recently active when full.
const AUTH_FAIL_SOURCES_MAX = 1000;

/** O2 dialog answer receipt timeout: bridges normally reply immediately; fail as timeout so viewers do not hang. */
const DIALOG_ANSWER_RESULT_TIMEOUT_MS = 15000;

/** G2 approval gate tiers (matching bridge APPROVAL_GATE_TIERS); invalid values are omitted. */
const APPROVAL_GATE_TIERS = ["high-risk", "all-non-readonly", "list"];

/** prefs_set per-connection token bucket (storm backstop): 5 tokens/second
 *  sustained, burst capacity 10. Legitimate prefs traffic — a human toggling
 *  settings, the shell pushing one mobileNav change at a time — sits orders of
 *  magnitude below this; the bucket only exists so a client that echoes
 *  prefs_changed back into prefs_set cannot make the relay amplify the loop
 *  with a rev bump, a disk write, and a broadcast per round trip. */
const PREFS_SET_BUCKET_CAPACITY = 10;
const PREFS_SET_BUCKET_REFILL_PER_MS = 5 / 1000;

/** Take one prefs_set token from the connection's bucket; false when empty.
 *  State rides on the socket (same pattern as socket._room) and dies with the
 *  connection. Rejections are logged at most once per 5 s per connection so a
 *  storming client cannot turn the rejection path into a log flood. */
function takePrefsSetToken(socket, now) {
  let bucket = socket._prefsSetBucket;
  if (!bucket) bucket = socket._prefsSetBucket = { tokens: PREFS_SET_BUCKET_CAPACITY, refilledAt: now, limitedLoggedAt: 0 };
  bucket.tokens = Math.min(PREFS_SET_BUCKET_CAPACITY, bucket.tokens + Math.max(0, now - bucket.refilledAt) * PREFS_SET_BUCKET_REFILL_PER_MS);
  bucket.refilledAt = now;
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return true;
  }
  if (now - bucket.limitedLoggedAt > 5000) {
    bucket.limitedLoggedAt = now;
    log("prefs_set exceeded per-connection rate limit; throttling (rate_limited)");
  }
  return false;
}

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

/* The rejection side of the admin gate lives in rejectAdminAny inside
 * startViewerServer: management frames accept adminToken OR adminSig (Phase 2),
 * and the signature track needs roster access that only exists in that scope. */

/** Extract session id from a session file path (substring after last `_` and before `.jsonl`).
 *  Returns null if malformed so callers skip server-side purge. */
function sessionIdFromPath(sessionPath) {
  const base = String(sessionPath || "").split(/[\\/]/).pop() || "";
  if (!base.endsWith(".jsonl")) return null;
  const stem = base.slice(0, -".jsonl".length);
  const id = stem.replace(/^(?:\d+|\d{4}-\d{2}-\d{2}(?:T[\d:.-]+Z?)?)_/, "");
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : null;
}

/** Replay the room's cached pending queue to this socket after subscribe (no seq/rev). */
function sendCachedQueue(socket, room, config) {
  // Do not replay stale queues for offline rooms.
  if (!room || !room.online || !room.queue) return;
  const event = { type: "queue_update" };
  const cached = room.queue;
  if (Object.prototype.hasOwnProperty.call(cached, "steering")) event.steering = cached.steering;
  if (Object.prototype.hasOwnProperty.call(cached, "followUp")) event.followUp = cached.followUp;
  // Timestamp matches taskList so clients know when the queue snapshot was captured.
  if (typeof cached.at === "number" && Number.isFinite(cached.at)) event.at = cached.at;
  const frame = JSON.stringify({ type: "room_event", room: room.id, event });
  const limit = (config && config.maxPayloadBytes) || 256 * 1024;
  if (Buffer.byteLength(frame) > limit) {
    log("pending queue catch-up exceeded maxPayloadBytes; skipping:", room.id, Buffer.byteLength(frame));
    return;
  }
  send(socket, frame, config);
}

/* ---------------- viewer channel (7002): web UI + WebSocket ---------------- */
function startViewerServer(config, rooms, store, relayContext, onListening, onError) {
  const index = relayContext.index;
  const dispatches = new MessageDispatch(rooms, config, store);
  // One recent, definitely unforwarded command per live room. Do not retain
  // sockets or message bodies, or let an old attempt displace a real result.
  const unforwardedByRoom = new WeakMap();
  const viewerBudget = createViewerBudget();
  rooms.viewerBudget = viewerBudget;
  const devices = relayContext.devices;
  // Preference sync (R4-1): per-account store alongside roster (index.dir = data/accounts)
  function prefsSnapshot(socket, record) {
    const { subset, rev, updatedAt, navRev, navEdit } = record;
    const snapshot = { subset, rev, updatedAt };
    if (hasCap(socket, "prefs.confirm")) {
      snapshot.navRev = navRev;
      if (navEdit) snapshot.navEdit = navEdit;
    }
    return snapshot;
  }
  function notifyPrefs(accountId, record, sender) {
    for (const peer of rooms.viewers) {
      if (peer === sender || peer._state?.accountId !== accountId || !hasCap(peer, "prefs.sync")) continue;
      if (!record && !hasCap(peer, "prefs.confirm")) continue;
      const snapshot = record ? prefsSnapshot(peer, record) : { subset: {}, rev: 0, updatedAt: 0, navRev: 0 };
      send(peer, { type: "prefs_changed", ...snapshot }, config);
    }
  }
  const prefsStore = new PrefsStore(index.dir, notifyPrefs);
  // Speech-to-text (STT): per-account provider config store (keys stored only in relay 0600 files)
  const sttStore = relayContext.sttStore || new SttStore(index.dir);
  relayContext.sttStore = sttStore;
  // Viewer channel uses a single configured account (ignores client-supplied accountId)
  const viewerAccount = () => normalizeAccount(config.accountId);

  function loopbackViewer(socket) {
    return socket._socket?.localAddress === "127.0.0.1" && socket._socket?.remoteAddress === "127.0.0.1";
  }

  function sendAuthResult(socket, result) {
    const accountId = viewerAccount();
    if (hasCap(socket, "prefs.sync")) {
      const record = prefsStore.get(accountId);
      if (record !== undefined) result.prefs = record ? prefsSnapshot(socket, record) : null;
    }
    if (rooms.cleanup?.unavailable || (hasCap(socket, "prefs.sync") && result.prefs === undefined) ||
        (hasCap(socket, "room.inbox") && rooms.inbox?.unavailable(accountId)) ||
        (hasCap(socket, "room.schedule") && rooms.schedule?.store.unavailable(accountId))) {
      result.metadataReadPending = true;
    }
    if (hasCap(socket, "session.cleanup")) {
      result.accountId = accountId;
      result.cleanupPending = !!rooms.cleanup?.pending.size;
    }
    if (config.personalAccess && result.ok && loopbackViewer(socket)) result.localCheck = true;
    send(socket, result, config);
  }

  /* ---------------- Viewer identity keys (crypto Phase 2, design §3.2–§3.5 / §7) ---------------- */

  /** Roster read that never throws: a broken roster reads as "no such viewer". */
  const viewerRowSafe = (viewerId) => {
    try {
      return index.getViewerRow(viewerAccount(), viewerId);
    } catch {
      return null;
    }
  };

  /**
   * Live keyed viewer endpoints for content-key routing: connections that completed
   * viewer challenge-response auth whose roster row is still active. keyFp/boxPub
   * always come from the roster row, never from the connection's own claims.
   */
  const viewerKeyEndpoints = (accountId) => {
    const out = [];
    if (accountId !== viewerAccount()) return out;
    for (const viewerConnection of rooms.viewers) {
      const state = viewerConnection._state;
      if (!state || !state.authed || state.auth !== "key" || !state.viewerId || viewerConnection.readyState !== 1) continue;
      const row = viewerRowSafe(state.viewerId);
      if (!row || row.revokedAt || !row.signPub || !row.boxPub) continue;
      out.push({ ws: viewerConnection, viewerId: state.viewerId, keyFp: keyFingerprint(row.signPub), boxPub: row.boxPub });
    }
    return out;
  };
  // The local channel consults this provider when routing content_key_grant frames
  // and when broadcasting content_key_request frames to every keyed end.
  relayContext.viewerKeyEndpoints = viewerKeyEndpoints;

  const ADMIN_REPLAY_WINDOW_MS = 5 * 60 * 1000;
  const ADMIN_REPLAY_MAX = 2000;
  const adminSigReplay = new Map(); // `${signerId}\0${nonce}` -> expiresAt

  const MUTATING_ROOM_COMMANDS = new Set([
    "prompt", "steer", "follow_up", "abort", "compact", "regenerate",
    "new_session", "switch_session", "fork", "clone", "navigate_tree", "delete_session",
    "bash", "shell_open", "shell_input", "shell_resize", "shell_close",
    "set_model", "set_thinking_level", "set_session_name", "rename_session",
    "rename_session_file", "fork_session_file",
  ]);
  const plaintextPolicy = () => (config && config.cryptoPlaintextRooms) || "allow";
  const expirePendingPair = (entry) => {
    const pendingWs = entry && entry.pending && entry.pending.ws;
    if (pendingWs && pendingWs.readyState === 1) {
      send(pendingWs, { type: "pair_expired" }, config);
      try { pendingWs.close(1000, "pair expired"); } catch {}
    }
  };

  /**
   * adminSig track (design §7): instead of the adminToken, a registered, admin-flagged,
   * non-revoked viewer signs the management frame with its VIK. The signed payload is
   * pinned in pairing.adminPayload and documented in protocol/v4.json (crypto.auth).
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
  const rejectAdminAny = (socket, frame) => {
    if (adminAuthorized(config, frame) || adminSigAuthorized(socket, frame)) return false;
    const origId = frame.id ? String(frame.id) : null;
    const label = frame.command ? `${frame.type} (${frame.command})` : frame.type;
    log("admin command rejected (neither adminToken nor adminSig passed):", label);
    send(socket, ackFrame(origId, false, { error: ADMIN_REQUIRED_TEXT, code: ADMIN_REQUIRED }), config);
    return true;
  };
  /** Server-side remote execution policy gate (frontends cannot override). */
  const SHELL_GATED_COMMANDS = new Set(["shell_open", "shell_input", "shell_resize"]);
  const rejectPolicyBlockedCommand = (socket, frame, cmdName, extra = {}) => {
    const origId = frame.id ? String(frame.id) : null;
    if (config.allowRemoteBash === false && cmdName === "bash") {
      send(socket, ackFrame(origId, false, { ...extra, error: "Remote bash is disabled on this relay (allowRemoteBash=false)", code: "unsupported" }), config);
      return true;
    }
    if (config.allowRemoteShell === false && SHELL_GATED_COMMANDS.has(cmdName)) {
      send(socket, ackFrame(origId, false, { ...extra, error: "Remote interactive shell is disabled on this relay (allowRemoteShell=false)", code: "unsupported" }), config);
      return true;
    }
    return false;
  };
  // Warn if adminToken equals viewerToken when startRelay is called directly (config loader warns once otherwise).
  warnAdminTokenSeparation(config);
  if (config.allowIpv6Lan === true && !config.publicUrl) {
    console.error("[relay] warning: allowIpv6Lan is enabled without a configured publicUrl/TLS. Global IPv6 LAN candidates serve plaintext HTTP/WS inside the local /64 prefix; prefer Tailscale or TLS where possible.");
  }
  const sourceAllowed = (req) => {
    const addr = req?.socket?.remoteAddress;
    if (config.lanPolicy === "off") return isLoopbackIp(addr);
    if (config.lanPolicy === "private-subnet") {
      return isAllowedPrivateSource(addr, { allowIpv6Lan: config.allowIpv6Lan === true, allowTailscale: true });
    }
    return true;
  };
  const serveWeb = makeServeWeb(config.webRoot || path.join(ROOT, "web"), {
    securityHeaders: config.securityHeaders !== false,
    cspConnectSrc: config.cspConnectSrc,
    cspExtraConnectSrc: config.cspExtraConnectSrc,
  });
  const handleSttHttp = createSttHttpHandler({
    config,
    sttStore,
    accountIdOf: viewerAccount,
    requestSourceOf: (req) => requestSource(req, config),
    authLockLeft: (source) => authLockLeft(source),
    noteAuthFailure: (source) => noteAuthFailure(source),
    noteAuthSuccess: (source) => noteAuthSuccess(source),
    noteLockedReject: (source, left) => noteLockedReject(source, left),
    fetchImpl: config && typeof config.sttFetch === "function" ? config.sttFetch : undefined,
  });
  // /healthz is unauthenticated (for monitoring/loopback checks), /api/stt/* uses viewer auth, everything else serves static assets.
  const { serveReadiness } = require("./readiness");
  const serveViewer = (request, response) => {
    if (!sourceAllowed(request)) {
      const sec = config.securityHeaders === false ? {} : {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      };
      response.writeHead(403, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...sec });
      response.end(JSON.stringify({ ok: false, error: "Access restricted to private network sources" }));
      return;
    }
    if (serveReadiness(request, response, "viewer", config, relayContext)) return;
    if (request.method === "GET" || request.method === "HEAD") {
      let pathname = "";
      try {
        pathname = new URL(request.url, "http://127.0.0.1").pathname;
      } catch {}
      if (pathname === "/healthz") {
        const health = healthBody(rooms, relayContext.startedAt, config.serverName, relayContext.relayId);
        if (config.personalAccess && config.lanPolicy !== "private-subnet" && config.lanPolicy !== "off") health.lanReady = lan.ready();
        const body = JSON.stringify(health);
        const baseSecurityHeaders = config.securityHeaders === false ? {} : {
          "X-Content-Type-Options": "nosniff",
          "X-Frame-Options": "DENY",
          "Referrer-Policy": "no-referrer",
        };
        response.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*",
          ...baseSecurityHeaders,
        });
        response.end(request.method === "HEAD" ? undefined : body);
        return;
      }
    }
    if (handleSttHttp(request, response)) return;
    serveWeb(request, response);
  };
  const server = http.createServer(serveViewer);
  const deflate = config.perMessageDeflate
    ? {
        threshold: 1024,
        zlibDeflateOptions: { level: 1, memLevel: 7 },
        serverNoContextTakeover: true,
        clientNoContextTakeover: true,
        concurrencyLimit: 8,
      }
    : false;
  const wss = new WebSocketServer({ server, maxPayload: config.maxPayloadBytes, perMessageDeflate: deflate });
  relayContext.lanAddress = "";
  const lan = require("./lan").createLanListener(config, serveViewer, wss, address => {
    relayContext.lanAddress = address;
    if (!rooms.shuttingDown) relayContext.broadcastControllers?.();
  });
  // Delegate startup failures (port in use, etc.) to startRelay via onError; keep legacy exit behavior otherwise.
  server.on("error", (serverError) => {
    console.error("[relay] viewer server error:", serverError.message);
    if (typeof onError === "function") onError(serverError);
    else if (config.exitOnListenError !== false) process.exit(1);
  });
  wss.on("error", (socketError) => {
    console.error("[relay] viewer ws error:", socketError.message);
    if (typeof onError === "function") onError(socketError);
    else if (config.exitOnListenError !== false) process.exit(1);
  });
  server.listen({ port: config.viewerPort, host: config.viewerHost || "127.0.0.1" }, () => {
    const actualPort = server.address().port;
    relayContext.viewerPort = actualPort;
    log(`viewer channel listening on :${actualPort}`);
    if (config.lanPolicy === "private-subnet" || config.lanPolicy === "off") onListening?.(actualPort);
    else lan.start(actualPort, () => onListening?.(actualPort));
  });

  const broadcastControllers = createControllersBroadcaster(rooms, config, relayContext);
  relayContext.broadcastControllers = broadcastControllers;

  function sendInitialSnapshot(socket, room, since) {
    const options = { limit: config.maxSnapshotRecords, maxBytes: config.maxSnapshotBytes };
    let initial;
    if (since?.rev) initial = store.snapshot(room.id, { ...options, since });
    const delta = !!initial?.delta;
    let presence;
    const snapBody = delta ? snapshotBodyWithFinalFrames(snapshotBodyFrom(initial), room)
      : rooms.snapshotBody(room.id, () => {
          const snapshot = initial || store.snapshot(room.id, options);
          presence = inspectLiveHistory(room, snapshot, store);
          return snapshotBodyFrom(snapshot);
        });
    if (room.snap && presence) room.snap.presence = presence;
    send(socket, snapshotFrame(room, snapBody), config);
    if (room.usage) send(socket, { type: "usage_state", room: room.id, usage: room.usage }, config);
    sendCachedQueue(socket, room, config);
    sendCachedRemoteQueue(socket, room, config);
    // Replay task list regardless of full vs delta snapshot
    sendCachedTaskList(socket, room, config);
    sendCachedAgentState(socket, room, config);
    // Replay assistant draft only on full snapshot (before tool execution catch-up)
    if (!delta) sendCachedAssistant(socket, room, config, store, false, presence);
    sendCachedTools(socket, room, config, false, presence);
    sendCachedToolEnds(socket, room, config);
    sendCachedAutoRetry(socket, room, config);
    sendCachedUiPrompt(socket, room, config);
    sendCachedDialogs(socket, room, config);
    sendCachedExtStatus(socket, room, config);
    sendCachedCompaction(socket, room, config);
  }

  /** O2 dialog answer receipt sequence (monotonic in-process counter). */
  let dialogAnswerSeq = 0;

  /* ---------------- Viewer auth protection (per source) ----------------
   * Tracks failures per source and temporarily locks out brute-force attempts; cleared immediately on success.
   * Uses pairing.requestSource (trusts XFF only from loopback, taking the last hop). */
  const authFailMax = positiveInt(config.viewerAuthFailMax, DEFAULT_CONFIG.viewerAuthFailMax);
  const authFailWindowMs = positiveInt(config.viewerAuthFailWindowMs, DEFAULT_CONFIG.viewerAuthFailWindowMs);
  const authLockMs = positiveInt(config.viewerAuthLockMs, DEFAULT_CONFIG.viewerAuthLockMs);
  const maxUnauthenticated = positiveInt(config.maxUnauthenticatedViewers, DEFAULT_CONFIG.maxUnauthenticatedViewers);
  const authFailures = new Map(); // source -> { times: number[], lockedUntil, lastLog, lastLockLog }
  let unauthenticated = 0;
  let lastCapLog = 0;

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

  /**
   * Forward a frame without a command result channel (message / abort).
   * Acknowledge only after delivery to the local socket. For an identified
   * message the queue first waits for its durable handoff record.
   */
  function forwardToLocal(socket, room, outboundFrame, requestFrame, failText, cid) {
    const local = room.local;
    if (!local || local.readyState !== 1) {
      send(socket, ackFrame(requestFrame.id, false, { room: room.id, error: failText.offline, code: "room_offline" }), config);
      return false;
    }
    const handoff = prepareSend(socket, room, cid, requestFrame.id);
    if (!handoff) return false;
    if (handoff.ready) return { handoff, dispatch };
    return dispatch();

    function dispatch() {
      if (handoff.ready && rejectChangedTarget(socket, requestFrame, room, requestFrame.id)) {
        handoff.onResult({ ok: false, code: "session_switched" });
        return;
      }
      const max = (config && config.viewerMaxBufferBytes) || DEFAULT_CONFIG.viewerMaxBufferBytes;
      const backlogged = Number(local.bufferedAmount) > max;
      if (send(local, outboundFrame, config)) {
        send(socket, ackFrame(requestFrame.id, true, { room: room.id }), config);
        return;
      }
      handoff.onResult?.({ ok: false, code: "offline" });
      // Re-check readyState after send failure: backpressure -> busy, closed socket -> room_offline.
      const offline = local.readyState !== 1;
      const reason = offline && !backlogged ? "peer_offline" : "peer_backpressure";
      log(reason === "peer_offline" ? "local channel closed; not forwarded:" : "local channel congested; not forwarded:", room.id, outboundFrame.type);
      if (reason === "peer_offline") {
        send(socket, ackFrame(requestFrame.id, false, { room: room.id, error: failText.offline, code: "room_offline" }), config);
      } else {
        send(socket, ackFrame(requestFrame.id, false, { room: room.id, error: failText.backpressure, code: "busy" }), config);
      }
      return false;
    }
  }

  /**
   * Keep in-flight commands in commandWaiters after viewer disconnect so late results still run onResult
   * (e.g. session purge after delete_session), with a fallback cleanup timer after timeout + reconcile grace.
   */
  function armOrphanCleanup(entry, rooms) {
    if (entry._orphanTimer || entry._settled) return;
    // L-20: viewer disconnect does not stop device execution; retain until timeout + reconcile window.
    const timeoutMs = Math.max(1000, Number(entry.timeoutMs) || 0);
    const delayMs = timeoutMs + Math.max(timeoutMs, COMMAND_RECONCILE_GRACE_MS);
    entry._orphanTimer = setTimeout(() => {
      entry._orphanTimer = null;
      if (entry.done || entry.waiters.length || rooms.commandWaiters.get(entry.wireId) !== entry) return;
      log("command has no waiters and reconcile window ended; cleaning up:", entry.room && entry.room.id, entry.wireId, entry.command);
      settleEntry(entry);
      rooms.commandWaiters.delete(entry.wireId);
      if (entry.key && rooms.dedupe.get(entry.key) === entry) rooms.dedupe.delete(entry.key);
    }, delayMs);
    if (entry._orphanTimer.unref) entry._orphanTimer.unref();
  }

  function ownsSession(room, deviceId, accountId) {
    return (room.deviceId || UNREGISTERED_DEVICE) === deviceId &&
      (room.accountId || DEFAULT_ACCOUNT) === accountId;
  }

  function ownRoom(roomId) {
    const candidate = rooms.peek(String(roomId || ""));
    if (!candidate || (candidate.accountId || DEFAULT_ACCOUNT) !== viewerAccount()) return null;
    return rooms.touch(candidate);
  }

  // An offline queue can outlive the device that originally registered
  // this room id. Keep the check and the dispatch in one synchronous turn.
  function rejectChangedTarget(socket, frame, room, origId) {
    if ((frame.expectedDeviceId === undefined || frame.expectedDeviceId === (room.deviceId || UNREGISTERED_DEVICE)) &&
        (frame.expectedAccountId === undefined || frame.expectedAccountId === (room.accountId || DEFAULT_ACCOUNT))) {
      if (frame.expectedClearedAt === undefined) return false;
      try {
        const row = index.getSession(room.accountId || DEFAULT_ACCOUNT, room.deviceId || UNREGISTERED_DEVICE, room.id);
        const actual = row?.deleted ? Math.trunc(row.updatedAt) : row?.clearedAt || 0;
        if (frame.expectedClearedAt === actual && !rooms.cleanup?.holdsRoom(room.id)) return false;
      } catch { /* Never dispatch a queued prompt if its target is unverifiable. */ }
    }
    send(socket, ackFrame(origId, false, {
      room: room.id, code: "session_switched", error: "Target session changed; operation was not executed",
    }), config);
    return true;
  }

  // A terminal message can outlive the command cache and even the process.
  // Refuse to execute a used cid, without inferring success from the id alone.
  // Only a successful reservation may cross the socket boundary. The
  // terminal receipt is still the only proof that the message ran.
  function prepareSend(socket, room, cid, id) {
    if (!cid) return {};
    if (unforwardedByRoom.get(room)?.cid === cid) unforwardedByRoom.delete(room);
    const claim = rooms.receipts.reserveSend(room, cid, true);
    if (claim.state === "reserved") return claim;
    const reasons = {
      final: "This message ID already has a receipt. Check the session before resending.",
      duplicate: "This message may have already been forwarded. Check the session before resending.",
      unknown: "Could not verify previous deliveries. Check the session before retrying.",
      full: "Too many recent messages. Wait a moment before sending again.",
      failed: "The relay could not save a delivery record. Check the relay storage before retrying.",
    };
    const unsent = claim.state === "failed" || claim.state === "full";
    send(socket, ackFrame(id, false, {
      room: room.id, code: unsent ? "busy" : "result_unknown", error: reasons[claim.state],
      dedup: claim.state === "duplicate" || claim.state === "final",
    }), config);
    return null;
  }

  /** Forward one viewer command to `local` (real room or {id:""} placeholder for harness_start). */
  function runCommand(socket, frame, room, local, extra = {}) {
    const origId = frame.id ? String(frame.id) : null;
    const cmdName = String(frame.command || "");
    const commandArgs = frame.args && typeof frame.args === "object" ? frame.args : {};
    const timeoutMs = extra.timeoutMs || commandTimeoutMs(cmdName, commandArgs, config.harnessStartTimeoutMs);
    // A copied room can register on a different device. Neither its cached
    // reads nor the original device's writes belong to that new target.
    const scope = extra.dedupeScope || JSON.stringify(["room", room?.accountId || viewerAccount(), room?.deviceId || "", room?.id || ""]);
    const dedupeKey = typeof frame.dedupeKey === "string" && frame.dedupeKey && frame.dedupeKey.length <= 128
      ? dedupeKeyOf(scope, cmdName, commandArgs, frame.dedupeKey)
      : null;
    const ackExtra = { room: room && room.id, deviceId: extra.deviceId };
    if (MESSAGE_COMMANDS.has(cmdName) && commandArgs.cid != null && !cleanCid(commandArgs.cid)) {
      send(socket, ackFrame(origId, false, { ...ackExtra, error: "Invalid cid", code: "bad_args" }), config);
      return;
    }
    if (dedupeKey) {
      pruneDedupe(rooms, config);
      const dedupedEntry = rooms.dedupe.get(dedupeKey);
      if (dedupedEntry) {
        if (dedupedEntry.done) {
          log("command retry hit dedupe cache; replaying result:", scope, dedupedEntry.wireId, cmdName);
          send(socket, ackFrame(origId, dedupedEntry.result.ok, {
            ...ackExtra,
            dedup: true,
            ...(dedupedEntry.result.ok ? { data: dedupedEntry.result.data } : { error: dedupedEntry.result.error, code: dedupedEntry.result.code }),
          }), config);
          return;
        }
        log("command retry hit in-flight request; coalescing waiter:", scope, dedupedEntry.wireId, cmdName);
        // The original acceptance may have been lost. Repeat the acceptance,
        // but keep a single waiter and the original deadline for this request.
        if (!dedupedEntry.waiters.some(w => w.ws === socket && w.origId === origId)) {
          const waiter = { ws: socket, origId, timer: null };
          dedupedEntry.waiters.push(waiter);
          armWaiter(rooms, dedupedEntry, waiter, config);
        }
        send(socket, { type: "command_accepted", id: origId, room: room && room.id ? room.id : undefined, deviceId: extra.deviceId, timeoutMs: dedupedEntry.timeoutMs, dedup: true }, config);
        return;
      }
    }
    // A lookup is allowed to join a waiter or return a cached result only.
    // Missing, expired, differently scoped or evicted keys cannot start work.
    if (frame.lookupOnly === true) {
      const last = frame.checkUnsent === true && room && unforwardedByRoom.get(room);
      if (last && last.key === dedupeKey && last.id === origId && last.cid === commandArgs.cid &&
          last.instance === room.instance && last.epoch === room.epoch && last.generation === room.generation &&
          performance.now() < last.until) {
        send(socket, { ...ackFrame(origId, false, { ...ackExtra, code: "offline", dedup: true }), notForwarded: true }, config);
        return;
      }
      send(socket, ackFrame(origId, false, {
        ...ackExtra, code: "result_unknown",
        error: "The previous result is unavailable. Check the session before retrying.",
      }), config);
      return;
    }
    if (!local || local.readyState !== 1) {
      send(socket, ackFrame(origId, false, { ...ackExtra, error: "Host is not connected; cannot execute", code: extra.offlineCode || "room_offline" }), config);
      if (extra.onSettle) extra.onSettle();
      return;
    }
    const handoff = MESSAGE_COMMANDS.has(cmdName) ? prepareSend(socket, room, commandArgs.cid, origId) : {};
    if (!handoff) return;
    if (handoff.ready) return { handoff, dispatch, viewerLeft };
    return dispatch();

    function viewerLeft(job) {
      if (!dedupeKey || !origId || origId.length > 128) return;
      unforwardedByRoom.set(room, {
        key: dedupeKey, id: origId, cid: commandArgs.cid,
        instance: job.instance, epoch: job.epoch, generation: job.generation,
        until: performance.now() + COMMAND_RECONCILE_GRACE_MS,
      });
    }

    function dispatch() {
      if (handoff.ready && rejectChangedTarget(socket, frame, room, origId)) {
        handoff.onResult({ ok: false, code: "session_switched" });
        return;
      }
      if (extra.onForward) extra.onForward();
      const wireId = "w_" + crypto.randomBytes(8).toString("hex");
      log("forwarding command:", scope || (room && room.id), wireId, cmdName, "timeout=" + timeoutMs);
      const entry = {
        wireId,
        room: room || { id: "" },
        command: cmdName,
        local,
        timeoutMs,
        waiters: [],
        done: false,
        result: null,
        at: Date.now(),
        key: dedupeKey,
        deviceId: extra.deviceId,
        onSettle: extra.onSettle,
        // P9 B: hook run after result settles and before sending ack (e.g. purge server copies after delete)
        onResult: handoff.onResult || extra.onResult,
      };
      const waiter = { ws: socket, origId, timer: null };
      entry.waiters.push(waiter);
      armWaiter(rooms, entry, waiter, config);
      rooms.commandWaiters.set(wireId, entry);
      if (dedupeKey) rooms.dedupe.set(dedupeKey, entry);
      const outboundFrame = { type: "command", id: wireId, command: cmdName, args: commandArgs, timeoutMs };
      if (room && room.id) outboundFrame.room = room.id;
      if (extra.deviceId) outboundFrame.deviceId = extra.deviceId;
      // M-7: verify send(local, outboundFrame) succeeded before accepting; on failure
      // unwind waiter/dedupe/onSettle (releasing harness startInFlight) immediately.
      if (!send(local, outboundFrame, config)) {
        handoff.onResult?.({ ok: false, code: "offline" });
        finishWaiter(waiter);
        entry.waiters = [];
        rooms.commandWaiters.delete(wireId);
        if (dedupeKey && rooms.dedupe.get(dedupeKey) === entry) rooms.dedupe.delete(dedupeKey);
        settleEntry(entry);
        send(socket, ackFrame(origId, false, { ...ackExtra, error: "Host message channel is unavailable; command could not be sent. Please try again later.", code: "offline" }), config);
        return;
      }
      send(socket, { type: "command_accepted", id: origId, room: room && room.id ? room.id : undefined, deviceId: extra.deviceId, timeoutMs }, config);
    }
  }

  function onlineRoomByCwd(deviceId, cwd, platform = "", activeRoomId = null) {
    const want = normPath(cwd, platform);
    // D-4: registration no longer renews lastActivity, so "most recently
    // active" is no longer a safe proxy for "the room the device is
    // actually in". Callers asking "which room is running in this cwd"
    // (harness_start's already_running pre-check) pass the device's
    // declared active room (noteActive at registration) and it wins when
    // it checks out. The session-file-op callers deliberately keep the
    // plain scan: spec D8 (P2-1) pins cwd-match first with the active
    // room as their explicit fallback right after the call.
    if (activeRoomId) {
      const active = rooms.peek(activeRoomId);
      if (active && active.online && active.deviceId === deviceId &&
          normPath(active.cwd || "", platform) === want) return active;
    }
    let best = null;
    for (const room of rooms.map.values()) {
      if (!room.online || room.deviceId !== deviceId) continue;
      if (normPath(room.cwd || "", platform) !== want) continue;
      if (!best || (room.lastActivity || 0) >= (best.lastActivity || 0)) best = room;
    }
    return best;
  }

  function routeHarness(socket, frame, deviceRecord, harnessArgs) {
    const origId = frame.id ? String(frame.id) : null;
    const cwd = typeof harnessArgs.cwd === "string" ? harnessArgs.cwd : "";
    const sessionId = typeof harnessArgs.sessionId === "string" ? harnessArgs.sessionId : "";
    const hasCwd = !!cwd;
    const hasSid = !!sessionId;
    if (hasCwd === hasSid) {
      send(socket, ackFrame(origId, false, { error: HARNESS_ARGS, code: "bad_args", deviceId: deviceRecord.id }), config);
      return;
    }
    if (hasCwd) {
      // P9 C: allow cwd in the device allowlist or under browseRoots (relay coarse check; attach re-checks realpath)
      const allowed = cwdAllowed(deviceRecord.projects, cwd, deviceRecord.platform) ||
        (hasCap(deviceRecord.conn, "fs.browse") && underRoots(deviceRecord.browseRoots, cwd, deviceRecord.platform));
      if (!allowed) {
        send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.cwd_not_allowed, code: "cwd_not_allowed", deviceId: deviceRecord.id }), config);
        return;
      }
      const running = onlineRoomByCwd(deviceRecord.id, cwd, deviceRecord.platform, deviceRecord.activeRoomId);
      if (running) {
        send(socket, ackFrame(origId, true, { deviceId: deviceRecord.id, data: { status: "already_running", roomId: running.id } }), config);
        return;
      }
    } else {
      let row = null;
      try { row = index.getSession(deviceRecord.accountId || DEFAULT_ACCOUNT, deviceRecord.id, sessionId); } catch { row = null; }
      if (!row || row.deleted) {
        send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.session_not_found, code: "session_not_found", deviceId: deviceRecord.id }), config);
        return;
      }
      const live = rooms.peek(sessionId);
      if (live && live.online) {
        // The registry has one live owner per room ID. Opening the wrong
        // copy or launching a competing bridge could redirect the next send.
        if (!ownsSession(live, deviceRecord.id, deviceRecord.accountId || DEFAULT_ACCOUNT)) {
          send(socket, ackFrame(origId, false, {
            deviceId: deviceRecord.id, code: "session_switched",
            error: "This session ID is active on another device. Close that session before opening this copy.",
          }), config);
          return;
        }
        send(socket, ackFrame(origId, true, { deviceId: deviceRecord.id, data: { status: "already_running", roomId: live.id } }), config);
        return;
      }
    }
    const dedupeKey = typeof frame.dedupeKey === "string" && frame.dedupeKey && frame.dedupeKey.length <= 128
      ? dedupeKeyOf(deviceRecord.id, "harness_start", harnessArgs, frame.dedupeKey)
      : null;
    if (deviceRecord.startInFlight) {
      const dedupedEntry = dedupeKey && rooms.dedupe.get(dedupeKey);
      if (!(dedupedEntry && !dedupedEntry.done && dedupedEntry.command === "harness_start")) {
        send(socket, ackFrame(origId, false, { error: HARNESS_BUSY, code: "harness_busy", deviceId: deviceRecord.id }), config);
        return;
      }
    }
    runCommand(socket, frame, { id: "" }, deviceRecord.conn, {
      timeoutMs: config.harnessStartTimeoutMs || 10000,
      dedupeScope: deviceRecord.id,
      deviceId: deviceRecord.id,
      offlineCode: "device_offline",
      onForward: () => { deviceRecord.startInFlight = true; },
      onSettle: () => { deviceRecord.startInFlight = false; },
    });
  }

  // A stale read still answers its original request. Only the shared cache
  // backfill is conditional on no newer read, prefetch or edit winning.
  function fileCacheBackfill(scope, path) {
    const fill = relayContext.fileCache.beginRead(scope, path);
    return (result) => {
      if (result && result.ok && result.data) fill(result.data);
    };
  }

  function routeDeviceCommand(socket, frame) {
    const origId = frame.id ? String(frame.id) : null;
    const deviceId = String(frame.deviceId).trim();
    const cmdName = String(frame.command || "");
    const commandArgs = frame.args && typeof frame.args === "object" ? frame.args : {};
    const accountId = viewerAccount();
    const deviceRecord = devices.get(deviceId);
    const dev = deviceRecord; // Anchor shape pinned by ui-sync.test.mjs for file-level command routing
    if (deviceRecord && deviceRecord.accountId && deviceRecord.accountId !== accountId) {
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.no_device, code: "no_device", deviceId }), config);
      return;
    }
    let known = !!deviceRecord;
    if (!known) {
      try { known = !!index.getDeviceRow(accountId, deviceId); } catch { known = false; }
    }
    if (!known) {
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.no_device, code: "no_device", deviceId }), config);
      return;
    }
    if (rejectPolicyBlockedCommand(socket, frame, cmdName, { deviceId })) return;
    if (config.requireAdminForCommands === true && ADMIN_ONLY_COMMANDS.has(cmdName) && rejectAdminAny(socket, frame)) return;
    // Device-level get_file: serve from 5-minute ephemeral memory cache when fresh (supports brief offline reads);
    // fetch live and backfill cache after expiry.
    let deviceGetFileScope = null;
    if (cmdName === "get_file" && relayContext.fileCache) {
      const targetAccountId = boundAccount(index, devices, deviceId, config.accountId);
      const wantSessionId = typeof commandArgs.sessionId === "string" ? commandArgs.sessionId.trim() : "";
      const wantCwd = typeof commandArgs.cwd === "string" ? commandArgs.cwd.trim() : "";
      const platform = (deviceRecord && deviceRecord.platform) || "";
      let indexedRow = null;
      if (wantSessionId) {
        try { indexedRow = index.getSession(targetAccountId, deviceId, wantSessionId); } catch { indexedRow = null; }
      }
      const cwdMismatch = !!(
        wantSessionId &&
        wantCwd &&
        indexedRow &&
        indexedRow.cwd &&
        normPath(wantCwd, platform) !== normPath(indexedRow.cwd, platform)
      );
      const effectiveCwd = wantCwd || (indexedRow && indexedRow.cwd) || "";
      const matchedForCache = effectiveCwd ? onlineRoomByCwd(deviceId, effectiveCwd, platform) : null;
      const encSession = !!((matchedForCache && store.encInfo(matchedForCache.id)) || (wantSessionId && store.encInfo(wantSessionId)));
      if (effectiveCwd && !cwdMismatch && !encSession) {
        deviceGetFileScope = {
          accountId: targetAccountId,
          deviceId,
          roomId: (matchedForCache && matchedForCache.id) || wantSessionId,
          cwd: effectiveCwd,
          platform,
        };
        if (commandArgs.forceRefresh !== true) {
          const cached = relayContext.fileCache.get(deviceGetFileScope, commandArgs.path);
          if (cached) {
            send(socket, ackFrame(origId, true, {
              ...(matchedForCache ? { room: matchedForCache.id } : {}),
              deviceId,
              data: cached,
            }), config);
            return;
          }
        }
      }
    }
    if (!deviceRecord || !deviceRecord.online || !deviceRecord.conn || deviceRecord.conn.readyState !== 1) {
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.device_offline, code: "device_offline", deviceId }), config);
      return;
    }
    if (cmdName === "harness_start") {
      routeHarness(socket, frame, deviceRecord, commandArgs);
      return;
    }
    if (cmdName === "list_dirs") {
      // P9 C: directory browsing must go to attach declaring fs.browse instead of falling through to extension rooms.
      if (!hasCap(deviceRecord.conn, "fs.browse")) {
        send(socket, ackFrame(origId, false, { error: PROTOCOL.errors.device_update_required.message, code: "device_update_required", deviceId }), config);
        return;
      }
      runCommand(socket, frame, null, deviceRecord.conn, { dedupeScope: deviceId, deviceId });
      return;
    }
    // System operations (device.ops): attach executes them, so the whole group
    // always goes to the device connection — with or without an active session —
    // and never to a room. This short-circuit must precede the active-room logic
    // below, which would otherwise hand the command to the extension.
    if (DEVICE_OPERATION_COMMANDS.has(cmdName) || DIRECT_DEVICE_COMMANDS.has(cmdName) || cmdName === "get_pi_update_info" || cmdName === "get_operation_status") {
      runCommand(socket, frame, null, deviceRecord.conn, { dedupeScope: deviceId, deviceId });
      return;
    }
    // File-level session ops do not require the target session to be active, but must run on an extension socket
    // (or attach if it declares session.file_ops). P2-1 (spec D8): prefer a live room in the target session's cwd,
    // then active room / any online room / session.file_ops fallback.
    if (INACTIVE_SESSION_COMMANDS.has(cmdName) && DEVICE_COMMANDS.has(cmdName)) {
      const ws = socket; // Anchor shape pinned by ui-sync.test.mjs: runCommand(ws, msg, targetRoom, local, extra)
      const msg = frame; // Same anchor: incoming request frame
      const targetPath = typeof commandArgs.sessionPath === "string" ? commandArgs.sessionPath : "";
      const targetId = typeof commandArgs.sessionId === "string" && commandArgs.sessionId.trim()
        ? commandArgs.sessionId.trim()
        : sessionIdFromPath(targetPath);
      const targetAccountId = boundAccount(index, devices, deviceId, config.accountId);
      let row = null;
      if (targetId) {
        try { row = index.getSession(targetAccountId, deviceId, targetId); } catch {
          send(socket, ackFrame(origId, false, { deviceId, code: "server_error", error: "Unable to read the session index" }), config);
          return;
        }
        // A file menu may stay open across a replacement or a restore.
        // Do not route an old operation to a new incarnation of this id.
        if (row?.deleted || rooms.cleanup?.has(targetAccountId, deviceId, targetId) ||
            (commandArgs.expectedClearedAt !== undefined && (!row || (row.clearedAt || 0) !== commandArgs.expectedClearedAt)) ||
            (commandArgs.sessionId && row?.path && targetPath && normPath(row.path, dev.platform) !== normPath(targetPath, dev.platform))) {
          send(socket, ackFrame(origId, false, { deviceId, code: "session_switched", error: PROTOCOL.errors.session_switched.message }), config);
          return;
        }
        if (cmdName === "rename_session_file" && rooms.peek(targetId)?.online) {
          send(socket, ackFrame(origId, false, { deviceId, code: "session_running", error: "Session is running and cannot be renamed directly" }), config);
          return;
        }
      }
      let local = null;
      let targetRoom = null;
      if (row && row.cwd) {
        targetRoom = onlineRoomByCwd(deviceId, row.cwd, dev.platform || "");
        if (targetRoom && targetRoom.local && targetRoom.local.readyState === 1) local = targetRoom.local;
      }
      const canDeviceFileOps = !!(hasCap(deviceRecord.conn, "session.file_ops") && deviceRecord.conn && deviceRecord.conn.readyState === 1);
      if (!local && row && row.cwd && canDeviceFileOps) {
        // Cross-project fallback: no online room in target cwd, delegate to attach declaring session.file_ops
        targetRoom = null;
        local = deviceRecord.conn;
      }
      if (!local) {
        const active = dev.activeRoomId ? rooms.peek(dev.activeRoomId) : null;
        if (active && active.online && active.deviceId === deviceId && active.local && active.local.readyState === 1) {
          targetRoom = active;
          local = active.local;
        }
      }
      if (!local) {
        for (const candidate of rooms.map.values()) {
          if (candidate.deviceId === deviceId && candidate.local && candidate.local.readyState === 1) {
            targetRoom = candidate;
            local = candidate.local;
            break;
          }
        }
      }
      if (!local && canDeviceFileOps) {
        // Zero-online-room fallback: delegate to attach declaring session.file_ops
        targetRoom = null;
        local = deviceRecord.conn;
      }
      if (!local) {
        // attach handles harness_start only; return device_no_active_session immediately when no extension room is online.
        send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.device_no_active_session, code: "device_no_active_session", deviceId }), config);
        return;
      }
      const extra = { dedupeScope: deviceId, deviceId };
      // Keep deviceRecord.archives name and index in sync immediately after rename_session_file / fork_session_file.
      if (cmdName === "rename_session_file" || cmdName === "fork_session_file") {
        const archiveId = targetId;
        const fallbackName = typeof commandArgs.name === "string" ? commandArgs.name : "";
        extra.onResult = (result) => {
          if (!result || !result.ok) return;
          if (cmdName === "rename_session_file" && archiveId) {
            const archives = deviceRecord.archives;
            const body = archives && archives.get(archiveId);
            const name = (result.data && typeof result.data.name === "string" && result.data.name) || fallbackName;
            if (body && name) body.name = String(name).slice(0, 200);
          }
          const updatedSession = result.data && result.data.session;
          if (updatedSession && typeof updatedSession.id === "string" && updatedSession.id) {
            try {
              if (!rooms.cleanup?.has(targetAccountId, deviceId, updatedSession.id)) {
                const update = index.applyManifest(targetAccountId, deviceId, {
                  full: false, updatedAt: Date.now(), sessions: [updatedSession], allowRestore: () => false,
                }, Date.now(), null);
                if (update?.libraryChanged) {
                  deviceRecord.libraryRev = (deviceRecord.libraryRev || 0) + 1;
                  rooms.broadcastRoomList();
                }
              }
            } catch {}
          }
        };
      }
      // Body search routed at an enc room answers the same explicit unsupported
      // marker as the room-addressed path (never a silent omission).
      if (cmdName === "search_session_bodies" && targetRoom && store.encInfo(targetRoom.id)) {
        send(socket, ackFrame(origId, false, { error: "This session is encrypted; body search is not supported", code: "unsupported", room: targetRoom.id, data: { unsupported: true, reason: "room_encrypted", roomId: targetRoom.id } }), config);
        return;
      }
      runCommand(ws, msg, targetRoom, local, extra);
      return;
    }
    const attachFileCacheHook = (extraObj, targetRoomForHook) => {
      if (cmdName !== "get_file" || !relayContext.fileCache) return extraObj;
      if (targetRoomForHook && store.encInfo(targetRoomForHook.id)) return extraObj;
      const scope = deviceGetFileScope || (targetRoomForHook && targetRoomForHook.cwd
        ? {
            accountId: boundAccount(index, devices, deviceId, config.accountId),
            deviceId,
            roomId: targetRoomForHook.id,
            cwd: targetRoomForHook.cwd,
            platform: dev.platform || "",
          }
        : null);
      if (!scope) return extraObj;
      return { ...extraObj, onResult: fileCacheBackfill(scope, commandArgs.path) };
    };
    if (cmdName === "get_file" && ((typeof commandArgs.cwd === "string" && commandArgs.cwd.trim()) || (typeof commandArgs.sessionId === "string" && commandArgs.sessionId.trim()))) {
      // get_file targeting a specific cwd or archived sessionId: prefer live room in that cwd, else attach socket
      const wantCwd = typeof commandArgs.cwd === "string" ? commandArgs.cwd.trim() : "";
      if (wantCwd) {
        const matchedRoom = onlineRoomByCwd(deviceId, wantCwd, dev.platform || "");
        if (matchedRoom && matchedRoom.local && matchedRoom.local.readyState === 1) {
          rooms.touch(matchedRoom);
          runCommand(socket, frame, matchedRoom, matchedRoom.local, attachFileCacheHook({ dedupeScope: deviceId, deviceId }, matchedRoom));
          return;
        }
      }
      runCommand(socket, frame, null, deviceRecord.conn, attachFileCacheHook({ dedupeScope: deviceId, deviceId }, null));
      return;
    }
    const room = deviceRecord.activeRoomId ? rooms.peek(deviceRecord.activeRoomId) : null;
    const roomReady = !!(room && room.online && room.deviceId === deviceId);
    if (!roomReady) {
      if (deviceRecord.activeRoomId) deviceRecord.activeRoomId = null;
      // B-4: read-only device commands do not require an active session (still constrained by DEVICE_COMMANDS allowlist).
      if ((READONLY_DEVICE_COMMANDS.has(cmdName) || FALLBACK_DEVICE_COMMANDS.has(cmdName)) && DEVICE_COMMANDS.has(cmdName)) {
        runCommand(socket, frame, null, deviceRecord.conn, attachFileCacheHook({ dedupeScope: deviceId, deviceId }, null));
        return;
      }
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.device_no_active_session, code: "device_no_active_session", deviceId }), config);
      return;
    }
    if (!DEVICE_COMMANDS.has(cmdName)) {
      send(socket, ackFrame(origId, false, { error: "This command requires a room", code: "bad_args", deviceId }), config);
      return;
    }
    rooms.touch(room);
    // Same enc-search marker on the active-room fallback path.
    if (cmdName === "search_session_bodies" && store.encInfo(room.id)) {
      send(socket, ackFrame(origId, false, { error: "This session is encrypted; body search is not supported", code: "unsupported", room: room.id, data: { unsupported: true, reason: "room_encrypted", roomId: room.id } }), config);
      return;
    }
    runCommand(socket, frame, room, room.local, attachFileCacheHook({ dedupeScope: deviceId, deviceId }, room));
  }

  function afterHostDelete(accountId, deviceId, sessionId) {
    const generation = rooms.cleanup?.generation ?? 0;
    return result => {
      if (!result?.ok) return;
      if (result.data?.ok === false) {
        Object.assign(result, { ok: false, code: "server_error", error: "Delete failed" });
        return;
      }
      if (result.data?.sessionId && result.data.sessionId !== sessionId) {
        Object.assign(result, { ok: false, code: "session_switched", error: PROTOCOL.errors.session_switched.message });
        return;
      }
      if (rooms.cleanup?.completedSince(deviceId, sessionId, generation)) return;
      const removed = purgeSessions({ accountId, deviceId, ids: [sessionId], rooms, store, devices, index, config });
      if (!removed.includes(sessionId)) {
        Object.assign(result, { ok: false, code: "cleanup_pending", error: PROTOCOL.errors.cleanup_pending.message });
      }
    };
  }

  /**
   * Device-level delete_session routing (P9 B):
   *   1. Online attach declaring session.files -> locate and delete by id (passing pathHint if indexed)
   *   2. Otherwise online extension room in the target session's cwd (legacy R25 path)
   *   3. Otherwise device_update_required (if online) or device_offline
   * Only an existing tombstone returns already_deleted; server copies are purged only after confirmed deletion.
   */
  function routeDeleteSession(socket, frame) {
    const origId = frame.id ? String(frame.id) : null;
    const deviceId = String(frame.deviceId).trim();
    const sessionId = String((frame.args && frame.args.sessionId) || "").trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) {
      send(socket, ackFrame(origId, false, { error: "Invalid session id", code: "bad_args", deviceId }), config);
      return;
    }
    const deviceRecord = devices.get(deviceId);
    // Resolve account server-side so offline devices never look up the wrong account.
    const accountId = boundAccount(index, devices, deviceId, config.accountId);
    if (accountId !== viewerAccount()) {
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.no_device, code: "no_device", deviceId }), config);
      return;
    }
    // Running sessions cannot be deleted.
    const live = rooms.peek(sessionId);
    if (live && live.online) {
      send(socket, ackFrame(origId, false, { error: "Session is running and can’t be deleted", code: "session_running", deviceId }), config);
      return;
    }
    let row = null;
    try { row = index.getSession(accountId, deviceId, sessionId); } catch {
      send(socket, ackFrame(origId, false, { deviceId, code: "server_error", error: "Unable to read the session index" }), config);
      return;
    }
    if (!row?.deleted && frame.args?.expectedClearedAt !== undefined &&
        (!row || (row.clearedAt || 0) !== frame.args.expectedClearedAt)) {
      send(socket, ackFrame(origId, false, { deviceId, code: "session_switched", error: PROTOCOL.errors.session_switched.message }), config);
      return;
    }
    if (live && !ownsSession(live, deviceId, accountId)) {
      send(socket, ackFrame(origId, false, { deviceId, code: "session_switched", error: "Target session changed; operation was not executed" }), config);
      return;
    }
    if (rooms.cleanup?.unavailable) {
      send(socket, ackFrame(origId, false, { deviceId, code: "server_error", error: "Could not read pending removals. Check the relay storage and try again." }), config);
      return;
    }
    const purge = afterHostDelete(accountId, deviceId, sessionId);
    if (row?.deleted || rooms.cleanup?.has(accountId, deviceId, sessionId)) {
      // The original has already gone. Even a manual retry is local only.
      const result = { ok: true, data: { status: "already_deleted", method: null } };
      purge(result);
      send(socket, ackFrame(origId, result.ok, { deviceId, ...result }), config);
      return;
    }
    const attachOk = deviceRecord && deviceRecord.online && deviceRecord.conn && deviceRecord.conn.readyState === 1 && hasCap(deviceRecord.conn, "session.files");
    if (!row && !attachOk) {
      // Neither indexed nor searchable by attach: cannot confirm deletion, leave server copies intact.
      send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.session_not_found, code: "session_not_found", deviceId }), config);
      return;
    }
    if (attachOk) {
      const deleteArgs = { sessionId };
      if (deviceRecord.trash || frame.args?.requireTrash === true) deleteArgs.requireTrash = true;
      // Pass indexed path as a hint so attach distinguishes out-of-root from genuinely deleted.
      if (row && typeof row.path === "string" && row.path) deleteArgs.pathHint = row.path;
      runCommand(socket, { ...frame, args: deleteArgs }, null, deviceRecord.conn, { dedupeScope: deviceId, deviceId, onResult: purge });
      return;
    }
    // Row exists but attach lacks session.files: try an online extension room in the same cwd.
    const room = row.cwd ? onlineRoomByCwd(deviceId, row.cwd, deviceRecord ? deviceRecord.platform : "") : null;
    if (room && room.local && room.local.readyState === 1) {
      const args = { sessionId, sessionPath: row.path };
      if (deviceRecord?.trash || frame.args?.requireTrash === true) args.requireTrash = true;
      runCommand(socket, { ...frame, args }, room, room.local, { dedupeScope: deviceId, deviceId, onResult: purge });
      return;
    }
    const code = deviceRecord && deviceRecord.online ? "device_update_required" : "device_offline";
    send(socket, ackFrame(origId, false, {
      error: code === "device_offline" ? "Device not connected; connect before deleting" : "The attach window for this device needs updating",
      code,
      deviceId,
    }), config);
  }

  // Share a single completion callback per index job. Native promises
  // cannot detach a .then handler, so retain only current subscriptions in
  // an explicit set. Switching back to the same pending job costs one slot.
  const indexWaiters = new WeakMap();
  function onIndex(job, callback) {
    let listeners = indexWaiters.get(job);
    if (!listeners) {
      listeners = new Set();
      indexWaiters.set(job, listeners);
      const notify = error => {
        indexWaiters.delete(job);
        for (const fn of listeners) {
          try { fn(error); } catch (err) { log("Index callback failed:", err.message); }
        }
        listeners.clear();
      };
      job.then(() => notify(null), notify);
    }
    listeners.add(callback);
    return () => listeners.delete(callback);
  }

  wss.on("connection", (socket, req) => {
    if (!sourceAllowed(req)) {
      try { socket.close(1008, "Private network only"); } catch { try { socket.terminate(); } catch {} }
      return;
    }
    const greeting = require("./readiness").socketGreeting(req, "viewer", config);
    if (greeting) send(socket, greeting, config);
    socket._userAgent = String((req && req.headers && req.headers["user-agent"]) || "");
    const source = requestSource(req);
    // Reject locked-out sources immediately before consuming an unauthenticated slot.
    const lockLeft = authLockLeft(source);
    if (lockLeft > 0) {
      noteLockedReject(source, lockLeft);
      // Close with 1013 (Try Again Later) rather than sending auth_result so clients keep their token.
      try { socket.close(1013, "auth rate limited"); } catch {}
      return;
    }
    if (unauthenticated >= maxUnauthenticated) {
      const now = Date.now();
      if (!lastCapLog || now - lastCapLog > 5000) {
        lastCapLog = now;
        log("viewer unauthenticated connection cap reached; rejecting:", unauthenticated, "/", maxUnauthenticated, "source:", source);
      }
      try { socket.close(1013, "unauthenticated limit"); } catch {}
      return;
    }
    unauthenticated++;
    let unauthReleased = false;
    const releaseUnauthenticated = () => {
      if (unauthReleased) return;
      unauthReleased = true;
      unauthenticated = Math.max(0, unauthenticated - 1);
    };
    socket.on("close", releaseUnauthenticated);

    let pendingIndex = null;
    function clearIndex() {
      pendingIndex?.cancel();
      pendingIndex = null;
    }
    function stopResend(room) {
      if (!room?.resendWaiters?.length) return;
      room.resendWaiters = room.resendWaiters.filter(waiter => waiter !== socket);
      if (!room.resendWaiters.length) cancelResend(room);
    }
    function startViewerFlow() {
      // Replaying a few lost tokens must not fetch megabytes of history
      // or trigger get_state and the other subscribe side effects again.
      const repair = hasCap(socket, "viewer.live-replay") ? (room, streams) => {
        if (socket._room !== room || !room.viewers.has(socket) || !room.online) return;
        if (store.encInfo?.(room.id)) return;
        if (streams.has("message_update")) sendCachedAssistant(socket, room, config, store, true);
        if (streams.has("tool_execution_update")) sendCachedTools(socket, room, config, true);
      } : undefined;
      installViewerFlow(socket, config, viewerBudget, repair);
    }
    function leaveRoom() {
      clearIndex();
      const room = socket._room;
      if (!room) return;
      socket._viewerFlow?.leave();
      socket._room = null;
      room.viewers.delete(socket);
      stopResend(room);
      if (!room.viewers.size && !room.online) store.releaseCache?.(room.id);
      pushDialogGate(room, config);
    }
    function deferSnapshot(room, since) {
      const job = store.whenIndexed(room.id);
      if (pendingIndex?.job === job && pendingIndex.room === room) {
        pendingIndex.since = since;
        return;
      }
      clearIndex();
      const request = { room, since, job };
      pendingIndex = request;
      request.cancel = onIndex(job, error => {
        if (pendingIndex !== request) return;
        pendingIndex = null;
        if (socket.readyState !== 1 || socket._room !== room || rooms.peek(room.id) !== room || !room.viewers.has(socket)) return;
        try {
          if (error) throw error;
          // The placeholder may not yet have known the transcript's content mode.
          const enc = store.encInfo(room.id);
          if ((enc && !hasCap(socket, "crypto.content")) || (!enc && config.cryptoPlaintextRooms === "deny")) {
            leaveRoom();
            rooms.broadcastRoomList();
            send(socket, errorFrame(enc ? "crypto_required" : "unsupported", undefined, { room: room.id }), config);
            return;
          }
          sendInitialSnapshot(socket, room, request.since);
        } catch (e) {
          log("indexed snapshot failed:", room.id, e.message);
          if (socket._room === room) send(socket, errorFrame("server_error", undefined, { room: room.id }), config);
        }
      });
    }

    const viewerHandlers = {
      onMessage(frame) {
        const state = socket._state;
        if (!state.authed) {
          // Viewer challenge-response auth (crypto Phase 2, design §3.3): an auth frame
          // carrying keyFp starts a challenge, auth_response completes it. Isomorphic to
          // the local channel: the nonce lives only in connection memory and is deleted
          // on first use whatever the outcome, and the shared 10s unauthenticated
          // deadline (attachCommon's authTimer) is never extended by the challenge.
          const failKeyAuth = (code, error) => {
            noteAuthFailure(source);
            send(socket, { type: "auth_result", ok: false, error: error || PROTOCOL.errors[code].message, code }, config);
            try { socket.close(4003, "unauthorized"); } catch {}
          };
          if (frame.type === "auth_response") {
            const pend = state.viewerKeyAuth;
            delete state.viewerKeyAuth;
            if (!pend) { failKeyAuth("auth_failed", "No pending challenge to verify. Please restart auth."); return; }
            if (Date.now() > pend.expiresAt) { failKeyAuth("auth_failed", "Authentication challenge expired. Please reconnect and try again."); return; }
            const row = viewerRowSafe(pend.viewerId);
            if (row && row.revokedAt) { failKeyAuth("device_revoked"); return; }
            if (!row || !row.signPub || keyFingerprint(row.signPub) !== pend.keyFp) { failKeyAuth("device_mismatch"); return; }
            // The VIK is P-256: WebCrypto signatures are ECDSA/SHA-256 in IEEE P1363
            // form; the payload is the shared auth payload with viewerId as identity.
            if (!verifyP256(row.signPub, authPayload(pend.viewerId, pend.nonce, pend.clientNonce), frame.sig)) {
              log("viewer key auth signature verification failed:", pend.viewerId);
              failKeyAuth("auth_failed", "Invalid signature");
              return;
            }
            const protoError = helloVersionError(pend.hello);
            if (protoError) {
              log("viewer protocol version too low; rejecting handshake:", protoError.message, "source:", source);
              send(socket, {
                type: "auth_result",
                ok: false,
                code: protoError.code,
                error: protoError.message,
                proto: PROTOCOL.proto,
                minProto: PROTOCOL.minProto,
              }, config);
              try { socket.close(4003, "unsupported protocol"); } catch {}
              return;
            }
            noteAuthSuccess(source);
            releaseUnauthenticated();
            state.authed = true;
            Object.assign(state, parseHello(pend.hello));
            clearTimeout(state.authTimer);
            startViewerFlow();
            rooms.viewers.add(socket);
            state.auth = "key";
            state.viewerId = pend.viewerId;
            state.accountId = viewerAccount();
            state.connectedAt = Date.now();
            state.controller = createControllerMeta(state.client, socket._userAgent, { now: state.connectedAt });
            // New key-auth surface only: auth:"key", the bound viewerId, and the
            // account's agreed ackFp (null while unknown or diverged, §7). The token
            // path's auth_result below stays byte-identical for existing clients.
            const authResult = { type: "auth_result", ok: true, proto: PROTOCOL.proto, caps: RELAY_CAPS, boot: rooms.boot, maxPayloadBytes: config.maxPayloadBytes, rooms: rooms.listFor(socket), devices: devicesViewFor(socket, rooms.deviceSnapshot(viewerAccount())), auth: "key", viewerId: pend.viewerId, ackFp: ackTrackerOf(relayContext).knownAckFp(viewerAccount()) };
            if (config.serverName) authResult.serverName = config.serverName;
            if (hasCap(socket, "room.inbox")) {
              authResult.inbox = rooms.inboxSnapshotFor(socket);
            }
            sendAuthResult(socket, authResult);
            replaySessionArchives(socket, devices, config, viewerAccount());
            broadcastControllers();
            log("viewer authenticated (key)", pend.viewerId, helloText(state));
            return;
          }
          if (frame.type === "auth" && frame.role === "viewer" && typeof frame.keyFp === "string" && frame.keyFp) {
            const viewerId = typeof frame.viewerId === "string" ? frame.viewerId.trim() : "";
            if (!viewerId || !safeId(viewerId)) { failKeyAuth("device_mismatch", "Key authentication requires a valid viewerId"); return; }
            const row = viewerRowSafe(viewerId);
            if (row && row.revokedAt) { failKeyAuth("device_revoked"); return; }
            if (!row || !row.signPub) { failKeyAuth("device_mismatch", "This viewer has no registered public key and cannot sign in with a key (register the viewer first)"); return; }
            if (!p256PubKey(row.signPub)) { failKeyAuth("device_mismatch", "Invalid viewer signing public key in roster"); return; }
            if (keyFingerprint(row.signPub) !== frame.keyFp) { failKeyAuth("device_mismatch", "Presented key fingerprint does not match the roster"); return; }
            const clientNonce = b64buf(frame.clientNonce);
            if (!clientNonce || clientNonce.length < 16 || clientNonce.length > 64) { failKeyAuth("auth_failed", "Invalid clientNonce (must be 16-64 bytes, base64-encoded)"); return; }
            const nonce = crypto.randomBytes(PROTOCOL.limits.authNonceBytes);
            state.viewerKeyAuth = { viewerId, keyFp: frame.keyFp, nonce, clientNonce, hello: frame, expiresAt: Date.now() + 10000 };
            send(socket, { type: "auth_challenge", nonce: nonce.toString("base64"), expiresAt: state.viewerKeyAuth.expiresAt }, config);
            return;
          }
          if (frame.type === "auth" && frame.role === "viewer" && config.viewerToken && safeEqual(frame.token, config.viewerToken)) {
            // L-12: reject explicit proto below minProto; omitted proto remains v3-compatible.
            const protoError = helloVersionError(frame);
            if (protoError) {
              log("viewer protocol version too low; rejecting handshake:", protoError.message, "source:", source);
              send(socket, {
                type: "auth_result",
                ok: false,
                code: protoError.code,
                error: protoError.message,
                proto: PROTOCOL.proto,
                minProto: PROTOCOL.minProto,
              }, config);
              try { socket.close(4003, "unsupported protocol"); } catch {}
              return;
            }
            noteAuthSuccess(source);
            releaseUnauthenticated();
            state.authed = true;
            state.accountId = viewerAccount();
            Object.assign(state, parseHello(frame));
            clearTimeout(state.authTimer);
            startViewerFlow();
            rooms.viewers.add(socket);
            state.connectedAt = Date.now();
            state.controller = createControllerMeta(state.client, socket._userAgent, { now: state.connectedAt });
            const authResult = { type: "auth_result", ok: true, proto: PROTOCOL.proto, caps: RELAY_CAPS, boot: rooms.boot, maxPayloadBytes: config.maxPayloadBytes, rooms: rooms.listFor(socket), devices: devicesViewFor(socket, rooms.deviceSnapshot(viewerAccount())) };
            if (config.serverName) authResult.serverName = config.serverName;
            // Inbox ledger snapshot (design D section 1, capability-gated): only attached for room.inbox clients.
            if (hasCap(socket, "room.inbox")) {
              authResult.inbox = rooms.inboxSnapshotFor(socket);
            }
            sendAuthResult(socket, authResult);
            replaySessionArchives(socket, devices, config, viewerAccount());
            broadcastControllers();
            log("viewer authenticated (rooms:", rooms.list().length, ")", helloText(state));
          } else {
            // Reject business/malformed frames before auth without side effects.
            noteAuthFailure(source);
            send(socket, { type: "auth_result", ok: false, error: "Incorrect token", code: "auth_failed" }, config);
            socket.close(4003, "unauthorized");
          }
          return;
        }
        if (["schedule_create", "schedule_list", "schedule_text", "schedule_cancel"].includes(frame.type) &&
            hasCap(socket, "room.schedule") && rooms.schedule?.store.unavailable(viewerAccount())) {
          send(socket, ackFrame(frame.id, false, { code: "server_error", error: "Saved schedules could not be read. Try again later." }), config);
          return;
        }
        switch (frame.type) {
          case "usage_get": {
            // P10: read-only aggregated usage activity for the account's devices.
            if (!relayContext.usage) { send(socket, { type: "usage_snapshot", deviceId: typeof frame.deviceId === "string" ? frame.deviceId : "", available: false, reason: "unsupported", requestId: typeof frame.requestId === "string" ? frame.requestId : undefined }, config); break; }
            relayContext.usage.handleGet(socket, frame, viewerAccount());
            break;
          }
          case "list_rooms": {
            const listFrame = { type: "room_list", devices: devicesViewFor(socket, rooms.deviceSnapshot(viewerAccount())), rooms: rooms.listFor(socket) };
            if (hasCap(socket, "session.cleanup")) listFrame.cleanupPending = !!rooms.cleanup?.pending.size;
            // Inbox ledger snapshot (design D section 1): capability-gated like auth_result.
            if (hasCap(socket, "room.inbox")) listFrame.inbox = rooms.inboxSnapshotFor(socket);
            send(socket, listFrame, config);
            break;
          }
          case "controllers_get": {
            // Query online controllers (Web / phone / tablet) and reachable deployment URLs (for QR join).
            socket._controllersSubscribed = true;
            const snap = buildControllersSnapshot(rooms.viewers, socket);
            const access = resolveDeploymentAccess(config, relayContext);
            send(socket, {
              type: "controllers_state",
              ...(typeof frame.id === "string" && frame.id ? { id: frame.id } : null),
              controllers: snap.controllers,
              counts: snap.counts,
              access,
            }, config);
            break;
          }
          case "inbox_dismiss": {
            // Manual inbox dismiss (design D section 1): local relay command, clears done/error only.
            if (!hasCap(socket, "room.inbox")) {
              send(socket, errorFrame("unsupported", "This client did not declare the room.inbox capability", { id: frame.id ? String(frame.id) : null }), config);
              return;
            }
            if (hasCap(socket, "inbox.dismiss")) {
              const seen = frame.seenIn !== undefined;
              if (seen && (!hasCap(socket, "inbox.read") || !socket._room || frame.seenIn !== socket._room.id ||
                  frame.key !== `turn:${socket._room.id}:${frame.expectedAt}`)) {
                send(socket, ackFrame(frame.id, false, { code: "bad_args", error: "Invalid request" }), config);
                break;
              }
              const result = rooms.dismissInboxChecked(viewerAccount(), frame.key, frame.expectedAt, seen);
              send(socket, ackFrame(frame.id, !result.error, result.error ? result : {}), config);
              break;
            }
            rooms.dismissInbox(typeof frame.key === "string" ? frame.key : "");
            break;
          }
          case "schedule_create": {
            // Schedules (design D section 3): handled locally by the relay; changes broadcast via schedule_update.
            const origId = frame.id ? String(frame.id) : null;
            if (!hasCap(socket, "room.schedule")) {
              send(socket, errorFrame("unsupported", "This client did not declare the room.schedule capability", { id: origId }), config);
              return;
            }
            const roomId = typeof frame.roomId === "string" ? frame.roomId : "";
            const room = rooms.peek(roomId);
            if (!room) {
              const prior = rooms.previousSchedule(viewerAccount(), frame);
              if (prior?.entry) {
                const target = { id: roomId, deviceId: prior.entry.deviceId, accountId: prior.entry.accountId };
                if (rejectChangedTarget(socket, frame, target, origId)) return;
                send(socket, ackFrame(origId, true, { room: roomId, data: prior.entry, dedup: true }), config);
                return;
              }
              send(socket, ackFrame(origId, false, prior || { room: roomId || undefined, error: "Session not found", code: "no_room" }), config);
              return;
            }
            if (rejectChangedTarget(socket, frame, room, origId)) return;
            const scheduleResult = rooms.createSchedule(viewerAccount(), { ...frame, roomId: room.id });
            if (!scheduleResult.entry) {
              send(socket, ackFrame(origId, false, { room: room.id, error: scheduleResult.error, code: scheduleResult.code }), config);
              return;
            }
            send(socket, ackFrame(origId, true, { room: room.id, data: scheduleResult.entry }), config);
            break;
          }
          case "schedule_cancel": {
            // Cancel an armed schedule via scheduleId (leaving frame.id for ack correlation).
            const origId = frame.id ? String(frame.id) : null;
            if (!hasCap(socket, "room.schedule")) {
              send(socket, errorFrame("unsupported", "This client did not declare the room.schedule capability", { id: origId }), config);
              return;
            }
            const entry = rooms.cancelSchedule(viewerAccount(), typeof frame.scheduleId === "string" ? frame.scheduleId : "", hasCap(socket, "schedule.stop"));
            if (entry?.error) {
              send(socket, ackFrame(origId, false, entry), config);
              return;
            }
            if (!entry) {
              send(socket, ackFrame(origId, false, { error: "Scheduled message not found or already finished", code: "not_found" }), config);
              return;
            }
            send(socket, ackFrame(origId, true, { room: entry.roomId, data: entry }), config);
            break;
          }
          case "schedule_list": {
            // Query schedules for one room (same source as room_list / schedule_update).
            const origId = frame.id ? String(frame.id) : null;
            if (!hasCap(socket, "room.schedule")) {
              send(socket, errorFrame("unsupported", "This client did not declare the room.schedule capability", { id: origId }), config);
              return;
            }
            const roomId = typeof frame.roomId === "string" ? frame.roomId : "";
            send(socket, ackFrame(origId, true, { room: roomId || undefined, data: { schedules: rooms.scheduleList(viewerAccount(), roomId) } }), config);
            break;
          }
          case "schedule_text": {
            // One schedule's full text on demand: room lists carry only a
            // preview, so a viewer that needs the text asks for it by id and
            // is the only one that receives it. Same cap gate as schedule_list.
            const origId = frame.id ? String(frame.id) : null;
            if (!hasCap(socket, "room.schedule")) {
              send(socket, errorFrame("unsupported", "This client did not declare the room.schedule capability", { id: origId }), config);
              return;
            }
            const found = rooms.scheduleText(viewerAccount(), typeof frame.scheduleId === "string" ? frame.scheduleId : "");
            if (!found) {
              send(socket, ackFrame(origId, false, { error: "Scheduled message not found", code: "not_found" }), config);
              return;
            }
            send(socket, ackFrame(origId, true, { room: found.roomId, data: { id: found.id, text: found.text } }), config);
            break;
          }
          case "session_preview": {
            requestPreview(socket, frame, { devices, rooms, index, accountId: viewerAccount(), config });
            break;
          }
          case "session_check": {
            if (!hasCap(socket, "session.cleanup") || !hasCap(socket, "session.purge")) break;
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId || deviceId.length > 256 || !Array.isArray(frame.ids) || frame.ids.length > 200) break;
            // This is read-only. Neither absence, a loading error, nor an
            // unfinished purge is authority to erase a browser's local work.
            const accountId = viewerAccount();
            const ids = [...new Set(frame.ids.filter(safeId))];
            const deferred = () => send(socket, { type: "session_check_deferred", deviceId, ids }, config);
            if (!ids.length) break;
            if (rooms.cleanup?.unavailable) { deferred(); break; }
            try {
              const gone = [], restored = [];
              for (const id of ids) {
                if (rooms.cleanup?.has(accountId, deviceId, id)) continue;
                const row = index.getSession(accountId, deviceId, id);
                if (row?.deleted) {
                  const live = rooms.peek(id);
                  if (live?.online && ownsSession(live, deviceId, accountId)) restored.push([id, Math.trunc(row.updatedAt)]);
                  else gone.push(id);
                } else if (row?.clearedAt) restored.push([id, row.clearedAt]);
              }
              if (gone.length) send(socket, { type: "session_removed", deviceId, ids: gone }, config);
              if (restored.length) send(socket, { type: "session_generations", deviceId, restored }, config);
            } catch { deferred(); }
            break;
          }
          case "get_sessions": {
            const origId = frame.id ? String(frame.id) : null;
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            // R-5: trust only the connection's authenticated account (viewerAccount), ignoring frame.accountId.
            const accountId = viewerAccount();
            if (origId) {
              const key = queryKey(socket, origId);
              // Clear any previous timer for the same (connection, id) so a duplicate query cannot time out the newer one.
              const stale = rooms.viewerQueries.get(key);
              if (stale) clearTimeout(stale.timer);
              const timer = setTimeout(() => {
                if (!rooms.viewerQueries.has(key)) return;
                rooms.viewerQueries.delete(key);
                send(socket, errorFrame("timeout", "Query timed out", { id: origId, deviceId }), config);
              }, 10000);
              timer.unref();
              rooms.viewerQueries.set(key, { ws: socket, timer });
            }
            const finishQuery = () => {
              const query = origId && rooms.viewerQueries.get(queryKey(socket, origId));
              if (!query) return;
              clearTimeout(query.timer);
              rooms.viewerQueries.delete(queryKey(socket, origId));
            };
            try {
              let row = null;
              if (deviceId) {
                try { row = index.getDeviceRow(accountId, deviceId); } catch (rosterError) { log("get_sessions roster read failed:", rosterError.message); }
              }
              if (!deviceId || !row) {
                send(socket, errorFrame("no_device", DEVICE_ERRORS.no_device, { id: origId, deviceId }), config);
                return;
              }
              const limit = config.maxSessionsListed || 200;
              const listed = index.listSessions(accountId, deviceId, { limit });
              const sessions = listed.sessions.filter(row => !rooms.cleanup?.has(accountId, deviceId, row.id)).map((listedSession) => {
                const room = rooms.peek(listedSession.id);
                return {
                  ...(listedSession.clearedAt ? { clearedAt: listedSession.clearedAt } : {}),
                  id: listedSession.id,
                  name: listedSession.name || "",
                  path: listedSession.path || "",
                  // Forward fork lineage pointer (R3-3) stored by AccountIndex
                  parentSession: listedSession.parentSession || null,
                  // Crypto Phase 3: a sealed preview envelope stored on the
                  // index row is served inside firstMessage -- the form the
                  // web session parser reads (firstMessageEncOf) -- so the
                  // device library list can decrypt it; plaintext rows are
                  // served exactly as before.
                  firstMessage: listedSession.firstMessage ? listedSession.firstMessage : (listedSession.firstMessageEnc || null),
                  // Normalize legacy stored paths (e.g. D:/x) on output without mutating disk records
                  cwd: canonicalCwd(listedSession.cwd || "", row.platform),
                  messageCount: listedSession.messageCount || 0,
                  sizeBytes: listedSession.sizeBytes || 0,
                  updatedAt: listedSession.updatedAt || 0,
                  active: !!listedSession.active,
                  online: !!(room?.online && ownsSession(room, deviceId, accountId)),
                  deleted: false,
                };
              });
              send(socket, { type: "session_list", id: origId, deviceId, sessions, truncated: !!listed.truncated }, config);
            } catch (queryError) {
              log("get_sessions failed:", queryError.message);
              send(socket, errorFrame("server_error", "Failed to read session list", { id: origId }), config);
            } finally {
              finishQuery();
            }
            break;
          }
          case "subscribe": {
            const rid = String(frame.room || "");
            const id = typeof frame.id === "string" && frame.id.length <= 128 ? frame.id : undefined;
            const peeked = rooms.peek(rid);
            if (peeked && (peeked.accountId || DEFAULT_ACCOUNT) !== viewerAccount()) {
              send(socket, errorFrame("no_room", "Session not found", { room: rid, id }), config);
              return;
            }
            if (rooms.cleanup?.holdsRoom(rid)) {
              send(socket, errorFrame("cleanup_pending", undefined, { room: rid, id }), config);
              return;
            }
            // Valid room = present in registry or transcript store; never create phantom rooms.
            if (!peeked && !store.exists(rid)) {
              send(socket, errorFrame("no_room", "Session not found", { room: rid, id }), config);
              return;
            }
            // Enc gate (design section 7): a viewer without crypto.content gets
            // crypto_required and NO snapshot — ciphertext is never delivered
            // as if it were messages. A stale pre-encryption subscription on
            // this connection is dropped here as well.
            const subEnc = store.encInfo(rid);
            if (subEnc && !hasCap(socket, "crypto.content")) {
              if (socket._room && socket._room.id === rid) {
                leaveRoom();
                rooms.broadcastRoomList();
              }
              send(socket, errorFrame("crypto_required", "This session is encrypted and requires a client with content encryption support", { room: rid, id }), config);
              return;
            }
            // Plaintext policy (design section 5): "deny" refuses reads too.
            if (!subEnc && ((config && config.cryptoPlaintextRooms) || "allow") === "deny") {
              send(socket, errorFrame("unsupported", "plaintext rooms are disabled by the cryptoPlaintextRooms policy", { room: rid, id }), config);
              return;
            }
            const room = rooms.get(rid);
            if (!peeked) room.accountId = viewerAccount();
            const already = room.viewers.has(socket);
            // L-19: validate capacity and join the new room before leaving the old room so room_full never drops it.
            if (!already) {
              if (room.viewers.size >= config.maxViewersPerRoom) {
                send(socket, errorFrame("room_full", "This session has reached the maximum number of viewers", { room: rid }), config);
                return;
              }
              room.viewers.add(socket);
              pushDialogGate(room, config);
            }
            if (socket._room && socket._room !== room) leaveRoom();
            socket._room = room;
            // A new UI may subscribe behind the home screen or while a
            // tab is hidden. Only legacy clients mark a turn read on join.
            const explicitRead = hasCap(socket, "room.inbox") && hasCap(socket, "inbox.dismiss") && hasCap(socket, "inbox.read");
            if (!explicitRead && clearRoomTurnEnd(room)) broadcastRoomAttention(rooms, room, config);
            const subscribedFrame = { type: "subscribed", room: room.id, online: room.online, busy: room.busy };
            if (id) subscribedFrame.id = id;
            if (room.online && room.turnStopped) subscribedFrame.turnStopped = true;
            send(socket, subscribedFrame, config);
            // Reconnect: send incremental delta when since={rev,seq} matches current rev; otherwise full snapshot.
            const since = frame.since && typeof frame.since === "object" ? { rev: String(frame.since.rev || ""), seq: Number(frame.since.seq) } : null;
            // When persistence is off and memory has no snapshot, request resend from extension (3s fallback).
            const freshSnap = room.snap && room.snap.body && room.snap.at + config.snapshotCacheTtlMs > Date.now();
            if (!config.persistTranscripts && room.online && room.local && !freshSnap) {
              let mem = null;
              try {
                mem = store.snapshot(room.id, { limit: config.maxSnapshotRecords, maxBytes: config.maxSnapshotBytes });
              } catch {
                mem = null;
              }
              const hasMem = !!(mem && Array.isArray(mem.items) && mem.items.length);
              if (!hasMem) {
                // If client provided `since` and rev matches, serve delta immediately without waiting for resend.
                if (since && since.rev) {
                  let delta = null;
                  try {
                    const snapshot = store.snapshot(room.id, { limit: config.maxSnapshotRecords, maxBytes: config.maxSnapshotBytes, since });
                    if (snapshot && snapshot.delta) delta = snapshot;
                  } catch {}
                  if (delta) {
                    stopResend(room);
                    send(socket, snapshotFrame(room, snapshotBodyWithFinalFrames(snapshotBodyFrom(delta), room)), config);
                    if (room.usage) send(socket, { type: "usage_state", room: room.id, usage: room.usage }, config);
                    sendCachedQueue(socket, room, config);
                    sendCachedRemoteQueue(socket, room, config);
                    sendCachedTaskList(socket, room, config);
                    sendCachedAgentState(socket, room, config);
                    // Skip in-progress assistant draft and tool args on incremental `since` sync
                    sendCachedTools(socket, room, config);
                    sendCachedToolEnds(socket, room, config);
                    sendCachedAutoRetry(socket, room, config);
                    sendCachedUiPrompt(socket, room, config);
                    sendCachedDialogs(socket, room, config);
                    sendCachedExtStatus(socket, room, config);
                    sendCachedCompaction(socket, room, config);
                    if (!already) {
                      rooms.broadcastRoomList();
                      log("viewer subscribed:", room.id, "(delta, skipped host snapshot)");
                    }
                    break;
                  }
                }
                if (!room.resendWaiters) room.resendWaiters = [];
                if (!room.resendWaiters.includes(socket)) room.resendWaiters.push(socket);
                if (!room.resendTimer) restartResend(config, store, room);
                if (room.usage) send(socket, { type: "usage_state", room: room.id, usage: room.usage }, config);
                sendCachedQueue(socket, room, config);
                sendCachedRemoteQueue(socket, room, config);
                sendCachedTaskList(socket, room, config);
                sendCachedAgentState(socket, room, config);
                // No full snapshot yet; skip in-progress assistant draft and tool args
                sendCachedTools(socket, room, config);
                sendCachedToolEnds(socket, room, config);
                sendCachedAutoRetry(socket, room, config);
                sendCachedUiPrompt(socket, room, config);
                sendCachedDialogs(socket, room, config);
                sendCachedExtStatus(socket, room, config);
                sendCachedCompaction(socket, room, config);
                if (!already) {
                  rooms.broadcastRoomList();
                  log("viewer subscribed:", room.id, "(awaiting host snapshot)");
                }
                break;
              }
            }
            // Opening a cold transcript can schedule a chunked disk scan.
            // Never cache or send its temporary zero-length anchor as history.
            if (config.persistTranscripts && store.info(rid).indexing) {
              deferSnapshot(room, since);
            } else {
              clearIndex();
              stopResend(room);
              sendInitialSnapshot(socket, room, since);
            }
            // Broadcast room_list only when viewer count actually changed (avoids client subscribe loops)
            if (!already) {
              rooms.broadcastRoomList();
              log("viewer subscribed:", room.id);
            }
            break;
          }
          case "unsubscribe": {
            const previous = socket._room;
            leaveRoom();
            if (previous) rooms.broadcastRoomList();
            break;
          }
          case "history": {
            // Pagination is deprecated (full-mirror semantics); reply explicitly instead of dropping silently
            send(socket, ackFrame(frame.id, false, { error: "history pagination is deprecated; use the snapshot returned on subscribe", code: "unsupported" }), config);
            break;
          }
          case "message": {
            const room = ownRoom(frame.room);
            if (!room) {
              send(socket, ackFrame(frame.id, false, { error: "Session not found", code: "no_room" }), config);
              return;
            }
            if (rejectChangedTarget(socket, frame, room, frame.id)) return;
            const cid = cleanCid(frame.cid);
            if (frame.cid != null && !cid) {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "Invalid cid", code: "bad_args" }), config);
              return;
            }
            // Enc rooms (design sections 4.1/7): the viewer sends the envelope
            // form {enc:{ct,h}} instead of text; the relay forwards it verbatim
            // and never sees the plaintext. A plaintext text aimed at an enc
            // room is rejected, as is an envelope aimed at a plaintext room.
            if (store.encInfo(room.id)) {
              if (!hasCap(socket, "crypto.content")) {
                send(socket, ackFrame(frame.id, false, { room: room.id, error: "This session is encrypted and requires a client with content encryption support", code: "crypto_required" }), config);
                return;
              }
              // Two spellings: nested {enc:{ct, h}} or flat {enc:1, ct, h}.
              const enc = frame.enc && typeof frame.enc === "object" ? frame.enc : (frame.enc === 1 ? frame : null);
              if (!enc || typeof enc.ct !== "string" || !enc.ct || typeof enc.h !== "string" || !/^[0-9a-f]{64}$/.test(enc.h)) {
                send(socket, ackFrame(frame.id, false, { room: room.id, error: "Encrypted message is missing a valid enc envelope (ct/h)", code: "bad_args" }), config);
                return;
              }
              const encFrame = { type: "message", room: room.id, enc: 1, ct: enc.ct, h: enc.h };
              if (cid && hasCap(room.local, "msg.cid")) encFrame.cid = cid;
              return forwardToLocal(socket, room, encFrame, frame, {
                offline: "Host is not connected; message could not be delivered",
                backpressure: "Host message channel is congested; message could not be sent. Please try again later.",
              }, cid);
            }
            if (frame.enc != null) {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "This session is not encrypted; cannot send an enc envelope", code: "bad_args" }), config);
              return;
            }
            if (plaintextPolicy() !== "allow") {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "plaintext rooms are disabled by the cryptoPlaintextRooms policy", code: "unsupported" }), config);
              return;
            }
            // Never silently truncate: half-sentences become bogus instructions (maxPayloadBytes bounds size)
            const text = String(frame.text ?? "");
            if (!text.trim()) {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "Message is empty", code: "bad_args" }), config);
              return;
            }
            // Include room so extensions reject delivery to a room left during session switching
            const outboundFrame = { type: "message", room: room.id, text };
            if (cid && hasCap(room.local, "msg.cid")) outboundFrame.cid = cid;
            return forwardToLocal(socket, room, outboundFrame, frame, {
              offline: "Host is not connected; message could not be delivered",
              backpressure: "Host message channel is congested; message could not be sent. Please try again later.",
            }, cid);
          }
          case "command": {
            // deviceId routes device-level commands; commands without deviceId stay room-addressed
            if (frame.deviceId != null && String(frame.deviceId).trim()) {
              // P9 B: device-level delete_session uses dedicated routing (see routeDeleteSession)
              if (String(frame.command || "") === "delete_session") routeDeleteSession(socket, frame);
              else routeDeviceCommand(socket, frame);
              break;
            }
            const room = ownRoom(frame.room);
            const origId = frame.id ? String(frame.id) : null;
            if (!room) { send(socket, ackFrame(origId, false, { error: "Session not found", code: "no_room" }), config); return; }
            if (rejectChangedTarget(socket, frame, room, origId)) return;
            const roomCmdName = String(frame.command || "");
            if (rejectPolicyBlockedCommand(socket, frame, roomCmdName, { room: room.id })) return;
            if (config.requireAdminForCommands === true && ADMIN_ONLY_COMMANDS.has(roomCmdName) && rejectAdminAny(socket, frame)) break;
            const cmdEnc = store.encInfo(room.id);
            if (cmdEnc) {
              if (!hasCap(socket, "crypto.content")) {
                send(socket, ackFrame(origId, false, { room: room.id, error: "This session is encrypted and requires a client with content encryption support", code: "crypto_required" }), config);
                return;
              }
            } else {
              const policy = plaintextPolicy();
              if (policy === "deny" || (policy === "readonly" && MUTATING_ROOM_COMMANDS.has(roomCmdName))) {
                send(socket, ackFrame(origId, false, { room: room.id, error: "plaintext rooms are disabled by the cryptoPlaintextRooms policy", code: "unsupported" }), config);
                return;
              }
            }
            // P9 B: legacy room-addressed delete_session also purges server copies on success
            const extra = {};
            if (roomCmdName === "queue_cancel") {
              // Earlier bridges emit an empty queue and a successful reply,
              // but no cancel event. Only a matching positive result from the
              // original host is proof. Disappearance alone is not a receipt.
              const id = frame.args?.id;
              const cid = room.remoteQueue?.items.find(item => item.id === id && item.status === "pending")?.cid;
              const owner = room.local;
              if (cid) extra.onResult = result => {
                if (!result.ok || !result.data?.ok || result.data.id !== id || room.local !== owner || room.finalFrames?.has(cid)) return;
                const at = Date.now();
                rooms.rememberFinal(room, cid, "canceled", at);
                rooms.schedule?.noteRemoteCanceled(cid, at, room);
                const viewers = store.encInfo(room.id) ? [...room.viewers].filter(v => hasCap(v, "crypto.content")) : room.viewers;
                broadcast(viewers, { type: "room_event", room: room.id, event: { type: "remote_message_canceled", cid, at } }, config);
              };
            }
            if (roomCmdName === "delete_session") {
              const sessionId = sessionIdFromPath(frame.args && frame.args.sessionPath);
              if (sessionId) {
                const deviceId = String(room.deviceId || UNREGISTERED_DEVICE);
                const accountId = boundAccount(index, devices, deviceId, config.accountId);
                extra.onResult = afterHostDelete(accountId, deviceId, sessionId);
              }
            }
            // Body search over an enc room (design section 4.1): the relay cannot
            // read ciphertext and the extension-side scan would have to decrypt
            // per viewer — the room answers with an explicit unsupported marker
            // instead of being silently omitted from the results.
            if (roomCmdName === "search_session_bodies" && cmdEnc) {
              send(socket, ackFrame(origId, false, { error: "This session is encrypted; body search is not supported", code: "unsupported", room: room.id, data: { unsupported: true, reason: "room_encrypted", roomId: room.id } }), config);
              break;
            }
            if (roomCmdName === "get_file" && !cmdEnc && relayContext.fileCache) {
              const roomArgs = frame.args && typeof frame.args === "object" ? frame.args : {};
              const roomDevId = String(room.deviceId || "");
              const roomDev = roomDevId ? devices.get(roomDevId) : null;
              const fileScope = {
                accountId: boundAccount(index, devices, roomDevId, config.accountId),
                deviceId: roomDevId,
                roomId: room.id,
                cwd: room.cwd || "",
                platform: (roomDev && roomDev.platform) || "",
              };
              if (roomArgs.forceRefresh !== true) {
                const cached = relayContext.fileCache.get(fileScope, roomArgs.path);
                if (cached) {
                  send(socket, ackFrame(origId, true, { room: room.id, data: cached }), config);
                  break;
                }
              }
              extra.onResult = fileCacheBackfill(fileScope, roomArgs.path);
            }
            return runCommand(socket, frame, room, room.local, extra);
          }
          case "dialog_answer_switch": {
            // O2 dialog remote answer switch (UI -> relay -> bridge): saved for reconnects and pushed live.
            const room = ownRoom(frame.room);
            const origId = frame.id ? String(frame.id) : null;
            if (!room) { send(socket, ackFrame(origId, false, { error: "Session not found", code: "no_room" }), config); return; }
            const enabled = frame.enabled === true;
            const accountId = viewerAccount();
            // Scope the trio per account so switches never cross account
            // boundaries; push only to rooms owned by this account.
            rooms.accountSwitchesFor(accountId).dialogRemoteAnswer = enabled;
            for (const anyRoom of rooms.map.values()) {
              if ((anyRoom.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
              anyRoom.dialogRemoteAnswer = enabled;
              if (anyRoom.local) send(anyRoom.local, { type: "dialog_answer_switch", room: anyRoom.id, enabled }, config);
            }
            send(socket, ackFrame(origId, true, { room: room.id }), config);
            break;
          }
          case "ask_user_switch": {
            // G1 ask_user switch: saved for reconnects and pushed live.
            const room = ownRoom(frame.room);
            const origId = frame.id ? String(frame.id) : null;
            if (!room) { send(socket, ackFrame(origId, false, { error: "Session not found", code: "no_room" }), config); return; }
            const enabled = frame.enabled === true;
            const accountId = viewerAccount();
            // Account-wide application within viewerAccount(), same as dialog_answer_switch above.
            rooms.accountSwitchesFor(accountId).askUserEnabled = enabled;
            for (const anyRoom of rooms.map.values()) {
              if ((anyRoom.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
              anyRoom.askUserEnabled = enabled;
              if (anyRoom.local) send(anyRoom.local, { type: "ask_user_switch", room: anyRoom.id, enabled }, config);
            }
            send(socket, ackFrame(origId, true, { room: room.id }), config);
            break;
          }
          case "approval_gate_switch": {
            // G2 approval gate switch: persists enabled + valid tier + tool list; invalid tier/tools omitted.
            const room = ownRoom(frame.room);
            const origId = frame.id ? String(frame.id) : null;
            if (!room) { send(socket, ackFrame(origId, false, { error: "Session not found", code: "no_room" }), config); return; }
            const stored = { enabled: frame.enabled === true };
            if (APPROVAL_GATE_TIERS.includes(frame.tier)) stored.tier = frame.tier;
            if (Array.isArray(frame.tools)) {
              stored.tools = frame.tools.filter((toolName) => typeof toolName === "string" && toolName && toolName.length <= 128).slice(0, 64);
            }
            const accountId = viewerAccount();
            // Account-wide application within viewerAccount(), same as dialog_answer_switch above.
            rooms.accountSwitchesFor(accountId).approvalGateSwitch = stored;
            for (const anyRoom of rooms.map.values()) {
              if ((anyRoom.accountId || DEFAULT_ACCOUNT) !== accountId) continue;
              anyRoom.approvalGateSwitch = stored;
              if (anyRoom.local) send(anyRoom.local, { type: "approval_gate_switch", room: anyRoom.id, ...stored }, config);
            }
            send(socket, ackFrame(origId, true, { room: room.id }), config);
            break;
          }
          case "prefs_set": {
            // Preference sync (R4-1): LWW merge on arrival, replies prefs_saved to sender and broadcasts prefs_changed to peers.
            // Storm backstops (design-debt item C): a per-connection token
            // bucket below, plus the store's no-change short-circuit further
            // down — an unchanged subset still earns the sender its
            // prefs_saved receipt but no longer bumps rev, writes disk, or
            // broadcasts prefs_changed.
            const origId = frame.id ? String(frame.id) : null;
            if (!hasCap(socket, "prefs.sync")) {
              send(socket, errorFrame("unsupported", "This client did not declare the prefs.sync capability", { id: origId }), config);
              return;
            }
            if (!takePrefsSetToken(socket, Date.now())) {
              send(socket, errorFrame("rate_limited", "Preference sync rate limit exceeded. Please try again later.", { id: origId }), config);
              return;
            }
            const maxBytes = (PROTOCOL.limits && PROTOCOL.limits.prefsSubsetMaxBytes) || 2048;
            let rawBytes = 0;
            try { rawBytes = Buffer.byteLength(JSON.stringify(frame.subset ?? null)); } catch { rawBytes = maxBytes + 1; }
            if (rawBytes > maxBytes) {
              send(socket, errorFrame("payload_too_large", "Preference subset frame is too large", { id: origId }), config);
              return;
            }
            const subset = cleanPrefsSubset(frame.subset);
            if (!subset) {
              send(socket, errorFrame("bad_args", "Invalid preference subset (only theme/chrome/font/size/mono + mobileNav are allowed)", { id: origId }), config);
              return;
            }
            const baseRev = Number.isSafeInteger(frame.baseRev) && frame.baseRev >= 0 ? frame.baseRev : null;
            const confirm = hasCap(socket, "prefs.confirm");
            const conditional = frame.expectedNavRev !== undefined;
            if ((confirm && (typeof frame.id !== "string" || !PREFS_EDIT_RE.test(frame.id))) ||
                (conditional && (!confirm || !subset.mobileNav || Object.keys(subset).length !== 1 ||
                  !Number.isSafeInteger(frame.expectedNavRev) || frame.expectedNavRev < 0))) {
              send(socket, errorFrame("bad_args", "Invalid preference update", { id: origId }), config);
              return;
            }
            const edit = confirm ? { id: frame.id, expectedNavRev: frame.expectedNavRev } : null;
            const prefsRecord = prefsStore.set(state.accountId, subset, Date.now(), baseRev, edit);
            if (!prefsRecord) {
              send(socket, errorFrame("server_error", "Saved preferences could not be read. Try again later.", { id: origId }), config);
              return;
            }
            send(socket, {
              type: "prefs_saved", rev: prefsRecord.rev, updatedAt: prefsRecord.updatedAt,
              ...(confirm ? { id: frame.id, ...prefsSnapshot(socket, prefsRecord) } : {}),
              ...(prefsRecord.conflict ? { conflict: true } : {}),
              ...(prefsRecord.persisted === false ? { persisted: false } : {}),
            }, config);
            // changed:false means the subset was already current: the sender
            // still gets its receipt for rev alignment, but nobody else is
            // woken up for a value they already hold.
            if (prefsRecord.changed !== false) notifyPrefs(state.accountId, prefsRecord, socket);
            break;
          }
          case "dialog_answer": {
            // O2 dialog answer: validate, forward to bridge, correlate receipt (bridge resolves first arrival).
            const room = ownRoom(frame.room);
            const origId = frame.id ? String(frame.id) : null;
            if (!room) { send(socket, ackFrame(origId, false, { error: "Session not found", code: "no_room" }), config); return; }
            if (!store.encInfo(room.id) && plaintextPolicy() !== "allow") {
              send(socket, errorFrame("unsupported", "plaintext rooms are disabled by the cryptoPlaintextRooms policy", { id: origId, room: room.id }), config);
              return;
            }
            // Gate answers by dialog.respond (clients without it receive dialog_gone).
            if (!hasCap(socket, "dialog.respond")) {
              send(socket, errorFrame("dialog_gone", undefined, { id: origId, room: room.id }), config);
              return;
            }
            const dialogId = typeof frame.dialogId === "string" ? frame.dialogId.slice(0, 64) : "";
            const slot = dialogId && room.dialogs ? room.dialogs[dialogId] : null;
            if (!slot || slot.answerable !== true || !room.online || !room.local) {
              send(socket, errorFrame("dialog_gone", undefined, { id: origId, room: room.id }), config);
              return;
            }
            // H-8: sealed dialog slots require crypto.dialog before accepting any answer
            // (including field-less actions like allow/deny).
            if ((slot.sealed === true || slot.textEnc || slot.titleEnc) && !hasCap(socket, "crypto.dialog")) {
              send(socket, errorFrame("crypto_required", "This dialog is encrypted and requires a client with crypto.dialog support", { id: origId, room: room.id }), config);
              return;
            }
            // Multiselect slots (G3) also require dialog.multiselect.
            if (slot.kind === "multiselect" && !hasCap(socket, "dialog.multiselect")) {
              send(socket, errorFrame("dialog_gone", undefined, { id: origId, room: room.id }), config);
              return;
            }
            const action = frame.action === "allow" || frame.action === "submit" || frame.action === "deny" ? frame.action : null;
            if (!action) {
              send(socket, errorFrame("bad_args", "action must be allow, submit, or deny", { id: origId, room: room.id }), config);
              return;
            }
            // (b+) answer-form check (crypto.dialog, design 3.4): the answer
            // must follow the slot's form. A sealed slot takes only *Enc
            // fields -- any plaintext value/values/note present is bad_args
            // and nothing is forwarded. A plaintext slot rejects any *Enc
            // field the same way. Sealed fields are shape-checked only:
            // a bare ct string, or an {enc:1, ct} envelope, with the ct
            // capped like textEnc (dialogTextEncMax). The relay never
            // decrypts; the bridge adjudicates after opening.
            const encMax = (PROTOCOL.limits || {}).dialogTextEncMax || 12288;
            const cleanAnswerEnc = (answerValue) => {
              if (typeof answerValue === "string") return answerValue && answerValue.length <= encMax ? answerValue : null;
              if (answerValue && typeof answerValue === "object" && !Array.isArray(answerValue) && answerValue.enc === 1 && typeof answerValue.ct === "string" && answerValue.ct && answerValue.ct.length <= encMax) return { enc: 1, ct: answerValue.ct };
              return null;
            };
            const encGiven = {};
            let encPresent = false;
            let formBad = false;
            for (const field of ["valueEnc", "valuesEnc", "noteEnc"]) {
              if (frame[field] === undefined) continue;
              encPresent = true;
              const cleaned = cleanAnswerEnc(frame[field]);
              if (cleaned === null) formBad = true;
              else encGiven[field] = cleaned;
            }
            if (slot.sealed === true) {
              if (frame.value !== undefined || frame.values !== undefined || frame.note !== undefined) formBad = true;
            } else if (encPresent) {
              formBad = true;
            }
            if (formBad) {
              send(socket, errorFrame("bad_args", "Response format does not match the dialog format", { id: origId, room: room.id }), config);
              return;
            }
            const answerFrame = { type: "dialog_answer", room: room.id, dialogId, action };
            // Plaintext free-text answers are length-clamped on forward,
            // like values/note already were (INVENTORY 7.3): the dialog
            // family's free-text cap is dialogTextMax.
            if (typeof frame.value === "string") answerFrame.value = frame.value.slice(0, (PROTOCOL.limits || {}).dialogTextMax || 500);
            if (encGiven.valueEnc !== undefined) answerFrame.valueEnc = encGiven.valueEnc;
            if (encGiven.valuesEnc !== undefined) answerFrame.valuesEnc = encGiven.valuesEnc;
            // Clamp multiselect values array to protocol limits before forwarding (bridge validates items/dedup/min-max)
            if (Array.isArray(frame.values)) {
              const limits = PROTOCOL.limits || {};
              answerFrame.values = frame.values.slice(0, limits.dialogOptionsMax || 20).map((option) => String(option ?? "").slice(0, limits.dialogOptionChars || 80));
            }
            if (action === "deny" && typeof frame.note === "string" && frame.note.trim()) {
              answerFrame.note = frame.note.slice(0, (PROTOCOL.limits && PROTOCOL.limits.dialogNoteMax) || 500);
            }
            // (b+) a sealed deny reason forwards verbatim (shape already
            // checked above); the bridge passes it through to dialog_close.
            if (action === "deny" && encGiven.noteEnc !== undefined) {
              answerFrame.noteEnc = encGiven.noteEnc;
            }
            const aid = "ans-" + (++dialogAnswerSeq);
            answerFrame.aid = aid;
            const waiter = { ws: socket, origId, room, dialogId, local: room.local, timer: null };
            waiter.timer = setTimeout(() => {
              if (!rooms.dialogAnswerWaiters.delete(aid)) return;
              send(socket, errorFrame("timeout", "Host did not acknowledge the response. Please try again.", { id: origId, room: room.id }), config);
            }, DIALOG_ANSWER_RESULT_TIMEOUT_MS);
            waiter.timer.unref();
            rooms.dialogAnswerWaiters.set(aid, waiter);
            if (!send(room.local, answerFrame, config)) {
              rooms.dialogAnswerWaiters.delete(aid);
              clearTimeout(waiter.timer);
              send(socket, errorFrame("dialog_gone", undefined, { id: origId, room: room.id }), config);
            }
            break;
          }
          case "abort": {
            const room = ownRoom(frame.room);
            if (!room) {
              send(socket, ackFrame(frame.id, false, { error: "Session not found", code: "no_room" }), config);
              return;
            }
            if (rejectChangedTarget(socket, frame, room, frame.id)) return;
            const abortEnc = store.encInfo(room.id);
            if (abortEnc && !hasCap(socket, "crypto.content")) {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "This session is encrypted and requires a client with content encryption support", code: "crypto_required" }), config);
              return;
            }
            if (!abortEnc && plaintextPolicy() !== "allow") {
              send(socket, ackFrame(frame.id, false, { room: room.id, error: "plaintext rooms are disabled by the cryptoPlaintextRooms policy", code: "unsupported" }), config);
              return;
            }
            return forwardToLocal(socket, room, { type: "abort", room: room.id }, frame, {
              offline: "Host is not connected; cannot interrupt",
              backpressure: "Host message channel is congested; interrupt request could not be sent. Please try again later.",
            });
          }
          case "pair_create": {
            // Admin-gated pairing code creation (never logs the code itself)
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const now = Date.now();
            for (const [code, pairEntry] of relayContext.pairCodes) {
              if (pairEntry.expiresAt <= now) {
                relayContext.pairCodes.delete(code);
                expirePendingPair(pairEntry);
              }
            }
            const track = hasCap(socket, "device.pair-status");
            if (track && typeof frame.replacePairRef === "string" && frame.replacePairRef) {
              for (const [old, item] of relayContext.pairCodes) {
                if (!item.pending && item.pairRef === frame.replacePairRef && item.accountId === viewerAccount()) {
                  relayContext.pairCodes.delete(old);
                  break;
                }
              }
            }
            if (relayContext.pairCodes.size >= PAIR_CODES_MAX) {
              send(socket, ackFrame(origId, false, { error: "Too many unused pairing codes. Wait for older codes to expire before generating a new one.", code: "rate_limited" }), config);
              return;
            }
            const code = newPairCode(relayContext.pairCodes);
            const name = typeof frame.name === "string" ? frame.name.trim().slice(0, MAX_DEVICE_NAME) : "";
            const expiresAt = now + (config.pairCodeTtlMs || PROTOCOL.limits.pairCodeTtlMs);
            // An independent, non-secret correlation ID. Neither the pairing code
            // nor any derivative of it belongs in a roster or broadcast.
            const receipt = track ? { pairRef: crypto.randomUUID() } : {};
            relayContext.pairCodes.set(code, { accountId: normalizeAccount(config.accountId), name, expiresAt, ...receipt });
            log("generated pairing code:", name || "-", "expiresAt", new Date(expiresAt).toISOString());
            send(socket, ackFrame(origId, true, { data: { code: formatPairCode(code), expiresAt, ...receipt } }), config);
            break;
          }
          case "pair_lookup": {
            // QR link confirmation lookup: returns non-secret metadata only for live pending pair_request codes.
            const origId = frame.id ? String(frame.id) : null;
            const now = Date.now();
            if (pairSourceBlocked(relayContext.pairFailures, source, now)) {
              send(socket, errorFrame("rate_limited", "Too many pairing attempts. Please try again in a minute.", { id: origId }), config);
              return;
            }
            const code = normalizePairCode(frame.code);
            const entry = code ? relayContext.pairCodes.get(code) : null;
            const expired = !!entry && entry.expiresAt <= now;
            if (!entry || !entry.pending || expired) {
              notePairFailure(relayContext.pairFailures, source, now);
              if (expired) {
                relayContext.pairCodes.delete(code);
                expirePendingPair(entry);
              }
              log("pair_lookup failed:", source, expired ? "code expired" : "invalid or non-pending code");
              send(socket, errorFrame(expired ? "pair_expired" : "pair_invalid", undefined, { id: origId }), config);
              return;
            }
            // Keyed requests use SAS v2 (binding signPub/boxPub) plus keyFp; legacy requests keep SAS v1.
            const pendingKeys = entry.pending.keys || null;
            const found = {
              type: "pair_lookup_result",
              name: entry.pending.device.name,
              platform: entry.pending.device.platform,
              expiresAt: entry.expiresAt,
              checkDigits: pendingKeys ? pairCheckDigitsV2(code, pendingKeys.signPub, pendingKeys.boxPub) : pairCheckDigits(code),
            };
            if (pendingKeys) found.keyFp = keyFingerprint(pendingKeys.signPub);
            // boxPub rides along so the approving web end can wrap the account content
            // key to the pending device (contentKeyGrant on pair_approve, design 3.2);
            // it is public key material and the SAS v2 check digits already bind it.
            if (pendingKeys) found.boxPub = pendingKeys.boxPub;
            if (origId) found.id = origId;
            send(socket, found, config);
            // Notify waiting device once that its code has been scanned/looked up.
            if (!entry.pending.claimed && entry.pending.ws && entry.pending.ws.readyState === 1) {
              entry.pending.claimed = true;
              try { send(entry.pending.ws, { type: "pair_claimed" }, config); } catch {}
            }
            break;
          }
          case "pair_approve": {
            // Admin-gated QR link approval: delegates issuance to issuePairEntry and replies to waiting socket.
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const now = Date.now();
            if (pairSourceBlocked(relayContext.pairFailures, source, now)) {
              send(socket, ackFrame(origId, false, { error: "Too many pairing attempts. Please try again in a minute.", code: "rate_limited" }), config);
              return;
            }
            const code = normalizePairCode(frame.code);
            const entry = code ? relayContext.pairCodes.get(code) : null;
            const expired = !!entry && entry.expiresAt <= now;
            if (!entry || !entry.pending || expired) {
              notePairFailure(relayContext.pairFailures, source, now);
              if (expired) {
                relayContext.pairCodes.delete(code);
                expirePendingPair(entry);
              }
              log("pair_approve failed:", source, expired ? "code expired" : "invalid or non-pending code");
              send(socket, ackFrame(origId, false, { code: expired ? "pair_expired" : "pair_invalid" }), config);
              return;
            }
            const pendingWs = entry.pending.ws;
            if (!pendingWs || pendingWs.readyState !== 1) {
              // Waiting socket closed: drop code and ask approver to rerun attach --link
              relayContext.pairCodes.delete(code);
              log("pair_approve failed: waiting connection closed");
              send(socket, ackFrame(origId, false, { error: "Device waiting connection closed. Run attach --link again on the device.", code: "offline" }), config);
              return;
            }
            if (typeof relayContext.issuePairEntry !== "function") {
              send(socket, ackFrame(origId, false, { error: "Relay is not ready internally", code: "server_error" }), config);
              return;
            }
            const issuedPair = relayContext.issuePairEntry({ code, entry, cleaned: entry.pending.device, presentedToken: entry.pending.deviceToken, exceptWs: pendingWs, keys: entry.pending.keys || undefined });
            if (!issuedPair.ok) {
              // Notify waiting device of rejection immediately instead of letting it wait until expiry.
              send(pendingWs, { type: "pair_result", ok: false, code: issuedPair.code, error: issuedPair.error }, config);
              try { pendingWs.close(1000, "pair done"); } catch {}
              relayContext.pairCodes.delete(code);
              send(socket, ackFrame(origId, false, { error: issuedPair.error, code: issuedPair.code }), config);
              return;
            }
            if (issuedPair.keyRegistered) {
              // Keyed device: no token issued; validate shape of optional contentKeyGrant and forward verbatim.
              const pairResult = { type: "pair_result", ok: true, accountId: issuedPair.accountId, deviceId: issuedPair.deviceId, keyRegistered: true, hasKeyHolder: !!issuedPair.hasKeyHolder };
              const grant = frame.contentKeyGrant != null && typeof relayContext.cleanKeyGrant === "function" ? relayContext.cleanKeyGrant(frame.contentKeyGrant) : null;
              if (grant) pairResult.contentKeyGrant = grant;
              else if (frame.contentKeyGrant != null) log("pair_approve contentKeyGrant had invalid shape; ignored (approval proceeded)");
              send(pendingWs, pairResult, config);
            } else {
              send(pendingWs, { type: "pair_result", ok: true, accountId: issuedPair.accountId, deviceId: issuedPair.deviceId, deviceToken: issuedPair.deviceToken }, config);
            }
            try { pendingWs.close(1000, "pair done"); } catch {}
            log("QR link pairing approved:", issuedPair.accountId, issuedPair.deviceId);
            send(socket, ackFrame(origId, true, { deviceId: issuedPair.deviceId, data: { deviceId: issuedPair.deviceId, name: entry.pending.device.name } }), config);
            break;
          }
          case "device_revoke": {
            // Admin-gated device revocation: rejects before checking device existence or revoking anything.
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
            if (!deviceId) {
              send(socket, ackFrame(origId, false, { error: "Missing deviceId", code: "bad_args" }), config);
              return;
            }
            const accountId = boundAccount(index, devices, deviceId, config.accountId);
            if (accountId !== viewerAccount()) {
              send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.no_device, code: "no_device", deviceId }), config);
              return;
            }
            let revoked = 0;
            try {
              const known = devices.has(deviceId) || !!index.getDeviceRow(accountId, deviceId) || index.hasDeviceToken(accountId, deviceId);
              if (!known) {
                send(socket, ackFrame(origId, false, { error: DEVICE_ERRORS.no_device, code: "no_device", deviceId }), config);
                return;
              }
              const row = index.getDeviceRow(accountId, deviceId);
              const now = Date.now();
              revoked = index.revokeDeviceTokens(accountId, deviceId, now, () => {
                if (row?.keys?.sign?.pub && !row.keys.sign.revokedAt) {
                  index.upsertDevice(accountId, {
                    id: deviceId,
                    keys: { ...row.keys, sign: { ...row.keys.sign, revokedAt: now } },
                    pairRef: null,
                  });
                }
              });
            } catch (revokeError) {
              log("failed to revoke device token:", deviceId, revokeError.message);
              send(socket, ackFrame(origId, false, { error: "Revocation failed: unable to write token file", code: "server_error", deviceId }), config);
              return;
            }
            try { ackTrackerOf(relayContext).forgetPrefix(accountId, "device:" + deviceId + "#"); } catch {}
            const closed = relayContext.dropDevice(deviceId);
            log("revoked device:", accountId, deviceId, "tokensRevoked", revoked, "connectionsClosed", closed);
            send(socket, ackFrame(origId, true, { deviceId, data: { revoked, closed } }), config);
            rooms.broadcastRoomList();
            break;
          }
          case "viewer_register": {
            // Viewer identity registration (crypto Phase 2, design §3.2 / §7): first
            // registration is an admin operation on the dual-track gate. Keys may ride
            // at the frame top level or nested under `keys`. The roster row written
            // here is the only authority for key auth and grant stamping afterwards.
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const viewerId = typeof frame.viewerId === "string" ? frame.viewerId.trim() : "";
            if (!viewerId || !safeId(viewerId)) {
              send(socket, ackFrame(origId, false, { error: "Invalid viewerId", code: "bad_args" }), config);
              return;
            }
            const pubs = cleanViewerPubKeys(frame.keys && typeof frame.keys === "object" ? frame.keys : frame);
            if (!pubs) {
              send(socket, ackFrame(origId, false, { error: "Invalid public key: both signPub and boxPub must be P-256 spki public keys (base64)", code: "bad_args" }), config);
              return;
            }
            const existingViewer = viewerRowSafe(viewerId);
            if (existingViewer && !existingViewer.revokedAt && (existingViewer.signPub !== pubs.signPub || existingViewer.boxPub !== pubs.boxPub)) {
              // Re-keying an active viewerId in place would silently swap identities;
              // the only path is revoke-then-register with fresh keys.
              send(socket, ackFrame(origId, false, { error: "This viewerId already has a different public key registered; revoke the old registration before registering a new key", code: "device_mismatch" }), config);
              return;
            }
            if (existingViewer && existingViewer.revokedAt && existingViewer.signPub === pubs.signPub) {
              // A revoked signing key stays dead even if the same viewerId returns.
              send(socket, ackFrame(origId, false, { error: "This signing public key has been revoked. Generate a new key and register again.", code: "device_revoked" }), config);
              return;
            }
            const row = { viewerId, signPub: pubs.signPub, boxPub: pubs.boxPub };
            const name = typeof frame.name === "string" ? frame.name.trim().slice(0, MAX_DEVICE_NAME) : "";
            if (name) row.name = name;
            if (typeof frame.admin === "boolean") row.admin = frame.admin;
            else if (!existingViewer) row.admin = false;
            // Re-registration after a revoke (necessarily with new keys, per the check
            // above) clears the revocation.
            if (existingViewer && existingViewer.revokedAt) row.revokedAt = null;
            try {
              index.upsertViewer(viewerAccount(), row);
            } catch (registerError) {
              log("viewer registration failed:", viewerId, registerError.message);
              send(socket, ackFrame(origId, false, { error: "Registration failed: unable to write roster file", code: "server_error" }), config);
              return;
            }
            const saved = viewerRowSafe(viewerId);
            log("registered viewer identity key:", viewerId, "keyFp", keyFingerprint(pubs.signPub), saved && saved.admin ? "(admin)" : "");
            send(socket, ackFrame(origId, true, { data: { viewerId, keyFp: keyFingerprint(pubs.signPub), admin: !!(saved && saved.admin) } }), config);
            break;
          }
          case "list_viewers": {
            // Viewer roster listing (crypto Phase 2, design §7): admin-gated. Rows
            // expose no key material beyond the fingerprint, plus live online state.
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const online = new Set(viewerKeyEndpoints(viewerAccount()).map((endpoint) => endpoint.viewerId));
            let rows = [];
            try {
              rows = index.listViewers(viewerAccount());
            } catch {
              rows = [];
            }
            const viewerListFrame = {
              type: "viewer_list",
              viewers: rows.map((viewerRow) => ({
                viewerId: viewerRow.viewerId,
                name: typeof viewerRow.name === "string" ? viewerRow.name : "",
                keyFp: viewerRow.signPub ? keyFingerprint(viewerRow.signPub) : null,
                admin: viewerRow.admin === true,
                createdAt: Number(viewerRow.createdAt) || 0,
                revokedAt: viewerRow.revokedAt || null,
                online: online.has(viewerRow.viewerId),
              })),
            };
            if (origId) viewerListFrame.id = origId;
            send(socket, viewerListFrame, config);
            break;
          }
          case "viewer_revoke": {
            // Revoke a viewer identity (crypto Phase 2, design §3.5): admin-gated.
            // Writes revokedAt and drops that viewer's live connections. The ack must
            // carry the rotation hint: revocation closes the access layer only — the
            // revoked viewer still holds its ACK copy, so cryptographic removal
            // requires rotating the ACK and re-distributing it to the kept ends.
            if (rejectAdminAny(socket, frame)) break;
            const origId = frame.id ? String(frame.id) : null;
            const viewerId = typeof frame.viewerId === "string" ? frame.viewerId.trim() : "";
            if (!viewerId) {
              send(socket, ackFrame(origId, false, { error: "Missing viewerId", code: "bad_args" }), config);
              return;
            }
            if (!viewerRowSafe(viewerId)) {
              send(socket, ackFrame(origId, false, { error: "Viewer not found", code: "not_found", viewerId }), config);
              return;
            }
            try {
              index.upsertViewer(viewerAccount(), { viewerId, revokedAt: Date.now() });
            } catch (revokeError) {
              log("failed to revoke viewer:", viewerId, revokeError.message);
              send(socket, ackFrame(origId, false, { error: "Revocation failed: unable to write roster file", code: "server_error", viewerId }), config);
              return;
            }
            ackTrackerOf(relayContext).forgetPrefix(viewerAccount(), "viewer:" + viewerId + "#");
            let closed = 0;
            for (const viewerConnection of [...rooms.viewers]) {
              const state = viewerConnection._state;
              if (!state || state.viewerId !== viewerId) continue;
              send(viewerConnection, errorFrame("device_revoked"), config);
              try { viewerConnection.close(4003, "viewer revoked"); } catch {}
              closed++;
            }
            log("revoked viewer:", viewerId, "connectionsClosed", closed);
            send(socket, ackFrame(origId, true, {
              viewerId,
              data: {
                viewerId,
                closed,
                ackRotationRequired: true,
                hint: "Revocation only cuts off access: this viewer still holds a copy of the account content key (ACK) and has not been cryptographically removed. To remove it completely, you must rotate the ACK: have any online key-holding client generate a new ACK and redistribute it to the remaining clients, excluding the revoked viewer.",
              },
            }), config);
            break;
          }
          case "content_key_request": {
            // Content-key delivery request from a keyed viewer (crypto Phase 2,
            // design §7): the sender must be key-authed with an active roster row.
            // The relay stamps `from`/`fromBoxPub` from the roster (never from the
            // frame) and forwards to every other keyed end of the account.
            if (state.auth !== "key" || !state.viewerId) {
              send(socket, errorFrame("device_mismatch", "Only viewers signed in with a key can request content key delivery"), config);
              return;
            }
            const row = viewerRowSafe(state.viewerId);
            if (!row || row.revokedAt || !row.signPub || !row.boxPub) {
              send(socket, errorFrame("device_mismatch", "Viewer roster key is unavailable; cannot request content key delivery"), config);
              return;
            }
            const accountId = viewerAccount();
            const requestFrame = { type: "content_key_request", from: keyFingerprint(row.signPub), fromBoxPub: row.boxPub, accountId };
            let delivered = 0;
            if (typeof relayContext.localKeyEndpoints === "function") {
              for (const endpoint of relayContext.localKeyEndpoints(accountId)) {
                if (send(endpoint.ws, requestFrame, config)) delivered++;
              }
            }
            for (const endpoint of viewerKeyEndpoints(accountId)) {
              if (endpoint.ws === socket) continue;
              if (send(endpoint.ws, requestFrame, config)) delivered++;
            }
            if (!delivered) {
              send(socket, errorFrame("offline", "No other key-holding client is currently online for this account. Wait for one to come online and request content key delivery again."), config);
            }
            break;
          }
          case "content_key_grant": {
            // Content-key delivery from a keyed viewer (crypto Phase 2, design §7):
            // shape-cleaned by the shared cleaner, stamped from the roster (a
            // sender-supplied from/fromBoxPub inside the blob is never trusted), then
            // routed by target fingerprint to devices and viewers alike.
            if (state.auth !== "key" || !state.viewerId) {
              send(socket, errorFrame("device_mismatch", "Only viewers signed in with a key can send content key delivery"), config);
              return;
            }
            if (typeof relayContext.cleanKeyGrant !== "function" || typeof relayContext.routeContentKeyGrant !== "function") {
              send(socket, errorFrame("server_error", "Relay is not ready internally"), config);
              return;
            }
            const grant = relayContext.cleanKeyGrant(frame);
            if (!grant) {
              send(socket, errorFrame("bad_args", "Invalid content_key_grant fields (requires to fingerprint, nonce, and ct payload)"), config);
              return;
            }
            const row = viewerRowSafe(state.viewerId);
            if (!row || row.revokedAt || !row.signPub || !row.boxPub) {
              send(socket, errorFrame("device_mismatch", "Viewer roster key is unavailable; cannot send content key delivery"), config);
              return;
            }
            const grantFrame = { type: "content_key_grant", ...grant, from: keyFingerprint(row.signPub), fromBoxPub: row.boxPub };
            if (!relayContext.routeContentKeyGrant(viewerAccount(), grant.to, grantFrame)) {
              send(socket, errorFrame("offline", "Target client is offline; content key could not be delivered (relay does not buffer grants, so resend once it comes online)"), config);
            }
            break;
          }
          case "ack_report": {
            // ackFp reconciliation (design §3.5 / §7): same contract as the local
            // channel — fingerprints only, never the key itself.
            if (state.auth !== "key" || !state.viewerId) return;
            if (!isAckFp(frame.ackFp)) {
              send(socket, errorFrame("bad_args", "ackFp must be a 16-character lowercase hex fingerprint"), config);
              return;
            }
            ackTrackerOf(relayContext).report(viewerAccount(), "viewer:" + state.viewerId + "#" + state.connId, frame.ackFp, (reportFrame) => send(socket, reportFrame, config));
            break;
          }
          case "ping":
            send(socket, { type: "pong" }, config);
            break;
          default:
            send(socket, errorFrame("unknown_type", `Unknown message type: ${frame.type}`, { id: typeof frame.id === "string" ? frame.id : undefined }), config);
        }
      },
    };
    attachCommon(socket, config, {
      onMessage: (frame, bytes) => dispatches.handle(socket, frame, bytes, viewerHandlers.onMessage),
    });

    socket.on("close", () => {
      dispatches.disconnect(socket);
      // A disconnected keyed viewer no longer counts in ackFp reconciliation.
      const state = socket._state;
      if (state) {
        if (state.authTimer) { clearTimeout(state.authTimer); state.authTimer = null; }
        if (state.authed && state.auth === "key" && state.viewerId) {
          try { ackTrackerOf(relayContext).forget(viewerAccount(), "viewer:" + state.viewerId + "#" + state.connId); } catch {}
        }
      }
      relayContext.usage?.viewerDisconnected(socket);
      const wasViewer = rooms.viewers.delete(socket);
      const room = socket._room;
      leaveRoom();
      // O2 dialog answer receipts: drop waiters owned by this disconnected socket.
      for (const [aid, waiter] of rooms.dialogAnswerWaiters) {
        if (waiter.ws !== socket) continue;
        rooms.dialogAnswerWaiters.delete(aid);
        if (waiter.timer) clearTimeout(waiter.timer);
      }
      for (const [queryId, query] of rooms.viewerQueries) {
        if (query.ws !== socket) continue;
        clearTimeout(query.timer);
        rooms.viewerQueries.delete(queryId);
      }
      // Detach this socket's waiters from in-flight commands (results stay in dedupe cache for retries);
      // keep harness_start armed until result/timeout so startInFlight is not released early.
      for (const entry of rooms.commandWaiters.values()) {
        const before = entry.waiters.length;
        entry.waiters = entry.waiters.filter((waiter) => {
          if (waiter.ws !== socket) return true;
          // Keep harness_start timeout intact when its viewer disconnects
          if (entry.command === "harness_start" && !entry._settled) return true;
          finishWaiter(waiter);
          return false;
        });
        if (!before || entry.waiters.length) continue;
        if (entry.command === "harness_start" && !entry._settled) continue;
        if (entry.done) continue;
        // Zero viewers does not mean the host stopped. Bound the lifetime of
        // abandoned commands independently of the completed-result cache TTL.
        armOrphanCleanup(entry, rooms);
      }
      if (wasViewer || room) rooms.broadcastRoomList();
      if (wasViewer) broadcastControllers();
    });
  });

  // Attach keepalive timer to wss so close() clears the 30s interval cleanly
  wss._keepalive = keepalive(wss);
  return { server, wss, prefsStore, lan, dispatches };
}

module.exports = { startViewerServer };
