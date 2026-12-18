import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { AUTH_RESULT_TIMEOUT_MS, BODY_EVENT_TYPES, BRIDGE_KEY, DELTA_COALESCE_MS, DROPPABLE_FORWARD, FRAME_MAX_BYTES, IDLE_PROBE_MS, LIVENESS_TICK_MS, PROBE_DEAD_MS, RECONNECT_MAX, RECONNECT_MIN, STREAM_DELTA_MAX_CHARS, TOOL_UPDATE_COALESCE_MS, WAKE_GAP_MS, authFrame, hasDeviceTokenOf, relayUrlOf, tokenOf } from "./constants";
import { attachGateHint, attachStatePath, attachWindowOpen, insecureRelayWarning, log, readAttachWindow } from "./diag";
import { AUTO_ATTACH_COOLDOWN_MS, maybeSpawnAutoAttach, refreshDeviceIdFromEnvFile } from "./auto-online";
import { tapSink } from "./dialog-approval";
import { addressProjectedFrame, entryAddressableBlocks, isTodoToolName, mergeableDelta, oversizeFallback, projectedHasOmittedImage, rawHasAddressableImage, taskListFromBranch, taskListFromDetails, taskListFromPlanEntry } from "./event-projection";
import type { TaskItem, TaskSource } from "./event-projection";
import { CLIENT_NONCE_BYTES, loadDeviceKey } from "./crypto";

export function registerBridgePidFile(bridge: any, env: any = process.env, opts: { pid?: number; ppid?: number; cwd?: string; pollMs?: number; exit?: (code: number) => void; exitDelayMs?: number } = {}): boolean {
  const raw = env && typeof env.PI_REMOTE_PID_FILE === "string" ? env.PI_REMOTE_PID_FILE.trim() : "";
  if (!raw) return false;
  const selfPid = Number.isSafeInteger(opts.pid) && (opts.pid as number) > 0 ? (opts.pid as number) : process.pid;
  const selfPpid = Number.isSafeInteger(opts.ppid) && (opts.ppid as number) > 0 ? (opts.ppid as number) : process.ppid;
  const selfCwd = typeof opts.cwd === "string" && opts.cwd ? opts.cwd : process.cwd();
  try {
    fs.mkdirSync(path.dirname(raw), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      raw,
      JSON.stringify({ pid: selfPid, ppid: selfPpid, startedAt: Date.now(), cwd: selfCwd }) + "\n",
      { encoding: "utf8", mode: 0o600 },
    );
  } catch (e: any) {
    log("写入 PI_REMOTE_PID_FILE 失败（已忽略）:", e?.message);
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
  try {
    const raw = JSON.parse(fs.readFileSync(stopFile, "utf8"));
    const reqPid = Number(raw && raw.pid);
    if (Number.isSafeInteger(reqPid) && reqPid > 0 && reqPid !== selfPid) return false;
  } catch {}
  bridge.pidStopping = true;
  try { fs.unlinkSync(stopFile); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  log("收到本机 attach 停机/重启信号，正在安全退出");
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
  bridge.pidFilePath = null;
  if (!pidFile) return;
  try {
    const raw = JSON.parse(fs.readFileSync(pidFile, "utf8"));
    if (Number(raw && raw.pid) === selfPid) fs.unlinkSync(pidFile);
  } catch {}
}

/** 连接只在 session_start 里建立（pi 文档：不要在扩展工厂里开 socket——
 *  `pi --list-models` 之类不进会话的调用也会执行工厂，会凭空注册一个幽灵房间） */
export function bridgeStart(bridge: any) {
  if (bridge.started) return;
  bridge.started = true;
  bridge.closing = false;
  registerBridgePidFile(bridge);
  // 被更新的 Bridge 取代时，旧 socket 已无人使用（它的 ws._room 仍指向旧房间）：关掉它。
  const g: any = globalThis as any;
  const old = g[BRIDGE_KEY];
  if (old && old !== bridge) {
    old.closing = true;
    try { old.abandonDeliveries("扩展已重载，消息未确认送达"); } catch {}
    old.clearTimers();
    try { old.suspendConnection(); } catch {}
    log("关闭已被取代的旧连接");
  }
  g[BRIDGE_KEY] = bridge;
  tapSink.bridge = bridge;
  // 加密阶段 1：启动先加载设备钥。钥模式下设备可以没有任何令牌（配对不再签发），
  // 故连接门槛把「持有有效设备钥」也算一份凭据；缺失/损坏时 loadDeviceKey 给出
  // warning 并回退令牌——在这里打进日志明示，绝不静默。
  const keyLoad = loadDeviceKey(process.env);
  bridge.deviceKey = keyLoad.key || null;
  if (keyLoad.warning) log(keyLoad.warning);
  if (bridge.deviceKey) {
    log("设备钥已加载，钥模式待命（deviceId " + bridge.deviceKey.deviceId + "，keyFp " + bridge.deviceKey.keyFp + "）");
    // D-5: a malformed content key in the file is announced once,
    // loudly, at load time -- not discovered per sealed message.
    bridge.noteSealKeyFileFault();
  }
  const relayUrl = relayUrlOf(process.env);
  if (!relayUrl || (!tokenOf(process.env) && !hasDeviceTokenOf(process.env) && !bridge.deviceKey)) {
    log("PI_REMOTE_RELAY 为空，或 PI_REMOTE_TOKEN 与设备令牌都没配，扩展不连接");
    return;
  }
  const insecure = insecureRelayWarning(relayUrl);
  if (insecure) log(insecure);
  bridge.armAttachWatch();
  bridge.armLiveness();
  bridge.evaluateGate("start");
}

/** 会话关闭：声明房间离线并断线，清掉所有定时器（否则旧 runtime 的定时器还会往新 socket 上发东西） */
export function bridgeStop(bridge: any) {
  try { bridge.uninstallDialogTap(); } catch {}
  try {
    if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
    bridge.flushPending();
    bridge.abandonDeliveries("本机会话已关闭，消息未注入");
    bridge.resetRemoteQueueForSession("本机会话已关闭，待发消息未注入", "session_switched");
    bridge.closeActiveShell("shutdown");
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
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  bridge.clearAuthDeadline();
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  if (bridge.probeTimer) { clearTimeout(bridge.probeTimer); bridge.probeTimer = null; }
  if (bridge.coalesceTimer) { clearTimeout(bridge.coalesceTimer); bridge.coalesceTimer = null; }
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  if (bridge.livenessTimer) { clearInterval(bridge.livenessTimer); bridge.livenessTimer = null; }
  if (bridge.pidStopTimer) { clearInterval(bridge.pidStopTimer); bridge.pidStopTimer = null; }
  bridge.pendingManifest = null;
  bridge.releaseAttachWatch();
  for (const p of bridge.pendingDeliveries) clearTimeout(p.timer);
  bridge.pendingDeliveries = [];
}

export function bridgeGateOpen(bridge: any) {
  return attachWindowOpen(attachStatePath(), process.env, Date.now());
}

/** 窗口开着且还没连上 → 立刻连（退避清零）。窗口关着或已过期 → 断开并停止重连。 */
export function bridgeEvaluateGate(bridge: any, reason: string) {
  if (bridge.closing) return;
  if (bridge.autoStopped) {
    bridge.clearExactExpiry();
    if (bridge.connected || bridge.ws || bridge.reconnectTimer) {
      log("已手动离线，断开 relay（", reason, "）");
      bridge.suspendConnection();
    }
    return;
  }
  if (!String(process.env.PI_REMOTE_DEVICE_ID || "").trim() && bridge.autoProfile && bridge.autoProfile.envFile) {
    refreshDeviceIdFromEnvFile(process.env, bridge.autoProfile.envFile);
  }
  const open = bridge.gateOpen();
  // 窗口原因单独算一次：gateOpen() 在测试里可被替换，日志只用于解释真实关闭原因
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
      log("连接窗口关闭，断开 relay（", reason, "）");
      bridge.suspendConnection();
    }
    return;
  }
  bridge._gateHintKey = "";
  if (verdict.ok) bridge.armExactExpiry(verdict.state);
  else bridge.clearExactExpiry();
  if (bridge.connected || bridge.ws) return;
  if (bridge.authFailed) return; // 鉴权失败：窗口开着也不重连（原来这里每 5 秒连一次）
  // 已有重连计时器 = 正在按退避等待。5 秒窗口轮询不能把它清掉重来，
  // 否则 onopen 前就被断开的对端会永远以 1s 间隔狂连（退避形同虚设）。
  if (bridge.reconnectTimer) return;
  bridge.backoff = RECONNECT_MIN;
  log("连接窗口已开，连接 relay（", reason, "）");
  bridge.connect();
}

/** 到 expiresAt 就重评，不等 5 秒轮询。文件内容不变时 fs.watch 不会响。 */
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

/** 摘掉一条旧 socket 的全部回调。关窗/被顶替后，即使底层仍投递在途帧，也进不了 handle()。 */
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
  if (bridge.manifestTimer) { clearTimeout(bridge.manifestTimer); bridge.manifestTimer = null; }
  bridge.pendingManifest = null;
  if (bridge.reconnectTimer) { clearTimeout(bridge.reconnectTimer); bridge.reconnectTimer = null; }
  const ws = bridge.ws;
  bridge.ws = null;
  bridge.connected = false;
  bridge.authed = false;
  // 先摘回调再关：close 事件不该再触发重连，在途 message/command 也不该再执行
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
}

export function bridgeArmAttachWatch(bridge: any) {
  if (String(process.env.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return;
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
        // 原子写会先出现 remote-attach.json.<pid>.tmp，再改名为正式文件。日志文件在同一目录，不能跟着每次 append 重评。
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
  // 鉴权失败后任何路径都不再连（onclose、5 秒窗口轮询 evaluateGate、scheduleReconnect）：
  // token 只在 pi 启动时读取，不重启 pi 重连也只会再失败一次
  if (bridge.closing || bridge.authFailed || !bridge.gateOpen()) return;
  try {
    const relayUrl = relayUrlOf(process.env);
    const ws = new WebSocket(relayUrl);
    bridge.ws = ws;

    ws.onopen = () => {
      if (bridge.ws !== ws) return;
      if (!bridge.gateOpen()) {
        log("连接完成时窗口已关，放弃");
        bridge.suspendConnection();
        return;
      }
      bridge.connected = true;
      // 退避只在 auth_result.ok 之后清零：对端“握手成功但立刻断开、不回 auth”时，
      // 在这里清零会让退避永远停在 1s，变成无限快连。
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      bridge.confirmedRoom = null;
      log("已连接 relay:", relayUrl);
      // 钥模式：每条连接生成新 clientNonce 并随 auth 帧带出（§3.3），挑战回来时按它签名；
      // 无钥时 keyAuth 为 null，auth 帧与旧版逐字节一致。
      bridge.pendingClientNonce = null;
      let keyAuth: any = null;
      if (bridge.deviceKey) {
        bridge.pendingClientNonce = crypto.randomBytes(CLIENT_NONCE_BYTES).toString("base64");
        keyAuth = { deviceId: bridge.deviceKey.deviceId, keyFp: bridge.deviceKey.keyFp, clientNonce: bridge.pendingClientNonce };
      }
      bridge.send(authFrame(process.env, bridge.platform, keyAuth));
      bridge.armAuthDeadline(ws);
      // Nothing but the auth frame may leave on this socket before
      // auth_result ok (the catch-up lives in onAuthSuccess): with key
      // auth, the challenge round trip completes a full RTT later, so
      // anything sent here reaches the relay while this connection is
      // still unauthenticated.
      bridge.relayV3 = false;
      bridge.relayCaps = null;
      bridge.relayAuth = null;
    };

    ws.onmessage = (ev: any) => {
      // 归属守卫：suspendConnection / 关窗 / 被新连接取代后，这条 socket 上已在途的帧一律不执行。
      // 只挡记账不够——handle() 会真的注入消息、执行命令，与“窗口关闭立即断开”的承诺对不上。
      if (bridge.ws !== ws) return;
      bridge.lastInbound = Date.now();
      bridge.probeSentAt = 0;
      let msg: any;
      try {
        msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      // 顶层兜底（与 forward()「绝不能抛」同一条红线）：单帧处理出异常只丢这一帧并记日志，
      // 不能冒泡进 ws 事件分发、把宿主进程的事件循环带下水。只记帧类型/命令名，不记帧内容。
      try {
        const r: any = bridge.handle(msg);
        if (r && typeof r.catch === "function") {
          r.catch((e: any) => log("处理帧异步异常:", msg.type, e?.message || String(e)));
        }
      } catch (e: any) {
        log("处理帧异常（已丢弃该帧）:", msg.type, typeof msg.command === "string" ? msg.command : "", e?.message || String(e));
      }
    };

    ws.onclose = () => {
      if (bridge.ws !== ws) return; // 已被更新的连接取代（重连竞态）：旧 socket 的 close 不能把新连接标成断开
      bridge.socketGone();
      if (bridge.closing) return;
      if (bridge.authFailed) {
        log("鉴权失败，不重连（修正 .env 的 PI_REMOTE_TOKEN 后重启 pi）");
        return;
      }
      if (!bridge.gateOpen()) {
        log("窗口未开，不重连");
        return;
      }
      log("relay 连接断开，安排重连");
      bridge.scheduleReconnect();
    };

    ws.onerror = () => {
      try {
        ws.close();
      } catch {}
    };
  } catch (e: any) {
    log("连接失败:", e?.message);
    bridge.scheduleReconnect();
  }
}

/** 鉴权截止：onopen 发完鉴权帧后挂上；AUTH_RESULT_TIMEOUT_MS 内没等到 auth_result 就关掉
 *  这条 socket，让既有 onclose → scheduleReconnect 接管。归属按 socket 认：回调触发时连接
 *  已被新连接取代、或已经鉴权成功，都不动手。 */
export function bridgeArmAuthDeadline(bridge: any, ws: any) {
  bridge.clearAuthDeadline();
  bridge.authTimer = setTimeout(() => {
    bridge.authTimer = null;
    if (bridge.ws !== ws || bridge.authed || bridge.closing) return;
    log("连接后", Math.round(AUTH_RESULT_TIMEOUT_MS / 1000), "秒未收到鉴权结果（auth_timeout），关闭连接重连");
    try { ws.close(); } catch {}
  }, AUTH_RESULT_TIMEOUT_MS);
  if (bridge.authTimer.unref) bridge.authTimer.unref();
}

export function bridgeClearAuthDeadline(bridge: any) {
  if (bridge.authTimer) { clearTimeout(bridge.authTimer); bridge.authTimer = null; }
}

/** 当前连接没了（收到 close，或被判定为半开连接主动丢弃）：清掉只属于这条连接的状态 */
export function bridgeSocketGone(bridge: any) {
  bridge.connected = false;
  bridge.authed = false;
  bridge.ws = null;
  bridge.clearAuthDeadline();
  bridge.confirmedRoom = null;
  bridge.probeSentAt = 0;
  // 钥模式的连接级状态一并作废：clientNonce 单次有效、ACK 请求标记按连接重计
  bridge.pendingClientNonce = null;
  bridge.ackRequestSent = false;
  // Gate A: a key_stale room may ask for the current content key once
  // per connection; a fresh connection re-arms that request.
  bridge.staleKeyRequestsSent.clear();
  bridge.authReplayDone = false;
  // Grant-answer dedupe is scoped to the connection session too.
  bridge.ackGrantsAnswered.clear();
  // The relay drops this end's ackFp report together with the connection,
  // so forget what was reported: the next connection must report again.
  bridge.ackReportedFp = null;
  // Phase 3: a crypto_required rejection is per-connection (the next
  // connection re-negotiates caps/meta), and a pending migration
  // verification trailer must be re-offered after reconnect.
  bridge.encWriteRejected = false;
  bridge.encRejectLogged = false;
  bridge.migrationTrailerSent = false;
  // 接管门控随连接作废（重连后 relay 补发当前值）；持留 dialog 交回本机弹窗——
  // 答案通道已断，继续持留只会让调用方干等到超时（fail-open 红线）
  bridge.dialogGateHasViewers = false;
  try { bridge.releaseAllHeldDialogs("local"); } catch {}
  if (bridge.syncTimer) { clearTimeout(bridge.syncTimer); bridge.syncTimer = null; }
  bridge.pendingDelta = null;
  bridge.pendingTools.clear();
  // 这条连接上的等待窗作废；重连后由快照/对齐补齐，不能把旧队列发到新 socket。
  bridge.dropPendingImageAddress();
}

export function bridgeArmLiveness(bridge: any) {
  if (bridge.livenessTimer) return;
  bridge.lastTick = Date.now();
  bridge.livenessTimer = setInterval(() => bridge.checkLiveness(), LIVENESS_TICK_MS);
  if (bridge.livenessTimer.unref) bridge.livenessTimer.unref();
}

/** 每 LIVENESS_TICK_MS 跑一次；返回判定结果给测试看 */
export function bridgeCheckLiveness(bridge: any, now: number = Date.now()): string {
  const prev = bridge.lastTick || now;
  bridge.lastTick = now;
  if (bridge.closing || !bridge.ws || !bridge.connected) return "idle";
  if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
    bridge.reviveConnection(`定时器晚了 ${Math.round((now - prev) / 1000)}s，像是刚从睡眠中醒来`);
    return "wake";
  }
  if (bridge.probeSentAt) {
    if (now - bridge.probeSentAt < PROBE_DEAD_MS) return "probing";
    bridge.reviveConnection(`探活 ${Math.round((now - bridge.probeSentAt) / 1000)}s 没有回应`);
    return "dead";
  }
  // 只在空闲、且 relay 已确认本连接拥有这个房间时探：sync 对不属于本连接的房间不回包；忙时补尾部会和在途事件抢先后
  if (!bridge.authed || !bridge.relayV3 || bridge.busy || !bridge.roomId || bridge.confirmedRoom !== bridge.roomId) return "ok";
  if (now - bridge.lastInbound < IDLE_PROBE_MS) return "ok";
  bridge.flushPending();
  if (!bridge.send({ type: "sync", room: bridge.roomId }, { essential: true })) return "ok";
  bridge.probeSentAt = now;
  return "probe";
}

/** 丢掉疑似半开的连接，立刻另起一条。旧 socket 摘掉回调再关：半开时 close 握手可能永远等不到回音 */
export function bridgeReviveConnection(bridge: any, why: string) {
  const ws = bridge.ws;
  if (!ws) return;
  log("relay 连接疑似已断（", why, "），丢弃旧连接立刻重连");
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
  if (!bridge.ws || !bridge.connected) return false;
  let payload: string;
  try {
    payload = JSON.stringify(obj);
  } catch (e: any) {
    // 循环引用/超深结构：必须留痕，否则远端只看到"命令超时"
    log("发送序列化失败:", obj && obj.type, e?.message);
    if (obj && obj.type === "command_result") return bridge.send({ type: "command_result", room: obj.room, id: obj.id, ok: false, code: "internal", error: "结果无法序列化：" + (e?.message || e) }, opts);
    return false;
  }
  // 超过 relay local 通道单帧上限的帧会让 relay 直接断开连接（1009）→ 重连 → 再发 → 再断。
  // 字符数 ×3 ≥ 字节数：绝大多数帧不用真的去算字节
  if (payload.length * 3 > FRAME_MAX_BYTES && Buffer.byteLength(payload, "utf8") > FRAME_MAX_BYTES) {
    const smaller = oversizeFallback(obj, Buffer.byteLength(payload, "utf8"));
    log("帧超过单帧上限，已降级:", obj && obj.type, (obj && obj.event && obj.event.type) || "", Math.round(payload.length / 1048576) + "MB");
    if (!smaller) return false;
    try {
      payload = JSON.stringify(smaller);
    } catch {
      return false;
    }
  }
  return bridge.sendRaw(payload, opts, obj && obj.type);
}

/** 关键帧把发送缓冲顶过硬上限：断开重连（不清退避；认证成功后会从 1s 重新开始）。
 *  不能在这里继续 send：bufferedAmount 只增不减会把 TUI 进程内存拖爆。 */
export function bridgeReconnectForBacklog(bridge: any, what: string, buffered: number, bytes: number) {
  if (!bridge._backlogHardLogged || Date.now() - bridge._backlogHardLogged > 5000) {
    bridge._backlogHardLogged = Date.now();
    log("发送背压超过硬上限，断开重连:", what || "raw", "buffered=", Math.round(buffered / 1048576) + "MB", "frame=", Math.round(bytes / 1048576) + "MB");
  }
  const ws = bridge.ws;
  bridge.socketGone();
  bridge.detachSocket(ws);
  if (ws) {
    try { ws.close(); } catch {}
  }
  if (!bridge.closing && !bridge.authFailed && bridge.gateOpen()) bridge.scheduleReconnect();
}

/** 发送已序列化好的字符串（快照等大帧：避免 stringify → parse → stringify 的双倍 CPU） */
export function bridgeSendRaw(bridge: any, payload: string, opts?: { essential?: boolean }, what?: string): boolean {
  if (!bridge.ws || !bridge.connected) return false;
  const essential = !!(opts && opts.essential);
  const buffered = Number(bridge.ws.bufferedAmount) || 0;
  // 背压：慢网络下 bufferedAmount 无人理会会让 TUI 进程内存持续膨胀
  if (!essential && buffered > (bridge.constructor as any).SEND_BACKLOG_BYTES) {
    if (!bridge._backlogLogged || Date.now() - bridge._backlogLogged > 5000) {
      bridge._backlogLogged = Date.now();
      log("发送背压：丢弃可丢帧", what || "", "buffered=", buffered);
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
    return true;
  } catch (e: any) {
    log("发送失败:", what || "raw", e?.message);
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

/** 把挂起的合并帧按到达顺序发出。任何非合并事件发送前都必须先调用它，保证远端看到的顺序与本机一致 */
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
  // Every event frame -- message mirrors, and the dialog / ext_status /
  // task-list observation frames that share this choke point -- must
  // wait for auth_result ok: during the key-auth challenge window the
  // relay has not accepted this connection yet. Dropping is safe: the
  // post-auth snapshot resync and the dialog re-publish on sync
  // reconcile whatever was in flight.
  if (!bridge.authed) return;
  // Phase 4 gate A: a key_stale room's history is sealed under an ACK
  // this device cannot open, so there is no key to seal with -- and a
  // plaintext fallback must never enter an enc room's history. Likewise,
  // a room already known to be relay-encrypted whose key is not yet ready
  // must never leak plaintext body events. Non-body frames keep flowing.
  const enc = bridge.encEntry(bridge.roomId);
  if (
    ev &&
    typeof ev.type === "string" &&
    (bridge.keyStaleRooms.has(bridge.roomId) || (bridge.relayEncRooms.has(bridge.roomId) && !enc)) &&
    BODY_EVENT_TYPES.has(ev.type)
  ) {
    return;
  }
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
        log("错误：relay 已以 crypto_required 拒绝本房的加密写入，已停止发送正文（不会回退明文）；请先处理 relay 侧问题");
      }
      return;
    }
    ev = bridge.encryptEventForRoom(ev);
    if (!ev) return;
  }
  bridge.send({ type: "event", room: bridge.roomId, event: ev }, { essential });
}

/** 流式草稿截断记录：累计字符数只做诊断；5 秒内最多写一行日志，避免每帧刷盘。 */
export function bridgeNoteStreamTruncated(bridge: any, type: string, dropped: number) {
  if (dropped <= 0) return;
  bridge.streamTruncatedChars += dropped;
  const now = Date.now();
  if (!bridge._streamTruncatedLoggedAt || now - bridge._streamTruncatedLoggedAt > 5000) {
    bridge._streamTruncatedLoggedAt = now;
    log("流式草稿超过上限，已截断:", type, "丢弃", dropped, "字符，累计", bridge.streamTruncatedChars);
  }
}

/** text/thinking delta 入口先封顶：单条超大 delta 也不进 pendingDelta。 */
export function bridgeCapDeltaEvent(bridge: any, ev: any) {
  const a = ev && ev.type === "message_update" ? ev.assistantMessageEvent : null;
  if (!a || (a.type !== "text_delta" && a.type !== "thinking_delta") || typeof a.delta !== "string") return ev;
  if (a.delta.length <= STREAM_DELTA_MAX_CHARS) return ev;
  bridge.noteStreamTruncated(a.type, a.delta.length - STREAM_DELTA_MAX_CHARS);
  return { ...ev, assistantMessageEvent: { ...a, delta: a.delta.slice(0, STREAM_DELTA_MAX_CHARS) } };
}

/** 合并时只保留剩余额度，超出部分计数后丢弃（message_end 会补权威全文）。 */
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

/** 已投影的事件入口：有 message_end 在等图片地址时先排队，保证顺序不变 */
export function bridgeEmitEvent(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  if (bridge.pendingImageAddress) {
    bridge.pendingImageAddress.queue.push(ev);
    return;
  }
  bridge.emitEventNow(ev);
}

/** 真正进入合并/发送队列；等待图片地址的 message_end 补完地址后也从这里发出。 */
export function bridgeEmitEventNow(bridge: any, ev: any) {
  if (!ev || !bridge.roomId) return;
  ev = bridge.capDeltaEvent(ev);
  ev = bridge.sealInteractionEvent(ev);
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
    // partialResult 是累积全量：同一工具只需要最新一帧
    bridge.pendingTools.delete(String(ev.toolCallId));
    bridge.pendingTools.set(String(ev.toolCallId), ev);
    bridge.armCoalesce(TOOL_UPDATE_COALESCE_MS);
    return;
  }
  if (ev.type === "tool_execution_end" && ev.toolCallId) bridge.pendingTools.delete(String(ev.toolCallId));
  bridge.flushPending();
  bridge.sendEvent(ev, !DROPPABLE_FORWARD.has(ev.type));
}

/** 从当前分支里找回“这条 message 对应的持久化条目”。只认对象同一性（pi 的
 *  SessionManager.appendMessage(event.message) 存的就是同一个对象），不做内容相似匹配。 */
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
  let entries: any = null;
  try {
    if (typeof sm.getBranch === "function") entries = sm.getBranch();
    else if (typeof sm.getEntries === "function") entries = sm.getEntries();
  } catch {
    entries = null;
  }
  if (Array.isArray(entries)) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const hit = match(entries[i]);
      if (hit) return hit;
    }
  }
  // 有的 runtime/测试只暴露 leaf：回读 leaf 同样只认对象同一性，内容像不算。
  try {
    if (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function") {
      const leafId = sm.getLeafId();
      if (leafId) {
        const hit = match(sm.getEntry(leafId));
        if (hit) return hit;
      }
    }
  } catch {}
  return null;
}

/** message_end 先挂起（只有投影里出现 omit 图片才挂）：pi 已经持久化时这里第一时间补地址；
 *  还没持久化就微任务/下一拍再回读，最多几十次；拿不到就原样发出，不猜。 */
export function bridgeBeginImageAddressWait(bridge: any, event: any, frame: any): boolean {
  if (!event || event.type !== "message_end" || !frame || frame.type !== "message_end") return false;
  if (!rawHasAddressableImage(event.message) || !projectedHasOmittedImage(frame.message)) return false;
  let sm: any = null;
  try { sm = bridge.ctx && bridge.ctx.sessionManager; } catch { return false; }
  const canLookup = sm && (typeof sm.getBranch === "function" || typeof sm.getEntries === "function" ||
    (typeof sm.getLeafId === "function" && typeof sm.getEntry === "function"));
  if (!canLookup) return false;
  // 之前若还有一条在等（极端的同步连发），先把它按无地址原样放出去，避免覆盖/乱序。
  if (bridge.pendingImageAddress) bridge.finishImageAddress(null);
  if (bridge.pendingDelta || bridge.pendingTools.size) bridge.flushPending();
  // 有的 runtime 会先把消息放进 branch 再发扩展事件：能同步定位就不引入等待。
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
  if (p.attempts < 12) queueMicrotask(() => bridge.resolveImageAddress());
  else if (p.attempts < 40) {
    const run = () => bridge.resolveImageAddress();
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

/** entry_appended 自带真实条目 id：如果正好是挂起的那条，立刻补地址放行。 */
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

/** 放行挂起的 message_end：能定位就补 entryId/blockIndex（原数组下标），然后把等待期间
 *  排队的事件按原顺序发出。拿不到地址时 frame 原样发出，不在消息上伪造任何定位字段。 */
export function bridgeFinishImageAddress(bridge: any, hit: { entryId: string; raw: any[] } | null) {
  const p = bridge.pendingImageAddress;
  if (!p) return;
  bridge.pendingImageAddress = null;
  const frame = hit ? addressProjectedFrame(p.frame, hit.raw, hit.entryId) : p.frame;
  bridge.emitEventNow(frame);
  if (p.afterUsage) bridge.pushUsage();
  for (const ev of p.queue) bridge.emitEventNow(ev);
  p.queue.length = 0;
}

export function bridgeDropPendingImageAddress(bridge: any) {
  bridge.pendingImageAddress = null;
}

/** 当前分支里最近一份任务清单（todo 工具结果 / plan-mode entry）；没有返回 null。 */
export function bridgeBranchTaskList(bridge: any): any | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (!sm || typeof sm.getBranch !== "function") return null;
    return taskListFromBranch(sm.getBranch() || []);
  } catch {
    // sessionManager getter 在 runtime 失效时直接抛（同 bindSession）
    return null;
  }
}

/** 对齐/快照之后补发任务清单：分支里有状态才发（空清单只在明确清空时发，不伪造）。
 *  不带 seq/rev，relay 按房间缓存后给新观众补发。 */
export function bridgePushTaskList(bridge: any) {
  const state = bridge.branchTaskList();
  if (state) bridge.emitEvent(state);
}

/** todo 工具执行结束：用本次 result.details 即时发（此刻 toolResult 可能还没进分支）。
 *  嵌套调用（parentToolCallId）不进主分支，非 todo 工具不发。 */
export function bridgePushTaskListFromTool(bridge: any, event: any) {
  if (!event || event.parentToolCallId) return;
  if (!isTodoToolName(event.toolName)) return;
  const result = event.result;
  const tasks = taskListFromDetails(result && typeof result === "object" ? result.details : undefined);
  if (!tasks) return;
  bridge.emitTaskList(tasks, "todo", Date.now());
}

/** plan-mode 扩展 appendEntry 的即时推送（会话内状态变化不一定伴随工具执行）。 */
export function bridgePushTaskListFromEntry(bridge: any, entry: any) {
  const plan = taskListFromPlanEntry(entry);
  if (!plan) return;
  bridge.emitTaskList(plan.tasks, "plan", plan.at || Date.now());
}

export function bridgeEmitTaskList(bridge: any, tasks: TaskItem[], source: TaskSource, at?: number) {
  if (!bridge.roomId) return;
  const state: any = { type: "task_list_state", tasks, source };
  if (typeof at === "number" && Number.isFinite(at)) state.at = at;
  bridge.emitEvent(state);
}
