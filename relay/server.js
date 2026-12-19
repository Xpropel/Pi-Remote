"use strict";
/**
 * pi-remote relay -- pure dispatch/forwarding server.
 *
 * Two independent ports, two roles, physically separated:
 *   7001 local  channel: accepts local pi extension connections only (write access: receive events, inject messages)
 *   7002 viewer channel: desktop/mobile web UI (web/) + WebSocket (read + send + abort, no file transfer)
 *
 * Data interface rules:
 *   - Single protocol: JSON over WebSocket; binary frames are rejected
 *   - viewer message <= maxPayloadBytes (default 256KB), disconnect on overflow; local channel 16MB
 *   - Per-connection viewer rate limit (default 20 msg/s, burst 60); authenticated local connections are unlimited
 *     so deltas and completion signals are never dropped
 *   - 10s auth timeout; 30s heartbeat; no file upload/download/path APIs
 *   - Transcripts are not written to data/rooms by default (PI_REMOTE_PERSIST_TRANSCRIPTS=1 enables persistence).
 *     Active sessions stay in the in-memory hot cache; snapshot safety caps are maxSnapshotRecords / maxSnapshotBytes.
 *     Device rosters and session indexes live in data/accounts (relay/index.js).
 *   - Incremental sync: monotonic seq on records and rev on rooms; viewers reconnect with {rev, seq} for deltas,
 *     and extensions upload only the tail (append) after reading room_registered anchors
 *   - Backpressure: slow viewers skip droppable streaming deltas while critical frames still deliver; disconnect only past hard cap
 *   - Superseded remote echoes are filtered on read when matched by a user message
 *
 * Module breakdown (server.js handles assembly and startup only):
 *   config settings · wire protocol v4 & framing · conn common (auth timeout/rate limit/heartbeat) · commands timeouts & routing
 *   devices roster · pairing codes & tokens · rooms state · local port 7001 · viewer port 7002
 *   web static assets & /healthz · store transcript storage · index account/device/session index · util helpers
 */
const fs = require("node:fs");
const path = require("node:path");
const { RoomStore } = require("./store");
const { AccountIndex } = require("./index");
const { setQuiet, log, safeId } = require("./util");
const { LOG_DIR, DEFAULT_CONFIG, loadConfig, normalizeAccount } = require("./config");
const { RELAY_VERSION, send } = require("./wire");
const { PAIR_FAIL_WINDOW_MS, requestSource } = require("./pairing");
const { commandTimeoutMs, pruneDedupe } = require("./commands");
const { normalizePlatform, normPath, cwdAllowed, cleanProjects, buildDeviceList } = require("./devices");
const { cancelResend, Rooms, shrinkImagesDeep } = require("./rooms");
const { ackTrackerOf } = require("./acktrack");
const { InboxStore } = require("./inbox");
const { ScheduleStore, ScheduleEngine } = require("./schedule");
const { startLocalServer } = require("./local");
const { startViewerServer } = require("./viewer");
const { UsageBroker } = require("./usage");
const { EphemeralFileCache } = require("./fileCache");

/* ---------------- Data directory process lock (L-5) ----------------
 * Two relays sharing data/rooms would overwrite each other's room files and clear indexes/caches.
 * An atomically created lock file ensures only one relay process owns a given dataDir at a time;
 * it stores only pid/timestamp (no tokens or content). Removed on normal close; stale locks after kill -9
 * are reclaimed on next startup via pid liveness probing.
 */
const DATA_DIR_LOCK_FILE = ".relay.lock";
/** resolved dataDir -> lock (reject duplicate starts on the same directory within the same process) */
const heldDataDirLocks = new Map();

function readLockPid(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const first = String(raw).split("\n", 1)[0].trim();
    let pid = Number(first);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      // Compatibility with plain-text pid locks / legacy unversioned locks
      const parsed = JSON.parse(first);
      pid = Number(parsed && parsed.pid);
    }
    return Number.isSafeInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (killError) {
    // EPERM means the process exists under another user; treat it as still active.
    return !!(killError && killError.code === "EPERM");
  }
}

function acquireDataDirLock(dataDir) {
  const resolvedDir = path.resolve(String(dataDir || ""));
  if (!resolvedDir) throw new Error("dataDir cannot be empty");
  if (heldDataDirLocks.has(resolvedDir)) {
    throw new Error(`Data directory ${resolvedDir} is already in use by another relay instance in this process; cannot start two relays on the same dataDir`);
  }
  fs.mkdirSync(resolvedDir, { recursive: true });
  const lockFile = path.join(resolvedDir, DATA_DIR_LOCK_FILE);
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd;
    try {
      fd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), v: 1 }) + "\n", "utf8");
      try { fs.fsyncSync(fd); } catch {}
      fs.closeSync(fd);
      fd = null;
      const lock = { dir: resolvedDir, file: lockFile, pid: process.pid };
      heldDataDirLocks.set(resolvedDir, lock);
      return lock;
    } catch (createError) {
      if (fd !== null && fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
        fd = null;
      }
      if (!createError || createError.code !== "EEXIST") throw new Error(`Failed to create data directory lock (${lockFile}): ${createError && createError.message ? createError.message : createError}`);
      const pid = readLockPid(lockFile);
      // Same-process locks already rejected via heldDataDirLocks above; matching pid here can only be a reused PID.
      if (pid && pid !== process.pid && pidAlive(pid)) {
        throw new Error(`Data directory ${resolvedDir} is already locked by another relay process (pid ${pid}). Stop that instance or choose a different dataDir; sharing a dataDir will overwrite room files.`);
      }
      // Stale lock: rename exclusively before unlinking so concurrent startups do not race.
      const stale = lockFile + ".stale-" + process.pid + "-" + Date.now();
      try {
        fs.renameSync(lockFile, stale);
        try { fs.unlinkSync(stale); } catch {}
      } catch (reclaimError) {
        if (!reclaimError || reclaimError.code !== "ENOENT") throw new Error(`Failed to reclaim data directory lock (${lockFile}): ${reclaimError && reclaimError.message ? reclaimError.message : reclaimError}`);
      }
    }
  }
  throw new Error(`Failed to acquire data directory lock (${lockFile}): another relay is starting concurrently; please retry`);
}

function releaseDataDirLock(lock) {
  if (!lock) return false;
  heldDataDirLocks.delete(lock.dir);
  try {
    const pid = readLockPid(lock.file);
    if (pid && pid !== process.pid) return false; // Lock was taken over by another process; do not delete it
    fs.unlinkSync(lock.file);
    return true;
  } catch (releaseError) {
    if (!releaseError || releaseError.code !== "ENOENT") log("failed to release data directory lock (file may remain and will be reclaimed by pid on restart):", lock.file, releaseError && releaseError.message);
    return false;
  }
}

/**
 * Shut down the viewer HTTP server (L-14). Node's server.close() only stops accepting new connections and
 * leaves keep-alive/half-open sockets hanging. Close idle sockets first, force-close remaining connections
 * after a grace period, and enforce a watchdog so close() always finishes within ~1.5s.
 */
function closeHttpServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    let done = false;
    let forceTimer = null;
    let watchdog = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (forceTimer) clearTimeout(forceTimer);
      if (watchdog) clearTimeout(watchdog);
      resolve();
    };
    try {
      server.close(finish);
    } catch {
      return finish();
    }
    try { if (typeof server.closeIdleConnections === "function") server.closeIdleConnections(); } catch {}
    forceTimer = setTimeout(() => {
      try { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch {}
    }, 250);
    if (forceTimer.unref) forceTimer.unref();
    watchdog = setTimeout(() => {
      try { if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch {}
      log("viewer HTTP connections did not close within grace period; force-closing");
      finish();
    }, 1500);
    if (watchdog.unref) watchdog.unref();
  });
}


/**
 * Start the relay (programmatic: tests pass port 0 + temporary dataDir).
 * Returns Promise<{cfg, rooms, store, localPort, viewerPort, close()}>; on startup failure (port in use, unwritable dir, etc.),
 * cleans up the other channel before rejecting so no half-started listener lingers (report relay M-11).
 */
function startRelay(overrides = {}) {
  let dataDirLock = null;
  try {
    const config = { ...DEFAULT_CONFIG, ...overrides };
    // L-13: reject duplicate localPort/viewerPort explicitly before hitting a cryptic EADDRINUSE on the second listen.
    // port 0 retains ephemeral-port semantics for tests/embedding.
    if (config.localPort !== 0 && config.viewerPort !== 0 && Number(config.localPort) === Number(config.viewerPort)) {
      throw new Error(`localPort and viewerPort cannot use the same port (${config.localPort}); configure separate ports for each listener`);
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, "accountsDir")) {
      const resolved = path.resolve(config.dataDir);
      // Production data/rooms -> sibling data/accounts; other dirs (test temp dirs) nest accounts inside to avoid collisions
      config.accountsDir = path.basename(resolved) === "rooms"
        ? path.join(path.dirname(resolved), "accounts")
        : path.join(resolved, "accounts");
    }
    // L-5: allow only one relay process per dataDir before constructing rooms/store.
    dataDirLock = acquireDataDirLock(config.dataDir);
    setQuiet(config.quiet);
    // Startup security warnings (warn only, preserve legacy device behavior)
    if (config.localToken && config.viewerToken && config.localToken === config.viewerToken) {
      log("WARNING: localToken matches viewerToken. viewerToken is sent to phones/browsers, exposing the shared localToken; rotate them to distinct values.");
    }
    if (config.allowLegacyLocal && config.localHost && !["127.0.0.1", "::1", "localhost"].includes(String(config.localHost))) {
      log("WARNING: local channel is exposed beyond loopback and still accepts the shared localToken (legacy). Set PI_REMOTE_ALLOW_LEGACY_LOCAL=0 once all devices are paired.");
    }
    const rooms = new Rooms(config);
    const devices = new Map();
    const index = new AccountIndex(config.accountsDir);
    rooms.sessionLookup = (accountId, deviceId, sessionId) => {
      try { return index.getSession(accountId, deviceId, sessionId); } catch { return null; }
    };
    rooms.deviceSnapshot = () => buildDeviceList(index, devices, rooms, normalizeAccount(config.accountId));
    rooms.deviceConns = () => [...devices.values()].map((deviceRecord) => deviceRecord.conn).filter(Boolean);
    const store = new RoomStore(config.dataDir, {
      cacheSize: config.cacheSize,
      cacheMaxBytes: config.cacheMaxBytes,
      flushIntervalMs: config.flushIntervalMs,
      persist: !!config.persistTranscripts,
      maxRoomFileBytes: config.persistMaxRoomBytes,
    });
    rooms.bindStore(store);
    // Inbox ledger (design D section 1): stored under accountsDir as per-account inbox.json, metadata only;
    // prime the default account so the first room_list after restart includes restored unread entries.
    const inboxStore = new InboxStore(config.accountsDir);
    inboxStore.prime(normalizeAccount(config.accountId));
    rooms.bindInbox(inboxStore);
    // Schedules (design D section 3): persisted alongside inbox as per-account schedules.json. Timers are global,
    // so primeAll loads every account immediately. Engine starts only after both listeners are ready (see ready()).
    const scheduleStore = new ScheduleStore(config.accountsDir);
    scheduleStore.primeAll();
    const scheduleEngine = new ScheduleEngine({
      store: scheduleStore,
      inbox: inboxStore,
      tickMs: config.scheduleTickMs,
      graceMs: config.scheduleOnceGraceMs,
      startGraceMs: config.scheduleStartGraceMs,
    });
    rooms.bindSchedule(scheduleEngine);
    // pairCodes: code -> {accountId, name, expiresAt} (memory only); QR link entries (pair_request) also carry
    // pending:{ws, device, deviceToken?} bound to the waiting socket (deleted on disconnect);
    // pairFailures: source -> recent pairing failure timestamps
    const fileCache = new EphemeralFileCache({
      ttlMs: config.fileCacheTtlMs,
      maxBytes: config.fileCacheMaxBytes,
      maxItems: config.fileCacheMaxItems,
    });
    const relayContext = {
      index,
      devices,
      pairCodes: new Map(),
      pairFailures: new Map(),
      startedAt: Date.now(),
      usage: null,
      fileCache,
      publicUrl: config.publicUrl || "",
      viewerPort: 0,
      broadcastControllers: null,
    };
    // Phase 4 T-1: room_list encReason derivation reads the account ackFp
    // consensus from the same tracker the local/viewer channels reconcile on.
    rooms.ackFpLookup = (accountId) => ackTrackerOf(relayContext).knownAckFp(accountId);
    const usageBroker = new UsageBroker({ config, index, devices, rooms });
    relayContext.usage = usageBroker;

    return new Promise((resolve, reject) => {
      let pending = 2;
      let settled = false;
      let evictTimer = null;
      let localWss = null;
      let viewer = null;
      let localPort = 0;
      let viewerPort = 0;

      /** Tear down half-started resources (listeners, keepalives, timers, caches) on startup failure. */
      const cleanup = () => {
        if (evictTimer) clearInterval(evictTimer);
        try { scheduleEngine.stop(); } catch {}
        try { usageBroker.dispose(); } catch {}
        try { fileCache.dispose(); } catch {}
        try { for (const room of rooms.map.values()) cancelResend(room); } catch {}
        try { for (const query of rooms.viewerQueries.values()) clearTimeout(query.timer); } catch {}
        try { rooms.viewerQueries.clear(); } catch {}
        try {
          if (localWss) {
            if (localWss._keepalive) clearInterval(localWss._keepalive);
            for (const connection of localWss.clients) connection.terminate();
            localWss.close();
          }
        } catch {}
        try {
          if (viewer) {
            if (viewer.wss._keepalive) clearInterval(viewer.wss._keepalive);
            for (const connection of viewer.wss.clients) connection.terminate();
            viewer.wss.close();
            // Force-close keep-alive sockets on startup failure too, otherwise server.close hangs and keeps the lock.
            try { if (typeof viewer.server.closeIdleConnections === "function") viewer.server.closeIdleConnections(); } catch {}
            try { if (typeof viewer.server.closeAllConnections === "function") viewer.server.closeAllConnections(); } catch {}
            viewer.server.close();
          }
        } catch {}
        try { store.flushAll(); } catch {}
        releaseDataDirLock(dataDirLock);
        dataDirLock = null;
      };

      const fail = (channelError) => {
        const startupError = channelError instanceof Error ? channelError : new Error(String(channelError));
        if (settled) {
          // Post-startup channel error: preserve existing behavior (exit for systemd restart by default); configurable in tests.
          log("channel error:", startupError.message);
          if (config.exitOnListenError !== false) process.exit(1);
          return;
        }
        settled = true;
        cleanup();
        reject(startupError);
      };

      const ready = () => {
        if (settled) return;
        if (--pending) return;
        settled = true;
        evictTimer = setInterval(() => {
          const evictedRooms = rooms.evictIdle();
          const evictedStoreEntries = store.evictIdle(config.storeIdleEvictMs, (roomId) => {
            const room = rooms.peek(roomId);
            if (room) {
              if (room.online || room.viewers.size) return true;
              // Keep the transcript cached while the room itself is still
              // listed: an offline room listed within 6h must not open empty
              // 30 minutes after boot.
              return (room.lastActivity || 0) > Date.now() - config.roomIdleEvictMs;
            }
            // Store-only room (no registry entry): fall back to the store's
            // own persisted last-activity record and apply the same 6h
            // window, so stored sessions age by their on-disk record
            // instead of being swept out on the boot clock.
            const storeLastActivity = store.lastActivityOf(roomId);
            return storeLastActivity != null && storeLastActivity > Date.now() - config.roomIdleEvictMs;
          });
          pruneDedupe(rooms, config);
          const sweepNow = Date.now();
          for (const [code, pairEntry] of relayContext.pairCodes) {
            if (pairEntry.expiresAt <= sweepNow) {
              relayContext.pairCodes.delete(code);
              const pendingWs = pairEntry && pairEntry.pending && pairEntry.pending.ws;
              if (pendingWs && pendingWs.readyState === 1) {
                send(pendingWs, { type: "pair_expired" }, config);
                try { pendingWs.close(1000, "pair expired"); } catch {}
              }
            }
          }
          for (const [source, failureTimes] of relayContext.pairFailures) if (failureTimes[failureTimes.length - 1] <= sweepNow - PAIR_FAIL_WINDOW_MS) relayContext.pairFailures.delete(source);
          if (evictedRooms || evictedStoreEntries) log("memory eviction: rooms", evictedRooms, "store hot-cache entries", evictedStoreEntries);
        }, Math.min(config.storeIdleEvictMs, 10 * 60 * 1000));
        evictTimer.unref();
        // Start the schedule engine only once listeners are up so startup tick and delivery run on live channels.
        scheduleEngine.start();
        resolve({
          cfg: config,
          rooms,
          store,
          fileCache,
          inbox: inboxStore,
          schedule: scheduleEngine,
          localPort,
          viewerPort,
          index,
          devices,
          setPublicUrl(url) {
            relayContext.publicUrl = typeof url === "string" ? url.trim() : "";
            if (typeof relayContext.broadcastControllers === "function") relayContext.broadcastControllers();
          },
          close() {
            clearInterval(evictTimer);
            scheduleEngine.stop();
            if (localWss._keepalive) clearInterval(localWss._keepalive);
            if (viewer.wss._keepalive) clearInterval(viewer.wss._keepalive);
            for (const room of rooms.map.values()) cancelResend(room);
            for (const query of rooms.viewerQueries.values()) clearTimeout(query.timer);
            try { usageBroker.dispose(); } catch {}
            try { fileCache.dispose(); } catch {}
            rooms.viewerQueries.clear();
            for (const connection of localWss.clients) connection.terminate();
            for (const connection of viewer.wss.clients) connection.terminate();
            try { store.flushAll(); } catch {}
            const lock = dataDirLock;
            const releaseLock = () => {
              if (dataDirLock === lock) dataDirLock = null;
              releaseDataDirLock(lock);
            };
            // L-14: keep-alive viewer HTTP sockets must not stall close(); closeHttpServer closes idle/half-open connections.
            return Promise.all([
              new Promise((settle) => localWss.close(() => settle())),
              new Promise((settle) => viewer.wss.close(() => settle())),
              closeHttpServer(viewer.server),
            ]).finally(releaseLock);
          },
        });
      };

      try {
        localWss = startLocalServer(config, rooms, store, relayContext, (port) => { localPort = port; ready(); }, fail);
        viewer = startViewerServer(config, rooms, store, relayContext, (port) => { viewerPort = port; ready(); }, fail);
      } catch (startError) {
        fail(startError);
      }
    });
  } catch (startError) {
    releaseDataDirLock(dataDirLock);
    dataDirLock = null;
    return Promise.reject(startError);
  }
}

/* ---------------- Web asset check (serverless mode section 2.3) ----------------
 * If webRoot lacks index.html, browsers/phones get 404 and look broken even though the release package
 * just missed web/ (or ui wasn't built). Warn clearly with remediation without blocking API/WebSocket startup.
 * Returns true when web assets are present.
 */
function warnMissingWebRoot(config, logger = log) {
  const root = config && config.webRoot ? String(config.webRoot) : "";
  const indexFile = root ? path.join(root, "index.html") : "";
  let ok = false;
  try { ok = !!indexFile && fs.statSync(indexFile).isFile(); } catch { ok = false; }
  if (ok) return true;
  logger(`WARNING: web assets are missing (${indexFile || "webRoot not configured"} is not a valid index.html). Browsers/phones will receive 404, while relay API and WebSocket remain operational. Reinstall the full release package (including web/) or run npm run build in ui/ and deploy the output into relay's web/ directory.`);
  return false;
}

/* ---------------- Retention sweep (M-1: supports grouped subdirs and segments) ----------------
 * Recursively walks dataDir (skipping dotfiles/lock files, symlinks, and accountsDir), groups `<roomId>.jsonl`
 * and `<roomId>.NNNN.jsonl` by logical roomId using the newest mtimeMs across all segments; calls store.drop(id)
 * and rooms.map.delete(id) only when the entire room is expired and not online/viewed/recently active, then removes
 * empty grouped subdirectories.
 */
function sweepExpiredRooms({ dataDir, accountsDir, retentionDays, rooms, store, now = Date.now(), dropRoom }) {
  const cutoff = now - retentionDays * 86400 * 1000;
  const resolvedDataDir = path.resolve(String(dataDir || ""));
  const resolvedAccountsDir = accountsDir
    ? path.resolve(String(accountsDir))
    : (path.basename(resolvedDataDir) === "rooms"
        ? path.join(path.dirname(resolvedDataDir), "accounts")
        : path.join(resolvedDataDir, "accounts"));
  const roomLatestMtime = new Map(); // roomId -> latest mtimeMs across active + sealed segments
  const visitedSubdirs = []; // collected top-down for bottom-up empty dir cleanup

  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith(".")) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.resolve(fullPath) === resolvedAccountsDir) continue;
        visitedSubdirs.push(fullPath);
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const id = entry.name.replace(/(?:\.\d{4})?\.jsonl$/, "");
      if (!safeId(id)) continue;
      let fileStat;
      try {
        fileStat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      const prev = roomLatestMtime.get(id);
      if (prev === undefined || fileStat.mtimeMs > prev) roomLatestMtime.set(id, fileStat.mtimeMs);
    }
  };

  let removed = 0;
  try {
    walk(resolvedDataDir);
    for (const [id, latestMtimeMs] of roomLatestMtime) {
      if (latestMtimeMs >= cutoff) continue;
      // Read-only lookup without refreshing activity: protect online or recently active rooms only
      const r = rooms.peek(id);
      if (r && (r.online || r.viewers.size || (r.lastActivity || 0) > cutoff)) continue;
      const storeLast = store && typeof store.lastActivityOf === "function" ? store.lastActivityOf(id) : null;
      if (storeLast != null && storeLast > cutoff) continue;
      if (typeof dropRoom === "function") {
        dropRoom(id, r);
      } else {
        if (r) cancelResend(r);
        store.drop(id);
        rooms.map.delete(id);
      }
      removed++;
      log("retention sweep removed:", id);
    }
    if (removed > 0) {
      for (let i = visitedSubdirs.length - 1; i >= 0; i--) {
        const sub = visitedSubdirs[i];
        try {
          if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub);
        } catch {}
      }
    }
  } catch (sweepError) {
    log("retention sweep error:", sweepError.message);
  }
  return removed;
}

/* ---------------- main ---------------- */
function loadLocalQrHelper() {
  const helperPath = path.resolve(__dirname, "..", "deploy", "lib", "local-qr.cjs");
  if (!fs.existsSync(helperPath)) return null;
  try {
    return require(helperPath);
  } catch {
    return null;
  }
}

function printRelayHelp() {
  console.log(`Pi-Remote relay server

Usage:
  node relay/server.js [options]

Local / serverless options (optional; not needed for cloud systemd deployments):
  --qr                  Detect LAN IP on startup, print a phone pairing QR code, and serve a local 127.0.0.1 QR page
  --tunnel              Start a temporary Cloudflare random-URL tunnel (viewer port only) and print a QR code once ready
  --public-url <url>    Generate a QR code for a custom/third-party public URL (e.g. ngrok / cpolar / frp)
  --app-qr              Format terminal QR code as a pi-remote:// native app deep link
  --url-only-qr         Encode only the URL in the QR code without embedding viewerToken (safe for screen sharing)
  --no-browser          Do not auto-open the local 127.0.0.1 QR page in a browser (for headless / SSH / Docker)
  --qr-port <port>      Listen port for the local 127.0.0.1 QR page (default: random free port)
  -h, --help            Show this help message

Environment variables (convenient for Docker / scripts):
  PI_REMOTE_QR=1  PI_REMOTE_TUNNEL=1  PI_REMOTE_PUBLIC_URL=https://...
  PI_REMOTE_QR_INCLUDE_TOKEN=0  PI_REMOTE_NO_BROWSER=1  PI_REMOTE_QR_PORT=0`);
}

async function main() {
  // Install process-level escape handlers first so startup errors are logged consistently (report relay M-11).
  process.on("uncaughtException", (uncaughtError) => log("uncaughtException (ignored, continuing):", uncaughtError && uncaughtError.message, uncaughtError && uncaughtError.stack ? String(uncaughtError.stack).split("\n")[1] : ""));
  process.on("unhandledRejection", (rejectionReason) => log("unhandledRejection (ignored, continuing):", rejectionReason && rejectionReason.message ? rejectionReason.message : rejectionReason));

  const cliList = process.argv.slice(2);
  if (cliList.includes("--help") || cliList.includes("-h")) {
    printRelayHelp();
    return;
  }
  const wantsLocalQr =
    cliList.length > 0 ||
    /^(1|true|yes|on)$/i.test(String(process.env.PI_REMOTE_QR || "").trim()) ||
    /^(1|true|yes|on)$/i.test(String(process.env.PI_REMOTE_TUNNEL || "").trim()) ||
    Boolean(String(process.env.PI_REMOTE_PUBLIC_URL || "").trim());
  const localQr = wantsLocalQr ? loadLocalQrHelper() : null;
  let cli = { qr: false, tunnel: false, urlOnlyQr: false, appQr: false, noBrowser: false, publicUrl: "", qrPort: 0, help: false };
  if (wantsLocalQr) {
    if (localQr) {
      try {
        cli = localQr.parseRelayCliArgs(cliList, process.env);
      } catch (cliError) {
        console.error("[relay] Invalid arguments: " + (cliError && cliError.message ? cliError.message : cliError));
        process.exit(2);
      }
      if (cli.help) {
        printRelayHelp();
        return;
      }
    } else if (cliList.length > 0) {
      console.error("[relay] WARNING: deploy/lib/local-qr.cjs not found; ignoring local QR/tunnel options and starting standard relay");
    }
  }

  let cfg;
  let relay;
  try {
    cfg = loadConfig();
    if (!cfg.localToken || !cfg.viewerToken) {
      console.error("[relay] Missing localToken / viewerToken (relay/config.json)");
      process.exit(1);
    }
    fs.mkdirSync(LOG_DIR, { recursive: true });
    warnMissingWebRoot(cfg);
    relay = await startRelay(cfg);
  } catch (startError) {
    console.error("[relay] Startup failed:", startError && startError.message ? startError.message : startError);
    process.exit(1);
  }
  const { rooms, store } = relay;
  log(`relay started (dataDir ${cfg.dataDir}, snapshot cap ${cfg.maxSnapshotRecords} records / ${Math.round(cfg.maxSnapshotBytes / 1048576)}MB)`);

  let localCompanion = null;
  if (localQr && (cli.qr || cli.tunnel || cli.publicUrl)) {
    try {
      localCompanion = await localQr.startRelayLocalCompanion({
        cfg,
        cli,
        onPublicUrlChange: (url) => relay.setPublicUrl(url),
      });
    } catch (qrErr) {
      log("local QR/tunnel companion failed to start (relay continues running):", qrErr && qrErr.message ? qrErr.message : qrErr);
    }
  }

  // Flush to disk before exiting (append-only; at most one flush interval lost) and stop local QR page / tunnel
  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`received ${sig}; flushing and exiting`);
    const finish = () => {
      try {
        store.flushAll();
      } catch {}
      process.exit(0);
    };
    if (localCompanion) {
      Promise.resolve(localCompanion.stop()).then(finish, finish);
      return;
    }
    finish();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Retention sweep: remove expired room files to prevent unbounded disk growth
  const sweep = () => sweepExpiredRooms({
    dataDir: cfg.dataDir,
    accountsDir: relay.cfg && relay.cfg.accountsDir,
    retentionDays: cfg.retentionDays,
    rooms,
    store,
    dropRoom(id, r) {
      // Match the close path: cancel resend fallback timer before deleting the in-memory room.
      if (r) cancelResend(r);
      store.drop(id);
      rooms.map.delete(id);
    },
  });
  sweep();
  setInterval(sweep, 24 * 3600 * 1000).unref();
}

if (require.main === module) main();
module.exports = { main, startRelay, sweepExpiredRooms, warnMissingWebRoot, loadConfig, commandTimeoutMs, shrinkImagesDeep, normalizePlatform, normPath, cwdAllowed, cleanProjects, requestSource, DEFAULT_CONFIG, RELAY_VERSION };
