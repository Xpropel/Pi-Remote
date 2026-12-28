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
const { personalDataDir } = require("./personalData");
const { AccountIndex } = require("./index");
const { setQuiet, log } = require("./util");
const { sweepExpiredRooms, sweepInBackground } = require("./retention");
const { LOG_DIR, DEFAULT_CONFIG, loadConfig, normalizeAccount } = require("./config");
const { RELAY_VERSION, send } = require("./wire");
const { PAIR_FAIL_WINDOW_MS, requestSource } = require("./pairing");
const { commandTimeoutMs, pruneDedupe } = require("./commands");
const { normalizePlatform, normPath, cwdAllowed, cleanProjects, buildDeviceList, deviceCounts } = require("./devices");
const { Rooms, shrinkImagesDeep } = require("./rooms");
const { createAckTracker } = require("./acktrack");
const { ContentKeys } = require("./contentKeys");
const { MultiAccountCleanup } = require("./sessionCleanup");
const { purgeSessions } = require("./purge");
const { InboxStore } = require("./inbox");
const { DeliveryReceipts } = require("./receipts");
const { StorageMonitor, storageBacklog } = require("./storageStatus");
const { ScheduleStore, ScheduleEngine } = require("./schedule");
const { startLocalServer } = require("./local");
const { recentViewerPressure } = require("./viewerFlow");
const { startViewerServer } = require("./viewer");
const { UsageBroker } = require("./usage");
const { HostRequests } = require("./api/host");
const { Operations } = require("./api/operations");
const { ArchiveCache } = require("./sessionArchive");
const { sharedTarget, localPolicy } = require("./accessChange");
const { CatalogImports } = require("./catalogImports");
const { EphemeralFileCache } = require("./fileCache");

// Both directories are writable state. A separately configured accountsDir
// can be shared accidentally even when the two transcript roots are distinct.
const { acquireDataDirLock, releaseDataDirLock } = require("./dirLock");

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
      log("HTTP connections did not close within grace period; force-closing");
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
function startRelay(overrides = {}, onFatalChannel) {
  let dataDirLock = null;
  /** @type {AccountIndex | undefined} */
  let startupIndex;
  /** @type {import("./store").Store | undefined} */
  let startupStore;
  try {
    const config = { ...DEFAULT_CONFIG, ...overrides };
    require("./access").validateAccess(config);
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
    dataDirLock = acquireDataDirLock(config.dataDir, config.accountsDir);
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
    startupIndex = index;
    index.checkCredentials(normalizeAccount(config.accountId));
    const localSharing = localPolicy(index, config);
    rooms.sharedTarget = entry => sharedTarget(index, rooms, entry);
    rooms.sessionPolicy = (accountId, deviceId) => index.sessionPolicy(accountId, deviceId);
    // A scheduling decision needs the exact session generation. Only
    // optional roster previews may fall back to an empty response.
    rooms.sessionLookup = (accountId, deviceId, sessionId) => index.getSession(accountId, deviceId, sessionId);
    rooms.sessionBatchLookup = (accountId, deviceId, ids) => {
      try { return index.sessionCatalog(accountId, deviceId).readMany(ids); } catch { return new Map(); }
    };
    rooms.deviceCounts = () => deviceCounts(index, devices, normalizeAccount(config.accountId));
    rooms.deviceSnapshot = (accountId) => {
      if (accountId === undefined) return buildDeviceList(index, devices, rooms, normalizeAccount(config.accountId));
      if (typeof accountId !== "string" || !accountId) return [];
      return buildDeviceList(index, devices, rooms, accountId);
    };
    rooms.deviceProtectsFiles = deviceId => devices.get(deviceId)?.requiresSealedContent === true;
    rooms.deviceAccountOf = (deviceId) => (deviceId && devices.get(deviceId)?.accountId) || "";
    rooms.deviceConns = () => [...devices.values()].map((deviceRecord) => deviceRecord.conn).filter(Boolean);
    const activeDir = personalDataDir(config, index);
    if (activeDir !== config.dataDir) dataDirLock.push(...acquireDataDirLock(activeDir));
    const store = new RoomStore(activeDir, {
      accountsDir: config.accountsDir,
      cacheSize: config.cacheSize,
      cacheTotalMaxBytes: config.cacheTotalMaxBytes,
      cacheInUse: id => {
        const room = rooms.peek(id);
        return !!(room && (room.local || room.online || room.viewers.size));
      },
      cacheMaxBytes: config.cacheMaxBytes,
      flushIntervalMs: config.flushIntervalMs,
      persist: !!config.persistTranscripts,
      prewarm: config.prewarm,
      maxRoomFileBytes: config.persistMaxRoomBytes,
    });
    startupStore = store;
    const cleanup = new MultiAccountCleanup(config.accountsDir, normalizeAccount(config.accountId));
    rooms.cleanup = cleanup;
    rooms.bindStore(store);
    // Inbox ledger (design D section 1): stored under accountsDir as per-account inbox.json, metadata only;
    // prime all accounts so the first room_list after restart includes each account's restored unread entries.
    // A persisted session tombstone wins over an older ledger or timer file
    // if the previous process exited between the index and metadata writes.
    // A display lookup may fall back to a generic label. Restoring a
    // stored action needs proof that its session has not been removed.
    const isDeleted = entry => {
      if (!entry.deviceId) return false;
      if (rooms.cleanup.has(entry.accountId, entry.deviceId, entry.roomId)) return true;
      if (rooms.cleanup.unavailable) return undefined;
      try {
        const row = index.getSession(entry.accountId, entry.deviceId, entry.roomId);
        if (row?.deleted) return true;
        const at = entry.createdAt ?? entry.at;
        const clearedAt = row?.clearedAt ?? 0;
        return clearedAt > 0 && Number.isFinite(at) && at < clearedAt;
      } catch { return undefined; }
    };
    const receipts = new DeliveryReceipts(config.accountsDir, {
      isDeleted, deferSweep: true,
      onStateChange: (roomId, table) => {
        if (!rooms.shuttingDown && rooms.peek(roomId)?.finalFrames === table) rooms.broadcastRoomList();
      },
      onSaved: (roomId, table, acks) => rooms.acknowledgeReceipts(roomId, table, acks),
    });
    rooms.receipts = receipts;
    const inboxStore = new InboxStore(config.accountsDir, {
      isDeleted: entry => {
        const gone = isDeleted(entry);
        if (gone !== false) return gone;
        try { return !rooms.sharedTarget(entry).shared; } catch { return undefined; }
      },
    });
    inboxStore.primeAll();
    rooms.bindInbox(inboxStore);
    const scheduleStore = new ScheduleStore(config.accountsDir, { isDeleted, access: rooms.sharedTarget });
    scheduleStore.primeAll();
    const scheduleEngine = new ScheduleEngine({
      store: scheduleStore,
      inbox: inboxStore,
      tickMs: config.scheduleTickMs,
      graceMs: config.scheduleOnceGraceMs,
      startGraceMs: config.scheduleStartGraceMs,
    });
    const retryRemoved = () => rooms.cleanup.retry((accountId, deviceId, ids) => {
      purgeSessions({ accountId, deviceId, ids, rooms, store, devices, index, config, recovering: true });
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
    // Non-secret same-instance routing hint exposed on /healthz so clients avoid
    // switching to a different relay after DHCP IP changes. Not an auth secret;
    // sessions remain protected by token / identity-key authentication and E2EE.
    let relayId = "";
    try {
      const idFile = path.join(config.accountsDir, ".relay-id");
      if (fs.existsSync(idFile)) {
        const raw = fs.readFileSync(idFile, "utf8").trim();
        if (/^[a-f0-9]{32}$/.test(raw)) relayId = raw;
      }
      if (!relayId) {
        relayId = require("node:crypto").randomBytes(16).toString("hex");
        fs.mkdirSync(config.accountsDir, { recursive: true });
        fs.writeFileSync(idFile, relayId + "\n", { encoding: "utf8", mode: 0o600 });
      }
    } catch {
      relayId = require("node:crypto").randomBytes(16).toString("hex");
    }
    /** @type {ReturnType<typeof startViewerServer> | null} */
    let viewer = null;
    const metadata = () => ({
      inbox: inboxStore,
      preferences: viewer?.prefsStore,
      receipts,
      credentials: index.credentials,
      schedules: scheduleStore,
      cleanup,
    });
    const storage = new StorageMonitor(() => storageBacklog(metadata(), store.retryingRooms));
    const host = new HostRequests({ config, devices, index });
    const usageBroker = new UsageBroker({ index, devices, host });
    // Both channels and the room list must consult a single tracker.
    const ackTracker = createAckTracker();
    const relayContext = {
      relayId,
      localPolicy: localSharing,
      index,
      devices,
      viewerPressure: () => recentViewerPressure(rooms.viewerBudget),
      deviceListUnavailable: () => rooms.deviceCounts().unavailable,
      cachePressure: () => store.cachePressure(),
      pairCodes: new Map(),
      pairFailures: new Map(),
      startedAt: Date.now(),
      storageStatus: () => storage.sample(),
      credentialsPending: () => index.credentials.readPending,
      ackTracker,
      contentKeys: new ContentKeys(index, config, ackTracker),
      host,
      usage: usageBroker,
      operations: new Operations(config.accountsDir),
      fileCache,
      instance: require("node:crypto").randomUUID(),
      ready: false,
      localPort: 0,
      publicUrl: config.publicUrl || "",
      viewerPort: 0,
      broadcastControllers: null,
    };
    rooms.ackFpLookup = accountId => ackTracker.knownAckFp(accountId);
    rooms.archiveCache = new ArchiveCache();
    rooms.catalogImports = new CatalogImports();

    return new Promise((resolve, reject) => {
      let pending = 2;
      let settled = false;
      let metadataTimer = null;
      const unsaved = () => Object.entries(metadata()).filter(([, table]) => table?.storageBacklog.writes).map(([name]) => name);
      const retryMetadata = () => {
        storage.sample();
        if (index.credentials.retry() && !rooms.shuttingDown) {
          relayContext.contentKeys.resume(normalizeAccount(config.accountId));
          rooms.broadcastRoomList();
        }
        if (inboxStore.retryWrites()) {
          for (const room of rooms.map.values()) {
            if (room.online && inboxStore.restoredWaitingKeys(room.accountId, room.id).size) rooms.syncInboxDialogs(room);
          }
          rooms._flushInbox();
        }
        rooms.receipts.retry((roomId, table, recovered) => rooms.recoveredReceipts(roomId, table, recovered));
        retryRemoved();
        viewer?.prefsStore.retryWrites();
        storage.sample();
      };
      let evictTimer = null;
      let localWss = null;
      let localPort = 0;
      let viewerPort = 0;

      // Startup failure, programmatic close and process shutdown share one
      // barrier. Keep the directory locks until disconnect handlers and all
      // writes they initiate have completed, even on a repeated close().
      let closing = null;
      const shutdown = async () => {
        relayContext.ready = false;
        rooms.shuttingDown = true;
        clearInterval(metadataTimer);
        clearInterval(evictTimer);
        scheduleEngine.stop();
        for (const channel of [localWss, viewer?.wss]) {
          if (!channel) continue;
          clearInterval(channel._keepalive);
          for (const connection of channel.clients) connection.terminate();
        }
        const closeChannel = channel => new Promise(done => {
          if (channel) channel.close(() => done());
          else done();
        });
        await Promise.all([
          viewer?.dispatches?.drain(),
          rooms.catalogImports.close(),
          rooms.receipts.stopSweeping(),
          closeChannel(localWss), closeChannel(viewer?.wss),
          viewer?.lan.close(),
          closeHttpServer(localWss?.httpServer), closeHttpServer(viewer?.server),
        ]);
        relayContext.host.close();
        relayContext.operations.close();
        rooms.archiveCache.clear();
        usageBroker.dispose();
        fileCache.dispose();
        rooms.dispose();
        // A removable volume or sync client may still be releasing a file.
        // Keep the locks during recovery. Never report a clean handoff
        // while the only copy of a changed table is in this process.
        let remaining;
        for (const delay of [0, 50, 125, 325, 650]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay));
          scheduleStore.retryWrites();
          retryMetadata();
          remaining = unsaved();
          if (!remaining.length) break;
        }
        // AccountIndex coalesces a rewrite in setImmediate. Never let a
        // previous cached index replace new registrations after handover.
        await new Promise(resolve => setImmediate(resolve));
        index.release();
        devices.clear();
        relayContext.pairCodes.clear();
        relayContext.pairFailures.clear();
        relayContext.broadcastControllers = null;
        if (remaining.length) throw Object.assign(
          new Error("Could not save the latest relay changes before shutdown (" + remaining.join(", ") + ")"),
          { code: "METADATA_UNFLUSHED", stores: remaining },
        );
      };
      const close = () => {
        if (!closing) {
          closing = shutdown()
            .finally(() => store.close())
            .finally(() => {
              releaseDataDirLock(dataDirLock);
              dataDirLock = null;
            });
        }
        return closing;
      };

      const fail = (channelError) => {
        const startupError = channelError instanceof Error ? channelError : new Error(String(channelError));
        if (closing) return;
        if (settled) {
          // A supervisor needs a failing exit status, but the channel
          // error does not invalidate already accepted transcript data.
          log("channel error:", startupError.message);
          if (config.exitOnListenError !== false) {
            if (onFatalChannel) onFatalChannel(close);
            else void stopAndExit(close, 1);
          }
          return;
        }
        settled = true;
        close().then(() => reject(startupError), (cleanupError) => {
          log("Startup cleanup failed:", cleanupError.message);
          reject(startupError);
        });
      };

      const ready = () => {
        if (settled || --pending) return;
        // Both callbacks run after the Promise executor returned. Route
        // failures here through the same startup cleanup as listen errors.
        try { activate(); } catch (startupError) { fail(startupError); }
      };
      const activate = () => {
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
        // Keep serving during transient I/O failures without waiting for another user action.
        metadataTimer = setInterval(retryMetadata, 5000);
        metadataTimer.unref();
        evictTimer.unref();
        // Start the schedule engine only once listeners are up so startup tick and delivery run on live channels.
        if (rooms.cleanup.pending.size) {
          inboxStore.retryWrites();
          scheduleStore.retryWrites();
          retryRemoved();
        }
        rooms.receipts.sweep();
        relayContext.ready = true;
        scheduleEngine.start();
        settled = true;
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
          close,
        });
      };

      try {
        localWss = startLocalServer(config, rooms, store, relayContext, (port) => { localPort = port; relayContext.localPort = port; ready(); }, fail);
        viewer = startViewerServer(config, rooms, store, relayContext, (port) => { viewerPort = port; ready(); }, fail);
      } catch (startError) {
        fail(startError);
      }
    });
  } catch (startError) {
    return Promise.resolve(startupStore?.close()).catch(error => log("Store cleanup failed:", error.message)).then(() => {
      try { startupIndex?.release(); }
      finally { releaseDataDirLock(dataDirLock); }
      throw startError;
    });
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

async function stopAndExit(close, status, companion) {
  const watchdog = setTimeout(() => {
    console.error("[relay] Shutdown timed out waiting for listeners or local companion");
    process.exit(1);
  }, 5000);
  const results = await Promise.allSettled([
    close(),
    Promise.resolve().then(() => companion?.stop()),
  ]);
  clearTimeout(watchdog);
  const failed = results.find(result => result.status === "rejected");
  if (failed) console.error("[relay] Shutdown failed:", failed.reason?.message);
  process.exit(failed ? 1 : status);
}

async function main() {
  // The supervising terminal can die while the relay is still running.
  // Logging a broken pipe through the same pipe from uncaughtException
  // repeatedly schedules another error, starving signal and close handlers.
  process.stdout.on("error", () => setQuiet(true));
  process.stderr.on("error", () => setQuiet(true));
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

  let localCompanion = null;
  let shuttingDown = false;
  let retentionTimer = null;
  const shutdown = (sig, status = 0, close = relay.close) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(retentionTimer);
    log("closing relay", sig);
    return stopAndExit(close, status, localCompanion);
  };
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
    relay = await startRelay(cfg, close => shutdown("channel error", 1, close));
  } catch (startError) {
    console.error("[relay] Startup failed:", startError && startError.message ? startError.message : startError);
    process.exit(1);
  }
  const { rooms, store } = relay;
  log(`relay started (dataDir ${store.dir}, snapshot cap ${cfg.maxSnapshotRecords} records / ${Math.round(cfg.maxSnapshotBytes / 1048576)}MB)`);

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  if (localQr && (cli.qr || cli.tunnel || cli.publicUrl)) {
    try {
      const publishedViewer = localQr.publishedViewer(process.env);
      localCompanion = await localQr.startRelayLocalCompanion({
        cfg: publishedViewer ? { ...cfg, publishedViewer } : cfg,
        cli,
        onPublicUrlChange: (url) => relay.setPublicUrl(url),
      });
    } catch (qrErr) {
      log("local QR/tunnel companion failed to start (relay continues running):", qrErr && qrErr.message ? qrErr.message : qrErr);
    }
  }

  // Retention sweep: remove expired room files to prevent unbounded disk growth
  let sweeping = false;
  const sweep = async () => {
    if (sweeping || shuttingDown) return;
    sweeping = true;
    try {
      await sweepInBackground({
        dataDir: store.dir, accountsDir: relay.cfg.accountsDir, retentionDays: cfg.retentionDays,
        rooms, store,
      });
    } finally { sweeping = false; }
  };
  if (!shuttingDown) {
    sweep();
    retentionTimer = setInterval(sweep, 24 * 3600 * 1000);
    retentionTimer.unref();
  }
}

if (require.main === module) main();
module.exports = { main, startRelay, sweepExpiredRooms, warnMissingWebRoot, loadConfig, commandTimeoutMs, shrinkImagesDeep, normalizePlatform, normPath, cwdAllowed, cleanProjects, requestSource, DEFAULT_CONFIG, RELAY_VERSION };
