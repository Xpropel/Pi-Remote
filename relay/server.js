"use strict";
/**
 * pi-remote relay —— 纯分发/中转服务器。
 *
 * 两个独立端口，两种角色，物理隔离：
 *   7001 local  通道：只接受本机 pi 扩展的连接（写权限：收事件、被注入消息）
 *   7002 viewer 通道：电脑/手机页面（web/）+ WebSocket（读+发消息+中断，无文件传输）
 *
 * 数据接口纪律：
 *   - 只讲一种协议：JSON over WebSocket；二进制帧直接拒
 *   - viewer 单条消息 ≤ maxPayloadBytes（默认 256KB），超限断开；local 通道 16MB
 *   - viewer 每连接限速（默认 20 msg/s，突发 60）；已认证的 local 连接不限速（本机扩展的事件流是可信的，
 *     限速只会丢 delta / 收尾信号）
 *   - 认证超时 10s；30s 心跳；无任何文件上传/下载/路径类接口
 *   - 对话正文默认不写入 data/rooms（PI_REMOTE_PERSIST_TRANSCRIPTS=1 才落盘）。
 *     活跃会话仍在内存热缓存里转发；快照安全阀 maxSnapshotRecords / maxSnapshotBytes。
 *     名册与会话清单在 data/accounts（relay/index.js）。
 *   - 增量：存储记录带 seq、房间带 rev；viewer 断线重连带 {rev, seq} 只收增量，
 *     扩展重连先拿 room_registered 里的锚点，只上传尾部（append）
 *   - 背压：落后的 viewer 只跳过可丢的流式 delta，关键帧照发；缓冲超过硬顶才断开
 *   - remote 回显被同文本 user 消息取代后读时过滤
 *
 * 代码按职责分文件，server.js 只管装配与启动：
 *   config 配置 · wire 协议 v4 与发帧 · conn 连接通用（认证超时/限速/心跳）· commands 命令超时与路由
 *   devices 设备名册 · pairing 配对与设备令牌 · rooms 房间 · local 7001 通道 · viewer 7002 通道
 *   web 静态页面与 /healthz · store 会话存储 · index 账号/设备/会话索引 · util 日志等小工具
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

/* ---------------- 数据目录进程锁（低-5） ----------------
 * 两个 relay 共用 data/rooms 会互相覆盖房间文件、清对方的索引/缓存。用一个原子创建的
 * 锁文件把"同一份数据目录同时只有一个 relay 进程"变成启动前置条件；锁里只放 pid/时间，
 * 不含令牌或正文。正常 close 时删除；进程被 kill -9 留下的锁由下一次启动按 pid 存活探测回收。
 */
const DATA_DIR_LOCK_FILE = ".relay.lock";
/** resolved dataDir → lock（同一进程内重复启动同一目录也要报错，不靠 pid 自比） */
const heldDataDirLocks = new Map();

function readLockPid(file) {
  try {
    const raw = fs.readFileSync(file, "utf8");
    const first = String(raw).split("\n", 1)[0].trim();
    let pid = Number(first);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      // 兼容纯文本 pid 锁 / 早期无版本锁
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
    // EPERM = 进程存在但不属于当前用户；仍然算占用。
    return !!(killError && killError.code === "EPERM");
  }
}

function acquireDataDirLock(dataDir) {
  const resolvedDir = path.resolve(String(dataDir || ""));
  if (!resolvedDir) throw new Error("dataDir 不能为空");
  if (heldDataDirLocks.has(resolvedDir)) {
    throw new Error(`数据目录 ${resolvedDir} 已被本进程里的另一个 relay 实例使用；同一数据目录不能开两个 relay`);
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
      if (!createError || createError.code !== "EEXIST") throw new Error(`数据目录锁创建失败（${lockFile}）：${createError && createError.message ? createError.message : createError}`);
      const pid = readLockPid(lockFile);
      // 同进程且登记在 heldDataDirLocks 的情况上面已拦掉；这里同 pid 只可能是 PID 复用留下的旧锁。
      if (pid && pid !== process.pid && pidAlive(pid)) {
        throw new Error(`数据目录 ${resolvedDir} 已被另一个 relay 进程占用（pid ${pid}）。请先停掉那个实例，或改用不同的 dataDir；同一数据目录开两个 relay 会互相覆盖房间文件。`);
      }
      // 陈旧锁：先用 rename 独占改名再删，两个进程同时回收时只有一个能成功，避免双开竞态。
      const stale = lockFile + ".stale-" + process.pid + "-" + Date.now();
      try {
        fs.renameSync(lockFile, stale);
        try { fs.unlinkSync(stale); } catch {}
      } catch (reclaimError) {
        if (!reclaimError || reclaimError.code !== "ENOENT") throw new Error(`数据目录锁回收失败（${lockFile}）：${reclaimError && reclaimError.message ? reclaimError.message : reclaimError}`);
      }
    }
  }
  throw new Error(`数据目录锁获取失败（${lockFile}）：另一个 relay 正在同时启动，请稍后重试`);
}

function releaseDataDirLock(lock) {
  if (!lock) return false;
  heldDataDirLocks.delete(lock.dir);
  try {
    const pid = readLockPid(lock.file);
    if (pid && pid !== process.pid) return false; // 锁已被别人接管（异常路径），不能删别人的
    fs.unlinkSync(lock.file);
    return true;
  } catch (releaseError) {
    if (!releaseError || releaseError.code !== "ENOENT") log("数据目录锁释放失败（锁文件可能残留，重启时会按 pid 回收）:", lock.file, releaseError && releaseError.message);
    return false;
  }
}

/**
 * 关闭 viewer 的 HTTP 服务（低-14）。Node 的 server.close() 只停止 accept，不主动断开
 * keep-alive/半开连接：浏览器留着的 HTTP 长连接会让关闭回调一直等到超时。
 * 先关空闲连接；宽限期后强制断开全部连接；最后用看门狗保证 close() 一定能在秒级完成。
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
      log("viewer HTTP 连接未在宽限期内关闭，已强制断开");
      finish();
    }, 1500);
    if (watchdog.unref) watchdog.unref();
  });
}


/**
 * 启动 relay（可编程：测试用 port 0 + 临时数据目录）。
 * 返回 Promise<{cfg, rooms, store, localPort, viewerPort, close()}>；启动失败（端口占用/目录不可写等）
 * 会 reject，并先清理已建好的另一个通道，避免留下半启动的监听（报告 relay 中-11）。
 */
function startRelay(overrides = {}) {
  let dataDirLock = null;
  try {
    const config = { ...DEFAULT_CONFIG, ...overrides };
    // 低-13：两个通道配成同一个端口时先明确拒绝，不等到第二个 listen 才报 EADDRINUSE
    // （那条错误看不出是配置问题）。port 0 是测试/嵌入方的临时端口语义，不在此列。
    if (config.localPort !== 0 && config.viewerPort !== 0 && Number(config.localPort) === Number(config.viewerPort)) {
      throw new Error(`localPort 与 viewerPort 不能配成同一个端口（${config.localPort}）：local 与 viewer 是两个独立监听，请分别配置`);
    }
    if (!Object.prototype.hasOwnProperty.call(overrides, "accountsDir")) {
      const resolved = path.resolve(config.dataDir);
      // 生产目录 data/rooms → 同级 data/accounts；其它数据目录（测试临时目录）把索引放进去，避免互相覆盖
      config.accountsDir = path.basename(resolved) === "rooms"
        ? path.join(path.dirname(resolved), "accounts")
        : path.join(resolved, "accounts");
    }
    // 低-5：同一数据目录只允许一个 relay 进程。放在建房间/存储之前，失败不留下半初始化状态。
    dataDirLock = acquireDataDirLock(config.dataDir);
    setQuiet(config.quiet);
    // 启动时的两条安全提醒：只警告，不改行为，老设备仍能连
    if (config.localToken && config.viewerToken && config.localToken === config.viewerToken) {
      log("警告：localToken 与 viewerToken 相同。viewer token 会发给手机/浏览器，共享 localToken 也会跟着扩散；建议轮换成两个不同的值。");
    }
    if (config.allowLegacyLocal && config.localHost && !["127.0.0.1", "::1", "localhost"].includes(String(config.localHost))) {
      log("警告：local 通道对公网开放，且仍接受共享 localToken（legacy）。所有设备完成配对后可设 PI_REMOTE_ALLOW_LEGACY_LOCAL=0。");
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
    // 收件箱账本（设计 D §1）：与 prefs 同根落盘（accounts 目录下 per-account inbox.json），
    // 只存元数据；prime 主账号让重启后的第一份 room_list 就带上恢复的未读条目。
    const inboxStore = new InboxStore(config.accountsDir);
    inboxStore.prime(normalizeAccount(config.accountId));
    rooms.bindInbox(inboxStore);
    // 定时排期（设计 D §3）：排期表与账本同根落盘（per-account schedules.json）；计时器
    // 是全局职责——primeAll 把所有账号的存量排期都读回来，重启后 armed 排期全部恢复
    // 算账，不等对应账号先有房间活动。引擎在两个通道监听就绪后再 start（见 ready）。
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
    // pairCodes：码 → {accountId, name, expiresAt}，只在内存；二维码链接（pair_request）申请的条目
    // 多带 pending:{ws, device, deviceToken?}，绑定申请连接、连接断开即删码；pairFailures：来源 → 它最近配对失败的时间戳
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

      /** 启动失败时把已经起来的一半收干净（监听、心跳、定时器、缓存），不留悬挂资源。 */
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
            // 启动失败路径也要强制断开 keep-alive，否则 server.close 挂着、锁迟迟不释放。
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
          // 已经启动完成后的通道异常：保持旧行为（默认退出让 systemd 重启），测试可关掉。
          log("通道错误:", startupError.message);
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
          if (evictedRooms || evictedStoreEntries) log("内存淘汰：房间", evictedRooms, "个，存储热缓存", evictedStoreEntries, "个");
        }, Math.min(config.storeIdleEvictMs, 10 * 60 * 1000));
        evictTimer.unref();
        // 排期引擎在监听就绪后才起 tick：启动算账（含过期处理）与投递都以通道可用为前提。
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
            // 低-14：viewer 的 HTTP 长连接不能把 close() 挂住；closeHttpServer 会主动断空闲/半开连接。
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

/* ---------------- web 物料检查（免服务器模式 §2.3） ----------------
 * webRoot 缺 index.html 时，手机/浏览器打开页面只会 404，看起来像 relay 坏了，其实是
 * 发布包没带 web/（或 ui 还没构建）。启动时明确告警并给解决办法，避免误诊；
 * 只告警、不拦启动——API 与 WebSocket 不依赖静态页面，照常工作。返回 true 表示物料齐全。
 */
function warnMissingWebRoot(config, logger = log) {
  const root = config && config.webRoot ? String(config.webRoot) : "";
  const indexFile = root ? path.join(root, "index.html") : "";
  let ok = false;
  try { ok = !!indexFile && fs.statSync(indexFile).isFile(); } catch { ok = false; }
  if (ok) return true;
  logger(`警告：web 页面物料缺失（${indexFile || "webRoot 未配置"} 不是可用的 index.html）——手机/浏览器打开页面会是 404，但 relay 的 API 与 WebSocket 照常工作。解决办法：重新安装完整的发布包（应包含 web/ 目录），或先在 ui/ 执行 npm run build 并把产物部署到 relay 的 web/ 目录。`);
  return false;
}

/* ---------------- 保留期清理（M-1：支持分组子目录与分段文件） ----------------
 * 递归扫描 dataDir（跳过隐藏/锁文件、符号链接与 accountsDir），识别平铺与分组目录中的
 * `<roomId>.jsonl` 与 `<roomId>.NNNN.jsonl`，按逻辑 roomId 汇总全部段/现役段里最新的
 * mtimeMs；仅当整房超期且非在线/非观看/非近期活跃时调用 store.drop(id) 与 rooms.map.delete(id)，
 * 并尽力清理已空的分组子目录。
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
      // 只读不刷新活跃度：在线或近期真实活跃的房间才保护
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
      log("保留期清理:", id);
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
    log("保留期清理异常:", sweepError.message);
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
  console.log(`Pi-Remote relay 中转服务器

用法：
  node relay/server.js [选项]

本地/无云服务器部署选项（按需开启；云服务器 systemd 部署无需传参）：
  --qr                  启动后自动探测局域网 IP，在终端打印手机一键扫码加入二维码，并启动本机 127.0.0.1 扫码页
  --tunnel              同时启动 Cloudflare 临时随机域名隧道（仅暴露 viewer 端口），拿到随机域名后自动输出手机扫码二维码
  --public-url <url>    为自定义/第三方临时随机域名（如 ngrok / cpolar / frp）生成手机一键扫码二维码
  --app-qr              终端二维码改用 pi-remote:// 原生 App 直连深链格式
  --url-only-qr         二维码仅含网址，不内嵌查看端令牌（适合投屏/公开分享）
  --no-browser          不自动拉起本机浏览器打开 127.0.0.1 扫码页（适合无界面终端 / SSH / Docker）
  --qr-port <port>      指定本机 127.0.0.1 扫码页监听端口（默认随机空闲端口）
  -h, --help            显示本帮助

对应环境变量（适合 Docker / 本地脚本）：
  PI_REMOTE_QR=1  PI_REMOTE_TUNNEL=1  PI_REMOTE_PUBLIC_URL=https://...
  PI_REMOTE_QR_INCLUDE_TOKEN=0  PI_REMOTE_NO_BROWSER=1  PI_REMOTE_QR_PORT=0`);
}

async function main() {
  // 进程级逃逸兜底最先装：启动阶段（loadConfig/建目录/监听）抛出的异常也要留下日志、
  // 走同一条退出路径，不能裸奔打死进程（报告 relay 中-11）。
  process.on("uncaughtException", (uncaughtError) => log("uncaughtException（已忽略，进程继续）:", uncaughtError && uncaughtError.message, uncaughtError && uncaughtError.stack ? String(uncaughtError.stack).split("\n")[1] : ""));
  process.on("unhandledRejection", (rejectionReason) => log("unhandledRejection（已忽略，进程继续）:", rejectionReason && rejectionReason.message ? rejectionReason.message : rejectionReason));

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
        console.error("[relay] 参数错误：" + (cliError && cliError.message ? cliError.message : cliError));
        process.exit(2);
      }
      if (cli.help) {
        printRelayHelp();
        return;
      }
    } else if (cliList.length > 0) {
      console.error("[relay] 警告：未找到 deploy/lib/local-qr.cjs，已忽略本地扫码/隧道选项并按标准 relay 启动");
    }
  }

  let cfg;
  let relay;
  try {
    cfg = loadConfig();
    if (!cfg.localToken || !cfg.viewerToken) {
      console.error("[relay] 缺少 localToken / viewerToken（relay/config.json）");
      process.exit(1);
    }
    fs.mkdirSync(LOG_DIR, { recursive: true });
    warnMissingWebRoot(cfg);
    relay = await startRelay(cfg);
  } catch (startError) {
    console.error("[relay] 启动失败：", startError && startError.message ? startError.message : startError);
    process.exit(1);
  }
  const { rooms, store } = relay;
  log(`relay 启动完成（存储目录 ${cfg.dataDir}，快照安全阀 ${cfg.maxSnapshotRecords} 条 / ${Math.round(cfg.maxSnapshotBytes / 1048576)}MB）`);

  let localCompanion = null;
  if (localQr && (cli.qr || cli.tunnel || cli.publicUrl)) {
    try {
      localCompanion = await localQr.startRelayLocalCompanion({
        cfg,
        cli,
        onPublicUrlChange: (url) => relay.setPublicUrl(url),
      });
    } catch (qrErr) {
      log("本地扫码/隧道助手启动失败（不影响 relay 本体运行）:", qrErr && qrErr.message ? qrErr.message : qrErr);
    }
  }

  // 退出前刷盘（追加式写，最多丢一个 flush 周期）并回收本地扫码页 / 临时隧道
  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`收到 ${sig}，刷盘并退出`);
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

  // 保留期清理：超期房间文件删除（防磁盘无限增长）
  const sweep = () => sweepExpiredRooms({
    dataDir: cfg.dataDir,
    accountsDir: relay.cfg && relay.cfg.accountsDir,
    retentionDays: cfg.retentionDays,
    rooms,
    store,
    dropRoom(id, r) {
      // 与 close 路径一致：删掉内存房间前先收掉 resend 兜底定时器，避免定时器晚到访问已删除房间。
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
