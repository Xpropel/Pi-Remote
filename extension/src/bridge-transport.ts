import { clearMessageDelivery } from "./message-delivery";
import { discardMigration } from "./room-migration";
import { clearBranchProof } from "./branch-history";
import { discardRoomReplies, waitForRoomActivation } from "./room-commands";
import { finishHistory, queueHistoryFrame } from "./room-history";
import { historyMessage } from "./message-view";
import { resetLiveUsage } from "./live-usage";
import { bridgeStopKeyWatch } from "./bridge-crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { AUTH_RESULT_TIMEOUT_MS, BODY_EVENT_TYPES, BRIDGE_KEY, DELTA_COALESCE_MS, DROPPABLE_FORWARD, FRAME_MAX_BYTES, IDLE_PROBE_MS, LIVENESS_TICK_MS, PROBE_DEAD_MS, RECONNECT_MAX, RECONNECT_MIN, STREAM_DELTA_MAX_CHARS, TOOL_UPDATE_COALESCE_MS, WAKE_GAP_MS, authFrame, hasDeviceTokenOf, relayUrlOf, tokenOf } from "./constants";
import { currentPiVersion, piProcessIdentity, attachGateHint, attachStatePath, insecureRelayWarning, log, readAttachWindow, readWindowControl } from "./diag";
import { AUTO_ATTACH_COOLDOWN_MS, maybeSpawnAutoAttach, refreshDeviceIdFromEnvFile } from "./auto-online";
import { tapSink } from "./dialog-approval";
import { addressProjectedFrame, entryAddressableBlocks, isTodoToolName, mergeableDelta, oversizeFallback, rawHasAddressableImage, taskListFromBranch, taskListFromDetails, taskListFromPlanEntry } from "./event-projection";
import type { TaskItem, TaskSource } from "./event-projection";
import { CLIENT_NONCE_BYTES, loadDeviceKey } from "./crypto";
import { rememberMessageReceipt } from "./bridge-queue";
import { canShareSession } from "./session-files";
import { bridgeCancelIdleKill, bridgeScheduleIdleKill, isIdleKillManaged } from "./bridge-sync";

function readBridgeMarker(file: string) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) return null;
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return Number.isSafeInteger(data?.pid) && data.pid > 0 ? data : null;
  } catch { return null; }
}

function writeBridgeMarker(file: string, record: any) {
  const temp = file + "." + crypto.randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch {}
  }
}

function bridgeOwnsMarker(bridge: any, pid: number) {
  const owner = readBridgeMarker(bridge.pidFilePath);
  return owner?.pid === pid && (!bridge.pidRecord?.instance || owner.instance === bridge.pidRecord.instance);
}

// Pi can defer creating its transcript until the first message. Only a
// positively identified, untouched session may be recreated by ID. A
// missing file on its own cannot distinguish an empty room from lost data.
function emptyForRestart(bridge: any): boolean {
  try {
    const version = currentPiVersion()?.match(/^(\d+)\.(\d+)\./);
    if (!version || (+version[1] === 0 && +version[2] < 76)) return false;
    const sm = bridge.ctx?.sessionManager;
    const header = sm?.getHeader?.();
    const file = sm?.getSessionFile?.();
    if (!file || !header?.id || header.id !== bridge.roomId || header.parentSession || bridge.sessionName ||
        !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,198}[A-Za-z0-9])?$/.test(header.id)) return false;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    return sm.getEntries().every((entry: any) => entry.type === "model_change" || entry.type === "thinking_level_change");
  } catch { return false; }
}

// Only the local, private launch marker carries this path. A viewer
// cannot supply it. Pi chooses a filename before creating an empty file.
function openedSessionFile(bridge: any): string | undefined {
  try {
    const sm = bridge.ctx?.sessionManager;
    const file = sm?.getSessionFile?.();
    if (!bridge.roomId || sm?.getHeader?.()?.id !== bridge.roomId ||
        typeof file !== "string" || !file.endsWith(".jsonl")) return undefined;
    // Pi can leave sessionDir relative. Resolve in this worker, before
    // attach (which has another working directory) reads the marker.
    const resolved = path.resolve(file);
    return Buffer.byteLength(resolved) <= 4096 ? resolved : undefined;
  } catch { return undefined; }
}

/** Remember the actual room when Pi changes sessions or rejoins a new
 * attach window. Only update our own marker, never a successor's. */
export function updateBridgePidRoom(bridge: any, started = false) {
  const record = bridge.pidRecord;
  if (!record?.managed || !bridge.pidFilePath || !bridge.roomId) return;
  if (record.sessionId === bridge.roomId && !(started && record.emptySession)) return;
  if (!bridgeOwnsMarker(bridge, record.pid)) return;
  try {
    const next = { ...record, sessionId: bridge.roomId, sessionFile: openedSessionFile(bridge),
      emptySession: !started && emptyForRestart(bridge) };
    writeBridgeMarker(bridge.pidFilePath, next);
    bridge.pidRecord = next;
  } catch { log("Unable to update the local process record after changing Pi sessions"); }
}

export function registerBridgePidFile(bridge: any, env: any = process.env, opts: { pid?: number; ppid?: number; cwd?: string; pollMs?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const raw = env && typeof env.PI_REMOTE_PID_FILE === "string" ? env.PI_REMOTE_PID_FILE.trim() : "";
  if (!raw) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const selfPpid = Number.isSafeInteger(opts.ppid) && (opts.ppid as number) > 0 ? (opts.ppid as number) : process.ppid;
  const selfCwd = typeof opts.cwd === "string" && opts.cwd ? opts.cwd : process.cwd();
  try {
    fs.mkdirSync(path.dirname(raw), { recursive: true, mode: 0o700 });
    const birth = piProcessIdentity(selfPid)?.birth;
    const record = {
      pid: selfPid, ppid: selfPpid, startedAt: Date.now(), cwd: selfCwd,
      ...(birth ? { birth } : {}),
      ...(bridge.instance ? { instance: bridge.instance } : {}),
      ...(env.PI_REMOTE_DEVICE_ID ? {
        managed: true, deviceId: env.PI_REMOTE_DEVICE_ID, sessionId: bridge.roomId || null,
        sessionFile: openedSessionFile(bridge), emptySession: emptyForRestart(bridge),
      } : {}),
    };
    writeBridgeMarker(raw, record);
    bridge.pidRecord = record;
  } catch (e: any) {
    log("Failed to write PI_REMOTE_PID_FILE (ignored):", e?.message);
    return false;
  }
  bridge.pidFilePath = raw;
  bridge.pidStopping = false;
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pollMs = Number.isFinite(opts.pollMs) && (opts.pollMs as number) > 0 ? (opts.pollMs as number) : 350;
  bridge.pidStopTimer = setInterval(() => {
    checkBridgeStopSignal(bridge, { pid: selfPid, exit: opts.exit, exitDelayMs: opts.exitDelayMs });
  }, pollMs);
  if (bridge.pidStopTimer && typeof bridge.pidStopTimer.unref === "function") bridge.pidStopTimer.unref();
  return true;
}

export function checkBridgeStopSignal(bridge: any, opts: { pid?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  if (!pidFile || bridge.pidStopping) return false;
  const stopFile = `${pidFile}.stop`;
  if (!fs.existsSync(stopFile)) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const request = readBridgeMarker(stopFile);
  if (!request || request.pid !== selfPid || !bridgeOwnsMarker(bridge, selfPid)) return false;
  if (request.instance != null && request.instance !== bridge.pidRecord?.instance) return false;
  if (request.birth != null && request.birth !== bridge.pidRecord?.birth) return false;
  if (request.sessionId != null && request.sessionId !== bridge.pidRecord?.sessionId) return false;
  bridge.pidStopping = true;
  try { fs.unlinkSync(stopFile); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  log("Received local attach stop/restart signal; shutting down safely");
  try { bridge.stop(); } catch {}
  try {
    if (bridge.ctx && typeof bridge.ctx.shutdown === "function") bridge.ctx.shutdown();
  } catch {}
  const exitFn = typeof opts.exit === "function" ? opts.exit : (code: number) => process.exit(code);
  const delayMs = Number.isFinite(opts.exitDelayMs) && (opts.exitDelayMs as number) >= 0 ? (opts.exitDelayMs as number) : 250;
  setTimeout(() => {
    try { exitFn(0); } catch {}
  }, delayMs);
  return true;
}

export function cleanupBridgePidFile(bridge: any, selfPid: number = process.pid) {
  if (bridge.pidStopTimer) {
    clearInterval(bridge.pidStopTimer);
    bridge.pidStopTimer = null;
  }
  const pidFile = bridge && typeof bridge.pidFilePath === "string" ? bridge.pidFilePath : "";
  if (pidFile && bridgeOwnsMarker(bridge, selfPid)) {
    try { fs.unlinkSync(pidFile); } catch {}
  }
  bridge.pidFilePath = null;
  bridge.pidRecord = null;
}

/** Connections are opened only inside session_start (pi docs: never open a socket inside the extension factory —
 *  non-session calls like `pi --list-models` also execute the factory and would register a ghost room). */
export function bridgeStart(bridge: any) {
  if (bridge.started) return;
  bridge.started = true;
  bridge.closing = false;
  registerBridgePidFile(bridge);
  // When superseded by a newer Bridge, the old socket is unused (its ws._room still points at the old room): close it.
  const g: any = globalThis as any;
  const old = g[BRIDGE_KEY];
  if (old && old !== bridge) {
    old.closing = true;
    try { old.abandonDeliveries("Extension reloaded; message delivery was not confirmed"); } catch {}
    old.clearTimers();
    try { old.suspendConnection(); } catch {}
    log("Closed superseded connection");
  }
  g[BRIDGE_KEY] = bridge;
  tapSink.bridge = bridge;
  // Encryption phase 1: load the device key at startup. In key mode a device may have no tokens (pairing no longer issues them),
  // so the connection gate counts a validated registered identity as credentials.
  const keyLoad = loadDeviceKey(process.env);
  bridge.deviceKey = keyLoad.key || null;
  if (keyLoad.warning) log(keyLoad.warning);
  if (keyLoad.status === "blocked") { bridge.authFailed = true; return; }
  if (bridge.deviceKey) {
    log("Device key loaded; key mode ready (deviceId " + bridge.deviceKey.deviceId + ", keyFp " + bridge.deviceKey.keyFp + ")");
    // D-5: a malformed content key in the file is announced once,
    // loudly, at load time -- not discovered per sealed message.
    bridge.noteSealKeyFileFault();
  }
  const relayUrl = relayUrlOf(process.env);
  if (!relayUrl || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !bridge.deviceKey)) {
    log("PI_REMOTE_RELAY is empty, or neither PI_REMOTE_TOKEN nor a device token is configured; extension will not connect");
    return;
  }
  const insecure = insecureRelayWarning(relayUrl);
  if (insecure) log(insecure);
  bridge.armAttachWatch();
  bridge.armLiveness();
  if (isIdleKillManaged(bridge)) {
    if (bridge.idlePollTimer) clearInterval(bridge.idlePollTimer);
    // Periodically reconcile settings.json so device profile updates apply to idle background sessions without restart.
    bridge.idlePollTimer = setInterval(() => {
      if (bridge.lastReplyAt > 0) bridgeScheduleIdleKill(bridge);
    }, 30_000);
    if (bridge.idlePollTimer && typeof bridge.idlePollTimer.unref === "function") bridge.idlePollTimer.unref();
  }
  bridge.evaluateGate("start");
}

/** Session shutdown: announce room offline, disconnect, and clear all timers (so an old runtime's timers never send onto a new socket). */
export function bridgeStop(bridge: any) {
  try { bridge.uninstallDialogTap(); } catch {}
  try {
    if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
    bridge.flushPending();
    bridge.abandonDeliveries("Local session closed; message was not injected");
    bridge.resetRemoteQueueForSession("Local session closed; pending message was not injected", "session_switched");
    bridge.closeActiveShell("shutdown");
    if (bridge.sessionChange) bridge.sessionChanged(true);
    if (bridge.roomId) bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  } catch {}
  bridge.closing = true;
  bridge.started = false;
  cleanupBridgePidFile(bridge);
  bridge.clearTimers();
  const g: any = globalThis as any;
  if (g[BRIDGE_KEY] === bridge) g[BRIDGE_KEY] = null;
  const ws = bridge.ws;
  bridge.ws = null;
  bridge.detachSocket(ws);
  setTimeout(() => { try { ws && ws.close(); } catch {} }, 150);
}

export function bridgeClearTimers(bridge: any) {
  clearMessageDelivery(bridge);
  discardMigration(bridge);
  clearBranchProof(bridge);
  discardRoomReplies(bridge);
  finishHistory(bridge);
  resetLiveUsage(bridge);
  bridge.liveProgress = null;
  bridgeStopKeyWatch(bridge);
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.clearAuthDeadline();
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  if (bridge.probeTimer) { clearTimeout(bridge.probeTimer); bridge.probeTimer = null; }
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
  if (bridge.livenessTimer) { clearInterval(bridge.livenessTimer); bridge.livenessTimer = null; }
  if (bridge.pidStopTimer) { clearInterval(bridge.pidStopTimer); bridge.pidStopTimer = null; }
  if (bridge.idlePollTimer) { clearInterval(bridge.idlePollTimer); bridge.idlePollTimer = null; }
  bridgeCancelIdleKill(bridge);
  bridge.releaseAttachWatch();
  for (const p of bridge.pendingDeliveries) clearTimeout(p.timer);
  bridge.pendingDeliveries = [];
}

export function bridgeGateOpen(bridge: any) {
  const verdict = readAttachWindow(attachStatePath(), process.env, Date.now());
  return canShareSession(bridge, verdict) && verdict.ok;
}

/** If the window is open and disconnected -> connect immediately (reset backoff). If closed or expired -> disconnect and stop reconnecting. */
export function bridgeEvaluateGate(bridge: any, reason: string) {
  if (bridge.closing) return;
  if (bridge.autoStopped) {
    bridge.clearExactExpiry();
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("Manually set offline; disconnecting relay (", reason, ")");
      bridge.suspendConnection();
    }
    return;
  }
  if (!String(process.env.PI_REMOTE_DEVICE_ID || "").trim() && bridge.autoProfile && bridge.autoProfile.envFile) {
    refreshDeviceIdFromEnvFile(process.env, bridge.autoProfile.envFile);
  }
  const open = bridge.gateOpen();
  if (bridge.shareBlocked) return;
  // Evaluate window reason separately: tests may stub gateOpen(); logs only explain the real close reason
  const verdict = readAttachWindow(attachStatePath(), process.env, Date.now());
  if (!open) {
    bridge.clearExactExpiry();
    const key = String((verdict && verdict.reason) || "closed");
    if (key !== bridge._gateHintKey) {
      bridge._gateHintKey = key;
      const hint = attachGateHint(verdict, process.env, attachStatePath());
      if (hint) log(hint);
    }
    if (!bridge.authFailed && bridge.autoProfile && bridge.autoProfile.autoAttach) {
      const intent = readWindowControl(attachStatePath(), process.env);
      if (intent?.mode === "open" && bridge.lastResumeId !== intent.id) {
        bridge.autoAttachLastAt = 0;
        bridge.lastResumeId = intent.id;
      }
      const now = Date.now();
      if (now - (bridge.autoAttachLastAt || 0) >= AUTO_ATTACH_COOLDOWN_MS) {
        bridge.autoAttachLastAt = now;
        let cwd: string | null = bridge.cwd || null;
        if (!cwd) {
          try { cwd = process.cwd(); } catch { cwd = null; }
        }
        maybeSpawnAutoAttach({ profile: bridge.autoProfile, env: process.env, cwd, now });
      }
    }
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("Connection window closed; disconnecting relay (", reason, ")");
      bridge.suspendConnection();
    }
    return;
  }
  bridge._gateHintKey = "";
  if (verdict.ok) bridge.armExactExpiry(verdict.state);
  else bridge.clearExactExpiry();
  if (bridge.connected || bridge.ws) return;
  if (bridge.authFailed) return; // Auth failed: do not reconnect even while window is open (previously retried every 5s)
  // An active reconnect timer means we are already backing off. Do not let 5s window polling reset it,
  // or a peer that disconnects before onopen would be hammered every 1s (defeating backoff).
  if (bridge.reconnectTimer) return;
  bridge.backoff = RECONNECT_MIN;
  log("Connection window open; connecting relay (", reason, ")");
  bridge.connect();
}

/** Re-evaluate at expiresAt without waiting for the 5s poll (fs.watch will not fire if file contents don't change). */
export function bridgeArmExactExpiry(bridge: any, state: any) {
  bridge.clearExactExpiry();
  const hasExp = state && state.expiresAt != null && state.expiresAt !== "";
  const exp = hasExp ? Number(state.expiresAt) : NaN;
  if (!Number.isFinite(exp) || exp <= 0) return;
  const wait = exp - Date.now();
  const delay = Math.min(Math.max(wait, 1), 0x7fffffff);
  bridge.exactExpiry = setTimeout(() => {
    bridge.exactExpiry = null;
    bridge.evaluateGate("expiresAt");
  }, delay);
  if (bridge.exactExpiry.unref) bridge.exactExpiry.unref();
}

export function bridgeClearExactExpiry(bridge: any) {
  if (!bridge.exactExpiry) return;
  clearTimeout(bridge.exactExpiry);
  bridge.exactExpiry = null;
}

/** Detach all callbacks from an old socket so in-flight frames can never reach handle() after close/supersede. */
export function bridgeDetachSocket(bridge: any, ws: any) {
  if (!ws) return;
  try {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
  } catch {}
}

export function bridgeSuspendConnection(bridge: any) {
  bridge.clearExactExpiry();
  bridge.clearAuthDeadline();
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  const ws = bridge.ws;
  // Suspending skips the socket's close callback. Reset the same state
  // here, otherwise the next auth skips room registration and replay.
  bridge.socketGone();
  // Detach callbacks before closing: close should not trigger reconnect, and in-flight messages/commands should not run
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
}

export function bridgeArmAttachWatch(bridge: any) {
  if (process.env.PI_REMOTE_ALWAYS_ONLINE === "1" && !process.env.PI_REMOTE_DEVICE_ID) return;
  if (bridge.attachWatcher || bridge.watchRetry || bridge.expiryTimer) return;
  const file = attachStatePath();
  const dir = path.dirname(file);
  const base = path.basename(file);
  const arm = () => {
    if (bridge.closing) return;
    bridge.watchRetry = null;
    try {
      if (!fs.existsSync(dir)) {
        bridge.watchRetry = setTimeout(arm, 1000);
        if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        return;
      }
      bridge.attachWatcher = fs.watch(dir, (_event: any, filename: any) => {
        // Atomic writes create remote-attach.json.<pid>.tmp before renaming; log files share this directory, so ignore unrelated appends.
        if (filename && !String(filename).startsWith(base)) return;
        bridge.evaluateGate("watch");
      });
      if (bridge.attachWatcher && typeof bridge.attachWatcher.unref === "function") bridge.attachWatcher.unref();
      if (bridge.attachWatcher && typeof bridge.attachWatcher.on === "function") {
        bridge.attachWatcher.on("error", () => {
          try { bridge.attachWatcher.close(); } catch {}
          bridge.attachWatcher = null;
          if (bridge.closing) return;
          bridge.watchRetry = setTimeout(arm, 1000);
          if (bridge.watchRetry.unref) bridge.watchRetry.unref();
        });
      }
    } catch {
      bridge.watchRetry = setTimeout(arm, 1000);
      if (bridge.watchRetry && bridge.watchRetry.unref) bridge.watchRetry.unref();
    }
  };
  arm();
  bridge.expiryTimer = setInterval(() => bridge.evaluateGate("expiry"), 5000);
  if (bridge.expiryTimer.unref) bridge.expiryTimer.unref();
}

export function bridgeReleaseAttachWatch(bridge: any) {
  if (bridge.watchRetry) { clearTimeout(bridge.watchRetry); bridge.watchRetry = null; }
  bridge.clearExactExpiry();
  if (bridge.expiryTimer) { clearInterval(bridge.expiryTimer); bridge.expiryTimer = null; }
  if (bridge.attachWatcher) {
    try { bridge.attachWatcher.close(); } catch {}
    bridge.attachWatcher = null;
  }
}

export function bridgeConnect(bridge: any) {
  // Once auth fails, stop reconnecting on every path (onclose, 5s window poll evaluateGate, scheduleReconnect):
  // tokens are only read when pi starts, so reconnecting without restarting pi would only fail again.
  if (bridge.closing || bridge.authFailed || !bridge.gateOpen()) return;
  try {
    // A closed attach window stops the identity watcher. Never sign a
    // new challenge using a credential replaced while Pi was offline.
    const prior = bridge.deviceKey;
    if (prior?.filePath) {
      const latest = loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: prior.filePath, PI_REMOTE_DEVICE_ID: prior.deviceId });
      const requested = process.env.PI_REMOTE_DEVICE_ID?.trim();
      if (latest.status !== "ok" || (requested && requested !== prior.deviceId) ||
          latest.key.signPubB64 !== prior.signPubB64 || latest.key.boxPubB64 !== prior.boxPubB64) {
        bridge.authFailed = true;
        log("Device identity changed or unavailable. Check the active Pi profile before reconnecting.");
        return;
      }
      bridge.deviceKey = latest.key;
    }
    const relayUrl = relayUrlOf(process.env);
    const state = readAttachWindow(attachStatePath(), process.env, Date.now()).state;
    let expected: Buffer | null = null;
    let destination = relayUrl;
    if (state?.verifyLocal) {
      const target = new URL(relayUrl);
      const nonce = crypto.randomBytes(20).toString("hex");
      target.searchParams.set("pi_check", nonce);
      destination = target.href;
      expected = crypto.createHmac("sha256", tokenOf(process.env))
        .update("pi-remote/ws/v1/local/" + nonce).digest();
    }
    const ws = new WebSocket(destination);
    bridge.ws = ws;

    const authenticate = () => {
      if (bridge.ws !== ws) return;
      if (!bridge.gateOpen()) {
        log("Window closed before connection finished; aborting");
        bridge.suspendConnection();
        return;
      }
      bridge.connected = true;
      // Backoff is reset only after auth_result.ok: if the peer accepts the handshake and immediately disconnects without auth,
      // resetting here would keep backoff stuck at 1s forever.
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      bridge.confirmedRoom = null;
      log("Connected to relay:", relayUrl);
      // Key mode: generate a fresh clientNonce per connection and send it in the auth frame (section 3.3), signing the challenge against it;
      // the resulting auth frame carries one credential.
      bridge.pendingClientNonce = null;
      let keyAuth: any = null;
      if (bridge.deviceKey) {
        bridge.pendingClientNonce = crypto.randomBytes(CLIENT_NONCE_BYTES).toString("base64");
        keyAuth = { deviceId: bridge.deviceKey.deviceId, keyFp: bridge.deviceKey.keyFp, clientNonce: bridge.pendingClientNonce };
      }
      const hello = authFrame(process.env, bridge.platform, keyAuth);
      bridge.authExpected = { auth: hello.keyFp ? "key" : hello.deviceToken ? "token" : "shared", deviceId: hello.deviceId };
      bridge.send(hello);
      bridge.armAuthDeadline(ws);
      // Nothing but the auth frame may leave on this socket before
      // auth_result ok (the catch-up lives in onAuthSuccess): with key
      // auth, the challenge round trip completes a full RTT later, so
      // anything sent here reaches the relay while this connection is
      // still unauthenticated.
      bridge.relayCaps = null;
      bridge.relayAuth = null;
    };

    ws.onopen = () => {
      if (bridge.ws !== ws) return;
      if (expected) bridge.armAuthDeadline(ws);
      else authenticate();
    };

    ws.onmessage = (ev: any) => {
      // Ownership guard: after suspendConnection / window close / supersede, ignore any in-flight frames from this socket.
      // Dropping bookkeeping isn't enough — handle() injects messages and runs commands, violating immediate disconnect on window close.
      if (bridge.ws !== ws) return;
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (expected) {
        if (msg?.type !== "local_ready" || typeof msg.proof !== "string" || !/^[a-f0-9]{64}$/.test(msg.proof) ||
            !crypto.timingSafeEqual(expected, Buffer.from(msg.proof, "hex"))) {
          log("Unrecognized local relay. Retrying without sending credentials.");
          try { ws.close(); } catch {}
          return;
        }
        expected = null;
        authenticate();
        return;
      }
      if (!bridge.authed && !["auth_result", "auth_challenge", "error"].includes(msg?.type)) return;
      if (bridge.authed && (msg?.type === "auth_result" || msg?.type === "auth_challenge")) return;
      // Top-level safety net (same invariant as forward()): an exception in one frame drops only that frame and logs it,
      // never bubbling into ws dispatch and taking down the host event loop. Log only frame type/command, never payload.
      try {
        const r: any = bridge.handle(msg);
        if (r && typeof r.catch === "function") {
          r.catch((e: any) => log("Async frame handling error:", msg.type, e?.message || String(e)));
        }
      } catch (e: any) {
        log("Frame handling error (frame dropped):", msg.type, typeof msg.command === "string" ? msg.command : "", e?.message || String(e));
      }
    };

    ws.onclose = () => {
      if (bridge.ws !== ws) return; // Superseded by a newer connection (reconnect race): old socket close must not mark new connection down
      bridge.socketGone();
      if (bridge.closing) return;
      if (bridge.authFailed) {
        log("Authentication failed; not reconnecting (fix PI_REMOTE_TOKEN in .env and restart pi)");
        return;
      }
      if (!bridge.gateOpen()) {
        log("Window is closed; not reconnecting");
        return;
      }
      log("Relay connection closed; scheduling reconnect");
      bridge.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  } catch (e: any) {
    log("Connection failed:", e?.message);
    bridge.scheduleReconnect();
  }
}

/** Auth deadline: armed right after sending the auth frame in onopen; closes this socket if auth_result does not arrive within AUTH_RESULT_TIMEOUT_MS,
 *  letting onclose -> scheduleReconnect take over. Scoped by socket identity so superseded or already-authed connections are untouched. */
export function bridgeArmAuthDeadline(bridge: any, ws: any) {
  bridge.clearAuthDeadline();
  bridge.authTimer = setTimeout(() => {
    bridge.authTimer = null;
    if (bridge.ws !== ws || bridge.authed || bridge.closing) return;
    log("No auth result within", Math.round(AUTH_RESULT_TIMEOUT_MS / 1000), "seconds after connecting (auth_timeout); closing to reconnect");
    try { ws.close(); } catch {}
  }, AUTH_RESULT_TIMEOUT_MS);
  if (bridge.authTimer.unref) bridge.authTimer.unref();
}

export function bridgeClearAuthDeadline(bridge: any) {
  if (bridge.authTimer) { clearTimeout(bridge.authTimer); bridge.authTimer = null; }
}

/** Current connection is gone (closed or dropped as half-open): clear per-connection state. */
export function bridgeSocketGone(bridge: any) {
  discardMigration(bridge);
  clearBranchProof(bridge);
  discardRoomReplies(bridge);
  finishHistory(bridge);
  resetLiveUsage(bridge);
  if (bridge.sessionChange) { clearTimeout(bridge.sessionChange.timer); bridge.sessionChange = null; }
  bridge.connected = false;
  bridge.authed = false;
  bridge.ws = null;
  bridge.clearAuthDeadline();
  bridge.confirmedRoom = null;
  bridge.probeSentAt = 0;
  // Reset key-mode per-connection state: clientNonce is single-use and ACK request flag is per connection
  bridge.pendingClientNonce = null;
  bridge.authExpected = null;
  bridge.relayAuth = null;
  bridge.ackRequestSent = false;
  bridgeStopKeyWatch(bridge);
  bridge.authReplayDone = false;
  // The relay drops this end's ackFp report together with the connection,
  // so forget what was reported: the next connection must report again.
  bridge.ackReportedFp = null;
  // Reopen each room wrap under a currently held account key after
  // reconnect. Keeping a raw room key here would bypass lost custody.
  bridge.roomKeyCache.clear();
  bridge.prefetchedFiles?.clear();
  // Phase 3: a crypto_required rejection is per-connection (the next
  // connection re-negotiates caps/meta), and a pending migration
  // verification trailer must be re-offered after reconnect.
  bridge.encWriteRejected = false;
  bridge.encRejectLogged = false;
  // Dialog takeover gate resets with the connection (relay re-sends on reconnect); release held dialogs back to local —
  // the answer channel is gone, so holding them would only stall the caller until timeout (fail-open invariant).
  bridge.dialogGateHasViewers = false;
  try { bridge.releaseAllHeldDialogs("local"); } catch {}
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  bridge.pendingDelta = null;
  bridge.pendingTools.clear();
  // Drop the image-address wait window for this connection; reconnect snapshot/alignment will reconcile without leaking old queues onto a new socket.
  bridge.dropPendingImageAddress();
}

export function bridgeArmLiveness(bridge: any) {
  if (bridge.livenessTimer) return;
  bridge.lastTick = Date.now();
  bridge.livenessTimer = setInterval(() => bridge.checkLiveness(), LIVENESS_TICK_MS);
  if (bridge.livenessTimer.unref) bridge.livenessTimer.unref();
}

/** Runs every LIVENESS_TICK_MS; returns the verdict for tests. */
export function bridgeCheckLiveness(bridge: any, now: number = Date.now()): string {
  const prev = bridge.lastTick || now;
  bridge.lastTick = now;
  if (bridge.closing || !bridge.ws || !bridge.connected) return "idle";
  if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
    bridge.reviveConnection(`timer fired ${Math.round((now - prev) / 1000)}s late; likely woke from sleep`);
    return "wake";
  }
  // A backward clock step must not leave a dead socket in "probing"
  // until the old wall clock catches up. Keep at most one fresh window.
  if (bridge.lastInbound > now) bridge.lastInbound = now;
  if (bridge.probeSentAt > now) bridge.probeSentAt = now;
  if (bridge.probeSentAt) {
    if (now - bridge.probeSentAt < PROBE_DEAD_MS) return "probing";
    bridge.reviveConnection(`no probe response after ${Math.round((now - bridge.probeSentAt) / 1000)}s`);
    return "dead";
  }
  // Probe only when idle and relay has confirmed ownership of this room: sync is ignored for unowned rooms, and tail appends during busy turns race live events.
  if (!bridge.authed || bridge.busy || !bridge.roomId || bridge.confirmedRoom !== bridge.roomId) return "ok";
  if (now - bridge.lastInbound < IDLE_PROBE_MS) return "ok";
  bridge.flushPending();
  if (!bridge.send({ type: "sync", room: bridge.roomId }, { essential: true })) return "ok";
  bridge.probeSentAt = now;
  return "probe";
}

/** Drop a suspected half-open connection and open a new one immediately. Detach callbacks first because a half-open close handshake may never return. */
export function bridgeReviveConnection(bridge: any, why: string) {
  const ws = bridge.ws;
  if (!ws) return;
  log("Relay connection appears dead (", why, "); dropping and reconnecting immediately");
  bridge.socketGone();
  bridge.detachSocket(ws);
  try { ws.close(); } catch {}
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.backoff = RECONNECT_MIN;
  bridge.connect();
}

export function bridgeScheduleReconnect(bridge: any) {
  if (bridge.reconnectTimer || bridge.closing || bridge.authFailed) return;
  if (!bridge.gateOpen()) return;
  const wait = bridge.backoff;
  bridge.backoff = Math.min(bridge.backoff * 2, RECONNECT_MAX);
  bridge.reconnectTimer = setTimeout(() => {
    bridge.reconnectTimer = null;
    bridge.connect();
  }, wait);
}

export function bridgeSend(bridge: any, obj: any, opts?: { essential?: boolean }): boolean {
  if (bridge.shareBlocked || !bridge.ws || !bridge.connected) return false;
  let payload: string;
  try {
    payload = JSON.stringify(obj);
  } catch (e: any) {
    // Circular references / overly deep structures: record it, otherwise the remote side only sees a command timeout
    log("Failed to serialize outgoing frame:", obj && obj.type, e?.message);
    if (obj && obj.type === "command_result") return bridge.send({ type: "command_result", room: obj.room, id: obj.id, ok: false, code: "internal", error: "Result cannot be serialized: " + (e?.message || e) }, opts);
    return false;
  }
  // Frames exceeding relay's local channel max cause relay to disconnect (1009) -> reconnect -> resend -> disconnect loop.
  // chars * 3 >= bytes: avoids measuring byteLength for most frames.
  if (payload.length * 3 > FRAME_MAX_BYTES && Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) {
    const smaller = oversizeFallback(obj, Buffer.byteLength(payload, "utf8"));
    log("Frame exceeded max frame size; degraded:", obj && obj.type, (obj && obj.event && obj.event.type) || "", Math.round(payload.length / 1048576) + "MB");
    if (!smaller) return false;
    try {
      payload = JSON.stringify(smaller);
      if (Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) return false;
    } catch {
      return false;
    }
  }
  if (queueHistoryFrame(bridge, obj?.type, obj?.event?.type, payload, !!opts?.essential)) return true;
  if (waitForRoomActivation(bridge, obj, payload)) return true;
  return bridge.sendRaw(payload, opts, obj && obj.type);
}

/** Essential frame pushed send buffer past hard cap: disconnect and reconnect (keep backoff; auth success resets it to 1s).
 *  Continuing to send would grow bufferedAmount without bound and exhaust TUI process memory. */
export function bridgeReconnectForBacklog(bridge: any, what: string, buffered: number, bytes: number) {
  if (!bridge._backlogHardLogged || Date.now() - bridge._backlogHardLogged > 5000) {
    bridge._backlogHardLogged = Date.now();
    log("Send backlog exceeded hard cap; disconnecting to reconnect:", what || "raw", "buffered=", Math.round(buffered / 1048576) + "MB", "frame=", Math.round(bytes / 1048576) + "MB");
  }
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
  if (!bridge.closing && !bridge.authFailed && bridge.gateOpen()) bridge.scheduleReconnect();
}

/** Send a pre-serialized JSON string (used for snapshots and large frames to avoid stringify -> parse -> stringify CPU overhead). */
export function bridgeSendRaw(bridge: any, payload: string, opts?: { essential?: boolean }, what?: string): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  const stage = bridge.keyState?.stage;
  if (stage && stage !== "ready") {
    const custody = what === "ack_report" || what === "content_key_request" || what === "content_key_grant";
    const registration = (stage === "probe" || stage === "declare") && what === "room_register";
    const migration = stage === "migrate" && (what === "sync" || what === "migration_cancel" ||
      (what === "snapshot" && bridge.migrationPending));
    if (!custody && !registration && !migration) return false;
  }
  const essential = !!(opts && opts.essential);
  const buffered = Number(bridge.ws.bufferedAmount) || 0;
  // Backpressure: unchecked bufferedAmount on slow networks would grow TUI memory indefinitely
  if (!essential && buffered > (bridge.constructor as any).SEND_BACKLOG_BYTES) {
    if (!bridge._backlogLogged || Date.now() - bridge._backlogLogged > 5000) {
      bridge._backlogLogged = Date.now();
      log("Send backpressure: dropping droppable frame", what || "", "buffered=", buffered);
    }
    return false;
  }
  if (essential && buffered > 0) {
    const bytes = Buffer.byteLength(payload, "utf8");
    if (buffered > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES || buffered + bytes > (bridge.constructor as any).SEND_BACKLOG_MAX_BYTES) {
      bridge.reconnectForBacklog(what, buffered, bytes);
      return false;
    }
  }
  try {
    bridge.ws.send(payload);
    // Even a new registration of this same session must obtain fresh
    // read cursors. A lightweight synchronization probe is not a claim.
    if (what === "room_register") clearBranchProof(bridge);
    return true;
  } catch (e: any) {
    log("Send failed:", what || "raw", e?.message);
    return false;
  }
}

export function bridgeArmCoalesce(bridge: any, ms: number) {
  if (bridge.coalesceTimer) return;
  bridge.coalesceTimer = setTimeout(() => {
    bridge.coalesceTimer = null;
    bridge.flushPending();
  }, ms);
}

/** Flush queued coalesced frames in arrival order. Call before sending any non-coalesced event so remote order matches local order. */
export function bridgeFlushPending(bridge: any) {
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.pendingDelta) {
    const d = bridge.pendingDelta;
    bridge.pendingDelta = null;
    bridge.sendEvent(d, false);
  }
  if (bridge.pendingTools.size) {
    const list = [...bridge.pendingTools.values()];
    bridge.pendingTools.clear();
    for (const ev of list) bridge.sendEvent(ev, false);
  }
}

export function bridgeSendEvent(bridge: any, ev: any, essential: boolean) {
  if (!bridge.roomId) return;
  // A snapshot can recover messages but cannot reconstruct the client id of
  // a delivery that finished while the transport was down. Keep only its verdict.
  const receipt = rememberMessageReceipt(bridge, ev);
  if (receipt === false) return;
  if (ev?.type === "remote_message_unknown") {
    if (!receipt) return;
    ev = { type: "remote_message_unknown", cid: receipt, at: Date.now() };
  }
  // No traffic before auth_result, including recovery metadata.
  if (!bridge.authed) return;
  // A rejected migration leaves a plaintext generation. Do not mix live
  // envelopes into it before the replacement is committed. The local mirror
  // supplies any intervening messages on the next alignment.
  if (bridge.migrationPending?.roomId === bridge.roomId && BODY_EVENT_TYPES.has(ev?.type)) {
    bridge.migrationPending.needsSync = true;
    return;
  }
  // No event, including widgets or a notification, may fall back to
  // cleartext while a known private room is waiting for its key.
  const enc = bridge.encEntry(bridge.roomId);
  if (bridge.keyStaleRooms.has(bridge.roomId) ||
      (!enc && (bridge.deviceKey || bridge.relayAuth === "key" || bridge.relayEncRooms.has(bridge.roomId)))) return;
  ev = bridge.sealInteractionEvent(ev);
  if (!ev) return;
  // Phase 3 (tier b): for an enc room, body-carrying events are sealed
  // here -- the single choke point every live event passes through
  // (direct sends, coalesced deltas and queued tool updates alike). If
  // the relay has rejected enc writes on this connection
  // (crypto_required), body events stop loudly instead of ever falling
  // back to plaintext; non-body frames (dialog, status) keep flowing.
  if (ev && typeof ev.type === "string" && enc) {
    if (bridge.encWriteRejected && BODY_EVENT_TYPES.has(ev.type)) {
      if (!bridge.encRejectLogged) {
        bridge.encRejectLogged = true;
        log("Error: relay rejected encrypted write for this room with crypto_required; stopping body sends (will not fall back to plaintext). Fix the relay-side issue first.");
      }
      return;
    }
    ev = bridge.encryptEventForRoom(ev);
    if (!ev) return;
  } else if (ev?.message && (ev.type === "message_start" || ev.type === "message_end" || ev.type === "message_update")) {
    const message = historyMessage(ev.message);
    if (message !== ev.message) ev = { ...ev, message };
  }
  bridge.send({ type: "event", room: bridge.roomId, event: ev }, { essential });
}

/** Record streaming draft truncation: cumulative count is for diagnostics only; log at most once every 5s. */
export function bridgeNoteStreamTruncated(bridge: any, type: string, dropped: number) {
  if (dropped <= 0) return;
  bridge.streamTruncatedChars += dropped;
  const now = Date.now();
  if (!bridge._streamTruncatedLoggedAt || now - bridge._streamTruncatedLoggedAt > 5000) {
    bridge._streamTruncatedLoggedAt = now;
    log("Streaming draft exceeded limit and was truncated:", type, "dropped", dropped, "chars, total", bridge.streamTruncatedChars);
  }
}

/** Cap text/thinking deltas on ingress so a single oversized delta never enters pendingDelta. */
export function bridgeCapDeltaEvent(bridge: any, ev: any) {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || (a.type !== "text_delta" && a.type !== "thinking_delta") || typeof a.delta !== "string") return ev;
  if (a.delta.length <= STREAM_DELTA_MAX_CHARS) return ev;
  bridge.noteStreamTruncated(a.type, a.delta.length - STREAM_DELTA_MAX_CHARS);
  return { ...ev, assistantMessageEvent: { ...a, delta: a.delta.slice(0, STREAM_DELTA_MAX_CHARS) } };
}

/** Append only up to remaining budget while coalescing; excess is counted and dropped (message_end carries authoritative full text). */
export function bridgeAppendDelta(bridge: any, pending: any, a: any) {
  const cur = pending.assistantMessageEvent.delta;
  if (cur.length >= STREAM_DELTA_MAX_CHARS) {
    bridge.noteStreamTruncated(a.type, a.delta.length);
    return;
  }
  const room = STREAM_DELTA_MAX_CHARS - cur.length;
  if (a.delta.length <= room) {
    pending.assistantMessageEvent.delta = cur + a.delta;
    return;
  }
  pending.assistantMessageEvent.delta = cur + a.delta.slice(0, room);
  bridge.noteStreamTruncated(a.type, a.delta.length - room);
}

/** Entry point for projected events: queue while a message_end is waiting for its image address to preserve order. */
export function bridgeEmitEvent(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  if (bridge.pendingImageAddress && bridge.pendingImageAddress.roomId !== String(bridge.roomId)) {
    bridge.dropPendingImageAddress();
  }
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.queue.push(ev);
    return;
  }
  bridge.emitEventNow(ev);
}

/** Actually enter the coalesce/send pipeline; a paused message_end also emits through here once addressed. */
export function bridgeEmitEventNow(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  ev = bridge.capDeltaEvent(ev);
  if (mergeableDelta(ev)) {
    const p = bridge.pendingDelta;
    const a = ev.assistantMessageEvent;
    if (p && p.assistantMessageEvent.type === a.type && p.assistantMessageEvent.contentIndex === a.contentIndex) {
      bridge.appendDelta(p, a);
      if (ev.usage !== undefined) p.usage = ev.usage;
      return;
    }
    if (bridge.pendingTools.size || p) bridge.flushPending();
    bridge.pendingDelta = { ...ev, assistantMessageEvent: { ...a } };
    bridge.armCoalesce(DELTA_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_update" && ev.toolCallId) {
    if (bridge.pendingDelta) bridge.flushPending();
    // partialResult is cumulative: only the latest frame per tool call is needed
    bridge.pendingTools.delete(String(ev.toolCallId));
    bridge.pendingTools.set(String(ev.toolCallId), ev);
    bridge.armCoalesce(TOOL_UPDATE_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_end" && ev.toolCallId) bridge.pendingTools.delete(String(ev.toolCallId));
  bridge.flushPending();
  bridge.sendEvent(ev, !DROPPABLE_FORWARD.has(ev.type));
}

/** Find the persisted session entry for this message in the current branch. Matches by object identity only
 *  (pi's SessionManager.appendMessage(event.message) stores the exact same object), never by content similarity. */
export function bridgePersistedMessageEntry(bridge: any, message: any): { entryId: string; raw: any[] } | null {
  if (!message) return null;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return null; }
  if (!sm) return null;
  const match = (e: any) => {
    if (!e || typeof e !== "object" || typeof e.id !== "string" || !e.id) return null;
    const same = e.type === "message"
      ? e.message === message
      : e.type === "custom_message" && message.role === "custom" && e.content === message.content;
    if (!same) return null;
    const raw = entryAddressableBlocks(e);
    return raw && rawHasAddressableImage({ content: raw }) ? { entryId: e.id, raw } : null;
  };
  // Pi writes the message at the leaf. Never rebuild a long branch
  // on each microtask while waiting for that write to become visible.
  const fastLeaf = typeof sm.getLeafEntry === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function");
  if (fastLeaf) {
    try {
      const leaf = typeof sm.getLeafEntry === "function" ? sm.getLeafEntry() : sm.getEntry(sm.getLeafId());
      const hit = match(leaf);
      if (hit) return hit;
    } catch {}
    // An immediate follow-up event may already have changed the leaf.
    // Do one final branch lookup by identity before giving up.
    if ((bridge.pendingImageAddress?.attempts || 0) < 40) return null;
  }
  try {
    const entries = typeof sm.getBranch === "function" ? sm.getBranch() : sm.getEntries?.();
    if (Array.isArray(entries)) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const hit = match(entries[i]);
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

/** Address all images before final projection. Even a small image can be
 * omitted under the aggregate budget. Its original position is also part
 * of the authenticated message used for subsequent history alignment. */
export function bridgeBeginImageAddressWait(bridge: any, event: any, frame: any): boolean {
  if (!event || event.type !== "message_end" || !frame || frame.type !== "message_end") return false;
  if (!rawHasAddressableImage(event.message)) return false;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return false; }
  const canLookup = sm && (typeof sm.getLeafEntry === "function" || typeof sm.getBranch === "function" || typeof sm.getEntries === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function"));
  if (!canLookup) return false;
  // If a previous entry is still waiting (extreme synchronous burst), flush it unaddressed to avoid overwriting or reordering.
  if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
  if (bridge.pendingDelta || bridge.pendingTools.size) bridge.flushPending();
  // Some runtimes append to the branch before emitting the extension event: attach synchronously to avoid waiting.
  const syncHit = bridge.persistedMessageEntry(event.message);
  if (syncHit) {
    bridge.emitEvent(addressProjectedFrame(frame, syncHit.raw, syncHit.entryId));
    return true;
  }
  bridge.pendingImageAddress = {
    roomId: String(bridge.roomId || ""),
    frame,
    message: event.message,
    queue: [],
    attempts: 0,
    afterUsage: false,
  };
  bridge.scheduleImageAddressResolve();
  return true;
}

export function bridgeScheduleImageAddressResolve(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  // A later message may have superseded this lookup before the callback
  // runs. Its retries and its session belong exclusively to that message.
  const run = () => {
    if (bridge.pendingImageAddress === p) bridge.resolveImageAddress();
  };
  if (p.attempts < 12) queueMicrotask(run);
  else if (p.attempts < 40) {
    if (typeof setImmediate === "function") setImmediate(run);
    else setTimeout(run, 0);
  } else {
    bridge.finishImageAddress(null);
  }
}

export function bridgeResolveImageAddress(bridge: any) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  if (bridge.closing || !bridge.roomId || String(bridge.roomId) !== p.roomId) {
    bridge.finishImageAddress(null);
    return;
  }
  p.attempts += 1;
  const hit = bridge.persistedMessageEntry(p.message);
  if (hit) {
    bridge.finishImageAddress(hit);
    return;
  }
  bridge.scheduleImageAddressResolve();
}

/** entry_appended carries the real entry id: if it matches the pending message, attach its address and release immediately. */
export function bridgeTryResolveImageAddress(bridge: any, entry: any): boolean {
  const p = bridge.pendingImageAddress;
  if (!p || !entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) return false;
  const same = entry.type === "message"
    ? entry.message === p.message
    : entry.type === "custom_message" && p.message.role === "custom" && entry.content === p.message.content;
  if (!same) return false;
  const raw = entryAddressableBlocks(entry);
  if (!raw || !rawHasAddressableImage({ content: raw })) return false;
  bridge.finishImageAddress({ entryId: entry.id, raw });
  return true;
}

/** Release the paused message_end: attach entryId/blockIndex (original array index) if found, then emit queued events in original order.
 *  If no address was resolved, emit the frame unchanged without fabricating location fields. */
export function bridgeFinishImageAddress(bridge: any, hit: { entryId: string; raw: any[] } | null) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  bridge.pendingImageAddress = null;
  // Never address an old message (or its queued followers) to a new room.
  if (!bridge.roomId || String(bridge.roomId) !== p.roomId) return;
  const frame = hit ? addressProjectedFrame(p.frame, hit.raw, hit.entryId) : p.frame;
  bridge.emitEventNow(frame);
  if (p.afterUsage) bridge.pushUsage();
  for (const ev of p.queue) bridge.emitEventNow(ev);
  p.queue.length = 0;
}

export function bridgeDropPendingImageAddress(bridge: any) {
  bridge.pendingImageAddress = null;
}

/** Most recent task list in the current branch (todo tool result / plan-mode entry), or null if none. */
export function bridgeBranchTaskList(bridge: any): any | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") return null;
    return taskListFromBranch(sm.getBranch() || []);
  } catch {
    // sessionManager getter throws when runtime is stale (same as bindSession)
    return null;
  }
}

/** Re-emit task list after sync/snapshot: emit only when the branch has state (never fabricate an empty list).
 *  Carries no seq/rev; relay caches it per room and replays it to late-joining viewers. */
export function bridgePushTaskList(bridge: any, branch?: any[]) {
  const state = branch ? taskListFromBranch(branch) : bridge.branchTaskList();
  if (!state) return;
  if ((bridge.turnStopped || !bridge.busy) && state.tasks.some((item: TaskItem) => item.status === "in_progress")) {
    // Replaying a saved plan into a stopped or idle session must not
    // restart a running indicator. Do not mutate the Pi session entries.
    state.tasks = state.tasks.map((item: TaskItem) => item.status === "in_progress" ? { ...item, status: "pending" } : item);
  }
  bridge.emitEvent(state);
}

/** After a todo tool finishes: emit immediately from result.details (toolResult may not be on the branch yet).
 *  Ignore nested calls (parentToolCallId) and non-todo tools. */
export function bridgePushTaskListFromTool(bridge: any, event: any) {
  if (!event || event.parentToolCallId) return;
  if (!isTodoToolName(event.toolName)) return;
  const result = event.result;
  const tasks = taskListFromDetails(result && typeof result === "object" ? result.details : undefined);
  if (!tasks) return;
  bridge.emitTaskList(tasks, "todo", Date.now());
}

/** Immediate push for plan-mode appendEntry (state updates inside a session don't always accompany a tool execution). */
export function bridgePushTaskListFromEntry(bridge: any, entry: any) {
  const key = typeof entry?.id === "string" && entry.id ? `${bridge.roomId}:${entry.id}` : null;
  if (key && bridge.lastPlanEntry === key) return;
  const plan = taskListFromPlanEntry(entry);
  if (!plan) return;
  bridge.lastPlanEntry = key;
  bridge.emitTaskList(plan.tasks, "plan", plan.at || Date.now());
}

export function bridgeEmitTaskList(bridge: any, tasks: TaskItem[], source: TaskSource, at?: number) {
  if (!bridge.roomId) return;
  const state: any = { type: "task_list_state", tasks, source };
  if (typeof at === "number" && Number.isFinite(at)) state.at = at;
  bridge.emitEvent(state);
}
