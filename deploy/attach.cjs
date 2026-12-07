/**
 * pi-remote attach —— 连接窗口（前台命令），Windows / macOS / Linux 共用。
 *
 *   node deploy/attach.cjs [项目目录...] [--max-hours 12] [--init]
 *   deploy\attach.cmd（Windows）/ deploy/attach.sh（macOS、Linux）同上
 *
 * 窗口开着：写 ~/.pi/agent/remote-attach.json，连 7001 发 device_register，
 * 响应 harness_start。退出 / 到期 / 被顶替：删状态文件并断开。已拉起的 pi 不杀——
 * 唯一例外是「系统操作」：用户在设置里主动要求时，才停/重启本窗口账本内拉起的进程。
 *
 * 不读模型密钥。连上之后读取本机会话目录（认 PI_CODING_AGENT_SESSION_DIR，缺省 ~/.pi/agent/sessions），
 * 把会话清单和正文摘要交给 relay（只在内存转发）；目录只来自白名单、浏览根目录（P9 C）或本机命令行入参。
 * P9 起还负责：设备级删除会话（trash 优先，反向同步 deleted 文件）、按请求列浏览根目录内的子目录。拉起 pi 时：
 *   Windows  cmd.exe /c start 开新控制台，路径走 argv 数组，不拼 shell 字符串
 *   macOS    默认开 Terminal 新窗口（一次性 .command 脚本，路径全部单引号转义）；可改 tmux
 *   Linux    tmux 后台会话（argv 直接 exec，不经 sh -c）
 *
 * 领域拆分模块位于 deploy/lib/：
 *   - config-bridge.cjs      设备级 settings/models/auth/mcp/防休眠读写校验
 *   - attach-env.cjs         平台/路径/白名单/.env/安全护栏/locale/退出码
 *   - attach-keys.cjs        设备身份钥、挑战-签名鉴权、配对与鉴权姿态
 *   - attach-launch.cjs      会话文件发现/回收/封包、tmux/Terminal/Windows 拉起与状态文案
 *   - attach-sysops.cjs      pi 安装探测、更新计划、发布包校验解压与系统探测
 *   - attach-local-mode.cjs  免服务器本地管家、二维码窗口与 doctor/pair/upgrade/link/share 流程
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const {
  readArchive,
  listSessionFiles,
  manifestRow,
  renameSessionFileOnDisk,
  exportSessionFileOnDisk,
  forkSessionFileOnDisk,
} = require("./session-library.cjs");

const envMod = require("./lib/attach-env.cjs");
const keysMod = require("./lib/attach-keys.cjs");
const launchMod = require("./lib/attach-launch.cjs");
const configBridge = require("./lib/config-bridge.cjs");
const { readFileInRoot } = require("./lib/read-file.cjs");
const sysopsMod = require("./lib/attach-sysops.cjs");
const localModeMod = require("./lib/attach-local-mode.cjs");

const {
  ROOT,
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  CLIENT_CAPS,
  LIBRARY_RESCAN_MS,
  LIBRARY_RESCAN_MIN_MS,
  ARCHIVE_RESEND_MS,
  DIR_LIST_MAX,
  DIR_NAME_MAX,
  BROWSE_ROOTS_MAX,
  CONTROL_CHARS,
  TMUX_EXIT_WAIT_MS,
  TMUX_SETTLE_MS,
  TERMINAL_LAUNCH_WAIT_MS,
  WIN_LAUNCH_WAIT_MS,
  TERMINAL_CLAIM_GRACE_MS,
  DEFAULT_MAX_HOURS,
  RECONNECT_MIN,
  RECONNECT_MAX,
  STATUS_MS,
  LIVENESS_TICK_MS,
  WAKE_GAP_MS,
  SILENCE_PING_MS,
  SILENCE_DEAD_MS,
  UNSAFE_PATH,
  START_PI,
  unsafePath,
  platformId,
  defaultDeviceName,
  keepAwakeWanted,
  platformLabel,
  tmuxInstallHint,
  currentLocale,
  localeIsUtf8,
  canonicalLocaleName,
  availableUtf8Locale,
  tmuxLocaleOverride,
  tmuxEnvWithLocale,
  nvmNodeBins,
  exitCodeDir,
  exitCodePath,
  writeExitCodePath,
  readExitCodePath,
  readExitCode,
  removeExitCode,
  pidFilePath,
  readPidFile,
  writeStopSignalFile,
  pathApi,
  startPiFor,
  initHint,
  realDir,
  launchDir,
  normalizeDir,
  cwdAllowed,
  parseBrowseRoots,
  rootCompareKey,
  matchedRoot,
  insideRoots,
  normalizePairCode,
  formatPairCode,
  parseArgs,
  parseEnv,
  isLocalRelayHost,
  relayHostOf,
  resolveEnvFile,
  attachRelaySafetyError,
  printRemoteRelayWarning,
  splitProjects,
  loadConfig,
  defaultAttachFile,
  deviceKeyFilePath,
  resolveAttachFile,
  piChildEnv,
  initEnvFile,
  writeEnvVars,
  removeEnvVars,
  pairHint,
  linkHint,
  doctorHint,
  upgradeHint,
  macComputerName,
  writeJsonAtomic,
  removeQuiet,
  autoProfilePath,
  writeAutoProfile,
  attachPidAlive,
  inspectAttachWindow,
  printHelp,
} = envMod;

const {
  keyFingerprint,
  formatFingerprint,
  writeDeviceKeyFile,
  loadDeviceKeys,
  hasUsableDeviceKey,
  deviceKeyState,
  generateDeviceKeys,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  storeAccountAck,
  ensureAccountAck,
  syncDeviceKeyId,
  finalizePairKeys,
  attachAuthFrame,
  newClientNonce,
  attachKeyAuthFrame,
  signAuthResponse,
  pairResultFromMsg,
  requestPairing,
  probeKeyAuth,
  authPostureOf,
} = keysMod;

const {
  SPAWN_CLAIM_MS,
  sessionRootFromEnv,
  encodeCwdDir,
  parseHarnessArgs,
  listSessionsCached,
  defaultSessionLookup,
  findSessionFile,
  findSessionFileAnywhere,
  sessionIdFromFileName,
  readSessionHeader,
  defaultSessionFindAnywhere,
  insideDir,
  hasTrashCommand,
  deleteLikePi,
  archiveBody,
  sealAckText,
  archiveWireBody,
  manifestWireRow,
  fallbackManifestRow,
  resolveLauncher,
  shellQuote,
  displayPathOf,
  sessionIdFromSessionPath,
  parseLivePiPanes,
  tmuxArg,
  probeTmux,
  buildSpawnSpec,
  deviceRegisterFrame,
  formatRemain,
  viewerUrlFromRelay,
  statusText,
  openBrowserDefault,
} = launchMod;

const {
  AttachCommandError,
  attachIsObject,
  resolveConfigAgentDir,
  attachReadJsonObjectFile,
  attachRedactDeep,
  attachWriteSettingsPatch,
  attachModelsReadConfig,
  attachLoadPiModule,
  attachProjectRegistryModel,
  attachReadDefaultModel,
  attachReadThinkingSettings,
  attachAvailableThinkingLevels,
  attachGetAvailableModelsFallback,
  attachGetProviderAuthFallback,
  attachUpsertModelProvider,
  attachDeleteModelProvider,
  attachUpsertProviderModel,
  attachUpsertProviderModels,
  attachDeleteProviderModel,
  attachFetchProviderModels,
  attachMcpReadConfigList,
  attachUpsertMcpServer,
  attachToggleMcpServer,
  attachDeleteMcpServer,
  readPreventSleepPref,
  writePreventSleepPref,
} = configBridge;

const {
  PI_PACKAGE_NAME,
  PI_UPDATE_SPEC,
  OPS_RESTART_EXIT_CODE,
  PI_UPDATE_CACHE_MS,
  OPS_STOP_GRACE_MS,
  OPS_ROOM_WAIT_MS,
  OPS_EXIT_FLUSH_MS,
  OPS_INSTALL_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY_BASE,
  DEFAULT_RELEASE_API_URL,
  emptyOperationStatus,
  findPiPackageDir,
  npmShimPathForPackageDir,
  npmPrefixForPackageDir,
  piInstallPlan,
  classifyPiInstallMethod,
  parseSha256Sums,
  pickReleaseAsset,
  httpsGetJson,
  extractZipArchive,
  tcpProbe,
  isExecutableFile,
  findOnPath,
  piBinaryProblem,
  findPiInfo,
  findPiBinary,
  md5File,
} = sysopsMod;

const {
  doctorMain,
  persistPairResult,
  pairMain,
  upgradeMain,
  linkWindowStateJson,
  renderLinkPage,
  startLinkWindowServer,
  requestLinkAttempt,
  linkMain,
  loadCloudflaredLib,
  keeperStatePath,
  readLocalRelayConfig,
  localModeInfo,
  rankLanCandidates,
  defaultRouteAddress,
  lanOrigin,
  currentViewerOrigin,
  httpHealthz,
  pidAlive,
  processCmdline,
  createLocalKeeper,
  tunnelStatusLine,
  printLocalAccessLines,
  shareWindowStateJson,
  renderSharePage,
  startShareWindowServer,
  printShareOffer,
  printTunnelOffer,
  shareMain,
} = localModeMod;

class AttachController {
  constructor(options = {}) {
    const now = Number(options.now) || Date.now();
    this.platform = options.platform || HOST_PLATFORM;
    this.relay = options.relay || "";
    this.token = options.token || "";
    this.deviceToken = options.deviceToken || "";
    /** 设备身份钥（阶段 1）：main() 从钥文件加载后传入；非空且有 deviceId 时窗口走挑战-签名鉴权，不再用令牌 */
    this.deviceKeys = options.deviceKeys || null;
    /** Key file path (Phase 3): lets archive sealing re-read the file so an ACK the extension persisted after this window started is still picked up. */
    this.keyFilePath = options.keyFilePath || "";
    /** 本次连接 auth 帧带出的 clientNonce：auth_challenge 回来时按它签名；每次 connect 新生成 */
    this.pendingClientNonce = "";
    /** relay 回的鉴权方式：token（设备令牌）/ legacy（共享令牌）；旧 relay 不回为 null */
    this.authMode = null;
    this.accountId = options.accountId || "admin";
    this.deviceId = options.deviceId || "";
    this.deviceName = options.deviceName || defaultDeviceName(this.platform);
    const picked = resolveLauncher(options.launcher, this.platform);
    this.launcher = picked.launcher;
    this.launcherWarning = picked.warning;
    this.terminalApp = options.terminalApp || "Terminal";
    this.scriptDir = options.scriptDir || null;
    /**
     * Terminal 拉起后等"会话真的上线"的上限。open 返回 0 只代表 Terminal 收下了脚本，
     * 不代表 pi 起来了：不等这一下，失败时网页要干等 60s 才知道，而且这个目录还会被
     * 占用标记挡住 10 分钟。0 = 不等待（老行为，测试用）。
     */
    this.launchWaitMs = options.launchWaitMs != null
      ? Math.max(0, Number(options.launchWaitMs) || 0)
      : this.platform === "win32"
        ? WIN_LAUNCH_WAIT_MS
        : (this.platform === "darwin" && picked.launcher === "terminal" ? TERMINAL_LAUNCH_WAIT_MS : 0);
    /** 正在等房间上线的拉起请求：{ kind: "cwd"|"session", key, resolve } */
    this.launchWaiters = new Set();
    this.claimGraceMs = options.claimGraceMs != null ? Math.max(0, Number(options.claimGraceMs) || 0) : TERMINAL_CLAIM_GRACE_MS;
    /** 软超时后的占用宽限计时器：key -> {timer, claim}；房间上线时取消，关闭窗口时一并清掉 */
    this.claimGraces = new Map();
    /** macOS 用 caffeinate、Linux 用 systemd-inhibit；缺省关，由 main() 按 .env 打开（测试不会意外起子进程） */
    this.keepAwake = options.keepAwake === true && (this.platform === "darwin" || this.platform === "linux");
    this.awakeChild = null;
    /** 退出码落盘契约：本窗口自己的落盘文件 + 子 pi 的落盘目录（默认家目录，测试可指向沙箱） */
    this.env = options.env || process.env;
    this.exitFile = String(options.exitFile != null ? options.exitFile : this.env.PI_REMOTE_EXIT_FILE || "").trim();
    this.exitHome = options.exitHome || os.homedir();
    this._exitCodeWritten = false;
    /** tmux 客户端 locale 只探一次；undefined = 还没探，空串 = 探过但没有可注入的 UTF-8 locale */
    this.tmuxLocale = undefined;
    this._tmuxEnv = null;
    this.projects = Array.isArray(options.projects) ? options.projects.slice() : [];
    /**
     * P9 C：网页能浏览/能在下面新建会话的根目录。main() 从 loadConfig 传进来；
     * 直接构造控制器（测试、Linux device.cjs）时缺省为空 = 浏览关闭，绝不意外放开家目录。
     */
    this.browseRoots = Array.isArray(options.browseRoots) ? options.browseRoots.slice(0, BROWSE_ROOTS_MAX) : [];
    /** P9 B：反向同步状态——上次发出去的会话 id 集合 / 每个 id 的 mtime，以及扫描定时器 */
    this.publishedIds = new Set();
    this.publishedMtimes = new Map();
    /** P1-1：每个会话上次补发正文（session_archive）的时刻；10 分钟内不重复发 */
    this.archiveSentAt = new Map();
    this.rescanTimer = null;
    const rescanRaw = Number(options.libraryRescanMs);
    this.libraryRescanMs = Number.isFinite(rescanRaw) && rescanRaw > 0 ? Math.max(LIBRARY_RESCAN_MIN_MS, rescanRaw) : LIBRARY_RESCAN_MS;
    this.dirs = Array.isArray(options.dirs) ? options.dirs.slice() : [];
    this.attachFile = options.attachFile || defaultAttachFile();
    this.explicitAgentDir = !!options.agentDir;
    // Env handed to every pi this window launches (piChildEnv); empty in the
    // default layout, where start-pi reads the same env file attach did.
    this.childEnv = options.childEnv && typeof options.childEnv === "object" ? { ...options.childEnv } : {};
    this.maxHours = Number(options.maxHours) > 0 ? Number(options.maxHours) : DEFAULT_MAX_HOURS;
    this.startedAt = now;
    this.expiresAt = now + Math.round(this.maxHours * 3600 * 1000);
    // viewer 端口可配（--viewer-port / PI_REMOTE_VIEWER_PORT），状态行提示的地址才对得上
    this.viewerPort = Number(options.viewerPort) > 0 ? Number(options.viewerPort) : (Number(process.env.PI_REMOTE_VIEWER_PORT) > 0 ? Number(process.env.PI_REMOTE_VIEWER_PORT) : 7002);
    /** 免服务器模式：状态行的 viewer 地址走管家的当前出示源（隧道网址/局域网地址会动态变）；缺省仍按 relay 推导 */
    this.viewerUrlProvider = typeof options.viewerUrlProvider === "function" ? options.viewerUrlProvider : null;
    /** 窗口关闭时的额外清理（免服务器模式管家回收子进程）；同步发起即可，控制器不等它完成 */
    this.onShutdown = typeof options.onShutdown === "function" ? options.onShutdown : null;
    this.startPi = options.startPi || startPiFor(this.platform);
    /** sessionId 形态拉起的占用记录（按会话 id，不按目录）：id -> { at, tmuxSession? } */
    this.spawnedBySession = new Map();
    this.spawnImpl = options.spawnImpl || spawn;
    /** tmux 拉起时查版本、查会话死活用（同步，几毫秒） */
    this.spawnSyncImpl = options.spawnSyncImpl || spawnSync;
    this.tmuxInfo = null;
    this.tmuxSettleMs = options.tmuxSettleMs != null ? Number(options.tmuxSettleMs) : TMUX_SETTLE_MS;
    this.tmuxExitWaitMs = options.tmuxExitWaitMs != null ? Number(options.tmuxExitWaitMs) : TMUX_EXIT_WAIT_MS;
    this.WebSocketImpl = options.WebSocketImpl || null;
    /**
     * P9 C：sessionId 形态拉起时在**整个会话根目录**里按 id 找文件（含会话头里的 cwd），
     * 不再只查白名单项目；测试可注入。
     */
    this.sessionLookup = options.sessionLookup || ((id) => defaultSessionFindAnywhere(id, this.platform));
    this.existsDir = options.existsDir || ((p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
    this.exit = typeof options.exit === "function" ? options.exit : null;
    this.writeOut = typeof options.writeOut === "function" ? options.writeOut : (line) => console.log(line);
    this.bindSignals = options.bindSignals === true;
    this.statusEnabled = options.status !== false;
    this.mode = typeof options.mode === "string" && options.mode ? options.mode : null;
    this.stdout = options.stdout || process.stdout;
    this.starting = false;
    this.spawnedByCwd = new Map();
    this.seenOnline = new Set();
    this.onlineRooms = [];
    this.connected = false;
    this.authed = false;
    this.reconnecting = false;
    this.ws = null;
    this.backoff = RECONNECT_MIN;
    this.reconnectTimer = null;
    this.statusTimer = null;
    this.expiryTimer = null;
    this.livenessTimer = null;
    this.lastTick = 0;
    /** 本条连接最后一次收到 relay 任何东西（帧、ping、pong）的时刻 */
    this.lastSeen = 0;
    this.closing = false;
    this.booted = false;
    this._statusLines = 0;
    this._onSignal = null;
    /* ---- System operations state (see the ops section below the class) ---- */
    /** True only when a supervising launcher (device.sh loop mode) sets PI_REMOTE_SUPERVISED=1 and relaunches attach on exit code 75. */
    this.supervised = options.supervised != null ? !!options.supervised : String(this.env.PI_REMOTE_SUPERVISED || "") === "1";
    /** Device-side data directory for operation bookkeeping: the directory holding the attach state file (~/.pi/agent by default). */
    this.agentDir = options.agentDir || path.dirname(this.attachFile);
    /** Pending-operation marker: written right before a supervised self-restart exit, completed by the next boot. */
    this.operationPendingFile = options.operationPendingFile || path.join(this.agentDir, "operation-pending.json");
    /** Repository root whose deploy/ and extension/ the component update swaps. */
    this.deployRoot = options.deployRoot || ROOT;
    /** Where the extension sync target lives (deploy/sync-extension.sh's destination); tests point it into a sandbox. */
    this.extensionSyncFile = options.extensionSyncFile || "";
    this.operationStatus = emptyOperationStatus();
    /** Set by boot completion of an update_components marker: once booted,
     *  the launched pi processes still run the pre-update extension copy and
     *  get one best-effort restart (see restartPiAfterComponentUpdate). */
    this.pendingComponentUpdatePiRestart = false;
    /** Deploy-relative files the in-flight component update added (they did
     *  not exist before the swap); a rollback deletes exactly these, while
     *  overwritten files are restored from the backup snapshot. */
    this.componentUpdateAddedFiles = [];
    this.operationSequence = 0;
    this.currentOperationId = null;
    /** Cached get_pi_update_info answer ({ at, info }); the registry half is the expensive part. */
    this.piUpdateCache = null;
    this._npmGlobalRoot = undefined;
    /* Injectable operation IO (tests substitute fakes; production defaults are the real implementations). */
    this.opsFetchJson = typeof options.opsFetchJson === "function" ? options.opsFetchJson : null;
    this.opsDownloadFile = typeof options.opsDownloadFile === "function" ? options.opsDownloadFile : null;
    this.opsSha256File = typeof options.opsSha256File === "function" ? options.opsSha256File : null;
    this.opsExtractZip = typeof options.opsExtractZip === "function" ? options.opsExtractZip : null;
    this.opsRunCommand = typeof options.opsRunCommand === "function" ? options.opsRunCommand : null;
    this.opsDetectPi = typeof options.opsDetectPi === "function" ? options.opsDetectPi : null;
    this.opsKillProcess = typeof options.opsKillProcess === "function" ? options.opsKillProcess : null;
    this.opsDelay = typeof options.opsDelay === "function" ? options.opsDelay : null;
    this.opsStopGraceMs = options.opsStopGraceMs != null ? Math.max(0, Number(options.opsStopGraceMs) || 0) : OPS_STOP_GRACE_MS;
    this.opsRoomWaitMs = options.opsRoomWaitMs != null ? Math.max(0, Number(options.opsRoomWaitMs) || 0) : OPS_ROOM_WAIT_MS;
    this.opsExitFlushMs = options.opsExitFlushMs != null ? Math.max(0, Number(options.opsExitFlushMs) || 0) : OPS_EXIT_FLUSH_MS;
    // A previous window may have exited for a supervised restart/update:
    // complete its pending marker now so the result is visible immediately.
    this.completePendingOperation();
  }

  registerFrame() {
    return deviceRegisterFrame({
      accountId: this.accountId,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      projects: this.projects,
      // P9 B/C：网页要用 trash 写删除文案、用 browse 判断能不能浏览文件夹
      trash: hasTrashCommand(this.platform),
      features: CLIENT_CAPS.filter(
        (cap) => cap === "session.files" || cap === "fs.browse" || cap === "device.ops" || cap === "session.file_ops",
      ),
      browse: { roots: this.browseRoots },
      windowExpiresAt: this.expiresAt,
      platform: this.platform,
    });
  }

  writeState() {
    writeJsonAtomic(this.attachFile, {
      pid: process.pid,
      deviceId: this.deviceId,
      accountId: this.accountId,
      relay: this.relay,
      startedAt: this.startedAt,
      expiresAt: this.expiresAt,
      ...(this.mode ? { mode: this.mode } : {}),
    });
  }

  ownsStateFile() {
    try {
      const cur = JSON.parse(fs.readFileSync(this.attachFile, "utf8"));
      return Number(cur.pid) === process.pid;
    } catch {
      return false;
    }
  }

  /**
   * 清掉上次留下的残留状态文件：pid 已经不在（被 taskkill /F、崩溃、OOM 杀掉，
   * process 的 exit 钩子根本没跑），或者窗口早就过期了。
   * 不清的后果不只是"磁盘上多个文件"：ownsStateFile() 对残留永远返回假，
   * 于是本次既不写状态、退出时也不删——扩展会一直以为窗口开着，会话照样往 relay 镜像，
   * 而用户看到的是"已关闭"。按需窗口是这个功能的总开关，开关失灵不是小事。
   * 别的窗口真活着（pid 在，或属于别的用户）时绝不动它的状态。
   */
  clearStaleState(now = Date.now()) {
    let cur = null;
    try {
      if (!fs.existsSync(this.attachFile)) return;
      cur = JSON.parse(fs.readFileSync(this.attachFile, "utf8"));
    } catch {
      return; // 读不了/解析不了：不当残留处理，交给后面的 existsSync 分支覆盖
    }
    if (!cur || typeof cur !== "object") return;
    if (Number(cur.pid) === process.pid) return;
    // 窗口早过期：哪怕 pid 还被系统复用着，也按残留处理
    if (Number(cur.expiresAt) > 0 && Number(cur.expiresAt) <= now) {
      removeQuiet(this.attachFile);
      return;
    }
    const pid = Number(cur.pid);
    if (!Number.isInteger(pid) || pid <= 0) return;
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch (e) {
      alive = !!(e && e.code === "EPERM"); // 进程在但不属于当前用户：也算活着
    }
    if (!alive) removeQuiet(this.attachFile);
  }

  statusLine(now = Date.now()) {
    return statusText({
      connected: this.connected && this.authed,
      reconnecting: this.reconnecting,
      expiresAt: this.expiresAt,
      now,
      activeCount: this.activeSessionCount(),
      viewer: this.viewerUrlProvider ? this.viewerUrlProvider() : viewerUrlFromRelay(this.relay, this.viewerPort),
      authMode: this.authMode,
      keepAwake: !!this.awakeChild,
    });
  }

  paintStatus() {
    if (!this.statusEnabled || this.closing) return;
    const text = this.statusLine();
    const lines = text.split("\n");
    if (!this.stdout || !this.stdout.isTTY) {
      if (text !== this._lastStatus) {
        this._lastStatus = text;
        this.writeOut(text);
      }
      return;
    }
    if (this._statusLines) this.stdout.write(`\x1b[${this._statusLines}A`);
    this._statusLines = lines.length;
    this.stdout.write(lines.map((line) => `\x1b[2K${line}`).join("\n") + "\n");
  }

  /** 在不破坏实时状态行的前提下输出多行内容（如异步到达的临时隧道二维码）。 */
  printBlock(fn) {
    if (typeof fn !== "function") return;
    const hadTtyStatus = !!(this.statusEnabled && !this.closing && this.stdout && this.stdout.isTTY && this._statusLines > 0);
    if (hadTtyStatus) {
      this.stdout.write(`\x1b[${this._statusLines}A`);
      for (let i = 0; i < this._statusLines; i++) this.stdout.write("\x1b[2K\n");
      this.stdout.write(`\x1b[${this._statusLines}A`);
      this._statusLines = 0;
    }
    fn();
    if (hadTtyStatus) this.paintStatus();
  }

  start() {
    if (!this.deviceId) {
      this.writeOut("缺少 PI_REMOTE_DEVICE_ID。请先运行：" + initHint(this.platform));
      if (this.exit) this.exit(1);
      return;
    }
    if (this.launcherWarning) this.writeOut(this.launcherWarning);
    // 状态文件等认证通过再写：认证失败/提前退出时磁盘上不留"窗口开着"的假象
    this.clearStaleState();
    this.armKeepAwake();
    this.armExpiry();
    this.armStatus();
    this.armLiveness();
    this.armProcessExit();
    this.bindProcessSignals();
    this.connect();
  }

  /**
   * macOS：caffeinate -i -w <本进程>；Linux：systemd-inhibit 套一个盯着本进程的 shell。
   * 两者都只挡空闲睡眠（屏幕照常熄灭、合盖照常睡），attach 退出/被强杀后跟着退出，不留孤儿抑制剂。
   */
  armKeepAwake() {
    if (!this.keepAwake || this.awakeChild) return;
    const fail = (e) => this.writeOut("防休眠没开起来（不影响连接）：" + (e && e.message ? e.message : e));
    let file;
    let args;
    if (this.platform === "linux") {
      file = "systemd-inhibit";
      args = [
        "--what=idle:sleep",
        "--who=pi-remote",
        "--why=pi-remote attach keep awake",
        "--mode=block",
        "/bin/sh",
        "-c",
        `while kill -0 ${process.pid} 2>/dev/null; do sleep 5; done`,
      ];
    } else {
      file = "caffeinate";
      args = ["-i", "-w", String(process.pid)];
    }
    let child;
    try {
      child = this.spawnImpl(file, args, { stdio: "ignore" });
    } catch (e) {
      fail(e);
      return;
    }
    if (!child) return;
    this.awakeChild = child;
    if (typeof child.unref === "function") child.unref();
    if (typeof child.on === "function") {
      child.on("error", (e) => {
        if (this.awakeChild === child) this.awakeChild = null;
        fail(e);
      });
      child.on("exit", (code) => {
        const wasOurs = this.awakeChild === child;
        if (wasOurs) this.awakeChild = null;
        // 非 0 退出通常是 Linux 上非登录会话没有 polkit 权限：如实说一句，不影响连接
        if (wasOurs && code) fail(new Error(`${file} 退出码 ${code}`));
      });
    }
    this.writeOut(
      this.platform === "linux"
        ? "防休眠：窗口开着时这台 Linux 设备不会空闲睡眠（.env 设 PI_REMOTE_KEEP_AWAKE=0 关掉）"
        : "防休眠：窗口开着时这台 Mac 不会空闲睡眠（合盖照常睡；.env 设 PI_REMOTE_KEEP_AWAKE=0 关掉）",
    );
  }

  releaseKeepAwake() {
    const child = this.awakeChild;
    this.awakeChild = null;
    if (!child || typeof child.kill !== "function") return;
    try {
      child.kill();
    } catch {}
  }

  /** 进程无论如何退出，都删掉状态文件。否则扩展还会以为窗口开着。 */
  armProcessExit() {
    if (this._onExit) return;
    this._onExit = () => {
      if (this.ownsStateFile()) removeQuiet(this.attachFile);
      this.writeOwnExitCode(process.exitCode == null ? 0 : process.exitCode);
    };
    process.on("exit", this._onExit);
  }

  /** 窗口自己的退出码也落盘：tmux 3.4 丢 #{pane_dead_status} 时 device.sh up 还能报出真实原因 */
  writeOwnExitCode(code) {
    if (!this.exitFile || this._exitCodeWritten) return;
    if (writeExitCodePath(this.exitFile, code)) {
      this._exitCodeWritten = true;
      // 进程级兜底钩子看到这个标记就不再写：device.sh down 清掉文件后不会被 exit 钩子重新写回来
      process.__piRemoteExitWritten = true;
    }
  }

  armExpiry() {
    const wait = Math.max(0, this.expiresAt - Date.now());
    // setTimeout 超过 2^31-1 毫秒会被收成 1 毫秒，窗口会立刻被掐掉。先挂到上限，到点再续。
    // 不 unref：这是前台窗口，定时器必须撑住事件循环。unref 后 relay 一断进程就退出，状态文件还留着。
    const delay = Math.min(wait, 0x7fffffff);
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      if (Date.now() >= this.expiresAt) this.onExpire();
      else this.armExpiry();
    }, delay);
  }

  onExpire() {
    this.shutdown("窗口已到时间，已断开");
  }

  armStatus() {
    if (!this.statusEnabled) return;
    this.paintStatus();
    this.statusTimer = setInterval(() => this.paintStatus(), STATUS_MS);
  }

  bindProcessSignals() {
    if (!this.bindSignals) return;
    this._onSignal = () => this.shutdown("已断开");
    process.on("SIGINT", this._onSignal);
    process.on("SIGBREAK", this._onSignal);
    process.on("SIGHUP", this._onSignal);
    process.on("SIGTERM", this._onSignal);
  }

  unbindProcessSignals() {
    if (!this._onSignal) return;
    process.off("SIGINT", this._onSignal);
    process.off("SIGBREAK", this._onSignal);
    process.off("SIGHUP", this._onSignal);
    process.off("SIGTERM", this._onSignal);
    this._onSignal = null;
  }

  clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (this.bootFallbackTimer) {
      clearTimeout(this.bootFallbackTimer);
      this.bootFallbackTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    // P9 B：窗口关闭/退出时停掉反向同步扫描
    this.stopRescan();
    if (this.libraryTimer) {
      clearTimeout(this.libraryTimer);
      this.libraryTimer = null;
    }
    for (const entry of this.claimGraces.values()) clearTimeout(entry.timer);
    this.claimGraces.clear();
  }

  connect() {
    if (this.closing) return;
    let WS = this.WebSocketImpl;
    if (!WS) {
      try {
        WS = require("ws");
      } catch (e) {
        this.writeOut("无法加载 ws：" + (e && e.message ? e.message : e));
        this.scheduleReconnect();
        return;
      }
    }
    let ws;
    try {
      ws = new WS(this.relay);
    } catch (e) {
      this.writeOut("连接失败：" + (e && e.message ? e.message : e));
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    const onOpen = () => {
      if (this.ws !== ws || this.closing) return;
      this.connected = true;
      this.reconnecting = false;
      this.backoff = RECONNECT_MIN;
      this.lastSeen = Date.now();
      this.paintStatus();
      if (this.deviceKeys && this.deviceId) {
        this.pendingClientNonce = newClientNonce();
        this.send(attachKeyAuthFrame({ deviceId: this.deviceId, keys: this.deviceKeys, platform: this.platform, clientNonce: this.pendingClientNonce }));
      } else {
        this.send(attachAuthFrame({ token: this.token, deviceId: this.deviceId, deviceToken: this.deviceToken, platform: this.platform }));
      }
    };
    const onMessage = (data) => {
      if (this.ws !== ws) return;
      this.lastSeen = Date.now();
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      this.handleMessage(frame);
    };
    const onClose = () => {
      if (this.ws !== ws) return;
      this.onSocketClose();
    };
    const onAlive = () => {
      if (this.ws === ws) this.lastSeen = Date.now();
    };
    if (typeof ws.on === "function") {
      ws.on("open", onOpen);
      ws.on("message", onMessage);
      ws.on("ping", onAlive);
      ws.on("pong", onAlive);
      ws.on("close", onClose);
      ws.on("error", () => {
        try {
          ws.close();
        } catch {}
      });
    } else {
      ws.onopen = onOpen;
      ws.onmessage = (ev) => onMessage(ev && ev.data !== undefined ? ev.data : ev);
      ws.onclose = onClose;
      ws.onerror = () => {
        try {
          ws.close();
        } catch {}
      };
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.closing) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX);
    this.reconnecting = true;
    this.paintStatus();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  onSocketClose() {
    this.connected = false;
    this.authed = false;
    this.ws = null;
    // 断线后房间列表立刻失效：不清的话重连前还按旧状态判断"已在运行"
    this.onlineRooms = [];
    if (this.launchWaiters.size) this.abandonLaunchWaiters();
    // 还没等到 room_list 就断了：兜底定时器不能在断线期间拿空列表去拉起，等下次认证再挂
    if (this.bootFallbackTimer) {
      clearTimeout(this.bootFallbackTimer);
      this.bootFallbackTimer = null;
    }
    if (this.closing) return;
    this.scheduleReconnect();
  }

  armLiveness() {
    if (this.livenessTimer) return;
    this.lastTick = Date.now();
    this.livenessTimer = setInterval(() => this.checkLiveness(), LIVENESS_TICK_MS);
    // 前台窗口靠到期定时器撑住进程，这个不必再撑
    if (typeof this.livenessTimer.unref === "function") this.livenessTimer.unref();
  }

  /** 每 LIVENESS_TICK_MS 跑一次；返回判定结果给测试看 */
  checkLiveness(now = Date.now()) {
    const prev = this.lastTick || now;
    this.lastTick = now;
    if (this.closing || !this.ws || !this.connected) return "idle";
    if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
      this.dropConnection(`定时器晚了 ${Math.round((now - prev) / 1000)}s，像是刚从睡眠中醒来`);
      return "wake";
    }
    const silent = now - (this.lastSeen || now);
    if (silent >= SILENCE_DEAD_MS) {
      this.dropConnection(`${Math.round(silent / 1000)}s 没收到 relay 的任何消息`);
      return "dead";
    }
    if (silent >= SILENCE_PING_MS && typeof this.ws.ping === "function") {
      try {
        this.ws.ping();
      } catch {}
      return "ping";
    }
    return "ok";
  }

  /** 丢掉疑似半开的连接：terminate 不等 close 握手（半开时永远等不到），立刻按断线处理，退避从头算 */
  dropConnection(why) {
    const ws = this.ws;
    if (!ws) return;
    this.writeOut(`连接没有响应（${why}），重连`);
    this.ws = null;
    try {
      if (typeof ws.terminate === "function") ws.terminate();
      else ws.close();
    } catch {}
    this.backoff = RECONNECT_MIN;
    this.onSocketClose();
  }

  /** 设备一上线就读本机 pi 会话目录。失败只记一行，不影响窗口本身。 */
  scheduleLibrary() {
    if (this.libraryTimer) clearTimeout(this.libraryTimer);
    this.libraryTimer = setTimeout(() => {
      this.libraryTimer = null;
      this.publishLibrary();
    }, 400);
  }

  /** 本机会话根目录：一律认 PI_CODING_AGENT_SESSION_DIR（与扩展、pi 同一口径，P9 §4.5.2）。 */
  sessionRoot() {
    return sessionRootFromEnv();
  }

  /**
   * Crypto Phase 3: the ACK this window can seal session archives with, as
   * a 32-byte Buffer, or null when the device holds no content key. A fresh
   * read of the key file wins over the startup snapshot: the extension may
   * have received the account ACK (content_key_grant) and persisted it after
   * this window started, and the file is the shared source of truth. A
   * missing or unreadable file falls back to the snapshot; a stored value
   * that is not a 32-byte key counts as "no ACK" (legacy plaintext form).
   */
  archiveAckKey() {
    let keys = this.deviceKeys;
    if (this.keyFilePath) {
      try {
        keys = loadDeviceKeys(this.keyFilePath) || keys;
      } catch {
        // A broken key file was already reported loudly at startup; sealing
        // simply falls back to whatever the snapshot holds.
      }
    }
    const b64 = accountAckOf(keys, this.accountId);
    if (!b64) return null;
    const buf = Buffer.from(b64, "base64");
    return buf.length === 32 ? buf : null;
  }

  /** session_archive payloads leave sealed whenever this device holds the account ACK. */
  archiveWire(archive) {
    return archiveWireBody(archive, this.archiveAckKey());
  }

  /** session_manifest rows leave with sealed previews whenever this device holds the account ACK. */
  manifestWire(archive) {
    return manifestWireRow(archive, this.archiveAckKey());
  }

  publishLibrary() {
    if (!this.authed || !this.deviceId) return;
    const root = this.sessionRoot();
    let files = [];
    try {
      files = listSessionFiles(root);
    } catch (e) {
      this.writeOut("读取本地会话目录失败：" + (e && e.message ? e.message : e));
      return;
    }
    const sessions = [];
    const archives = [];
    /** P9 B：记住这次发出去的 id 与 mtime，反向扫描据此判断"删了/新出现/改了" */
    const ids = new Set();
    const mtimes = new Map();
    for (const file of files) {
      const fallbackId = sessionIdFromFileName(file);
      try {
        const archive = readArchive(file);
        if (!archive.id) continue;
        sessions.push(this.manifestWire(archive));
        archives.push(archive);
        ids.add(String(archive.id));
        try {
          mtimes.set(String(archive.id), fs.statSync(file).mtimeMs);
        } catch {}
      } catch (e) {
        this.writeOut("跳过会话文件 " + file + "：" + (e && e.message ? e.message : e));
        // P1-4：读不出正文也要进清单（最小行），否则 relay 对账会误打成"设备已删"。
        if (!fallbackId) continue;
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(file).mtimeMs;
        } catch {}
        sessions.push(fallbackManifestRow(file, fallbackId, mtimeMs));
        ids.add(fallbackId);
        mtimes.set(fallbackId, mtimeMs);
      }
    }
    this.publishedIds = ids;
    this.publishedMtimes = mtimes;
    // scope/root：这是 attach 窗口发的设备级全量清单，relay 据此只给 root 下的行打墓碑
    const sentManifest = this.send({
      type: "session_manifest",
      deviceId: this.deviceId,
      full: true,
      scope: "device",
      root,
      updatedAt: Date.now(),
      sessions,
    });
    if (!sentManifest) return;
    let index = 0;
    const step = () => {
      if (!this.authed) return;
      const archive = archives[index++];
      if (!archive) {
        this.writeOut("已同步 " + archives.length + " 个本地会话");
        return;
      }
      this.send({ type: "session_archive", deviceId: this.deviceId, session: this.archiveWire(archive) });
      // P1-1：全量补正文也算"这个会话最近发过正文"，10 分钟内不再重复
      this.archiveSentAt.set(String(archive.id), Date.now());
      setTimeout(step, 30);
    };
    step();
  }

  /**
   * P9 B 反向同步：auth 成功后启动，shutdown 时停。
   * 每 ${libraryRescanMs}ms 扫一次会话根目录：删掉的发 removed；新出现/改动过的补清单行。
   * P1-1：**改动只发清单行**（元数据，几十字节）；正文（session_archive，最大约 200KB，
   * relay 会广播给每个网页）只在两种情况下补：新出现的会话、或当前没有在线房间的会话，
   * 且同一个会话 10 分钟内最多补一次——在线会话靠房间正文看，不需要再推全文。
   */
  startRescan() {
    if (this.rescanTimer) return;
    this.rescanTimer = setInterval(() => {
      void this.rescanOnce();
    }, this.libraryRescanMs);
    if (typeof this.rescanTimer.unref === "function") this.rescanTimer.unref();
  }

  stopRescan() {
    if (!this.rescanTimer) return;
    clearInterval(this.rescanTimer);
    this.rescanTimer = null;
  }

  async rescanOnce() {
    if (!this.authed || !this.deviceId) return;
    let files = [];
    try {
      files = listSessionFiles(this.sessionRoot());
    } catch {
      return;
    }
    /** 这一次磁盘上有的：文件名里的 id -> { file, mtimeMs } */
    const now = new Map();
    for (const file of files) {
      const id = sessionIdFromFileName(file);
      if (!id) continue;
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      now.set(id, { file, mtimeMs: st.mtimeMs });
    }
    const removed = [];
    for (const id of [...this.publishedIds]) if (!now.has(id)) removed.push(id);
    if (removed.length) this.sendRemoved(removed);
    const nowAt = Date.now();
    const onlineIds = new Set((this.onlineRooms || []).map((room) => String(room && room.id)));
    for (const [id, info] of now) {
      // P9 第 2 轮审查 BUG-4：有在线房间的会话由扩展本来就会上报（正文走房间实时流），
      // 扫描直接跳过——否则正在跑的大会话每 30s 被整份 readFileSync 一遍、解析一遍，解析完却不发。
      if (onlineIds.has(id)) continue;
      const known = this.publishedIds.has(id);
      if (known && this.publishedMtimes.get(id) === info.mtimeMs) continue;
      // 先只看 stat 判断有没有变化；确定要发才读正文（上面 mtime 相等已经跳过大多数情况）。
      let archive = null;
      try {
        archive = readArchive(info.file);
      } catch {
        // 正文暂时读不了（正在写入/权限）：保留已登记状态、不更新 mtime，下一轮再试；
        // 绝不能在这里把它当"已删"，否则 relay 会清掉服务器副本。
        continue;
      }
      if (!archive.id) continue;
      this.publishedIds.add(id);
      this.publishedMtimes.set(id, info.mtimeMs);
      // 改动 → 只发清单行（元数据），不发正文（P1-1 手机流量）。扫描行去掉 active：
      // manifestRow 默认 active:false，会把运行中会话在索引里的活动位清掉（BUG-4）。
      const row = this.manifestWire(archive);
      delete row.active;
      this.send({
        type: "session_manifest",
        deviceId: this.deviceId,
        full: false,
        updatedAt: nowAt,
        sessions: [row],
      });
      const last = this.archiveSentAt.get(id) || 0;
      if (known && nowAt - last < ARCHIVE_RESEND_MS) continue;
      this.send({ type: "session_archive", deviceId: this.deviceId, session: this.archiveWire(archive) });
      this.archiveSentAt.set(id, nowAt);
    }
  }

  /** 告诉 relay 这些会话已经不在了（P9 B）：先从反向同步账本里删掉，再发一条否定清单。 */
  sendRemoved(ids) {
    const gone = (Array.isArray(ids) ? ids : []).map((id) => String(id)).filter(Boolean);
    if (!gone.length) return;
    for (const id of gone) {
      this.publishedIds.delete(id);
      this.publishedMtimes.delete(id);
      this.archiveSentAt.delete(id);
    }
    this.send({
      type: "session_manifest",
      deviceId: this.deviceId,
      full: false,
      updatedAt: Date.now(),
      sessions: [],
      removed: gone,
    });
  }

  send(obj) {
    if (!this.ws || typeof this.ws.send !== "function") return false;
    if (this.ws.readyState != null && this.ws.readyState !== 1) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  handleMessage(frame) {
    if (!frame || typeof frame.type !== "string") return;
    if (frame.type === "auth_challenge") {
      // 钥模式才作答：用 DIK 对挑战签名回 auth_response。材料不合口径就别乱回——
      // 不作答等 relay 的鉴权截止关连接（与扩展同口径），错误会在 auth 失败路径上显形
      if (this.deviceKeys && this.pendingClientNonce) {
        try {
          this.send({ type: "auth_response", sig: signAuthResponse(this.deviceKeys, this.deviceId, frame.nonce, this.pendingClientNonce) });
        } catch (e) {
          this.writeOut("鉴权挑战应答失败（本机钥不可用）：" + (e && e.message ? e.message : e));
        }
      }
      return;
    }
    if (frame.type === "auth_result") {
      if (!frame.ok) {
        const reason = "relay 鉴权失败：" + (frame.error || "token 不正确");
        const repair = frame.code === "device_revoked" || frame.code === "device_mismatch" || ((this.deviceToken || this.deviceKeys) && frame.code === "auth_failed");
        this.shutdown(repair ? `${reason}。在网页上生成配对码后运行：${pairHint(this.platform)}` : reason, 1);
        return;
      }
      this.authed = true;
      this.authMode = typeof frame.auth === "string" ? frame.auth : null;
      // 首次认证写状态文件；重连时只在文件不在或仍归本窗口时重写，
      // 不把别的窗口写下的状态（它的 pid / expiresAt）抢回来
      if (!this.stateWritten || this.ownsStateFile() || !fs.existsSync(this.attachFile)) {
        this.writeState();
        this.stateWritten = true;
      }
      this.send(this.registerFrame());
      this.paintStatus();
      this.scheduleLibrary();
      // P9 B：反向同步定时器跟着认证走（shutdown 时停；断线期间 rescanOnce 自己会跳过）
      this.startRescan();
      if (!this.booted) {
        this.booted = true;
        // 等第一份 room_list 到了再拉起目录/重启组件更新后的 pi：此刻 onlineRooms 还是空的，
        // 既会把已在跑的 pi 再起一份，也会让组件更新后的重启看不到在线房间并与 bootDirs 竞态。
        this.pendingBoot = !!(this.dirs && this.dirs.length);
      }
      if ((this.pendingBoot || this.pendingComponentUpdatePiRestart) && !this.bootFallbackTimer) {
        const fallbackMs = this.pendingBoot ? 3000 : 300;
        this.bootFallbackTimer = setTimeout(() => {
          this.bootFallbackTimer = null;
          if (!this.authed) return;
          if (this.pendingBoot) {
            this.pendingBoot = false;
            void this.bootDirs();
          } else if (this.pendingComponentUpdatePiRestart) {
            void this.consumeComponentUpdatePiRestart();
          }
        }, fallbackMs);
      }
      return;
    }
    if (frame.type === "device_replaced") {
      this.shutdown("另一个窗口已开启");
      return;
    }
    if (frame.type === "room_list") {
      this.observeRooms(frame.rooms);
      this.paintStatus();
      if (this.bootFallbackTimer) {
        clearTimeout(this.bootFallbackTimer);
        this.bootFallbackTimer = null;
      }
      if (this.pendingBoot) {
        this.pendingBoot = false;
        void this.bootDirs();
      } else if (this.pendingComponentUpdatePiRestart) {
        void this.consumeComponentUpdatePiRestart();
      }
      return;
    }
    if (frame.type === "command") {
      // P9 §4.5.3：按命令名分派；不认识的也要回结果，否则 relay 只能白等到超时
      const name = String(frame.command || "");
      if (name === "harness_start") return void this.onHarness(frame);
      if (name === "delete_session") return void this.onDeleteSession(frame);
      if (name === "rename_session_file") return void this.onRenameSessionFile(frame);
      if (name === "export_session_file") return void this.onExportSessionFile(frame);
      if (name === "fork_session_file") return void this.onForkSessionFile(frame);
      if (name === "list_dirs") return void this.onListDirs(frame);
      if (name === "get_file") return void this.onGetFile(frame);
      // System operations: device-level, reachable with no active session.
      if (name === "get_host_diag") return void this.onHostDiag(frame);
      if (name === "get_pi_update_info") return void this.onPiUpdateInfo(frame);
      if (name === "get_operation_status") return void this.onOperationStatus(frame);
      if (name === "harness_restart") return void this.onHarnessRestart(frame);
      if (name === "update_pi") return void this.onUpdatePi(frame);
      if (name === "restart_host") return void this.onRestartHost(frame);
      if (name === "update_components") return void this.onUpdateComponents(frame);
      // Device-level configuration fallback (reachable with no active session, and direct prevent-sleep control).
      if (name === "get_settings") return void this.onGetSettings(frame);
      if (name === "settings_set") return void this.onSettingsSet(frame);
      if (name === "get_models_config") return void this.onGetModelsConfig(frame);
      if (name === "get_available_models") return void this.onGetAvailableModels(frame);
      if (name === "get_provider_auth") return void this.onGetProviderAuth(frame);
      if (name === "upsert_model_provider") return void this.onUpsertModelProvider(frame);
      if (name === "delete_model_provider") return void this.onDeleteModelProvider(frame);
      if (name === "upsert_provider_model") return void this.onUpsertProviderModel(frame);
      if (name === "upsert_provider_models") return void this.onUpsertProviderModels(frame);
      if (name === "delete_provider_model") return void this.onDeleteProviderModel(frame);
      if (name === "fetch_provider_models") return void this.onFetchProviderModels(frame);
      if (name === "get_mcp_servers") return void this.onGetMcpServers(frame);
      if (name === "upsert_mcp_server") return void this.onUpsertMcpServer(frame);
      if (name === "toggle_mcp_server") return void this.onToggleMcpServer(frame);
      if (name === "delete_mcp_server") return void this.onDeleteMcpServer(frame);
      if (name === "get_prevent_sleep") return void this.onGetPreventSleep(frame);
      if (name === "set_prevent_sleep") return void this.onSetPreventSleep(frame);
      this.reply(frame.id, { ok: false, code: "unknown_command", error: "这台设备的连接窗口不支持 " + name });
      return;
    }
    if (frame.type === "error" && frame.code === "unknown_type") {
      if (!this._unknownLogged) {
        this._unknownLogged = true;
        this.writeOut("relay 尚未识别设备帧（窗口仍保持，待 relay 升级）：" + (frame.message || ""));
      }
    }
  }

  /**
   * Terminal 拉起后等会话上线。resolve({roomId}) 表示成功；resolve({failed}) 表示失败/超时。
   * 没有等待上限（或不是 Terminal）时返回 null，保持原来的"立刻 started"。
   */
  armLaunchWaiter(kind, key, timeoutMs, options = {}) {
    if (!(timeoutMs > 0) || !key) return null;
    const waiter = { kind, key, resolve: null };
    let timer = null;
    const promise = new Promise((resolve) => {
      waiter.resolve = (value) => {
        if (!this.launchWaiters.has(waiter)) return;
        this.launchWaiters.delete(waiter);
        if (timer) clearTimeout(timer);
        resolve(value);
      };
    });
    timer = setTimeout(() => {
      if (options.timeoutIsFailure) {
        // Windows 新控制台：start 返回 0 只代表控制台开了，pi 没装/启动失败时房间永远不会上线。
        // 超时按失败回馈并释放占用，让用户能立刻重试；稍后真上线了仍可在网页看到房间。
        waiter.resolve({ failed: options.timeoutMessage || `${Math.round(timeoutMs / 1000)} 秒内没看到会话上线` });
        return;
      }
      // 软超时：open 已经成功，Terminal 可能只是还没跑起来。绝不删脚本、绝不清占用——
      // 删了脚本 Terminal 会打不开，清了占用用户重试会起第二份 pi。占用另由 claimGrace 回收。
      waiter.resolve({ pending: true });
    }, timeoutMs);
    this.launchWaiters.add(waiter);
    return { promise, fail: (why) => waiter.resolve({ failed: why }) };
  }

  /** room_list 到了：把对应的等待者兑现成成功，带上房间 id 让网页直接切过去 */
  settleLaunchWaiters(online) {
    for (const waiter of [...this.launchWaiters]) {
      const hit = waiter.kind === "session"
        ? online.find((r) => String(r.id) === waiter.key)
        : online.find((r) => normalizeDir(r.cwd, this.platform) === waiter.key);
      if (hit) waiter.resolve({ roomId: hit.id ? String(hit.id) : null });
    }
  }

  /** 连接断了/窗口要关了：等不到结果，但也不能删脚本或清占用（pi 可能已经起来） */
  abandonLaunchWaiters() {
    for (const waiter of [...this.launchWaiters]) waiter.resolve({ pending: true });
  }

  /** 软超时后 30s 还没看到房间，才释放占用（脚本不删）：目录不会被锁 10 分钟，又给冷启动留了余量 */
  scheduleClaimGrace(plan) {
    const sessionKey = plan.sessionId ? String(plan.sessionId) : "";
    const cwdKey = plan.sessionId ? "" : normalizeDir(plan.cwd, this.platform);
    const mapKey = sessionKey ? `session:${sessionKey}` : `cwd:${cwdKey}`;
    const claim = sessionKey ? this.spawnedBySession.get(sessionKey) : this.spawnedByCwd.get(cwdKey);
    if (!claim) return;
    const timer = setTimeout(() => {
      this.claimGraces.delete(mapKey);
      // 身份校验：这期间占用可能已被新一次拉起替换，不能删别人的
      const current = sessionKey ? this.spawnedBySession.get(sessionKey) : this.spawnedByCwd.get(cwdKey);
      if (current !== claim) return;
      if (sessionKey) this.spawnedBySession.delete(sessionKey);
      else {
        this.spawnedByCwd.delete(cwdKey);
        this.seenOnline.delete(cwdKey);
      }
      this.writeOut(`${Math.round(this.claimGraceMs / 1000)} 秒内没看到会话上线，已释放占用；稍后房间出现仍可正常使用`);
    }, this.claimGraceMs);
    if (typeof timer.unref === "function") timer.unref();
    this.claimGraces.set(mapKey, { timer, claim });
  }

  observeRooms(rooms) {
    const list = Array.isArray(rooms) ? rooms.filter(Boolean) : [];
    const tagged = list.some((r) => r.deviceId);
    const mine = tagged ? list.filter((r) => String(r.deviceId) === String(this.deviceId)) : list;
    const online = mine.filter((r) => r.online);
    const onlineCwd = new Set(online.map((r) => normalizeDir(r.cwd, this.platform)).filter(Boolean));
    for (const r of online) if (r && r.id != null) this.spawnedBySession.delete(String(r.id));
    for (const cwd of [...this.spawnedByCwd.keys()]) {
      if (onlineCwd.has(cwd)) {
        const room = online.find((r) => normalizeDir(r.cwd, this.platform) === cwd);
        const rec = this.spawnedByCwd.get(cwd);
        if (rec && room && room.id) rec.roomId = String(room.id);
        this.seenOnline.add(cwd);
      } else if (this.seenOnline.has(cwd)) {
        const rec = this.spawnedByCwd.get(cwd);
        // B-4: relay room state flaps during reconnect churn; an adopted pi
        // that is still alive in tmux keeps its claim (only its room id is
        // stale), so a later launch cannot spawn a twin beside it.
        if (rec && rec.adopted && rec.tmuxSession && this.claimAlive(rec)) {
          rec.roomId = null;
          this.seenOnline.delete(cwd);
        } else {
          this.spawnedByCwd.delete(cwd);
          this.seenOnline.delete(cwd);
        }
      }
    }
    this.onlineRooms = online;
    if (this.launchWaiters.size) this.settleLaunchWaiters(online);
    // 房间在宽限期内上线了：取消对应占用的回收计时器（否则 30s 后会把正在用的占用删掉）
    if (this.claimGraces.size) {
      for (const [key, entry] of [...this.claimGraces]) {
        const hit = key.startsWith("session:")
          ? online.find((r) => String(r.id) === key.slice("session:".length))
          : online.find((r) => normalizeDir(r.cwd, this.platform) === key.slice("cwd:".length));
        if (!hit) continue;
        clearTimeout(entry.timer);
        this.claimGraces.delete(key);
      }
    }
  }

  findOnline(cwd) {
    const key = normalizeDir(cwd, this.platform);
    if (!key) return null;
    return this.onlineRooms.find((r) => normalizeDir(r.cwd, this.platform) === key) || null;
  }

  async bootDirs() {
    // B-4: reclaim pis a previous window left running before launching
    // anything, so a restart never spawns an empty twin beside a live pi.
    this.adoptLivePi();
    // Serialize any boot-completed component-update pi restart BEFORE launching
    // dirs so bootDirs() and restartAllLaunchedPi() never race on this.launch()
    // and newly-launched pis are never immediately restarted. When dirs is empty,
    // keep the restart asynchronous so callers awaiting bootDirs() can inspect
    // the in-flight running operation status.
    if (this.pendingComponentUpdatePiRestart) {
      const restartPromise = this.consumeComponentUpdatePiRestart();
      if (restartPromise && this.dirs && this.dirs.length) await restartPromise;
    }
    for (const dir of this.dirs) {
      const result = await this.launch({ cwd: dir, source: "cli" });
      if (!result.ok) this.writeOut(result.error || "启动失败：" + displayPathOf(dir));
      else if (result.status === "already_running") this.writeOut("已在运行，不另起：" + displayPathOf(dir));
      else this.writeOut("已拉起：" + displayPathOf(dir));
    }
  }

  /**
   * Consume the pi-restart follow-up a boot-completed component update left
   * pending. Triggered once the first room_list arrives after registration (or
   * via bootDirs / the fallback timer if no room_list arrives). The
   * check-and-clear is synchronous: whichever path gets here first wins, the
   * other one no-ops.
   */
  consumeComponentUpdatePiRestart() {
    if (!this.pendingComponentUpdatePiRestart) return null;
    this.pendingComponentUpdatePiRestart = false;
    return this.restartPiAfterComponentUpdate();
  }

  async onHarness(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const result = await this.launch({ cwd: args.cwd, sessionId: args.sessionId, source: "remote" });
    this.reply(frame && frame.id, result);
  }

  /**
   * command_result 帧。P9 §4.5.4：把 result.data 里的字段并进 frame.data
   * （删除要带 method、list_dirs 要带 root/entries，只写 ok/status/roomId 不够）。
   */
  reply(id, result) {
    const src = result && typeof result === "object" ? result : {};
    const extra = src.data && typeof src.data === "object" && !Array.isArray(src.data) ? src.data : {};
    const ok = !!src.ok;
    const frame = { type: "command_result", id, deviceId: this.deviceId, ok };
    if (ok) {
      frame.status = src.status;
      if (src.roomId) frame.roomId = src.roomId;
      frame.data = { ...extra, ok: true, status: src.status };
      if (src.roomId) frame.data.roomId = src.roomId;
    } else {
      frame.error = src.error || "执行失败";
      if (src.code) frame.code = src.code;
      frame.data = { ...extra, ok: false, error: frame.error };
      if (src.code) frame.data.code = src.code;
    }
    this.send(frame);
  }

  /**
   * P9 B：设备级删除会话（不经过 pi 进程，项目里没 pi 也能删）。
   * 原则：网络上传来的路径一律不信，只按 sessionId 在自己的会话根目录里找文件；
   * realpath 之后必须在 realpath(root) 内（防符号链接逃逸）；动作和 pi 一样（trash 优先）。
   */
  async onDeleteSession(frame) {
    const sessionId = String((frame.args && frame.args.sessionId) || "").trim();
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "会话 id 不合法" });
    }
    // 和 pi 一样：正在用的会话不能删（本机在线房间 = 有 pi 开着它）
    if ((this.onlineRooms || []).some((room) => String(room && room.id) === sessionId)) {
      return this.reply(frame.id, { ok: false, code: "session_running", error: "会话正在运行，不能删除" });
    }
    const root = this.sessionRoot();
    const file = findSessionFileAnywhere(root, sessionId, this.platform);
    if (!file) {
      // P1-3：relay 会带索引里的 pathHint。提示指向的文件真实存在、文件名对得上这个 id，
      // 但 realpath 不在会话根目录里（pi 用了自定义会话目录）→ 明确回 session_outside_root，
      // 不发 removed、不清服务器副本（设备上的文件还在，让用户去 pi 里删）。
      const hint = frame.args && typeof frame.args.pathHint === "string" ? frame.args.pathHint.trim() : "";
      if (hint && this.pathHintOutsideRoot(hint, sessionId, root)) {
        const message = (PROTOCOL.errors.session_outside_root && PROTOCOL.errors.session_outside_root.message) || "这个会话不在设备的会话目录里，请在 pi 里删除";
        return this.reply(frame.id, { ok: false, code: "session_outside_root", error: message });
      }
      // 真的不在了也算成功（幂等）：顺手让 relay 把服务器上的副本清掉
      this.sendRemoved([sessionId]);
      return this.reply(frame.id, { ok: true, status: "already_deleted", data: { method: null } });
    }
    let realFile;
    let realRoot;
    try {
      realFile = fs.realpathSync.native(file);
      realRoot = fs.realpathSync.native(root);
    } catch (e) {
      return this.reply(frame.id, { ok: false, code: "internal", error: "读取会话路径失败：" + (e && e.message ? e.message : e) });
    }
    if (!insideDir(realFile, realRoot, this.platform)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "会话路径越界" });
    }
    const response = deleteLikePi(file, this.platform);
    if (!response.ok) return this.reply(frame.id, { ok: false, code: "internal", error: response.error });
    this.writeOut("已删除会话 " + sessionId + "（" + response.method + "）");
    this.sendRemoved([sessionId]);
    this.reply(frame.id, { ok: true, status: "deleted", data: { method: response.method } });
  }

  /** 解析并校验会话文件落在本设备 sessionRoot 内（先拦越界路径再 stat，最后 realpath 防符号链接逃逸）。 */
  resolveSessionFileInRoot(rawPath) {
    const raw = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!raw) return { ok: false, code: "bad_args", error: "缺少 sessionPath" };
    if (unsafePath(raw, this.platform)) return { ok: false, code: "bad_args", error: "会话路径包含不允许的字符" };
    const abs = path.resolve(raw);
    if (!abs.toLowerCase().endsWith(".jsonl")) return { ok: false, code: "bad_args", error: "只支持 .jsonl 会话文件" };
    const root = this.sessionRoot();
    const rootAbs = path.resolve(root);
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      realRoot = rootAbs;
    }
    if (!insideDir(abs, rootAbs, this.platform) && !insideDir(abs, realRoot, this.platform)) {
      return { ok: false, code: "bad_args", error: "会话路径越界" };
    }
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      if (e && e.code === "ENOENT") return { ok: false, code: "not_found", error: "会话文件不存在：" + abs };
      return { ok: false, code: "internal", error: "读取会话文件失败：" + (e && e.message ? e.message : e) };
    }
    if (!st.isFile()) return { ok: false, code: "bad_args", error: "不是普通会话文件：" + abs };
    let realFile;
    try {
      realFile = fs.realpathSync.native(abs);
    } catch (e) {
      return { ok: false, code: "internal", error: "读取会话路径失败：" + (e && e.message ? e.message : e) };
    }
    if (!insideDir(realFile, realRoot, this.platform)) {
      return { ok: false, code: "bad_args", error: "会话路径越界" };
    }
    return { ok: true, file: abs, realFile };
  }

  /** 文件操作改完会话后立刻向 relay 补一条增量清单+正文并调度全量重扫，避免 UI 等 30 秒。 */
  pushSessionFileUpdate(res) {
    if (!res) return null;
    const wireSession = res.archive ? this.manifestWire(res.archive) : res.session;
    if (wireSession) {
      this.send({
        type: "session_manifest",
        deviceId: this.deviceId,
        full: false,
        updatedAt: Date.now(),
        sessions: [wireSession],
      });
    }
    if (res.archive) {
      this.send({
        type: "session_archive",
        deviceId: this.deviceId,
        session: this.archiveWire(res.archive),
      });
      this.archiveSentAt.set(String(res.archive.id), Date.now());
    }
    this.scheduleLibrary();
    return wireSession;
  }

  async onRenameSessionFile(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const resolved = this.resolveSessionFileInRoot(args.sessionPath);
    if (!resolved.ok) return this.reply(frame.id, { ok: false, code: resolved.code, error: resolved.error });
    const header = readSessionHeader(resolved.realFile);
    const idCandidates = new Set(
      [args.sessionId, header && header.id, sessionIdFromFileName(resolved.file)]
        .filter((v) => typeof v === "string" && v.trim())
        .map((v) => String(v).trim()),
    );
    if ((this.onlineRooms || []).some((room) => room && idCandidates.has(String(room.id)))) {
      return this.reply(frame.id, { ok: false, code: "session_running", error: "会话正在运行，不能直接改名" });
    }
    let res;
    try {
      res = renameSessionFileOnDisk(resolved.file, args.name);
    } catch (e) {
      return this.reply(frame.id, { ok: false, code: (e && e.code) || "internal", error: (e && e.message) || String(e) });
    }
    const wireSession = this.pushSessionFileUpdate(res);
    this.reply(frame.id, {
      ok: true,
      status: "renamed",
      data: {
        id: res.id,
        sessionPath: res.sessionPath,
        name: res.name,
        previousName: res.previousName,
        entryId: res.entryId,
        session: wireSession || res.session,
      },
    });
  }

  async onExportSessionFile(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const resolved = this.resolveSessionFileInRoot(args.sessionPath);
    if (!resolved.ok) return this.reply(frame.id, { ok: false, code: resolved.code, error: resolved.error });
    let res;
    try {
      res = exportSessionFileOnDisk(resolved.file, args.format, { maxBytes: args.maxBytes });
    } catch (e) {
      return this.reply(frame.id, { ok: false, code: (e && e.code) || "internal", error: (e && e.message) || String(e) });
    }
    this.reply(frame.id, {
      ok: true,
      status: "exported",
      data: {
        format: res.format,
        sessionId: res.sessionId,
        sessionPath: res.sessionPath,
        text: res.text,
        chars: res.chars,
        bytes: res.bytes,
        totalBytes: res.totalBytes,
        truncated: res.truncated,
      },
    });
  }

  async onForkSessionFile(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const resolved = this.resolveSessionFileInRoot(args.sessionPath);
    if (!resolved.ok) return this.reply(frame.id, { ok: false, code: resolved.code, error: resolved.error });
    let res;
    try {
      res = forkSessionFileOnDisk(resolved.file, {
        entryId: typeof args.entryId === "string" ? args.entryId : undefined,
        position: args.position,
      });
    } catch (e) {
      return this.reply(frame.id, { ok: false, code: (e && e.code) || "internal", error: (e && e.message) || String(e) });
    }
    const wireSession = this.pushSessionFileUpdate(res);
    const data = {
      id: res.id,
      sessionPath: res.sessionPath,
      parentSession: res.parentSession,
      cwd: res.cwd,
      name: res.name,
      firstMessage: wireSession ? wireSession.firstMessage : res.firstMessage,
      session: wireSession || res.session,
    };
    if (res.text) data.text = res.text;
    this.reply(frame.id, { ok: true, status: "forked", data });
  }

  /**
   * P1-3：pathHint 是不是"真实存在、文件名带这个 id、但 realpath 不在会话根目录里"的会话文件。
   * 只用来判定错误码，绝不按这个路径删任何东西。
   */
  pathHintOutsideRoot(hintPath, sessionId, root) {
    if (!hintPath || unsafePath(hintPath, this.platform)) return false;
    let st;
    try {
      st = fs.statSync(hintPath);
    } catch {
      return false;
    }
    if (!st.isFile()) return false;
    const name = pathApi(this.platform).basename(hintPath);
    if (name !== `${sessionId}.jsonl` && !name.endsWith(`_${sessionId}.jsonl`)) return false;
    let realHint;
    try {
      realHint = fs.realpathSync.native(hintPath);
    } catch {
      return false;
    }
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      realRoot = root;
    }
    return !insideDir(realHint, realRoot, this.platform);
  }

  /**
   * P9 C：列出浏览根目录内的子目录（只读目录名，不传文件、不传内容）。
   * 安全规则（spec §5.3.3 十条）：关闭时 browse_disabled；path 过 unsafePath + 绝对路径；
   * realpath 后必须落在某个根目录里；不递归；单层 readdir 上限 500。
   */
  onListDirs(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const roots = this.browseRoots || [];
    if (!roots.length) {
      return this.reply(frame.id, { ok: false, code: "browse_disabled", error: "这台设备没有开启文件夹浏览" });
    }
    let target = args.path == null ? "" : String(args.path).trim();
    if (!target) target = roots[0];
    if (unsafePath(target, this.platform)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "路径包含不允许的字符" });
    }
    const pApi = pathApi(this.platform);
    if (!pApi.isAbsolute(target)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "path 必须是绝对路径" });
    }
    let real;
    try {
      // realpathSync.native 才能解开 Windows 的 junction（spec §5.3.2）
      real = fs.realpathSync.native(target);
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    const root = matchedRoot(real, roots, this.platform);
    if (!root) {
      return this.reply(frame.id, { ok: false, code: "fs_outside_root", error: "不在允许浏览的范围内" });
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    if (!st.isDirectory()) {
      return this.reply(frame.id, { ok: false, code: "fs_not_dir", error: "这不是文件夹" });
    }
    const showHidden = args.showHidden === true;
    let dirents = [];
    try {
      dirents = fs.readdirSync(real, { withFileTypes: true });
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    const entries = [];
    for (const dirent of dirents) {
      const name = String((dirent && dirent.name) || "");
      if (!name) continue;
      if (name.startsWith(".") && !showHidden) continue;
      if (CONTROL_CHARS.test(name) || name.length > DIR_NAME_MAX) continue;
      const full = pApi.join(real, name);
      if (dirent.isDirectory()) {
        entries.push({ name, path: full });
        continue;
      }
      if (!dirent.isSymbolicLink()) continue;
      // 符号链接：只有指向"根目录内的目录"才收；path 写链接自己的路径（不是目标路径）
      let linked;
      try {
        linked = fs.realpathSync.native(full);
      } catch {
        continue;
      }
      let linkedStat;
      try {
        linkedStat = fs.statSync(linked);
      } catch {
        continue;
      }
      if (!linkedStat.isDirectory()) continue;
      if (!insideRoots(linked, roots, this.platform)) continue;
      entries.push({ name, path: full });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const truncated = entries.length > DIR_LIST_MAX;
    const atRoot = rootCompareKey(real, this.platform) === rootCompareKey(root, this.platform);
    this.reply(frame.id, {
      ok: true,
      status: "ok",
      data: {
        root,
        path: real,
        parent: atRoot ? null : pApi.dirname(real),
        entries: truncated ? entries.slice(0, DIR_LIST_MAX) : entries,
        truncated,
      },
    });
  }

  /** onListDirs 的读取失败映射：ENOENT/ENOTDIR/EACCES/EPERM 各有协议码。 */
  replyPathError(id, e) {
    const code = e && e.code;
    if (code === "ENOENT") return this.reply(id, { ok: false, code: "fs_not_found", error: "文件夹不存在" });
    if (code === "EACCES" || code === "EPERM") return this.reply(id, { ok: false, code: "fs_denied", error: "没有权限读取这个文件夹" });
    if (code === "ENOTDIR") return this.reply(id, { ok: false, code: "fs_not_dir", error: "这不是文件夹" });
    return this.reply(id, { ok: false, code: "internal", error: "读取文件夹失败：" + (e && e.message ? e.message : e) });
  }

  /**
   * 设备级只读文件预览（get_file）：供归档/未载入会话或无活跃扩展房间时读取本机文件。
   * 目录校验（严格监狱）：
   *   1. 带 sessionId 时用本机真实会话头里的 cwd（且如果同时给了 cwd，必须一致）
   *   2. 否则带 cwd 时必须通过 launchAllowed（projects 白名单或 browseRoots 内）
   *   3. 两者都没给时：优先匹配绝对 path 落入的允许根目录，否则退到首个白名单项目目录
   */
  async onGetFile(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const targetPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!targetPath) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "get_file 需要 path" });
    }
    const wantSessionId = typeof args.sessionId === "string" ? args.sessionId.trim() : "";
    const wantCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
    let root = "";

    if (wantSessionId) {
      let found = null;
      try {
        found = await this.sessionLookup(wantSessionId, this.projects);
      } catch {
        found = null;
      }
      if (found && !found.deleted && found.cwd) {
        if (wantCwd && normalizeDir(wantCwd, this.platform) !== normalizeDir(found.cwd, this.platform)) {
          return this.reply(frame.id, { ok: false, code: "cwd_not_allowed", error: "这个路径不在当前会话目录里" });
        }
        root = String(found.cwd);
      }
    }

    if (!root && wantCwd) {
      if (unsafePath(wantCwd, this.platform) || !this.launchAllowed(wantCwd)) {
        return this.reply(frame.id, { ok: false, code: "cwd_not_allowed", error: "这个路径不在当前会话目录里" });
      }
      root = wantCwd;
    }

    if (!root && !wantSessionId && !wantCwd) {
      const pApi = pathApi(this.platform);
      if (pApi.isAbsolute(targetPath) && !unsafePath(targetPath, this.platform)) {
        const parentDir = pApi.dirname(targetPath);
        if (this.launchAllowed(parentDir)) {
          root = matchedRoot(realDir(parentDir, this.platform), [...(this.projects || []), ...(this.browseRoots || [])], this.platform) || parentDir;
        }
      }
      if (!root && this.projects && this.projects.length > 0) {
        root = this.projects[0];
      }
    }

    if (!root) {
      return this.reply(frame.id, { ok: false, code: "not_ready", error: "当前会话没有工作目录，读不了文件" });
    }

    try {
      const data = readFileInRoot(root, targetPath, this.platform);
      this.reply(frame.id, { ok: true, status: "ok", data });
    } catch (e) {
      this.reply(frame.id, {
        ok: false,
        code: (e && e.code) || "internal",
        error: (e && e.message) ? String(e.message) : String(e),
      });
    }
  }

  /** P9 C：远程/本机拉起都认的目录——白名单，或者浏览根目录下面。 */
  launchAllowed(cwd) {
    if (cwdAllowed(cwd, this.projects, this.platform)) return true;
    if (!this.browseRoots || !this.browseRoots.length) return false;
    try {
      return insideRoots(realDir(String(cwd), this.platform), this.browseRoots, this.platform);
    } catch {
      return false;
    }
  }

  /**
   * source=remote：cwd 必须落在 projects。source=cli：本机入参目录允许不在白名单。
   * 同目录已有在线房间或本窗口刚拉起的进程 → already_running，不再起第二份。
   */
  async planLaunch({ cwd, sessionId, source }) {
    const parsed = parseHarnessArgs({ cwd, sessionId });
    if (!parsed.ok) return parsed;
    // B-4: pick up pis left running by a previous window before deciding
    // anything; relay room state alone missed them during reconnect churn.
    this.adoptLivePi();
    let targetCwd = parsed.cwd || "";
    let sessionPath = null;
    if (parsed.sessionId) {
      // sessionId 形态先按 id 找在线房间：同目录有别的会话在线，不能把用户明确要开的那个顶掉
      const byId = (this.onlineRooms || []).find((r) => String(r && r.id) === String(parsed.sessionId));
      if (byId) return { ok: true, status: "already_running", roomId: String(byId.id) };
      let found = null;
      try {
        found = await this.sessionLookup(parsed.sessionId, this.projects);
      } catch (e) {
        return { ok: false, code: "spawn_failed", error: "本机启动失败：" + (e && e.message ? e.message : e) };
      }
      if (!found || found.deleted || !found.path) {
        return { ok: false, code: "session_not_found", error: "这台设备上没有这个会话" };
      }
      targetCwd = found.cwd;
      sessionPath = found.path;
      // P9 C：会话头里的 cwd 可能来自浏览根目录（白名单外），两边规则要一致
      if (!targetCwd || (source !== "cli" && !this.launchAllowed(targetCwd))) {
        return { ok: false, code: "cwd_not_allowed", error: "该目录不在这台设备的允许列表里" };
      }
    } else if (source !== "cli" && !this.launchAllowed(targetCwd)) {
      return { ok: false, code: "cwd_not_allowed", error: "该目录不在这台设备的允许列表里" };
    }
    if (!targetCwd || unsafePath(targetCwd, this.platform) || (sessionPath && unsafePath(sessionPath, this.platform))) {
      return { ok: false, code: "spawn_failed", error: "本机启动失败：路径包含不允许的字符" };
    }
    let resolved;
    try {
      resolved = launchDir(String(targetCwd), this.platform);
    } catch {
      return { ok: false, code: "spawn_failed", error: "本机启动失败：目录无效" };
    }
    if (!this.existsDir(resolved)) {
      return { ok: false, code: "spawn_failed", error: "本机启动失败：目录不存在" };
    }
    // 只有 cwd 形态才看"同目录已有在线房间"；sessionId 形态上面已按 id 判断过，
    // 再按目录匹配会把同目录的别的会话当成"已经在跑"顶掉用户明确要开的那个
    if (!parsed.sessionId) {
      const online = this.findOnline(resolved);
      if (online) return { ok: true, status: "already_running", roomId: online.id ? String(online.id) : null };
    }
    if (parsed.sessionId) {
      // sessionId 形态只认"这个会话"自己的占用记录：同目录刚拉起别的会话，不能把它判成已在运行
      const sid = String(parsed.sessionId);
      const rec = this.spawnedBySession.get(sid);
      // B-4: an adopted claim tracks a pi verifiably alive in tmux; its age
      // says nothing (a previous window may have started it hours ago), so
      // liveness alone decides. A dead adopted claim is dropped at once.
      if (rec && rec.adopted && rec.tmuxSession) {
        if (this.claimAlive(rec)) return { ok: true, status: "already_running", roomId: null };
        this.spawnedBySession.delete(sid);
      } else if (rec && Date.now() - (rec.at || 0) < SPAWN_CLAIM_MS && this.claimAlive(rec)) {
        return { ok: true, status: "already_running", roomId: null };
      } else {
        this.spawnedBySession.delete(sid);
      }
      return { ok: true, status: "spawn", cwd: resolved, sessionPath, sessionId: sid, source: source || "remote" };
    }
    const key = normalizeDir(resolved, this.platform);
    if (key && this.spawnedByCwd.has(key)) {
      const rec = this.spawnedByCwd.get(key) || {};
      // B-4: same rule for adopted cwd claims -- liveness, not claim age.
      if (rec.adopted && rec.tmuxSession) {
        if (this.claimAlive(rec)) {
          return { ok: true, status: "already_running", roomId: rec.roomId ? rec.roomId : null };
        }
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
      } else {
        const age = Date.now() - (rec.at || 0);
        // 拉起后 pi 一直没上线（启动失败/被关掉）：超过 SPAWN_CLAIM_MS 放行重试，
        // 否则这个目录会永久返回 already_running{roomId:null}，谁都打不开。tmux 拉起的能直接查到 pi 已经退了，不用等
        if (age < SPAWN_CLAIM_MS && this.claimAlive(rec)) {
          return { ok: true, status: "already_running", roomId: rec.roomId ? rec.roomId : null };
        }
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
      }
    }
    return { ok: true, status: "spawn", cwd: resolved, sessionPath, source: source || "remote" };
  }

  async launch({ cwd, sessionId, source }) {
    // 带上协议的 harness_busy：tmux 拉起要等 pi 站稳（约 1.5 秒），撞上的机会比原来多，网页要能按码提示重试
    if (this.starting) return { ok: false, code: "harness_busy", error: "正在启动另一个会话，请稍候" };
    this.starting = true;
    try {
      const plan = await this.planLaunch({ cwd, sessionId, source });
      if (!plan.ok || plan.status !== "spawn") return plan;
      // Terminal 拉起要等房间真的上线；tmux 等它回话并看 pi 有没有当场退出
      const spawned = await this.spawnPlanned(plan);
      if (spawned && spawned.failed) return { ok: false, code: "spawn_failed", error: "本机启动失败：" + spawned.failed };
      return { ok: true, status: "started", roomId: spawned && spawned.roomId ? spawned.roomId : undefined };
    } catch (e) {
      return { ok: false, code: "spawn_failed", error: "本机启动失败：" + (e && e.message ? e.message : e) };
    } finally {
      this.starting = false;
    }
  }

  /** 返回 null 表示已拉起；异步拉起返回 Promise<{failed?}|{roomId?}>。 */
  spawnPlanned(plan) {
    if (!fs.existsSync(this.startPi)) throw new Error("找不到 " + this.startPi);
    let tmux = null;
    if (this.launcher === "tmux") {
      tmux = this.tmux();
      if (!tmux) throw new Error(`找不到 tmux（${tmuxInstallHint(this.platform)}）`);
    }
    const spec = buildSpawnSpec({
      cwd: plan.cwd,
      sessionPath: plan.sessionPath,
      startPi: this.startPi,
      platform: this.platform,
      launcher: this.launcher,
      terminalApp: this.terminalApp,
      scriptDir: this.scriptDir,
      keepFailed: !!(tmux && tmux.keepFailed),
      exitHome: this.exitHome,
      childEnv: this.childEnv,
    });
    if (spec.script) {
      // wx：同名文件已存在就失败，不顺着别人放的符号链接写
      fs.writeFileSync(spec.script.path, spec.script.text, { mode: spec.script.mode, flag: "wx" });
    }
    let released = false;
    // 没拉起来：立刻清掉占用标记，别让后续请求被 already_running 挡住
    const release = (why) => {
      if (released) return;
      released = true;
      this.writeOut("启动失败：" + why);
      if (spec.script) removeQuiet(spec.script.path);
      // 失败现场已经读过了（tmuxEarlyExit 先读窗格、再读落盘）；清掉落盘，别让下一次误读旧码
      if (spec.exitFile) removeQuiet(spec.exitFile);
      if (spec.pidFile) {
        removeQuiet(spec.pidFile);
        removeQuiet(`${spec.pidFile}.stop`);
      }
      if (plan.sessionId) {
        this.spawnedBySession.delete(String(plan.sessionId));
        return;
      }
      const k = normalizeDir(plan.cwd, this.platform);
      if (k) {
        this.spawnedByCwd.delete(k);
        this.seenOnline.delete(k);
      }
    };
    // Terminal / Windows 新控制台的拉起命令返回 0 不代表 pi 起来了：先挂好等待者，房间一上线就兑现成功
    const waiter = (spec.script || this.platform === "win32")
      ? this.armLaunchWaiter(
          plan.sessionId ? "session" : "cwd",
          plan.sessionId ? String(plan.sessionId) : normalizeDir(plan.cwd, this.platform),
          this.launchWaitMs,
          this.platform === "win32"
            ? { timeoutIsFailure: true, timeoutMessage: `${Math.max(1, Math.round(this.launchWaitMs / 1000))} 秒内没看到会话上线（窗口可能还在启动；若 pi 没装或启动失败，看新控制台里的报错）` }
            : {},
        )
      : null;
    const child = this.spawnImpl(spec.file, spec.args, spec.options);
    if (child && typeof child.unref === "function") child.unref();
    // 占用记下 tmux 会话名（或独立窗口 PID 文件）与拉起来源：之后能直接查 pi 还在不在，重启时也保留 cli/remote 权限口径
    const claimSource = plan.source || "remote";
    const claim = spec.tmuxSession
      ? { at: Date.now(), tmuxSession: spec.tmuxSession, source: claimSource }
      : { at: Date.now(), source: claimSource, ...(spec.pidFile ? { pidFile: spec.pidFile } : {}) };
    if (plan.sessionId) this.spawnedBySession.set(String(plan.sessionId), claim);
    else {
      const key = normalizeDir(plan.cwd, this.platform);
      if (key) this.spawnedByCwd.set(key, { ...claim, roomId: null });
    }
    if (spec.tmuxSession) {
      return this.watchTmuxLaunch(child, spec.tmuxSession, tmux, release).then((why) => (why ? { failed: why } : {}));
    }
    if (child && typeof child.on === "function") {
      child.on("error", (e) => {
        const why = e && e.message ? e.message : String(e);
        release(why);
        if (waiter) waiter.fail(why);
      });
      // open / cmd 立刻返回：非 0 退出就是没拉起来（找不到 Terminal、start 失败…）
      child.on("exit", (code) => {
        if (!code) return;
        const why = `${spec.file} 退出码 ${code}`;
        release(why);
        if (waiter) waiter.fail(why);
      });
    }
    if (waiter) {
      return waiter.promise.then((out) => {
        if (out && out.failed) {
          release(out.failed);
          return { failed: out.failed };
        }
        if (out && out.pending) {
          this.scheduleClaimGrace(plan);
          this.writeOut(`Terminal 已打开，但 ${Math.max(1, Math.round(this.launchWaitMs / 1000))} 秒内没看到会话上线；按已启动处理，稍后可在网页上看房间是否出现`);
          return { roomId: null, pending: true };
        }
        return { roomId: out && out.roomId ? out.roomId : null };
      });
    }
    return null;
  }

  /** tmux 版本只探一次；没找到 tmux 下次再探（装上 tmux 不用重开窗口） */
  tmux() {
    if (!this.tmuxInfo) this.tmuxInfo = probeTmux(this.spawnSyncImpl);
    return this.tmuxInfo;
  }

  /** tmux 客户端专用环境：非 UTF-8 调用方注入本机存在的 UTF-8 locale，避免 tmux 3.4 把制表符净化成下划线 */
  tmuxEnv() {
    if (this._tmuxEnv) return this._tmuxEnv;
    if (this.tmuxLocale === undefined) {
      this.tmuxLocale = tmuxLocaleOverride(this.spawnSyncImpl, this.env, this.platform);
    }
    this._tmuxEnv = tmuxEnvWithLocale(this.env, this.tmuxLocale);
    return this._tmuxEnv;
  }

  tmuxRun(args) {
    try {
      const r = this.spawnSyncImpl("tmux", args, { encoding: "utf8", timeout: 5000, env: this.tmuxEnv() });
      return r && !r.error ? r : null;
    } catch {
      return null;
    }
  }

  /** tmux 会话里的 pi 还在吗：会话没了、窗格都已退出（remain-on-exit 留的现场）都算不在；查不了按还在 */
  tmuxAlive(session) {
    const r = this.tmuxRun(["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_dead}"]);
    if (!r) return true;
    if (r.status !== 0) return false;
    return String(r.stdout || "").split("\n").some((line) => line.trim() === "0");
  }

  claimAlive(rec) {
    return !(rec && rec.tmuxSession) || this.tmuxAlive(rec.tmuxSession);
  }

  /** B-4: live pi panes on this host that an attach window launched (possibly a previous one). tmux launchers only. */
  discoverLivePi() {
    if (this.launcher !== "tmux") return [];
    const r = this.tmuxRun(["list-panes", "-a", "-F", "#{session_name}\t#{pane_current_path}\t#{pane_dead}\t#{pane_start_command}"]);
    if (!r || r.status !== 0) return [];
    return parseLivePiPanes(r.stdout);
  }

  /** B-4: adoption is limited to workspaces this window may launch itself (boot dirs / projects / browse roots). */
  adoptableCwdKey(cwd) {
    let resolved = String(cwd || "");
    try {
      resolved = realDir(resolved, this.platform);
    } catch {}
    const key = normalizeDir(resolved, this.platform);
    if (!key) return "";
    const allowed = new Set();
    for (const d of [...(this.dirs || []), ...(this.projects || [])]) {
      const raw = normalizeDir(d, this.platform);
      if (raw) allowed.add(raw);
      try {
        const real = normalizeDir(realDir(String(d), this.platform), this.platform);
        if (real) allowed.add(real);
      } catch {}
    }
    if (allowed.has(key)) return key;
    if (this.browseRoots && this.browseRoots.length) {
      try {
        if (insideRoots(resolved, this.browseRoots, this.platform)) return key;
      } catch {}
    }
    return "";
  }

  /**
   * B-4: claim the pis a previous attach window left running, so boot and
   * harness_start see them as already running instead of spawning an empty
   * twin next to the live one. Claims are marked adopted: their liveness is
   * re-checked in tmux (claimAlive), never inferred from relay room state
   * or claim age. Throttled; adoption only fills gaps, never overwrites a
   * claim this window made itself.
   */
  isBootDir(cwd) {
    if (!cwd || !Array.isArray(this.dirs) || !this.dirs.length) return false;
    let resolved = String(cwd);
    try {
      resolved = realDir(resolved, this.platform);
    } catch {}
    const key = normalizeDir(resolved, this.platform);
    if (!key) return false;
    for (const d of this.dirs) {
      if (normalizeDir(d, this.platform) === key) return true;
      try {
        if (normalizeDir(realDir(String(d), this.platform), this.platform) === key) return true;
      } catch {}
    }
    return false;
  }

  adoptLivePi() {
    const now = Date.now();
    if (now - (this._adoptAt || 0) < 1000) return 0;
    this._adoptAt = now;
    let adopted = 0;
    for (const pane of this.discoverLivePi()) {
      const key = this.adoptableCwdKey(pane.cwd);
      const source = this.isBootDir(pane.cwd) ? "cli" : "remote";
      if (key && !this.spawnedByCwd.has(key)) {
        this.spawnedByCwd.set(key, { at: now, tmuxSession: pane.tmuxSession, adopted: true, roomId: null, source });
        adopted++;
      }
      if (pane.sessionPath) {
        const sid = sessionIdFromSessionPath(pane.sessionPath);
        if (sid && !this.spawnedBySession.has(sid)) {
          this.spawnedBySession.set(sid, { at: now, tmuxSession: pane.tmuxSession, adopted: true, source });
          adopted++;
        }
      }
    }
    if (adopted) this.writeOut(`发现 ${adopted} 个仍在运行的 pi（此前窗口拉起），已认领，不会重复拉起`);
    return adopted;
  }

  /**
   * B-4: the panel count is rooms the relay reports online PLUS adopted
   * live pis the relay does not currently show -- relay room state lags
   * behind during reconnect churn, which is exactly when the count matters
   * (the incident showed "0 active" next to two live pis).
   */
  activeSessionCount() {
    const rooms = this.onlineRooms || [];
    const covered = new Set(rooms.map((r) => normalizeDir(r && r.cwd, this.platform)).filter(Boolean));
    let n = rooms.length;
    for (const [key, rec] of this.spawnedByCwd) {
      if (!rec || !rec.adopted || !rec.tmuxSession || covered.has(key)) continue;
      if (this.claimAlive(rec)) n += 1;
    }
    return n;
  }

  /**
   * tmux new-session 立刻返回：非 0 就是没开成（会话名冲突、目录没了）。开成了再等 tmuxSettleMs，
   * pi 当场就退了（找不到 pi、配置坏了）也算启动失败报回去，网页不用干等到超时。兑现为失败原因，成功为 null。
   */
  watchTmuxLaunch(child, session, tmux, release) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (why) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (why) release(why);
        resolve(why || null);
      };
      if (!child || typeof child.on !== "function") {
        finish(null);
        return;
      }
      // tmux 卡住不回话：按已拉起处理
      timer = setTimeout(() => finish(null), this.tmuxExitWaitMs);
      child.on("error", (e) => finish(e && e.code === "ENOENT" ? `找不到 tmux（${tmuxInstallHint(this.platform)}）` : (e && e.message) || String(e)));
      child.on("exit", (code) => {
        if (code) {
          finish(`tmux 退出码 ${code}`);
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => finish(this.tmuxEarlyExit(session, tmux)), this.tmuxSettleMs);
      });
    });
  }

  /** 刚拉起的 pi 已经退了就返回原因（退出码 + 窗格最后一行）；还在跑、或查不了，返回 null */
  tmuxEarlyExit(session, tmux) {
    const r = this.tmuxRun(["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_dead} #{pane_dead_status}"]);
    if (!r) return null;
    if (r.status !== 0) {
      const why = tmux && tmux.keepFailed ? "" : "；tmux 低于 3.2 留不下现场，在本机手动跑 start-pi.sh 看原因";
      // 会话已经收掉（pi 退得比 remain-on-exit 设置还快）也要读落盘码：这是 tmux 丢窗格字段时的最后兜底
      const code = readExitCode(session, this.exitHome);
      return `pi 刚起来就退出了（tmux 会话 ${session} 已结束${code == null ? "" : `，退出码 ${code}`}${why}）`;
    }
    const dead = String(r.stdout || "")
      .split("\n")
      .map((line) => line.trim().split(" "))
      .find(([flag]) => flag === "1");
    if (!dead) return null;
    // tmux 3.4 约四成概率丢 #{pane_dead_status}（按信号退出时也会空）：落盘文件兜底
    const paneCode = dead[1] == null || dead[1] === "" ? null : dead[1];
    const code = paneCode != null ? paneCode : readExitCode(session, this.exitHome);
    // 窗格一死，之前的输出常被挤进回滚区：要带上历史（-S）才抓得到
    const shot = this.tmuxRun(["capture-pane", "-p", "-J", "-S", "-200", "-t", `=${session}:`]);
    // 末行是 tmux 自己补的「Pane is dead (status N, 时间)」，跳过它取 pi 的最后一句
    const lines = shot && shot.status === 0 ? String(shot.stdout || "").split("\n").map((l) => l.trim()) : [];
    const last = lines.filter((l) => l && !/^Pane is dead\b/.test(l)).pop() || "";
    return `pi 退出了（退出码 ${code == null ? "?" : code}）${last ? "：" + last.slice(0, 160) : ""}。tmux attach -t ${session} 看现场`;
  }

  /* ================= System operations ================= */

  opsDelayImpl(milliseconds) {
    const delay = this.opsDelay || ((wait) => new Promise((resolve) => setTimeout(resolve, wait)));
    return delay(Math.max(0, Number(milliseconds) || 0));
  }

  /** Start tracking a mutating operation; returns its operationId for the accepted reply. */
  beginOperation(kind) {
    this.operationSequence += 1;
    const operationId = `op-${Date.now().toString(36)}-${this.operationSequence}`;
    this.currentOperationId = operationId;
    this.operationStatus = { state: "running", kind, phase: null, startedAt: Date.now(), finishedAt: null, detail: null, error: null };
    return operationId;
  }

  setOperationPhase(phase) {
    if (this.operationStatus.state === "running") this.operationStatus.phase = phase;
  }

  completeOperation(detail, extra) {
    this.operationStatus = {
      ...this.operationStatus,
      ...(extra || {}),
      state: "succeeded",
      phase: null,
      finishedAt: Date.now(),
      detail: detail || null,
      error: null,
    };
  }

  failOperation(error, detail, extra) {
    this.operationStatus = {
      ...this.operationStatus,
      ...(extra || {}),
      state: "failed",
      phase: null,
      finishedAt: Date.now(),
      detail: detail || null,
      error: error ? String(error) : null,
    };
  }

  /** Shared guard for every mutating operation: one operation at a time per device. */
  operationBusy(frame) {
    return this.reply(frame.id, { ok: false, code: "operation_in_progress", error: "这台设备上已有系统操作正在进行" });
  }

  /**
   * Boot completion for the pending-operation marker: a window that exited
   * with code 75 for restart_host / update_components left { kind, startedAt }
   * behind; the relaunched window turns it into the visible final status and
   * deletes the marker. update_components additionally verifies the
   * extension sync actually landed (installed copy matches the new source).
   */
  completePendingOperation() {
    let marker = null;
    try {
      marker = JSON.parse(fs.readFileSync(this.operationPendingFile, "utf8"));
    } catch {
      return;
    }
    removeQuiet(this.operationPendingFile);
    if (!marker || typeof marker !== "object") return;
    const startedAt = Number(marker.startedAt) > 0 ? Number(marker.startedAt) : null;
    if (marker.kind === "restart_host") {
      this.operationStatus = {
        state: "succeeded",
        kind: "restart_host",
        phase: null,
        startedAt,
        finishedAt: Date.now(),
        detail: "Device side restarted",
        error: null,
      };
      return;
    }
    if (marker.kind === "update_components") {
      if (!this.extensionInSync()) {
        this.operationStatus = {
          state: "failed",
          kind: "update_components",
          phase: null,
          startedAt,
          finishedAt: Date.now(),
          detail: null,
          error: "The installed extension does not match the updated source after the component update",
        };
        return;
      }
      // The files on disk are new, but pi processes launched before the
      // update still execute the extension copy they loaded at start; they
      // get a best-effort restart once this window registers
      // (consumeComponentUpdatePiRestart, also reached from bootDirs).
      // Until that attempt returns, the status deliberately stays
      // "running": restartPiAfterComponentUpdate lands the one and only
      // terminal write with the pi outcome already composed into the
      // detail, so a polling reader never adopts a terminal state whose
      // detail is still missing its pi segment.
      this.operationStatus = {
        state: "running",
        kind: "update_components",
        phase: "restarting",
        startedAt,
        finishedAt: null,
        detail: null,
        error: null,
      };
      this.pendingComponentUpdatePiRestart = true;
    }
  }

  /**
   * Best-effort follow-up of a boot-completed component update: restart
   * every launched pi so it loads the new extension. Boot completion held
   * the operation in "running" precisely so this attempt lands the one
   * and only terminal write, with the pi outcome already composed into
   * the detail — a polling reader never sees a terminal state whose
   * detail still lacks its pi segment. The component update itself
   * already succeeded, so the outcome is recorded in the status
   * detail/result only — a pi that does not come back never flips the
   * operation to failed.
   */
  async restartPiAfterComponentUpdate() {
    if (this.operationStatus.kind !== "update_components" || this.operationStatus.state !== "running") return;
    const base = `Device components updated, attach ${ATTACH_VERSION} running`;
    let detail = null;
    let summary = null;
    try {
      summary = await this.restartAllLaunchedPi();
    } catch (e) {
      detail = `${base}; the launched Pi processes could not be restarted to load the new extension: ${e && e.message ? e.message : e}`;
    }
    if (summary) {
      const total = summary.restarted + summary.failed.length;
      if (!total) {
        // No launched pi in the ledger: nothing to restart, but the status
        // must say so instead of silently implying a restart happened.
        detail = `${base}; no launched Pi processes to restart onto the new extension`;
      } else if (summary.failed.length) {
        detail = `${base}; ${summary.failed.length} of ${total} Pi processes did not restart to load the new extension: ${summary.failed[0].error}`;
      } else {
        detail = `${base}; Pi restarted to load the new extension (${summary.restarted} process${summary.restarted === 1 ? "" : "es"})`;
      }
    }
    // Nothing can interleave into a competing write here: while the
    // status is "running" every mutating command is rejected as busy.
    this.operationStatus = {
      ...this.operationStatus,
      state: "succeeded",
      phase: null,
      finishedAt: Date.now(),
      detail,
      error: null,
      ...(summary ? { result: summary } : {}),
    };
  }

  /** The extension sync destination, mirroring deploy/sync-extension.sh. */
  extensionSyncTargetPath() {
    if (this.extensionSyncFile) return this.extensionSyncFile;
    const agentRoot = String(this.env.PI_CODING_AGENT_DIR || "").trim() || path.join(os.homedir(), ".pi", "agent");
    return path.join(agentRoot, "extensions", "pi-remote-sync.ts");
  }

  /** True when the installed extension file is byte-identical to the repository source. */
  extensionInSync() {
    try {
      const source = path.join(this.deployRoot, "extension", "pi-remote-sync.ts");
      const target = this.extensionSyncTargetPath();
      if (!fs.existsSync(source) || !fs.existsSync(target)) return false;
      const sourceHash = md5File(source);
      return !!sourceHash && sourceHash === md5File(target);
    } catch {
      return false;
    }
  }

  /** EXT_VERSION read from the repository extension source (falling back to the installed copy); null when unreadable. */
  readExtensionVersion() {
    const candidates = [path.join(this.deployRoot, "extension", "pi-remote-sync.ts"), this.extensionSyncTargetPath()];
    for (const file of candidates) {
      try {
        const match = fs.readFileSync(file, "utf8").match(/EXT_VERSION\s*=\s*"([^"]+)"/);
        if (match) return match[1];
      } catch {}
    }
    return null;
  }

  /** `npm root -g` for this machine (cached); null when npm cannot answer. */
  npmGlobalRoot() {
    if (this._npmGlobalRoot !== undefined) return this._npmGlobalRoot;
    let root = null;
    try {
      const result =
        this.platform === "win32"
          ? this.spawnSyncImpl("cmd.exe", ["/c", "npm", "root", "-g"], { encoding: "utf8", timeout: 10000, windowsHide: true })
          : this.spawnSyncImpl("npm", ["root", "-g"], { encoding: "utf8", timeout: 10000 });
      if (result && !result.error && result.status === 0) {
        const line = String(result.stdout || "").trim().split(/\r?\n/)[0];
        if (line) root = line;
      }
    } catch {}
    this._npmGlobalRoot = root;
    return root;
  }

  /**
   * How the pi on this device was installed and which version is on disk.
   * Synchronous (fs + one npm probe); the registry half lives in piUpdateInfo.
   */
  detectPiInstallation() {
    if (this.opsDetectPi) return this.opsDetectPi();
    const info = findPiInfo(this.spawnSyncImpl, this.env, this.platform);
    let packageInfo = null;
    const starts = [];
    if (info && info.path && info.path !== "pi") starts.push(info.path);
    if (info && info.path === "pi") {
      const onPath = findOnPath(this.platform === "win32" ? ["pi.exe", "pi.cmd", "pi.bat", "pi"] : ["pi"], this.platform, this.env);
      if (onPath) starts.push(onPath);
    }
    for (const start of starts) {
      packageInfo = findPiPackageDir(start, this.platform);
      if (packageInfo) break;
    }
    const packageDir = packageInfo ? packageInfo.packageDir : null;
    const shimPath = npmShimPathForPackageDir(packageDir, this.platform);
    const plan = piInstallPlan({
      packageDir,
      npmGlobalRoot: this.npmGlobalRoot(),
      npmShimExists: !!shimPath && fs.existsSync(shimPath),
      platform: this.platform,
    });
    return { currentVersion: packageInfo ? packageInfo.version : null, installMethod: plan.installMethod, updatePrefix: plan.updatePrefix, packageDir, piPath: info ? info.path : "" };
  }

  /** Latest published pi version from the npm registry (device-side query). */
  async fetchLatestPiVersion() {
    const base = String(this.env.PI_REMOTE_NPM_REGISTRY || "").trim() || DEFAULT_NPM_REGISTRY_BASE;
    const url = `${base.replace(/\/+$/, "")}/${encodeURIComponent(PI_PACKAGE_NAME)}/latest`;
    const fetchJson = this.opsFetchJson || httpsGetJson;
    const json = await fetchJson(url);
    const version = json && typeof json.version === "string" ? json.version.trim() : "";
    if (!version) throw new Error("the npm registry did not return a version for " + PI_PACKAGE_NAME);
    return version;
  }

  /** get_pi_update_info payload, with the registry answer cached for PI_UPDATE_CACHE_MS. */
  async piUpdateInfo() {
    const now = Date.now();
    if (this.piUpdateCache && now - this.piUpdateCache.at < PI_UPDATE_CACHE_MS) return this.piUpdateCache.info;
    const detected = this.detectPiInstallation();
    let latestVersion = null;
    let checkError = null;
    try {
      latestVersion = await this.fetchLatestPiVersion();
    } catch (e) {
      checkError = e && e.message ? e.message : String(e);
    }
    const info = {
      currentVersion: detected.currentVersion,
      latestVersion,
      installMethod: detected.installMethod,
      updatePrefix: detected.updatePrefix || null,
      canUpdate: detected.installMethod === "npm-global" && !!latestVersion && latestVersion !== detected.currentVersion,
      checkError,
    };
    this.piUpdateCache = { at: now, info };
    return info;
  }

  async onPiUpdateInfo(frame) {
    try {
      const info = await this.piUpdateInfo();
      // The ops area reads its availability facts from this reply first:
      // get_host_diag is answered by the extension while a session is active
      // and carries none of these attach-side fields.
      this.reply(frame.id, {
        ok: true,
        status: "ok",
        data: {
          ...info,
          supervised: this.supervised,
          launchedPiCount: this.launchedPiTargets().length,
          attachVersion: ATTACH_VERSION,
        },
      });
    } catch (e) {
      this.reply(frame.id, { ok: false, code: "internal", error: "读取 Pi 更新信息失败：" + (e && e.message ? e.message : e) });
    }
  }

  /** get_operation_status payload: the attach-held operation status on its own
   *  direct route, so UI progress polling never depends on which side answers
   *  get_host_diag (the extension's fixed-shape reply has no such field). */
  onOperationStatus(frame) {
    this.reply(frame.id, { ok: true, status: "ok", data: { operationStatus: { ...this.operationStatus } } });
  }

  /**
   * Device-level diagnostics answered by attach itself (the no-session route).
   * The extension answers the same command inside a live session; the fields
   * attach owns — install method, supervision, operation status, launched pi
   * count — are reported here.
   */
  onHostDiag(frame) {
    const detected = this.detectPiInstallation();
    this.reply(frame.id, {
      ok: true,
      status: "ok",
      data: {
        piVersion: detected.currentVersion,
        nodeVersion: process.version,
        platform: platformId(this.platform),
        arch: process.arch,
        extensionVersion: this.readExtensionVersion(),
        attach: { active: true, version: ATTACH_VERSION, deviceId: this.deviceId, expiresAt: this.expiresAt },
        piInstallMethod: detected.installMethod,
        supervised: this.supervised,
        operationStatus: { ...this.operationStatus },
        launchedPiCount: this.launchedPiTargets().length,
      },
    });
  }

  configAgentDir() {
    return resolveConfigAgentDir(this.env, this.agentDir, this.explicitAgentDir);
  }

  runConfigCommand(frame, fn) {
    const onError = (e) => {
      if (e instanceof AttachCommandError) {
        this.reply(frame.id, { ok: false, code: e.code, error: e.message });
      } else {
        this.reply(frame.id, { ok: false, code: "internal", error: "设备端执行配置命令失败" });
      }
    };
    try {
      const result = fn();
      if (result && typeof result.then === "function") {
        Promise.resolve(result).then(
          (data) => this.reply(frame.id, { ok: true, status: "ok", data }),
          onError,
        );
        return;
      }
      this.reply(frame.id, { ok: true, status: "ok", data: result });
    } catch (e) {
      onError(e);
    }
  }

  async loadPiModelRegistry(agentDir) {
    const detected = typeof this.detectPiInstallation === "function" ? this.detectPiInstallation() : null;
    const pkgDir = detected && typeof detected.packageDir === "string" ? detected.packageDir : "";
    if (!pkgDir) return null;
    const entry = path.join(pkgDir, "dist", "index.js");
    if (!fs.existsSync(entry)) return null;
    const mod = await attachLoadPiModule(entry);
    if (!mod || typeof mod.ModelRuntime?.create !== "function" || typeof mod.ModelRegistry !== "function") {
      return null;
    }
    const runtime = await mod.ModelRuntime.create({
      authPath: path.join(agentDir, "auth.json"),
      modelsPath: path.join(agentDir, "models.json"),
      modelsStorePath: path.join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    const registry = new mod.ModelRegistry(runtime);
    return { runtime, registry };
  }

  onGetSettings(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const raw = attachReadJsonObjectFile(path.join(dir, "settings.json"), "settings.json").data;
      return { settings: attachRedactDeep(raw), fallbackSource: "device" };
    });
  }

  onSettingsSet(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachWriteSettingsPatch(dir, frame.args || {});
      const hasLiveRooms = this.activeSessionCount() > 0;
      return {
        ok: true,
        applied: res.applied,
        restartRequired: hasLiveRooms,
        restartReason: hasLiveRooms
          ? "运行中的 pi 从内存读取设置；写入 settings.json 将在下一次启动 pi 时生效"
          : "当前无活动 pi 会话，新开启的会话会直接读取本次保存的设置",
        reloadHint: "新会话生效；已有 pi 进程可在终端执行 /reload 或重启会话",
      };
    });
  }

  onGetModelsConfig(frame) {
    this.runConfigCommand(frame, () => attachModelsReadConfig(this.configAgentDir()));
  }

  onGetAvailableModels(frame) {
    this.runConfigCommand(frame, async () => {
      const dir = this.configAgentDir();
      const fb = attachGetAvailableModelsFallback(dir);
      let loaded = null;
      try {
        loaded = await this.loadPiModelRegistry(dir);
      } catch {
        loaded = null;
      }
      if (!loaded || !loaded.registry) return fb;
      const regAll = typeof loaded.registry.getAll === "function" ? loaded.registry.getAll() : [];
      const regAvail = typeof loaded.registry.getAvailable === "function" ? loaded.registry.getAvailable() : [];
      const allMap = new Map();
      const availMap = new Map();
      for (const raw of regAll) {
        const proj = attachProjectRegistryModel(raw);
        if (!proj) continue;
        allMap.set(`${proj.provider}\0${proj.id}`, proj);
      }
      for (const proj of fb.models) {
        const key = `${proj.provider}\0${proj.id}`;
        if (!allMap.has(key)) allMap.set(key, proj);
      }
      for (const raw of regAvail) {
        const proj = attachProjectRegistryModel(raw);
        if (!proj) continue;
        availMap.set(`${proj.provider}\0${proj.id}`, {
          ...proj,
          thinkingLevels: attachAvailableThinkingLevels(raw),
        });
      }
      for (const proj of fb.available) {
        const key = `${proj.provider}\0${proj.id}`;
        if (!availMap.has(key)) availMap.set(key, proj);
      }
      const defaultModel = attachReadDefaultModel(dir) || fb.defaultModel || null;
      const thinkingPrefs = attachReadThinkingSettings(dir);
      return {
        models: Array.from(allMap.values()),
        available: Array.from(availMap.values()),
        ...(defaultModel ? { defaultModel } : {}),
        ...thinkingPrefs,
      };
    });
  }

  onGetProviderAuth(frame) {
    this.runConfigCommand(frame, async () => {
      const dir = this.configAgentDir();
      const fb = attachGetProviderAuthFallback(dir);
      let loaded = null;
      try {
        loaded = await this.loadPiModelRegistry(dir);
      } catch {
        loaded = null;
      }
      if (!loaded || !loaded.registry) return fb;
      const reg = loaded.registry;
      const rt = loaded.runtime;
      const regAll = typeof reg.getAll === "function" ? reg.getAll() : [];
      const registeredIds = new Set(typeof reg.getRegisteredProviderIds === "function" ? reg.getRegisteredProviderIds() : []);
      const modelCounts = new Map();
      for (const raw of regAll) {
        if (!attachIsObject(raw) || typeof raw.provider !== "string" || !raw.provider) continue;
        modelCounts.set(raw.provider, (modelCounts.get(raw.provider) || 0) + 1);
      }
      const fbById = new Map(fb.providers.map((p) => [p.id, p]));
      const orderedIds = [];
      const seen = new Set();
      for (const p of fb.providers) {
        if (!seen.has(p.id)) {
          seen.add(p.id);
          orderedIds.push(p.id);
        }
      }
      for (const id of registeredIds) {
        if (typeof id === "string" && id && !seen.has(id)) {
          seen.add(id);
          orderedIds.push(id);
        }
      }
      for (const id of modelCounts.keys()) {
        if (!seen.has(id)) {
          seen.add(id);
          orderedIds.push(id);
        }
      }
      const providers = orderedIds.map((id) => {
        const fbItem = fbById.get(id);
        const rawStatus = typeof reg.getProviderAuthStatus === "function" ? reg.getProviderAuthStatus(id) : null;
        const oauth = typeof reg.isUsingOAuth === "function" ? Boolean(reg.isUsingOAuth(id)) : false;
        const subscription = typeof rt?.isUsingSubscription === "function" ? Boolean(rt.isUsingSubscription(id)) : false;
        const regConfigured = Boolean(rawStatus && rawStatus.configured);
        const regSource = rawStatus && typeof rawStatus.source === "string" ? rawStatus.source : null;
        const configured = regConfigured || Boolean(fbItem && fbItem.configured);
        const authSource = regConfigured ? regSource : (fbItem && fbItem.configured ? fbItem.authSource : null);
        const displayName = (typeof reg.getProviderDisplayName === "function" && reg.getProviderDisplayName(id)) || (fbItem && fbItem.displayName) || id;
        const models = Math.max(modelCounts.get(id) || 0, fbItem ? fbItem.models : 0);
        const registered = Boolean((fbItem && fbItem.registered) || registeredIds.has(id));
        const status = {
          configured,
          source: authSource,
          ...(oauth ? { oauth: true } : {}),
          ...(subscription ? { subscription: true } : {}),
        };
        return {
          id,
          displayName,
          registered,
          models,
          configured,
          authSource,
          oauth,
          subscription,
          status,
        };
      });
      return { providers };
    });
  }

  onUpsertModelProvider(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachUpsertModelProvider(dir, frame.args || {});
      const restartRequired = this.activeSessionCount() > 0;
      return { ...res, refreshed: false, restartRequired, config: attachModelsReadConfig(dir) };
    });
  }

  onDeleteModelProvider(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachDeleteModelProvider(dir, frame.args || {});
      const restartRequired = this.activeSessionCount() > 0;
      return { ...res, refreshed: false, restartRequired, config: attachModelsReadConfig(dir) };
    });
  }

  onUpsertProviderModel(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachUpsertProviderModel(dir, frame.args || {});
      const restartRequired = this.activeSessionCount() > 0;
      return { ...res, refreshed: false, restartRequired, config: attachModelsReadConfig(dir) };
    });
  }

  onUpsertProviderModels(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachUpsertProviderModels(dir, frame.args || {});
      const restartRequired = this.activeSessionCount() > 0;
      return { ...res, refreshed: false, restartRequired, config: attachModelsReadConfig(dir) };
    });
  }

  onFetchProviderModels(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      return attachFetchProviderModels(dir, frame.args || {}, { env: this.env });
    });
  }

  onDeleteProviderModel(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachDeleteProviderModel(dir, frame.args || {});
      const restartRequired = this.activeSessionCount() > 0;
      return { ...res, refreshed: false, restartRequired, config: attachModelsReadConfig(dir) };
    });
  }

  onGetMcpServers(frame) {
    this.runConfigCommand(frame, () => ({ servers: attachMcpReadConfigList(this.configAgentDir()) }));
  }

  onUpsertMcpServer(frame) {
    this.runConfigCommand(frame, () => ({
      ...attachUpsertMcpServer(this.configAgentDir(), frame.args || {}),
      restartRequired: true,
    }));
  }

  onToggleMcpServer(frame) {
    this.runConfigCommand(frame, () => ({
      ...attachToggleMcpServer(this.configAgentDir(), frame.args || {}),
      restartRequired: true,
    }));
  }

  onDeleteMcpServer(frame) {
    this.runConfigCommand(frame, () => ({
      ...attachDeleteMcpServer(this.configAgentDir(), frame.args || {}),
      restartRequired: true,
    }));
  }

  onGetPreventSleep(frame) {
    const supported = this.platform === "darwin" || this.platform === "linux";
    const tool = this.platform === "darwin" ? "caffeinate" : this.platform === "linux" ? "systemd-inhibit" : null;
    this.reply(frame.id, {
      ok: true,
      status: "ok",
      data: {
        supported,
        enabled: !!this.keepAwake,
        active: !!this.awakeChild,
        tool,
      },
    });
  }

  async onSetPreventSleep(frame) {
    const args = frame && attachIsObject(frame.args) ? frame.args : {};
    if (typeof args.enabled !== "boolean") {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "set_prevent_sleep 需要布尔参数 enabled" });
    }
    const supported = this.platform === "darwin" || this.platform === "linux";
    if (!supported) {
      return this.reply(frame.id, { ok: false, code: "unsupported", error: "当前系统暂不支持防休眠抑制" });
    }
    this.keepAwake = args.enabled;
    const tool = this.platform === "darwin" ? "caffeinate" : "systemd-inhibit";
    if (this.keepAwake) {
      this.armKeepAwake();
      // Wait briefly for spawn confirmation or an immediate ENOENT / early-exit
      // failure so the reply does not falsely claim active: true when the helper
      // binary failed to launch.
      const child = this.awakeChild;
      if (child && typeof child.once === "function") {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (typeof child.removeListener === "function") {
              child.removeListener("spawn", onSpawn);
              child.removeListener("error", onFail);
              child.removeListener("exit", onFail);
            }
            resolve();
          };
          const onSpawn = () => {
            const t = setTimeout(finish, 40);
            if (typeof t.unref === "function") t.unref();
          };
          const onFail = () => finish();
          const timer = setTimeout(finish, 80);
          if (typeof timer.unref === "function") timer.unref();
          child.once("spawn", onSpawn);
          child.once("error", onFail);
          child.once("exit", onFail);
        });
      } else if (child) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    } else {
      this.releaseKeepAwake();
    }
    writePreventSleepPref(this.configAgentDir(), this.keepAwake);
    this.paintStatus();
    this.reply(frame.id, {
      ok: true,
      status: "ok",
      data: {
        supported,
        enabled: !!this.keepAwake,
        active: !!this.awakeChild,
        tool,
      },
    });
  }

  /**
   * The live pi processes this window is responsible for: launch-ledger
   * entries (its own launches plus adopted ones) that are verifiably alive.
   * tmux launches are checked in tmux; window launches (Terminal / console)
   * have no signal handle, so their room being online is the liveness proof.
   * Dead claims are pruned as a side effect, like planLaunch does.
   */
  launchedPiTargets() {
    this.adoptLivePi();
    const targets = [];
    const seenTmuxSessions = new Set();
    const roomOnline = (roomId) => !!(roomId && (this.onlineRooms || []).some((room) => String(room && room.id) === String(roomId)));
    for (const [sessionId, claim] of [...this.spawnedBySession]) {
      if (!claim) {
        this.spawnedBySession.delete(sessionId);
        continue;
      }
      const alive = claim.tmuxSession ? this.claimAlive(claim) : roomOnline(sessionId);
      if (!alive) {
        this.spawnedBySession.delete(sessionId);
        continue;
      }
      if (claim.tmuxSession) seenTmuxSessions.add(claim.tmuxSession);
      targets.push({
        sessionId: String(sessionId),
        cwd: null,
        tmuxSession: claim.tmuxSession || null,
        pidFile: claim.pidFile || null,
        roomId: String(sessionId),
        source: claim.source || "remote",
        claimKeys: [{ map: "session", key: String(sessionId) }],
      });
    }
    for (const [key, claim] of [...this.spawnedByCwd]) {
      if (!claim) {
        this.spawnedByCwd.delete(key);
        continue;
      }
      const room = claim.roomId ? (this.onlineRooms || []).find((entry) => String(entry && entry.id) === String(claim.roomId)) : null;
      const alive = claim.tmuxSession
        ? this.claimAlive(claim)
        : !!room || (this.onlineRooms || []).some((entry) => entry && entry.online && normalizeDir(entry.cwd, this.platform) === key);
      if (!alive) {
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
        continue;
      }
      const resolvedCwd = room ? String(room.cwd) : key;
      const resolvedSource = claim.source || (this.isBootDir(resolvedCwd) ? "cli" : "remote");
      if (claim.tmuxSession && seenTmuxSessions.has(claim.tmuxSession)) {
        // The same pi already has a session-form target; merge the ledger
        // keys so a restart clears both claims, and keep the raw cwd.
        const existing = targets.find((target) => target.tmuxSession === claim.tmuxSession);
        if (existing) {
          existing.claimKeys.push({ map: "cwd", key });
          if (!existing.cwd) existing.cwd = resolvedCwd;
          if (!existing.pidFile && claim.pidFile) existing.pidFile = claim.pidFile;
          if (existing.source !== "cli" && resolvedSource === "cli") existing.source = "cli";
          continue;
        }
      }
      if (claim.tmuxSession) seenTmuxSessions.add(claim.tmuxSession);
      targets.push({
        sessionId: claim.roomId ? String(claim.roomId) : null,
        cwd: resolvedCwd,
        tmuxSession: claim.tmuxSession || null,
        pidFile: claim.pidFile || null,
        roomId: claim.roomId ? String(claim.roomId) : null,
        source: resolvedSource,
        claimKeys: [{ map: "cwd", key }],
      });
    }
    return targets;
  }

  tmuxPanePids(session) {
    const result = this.tmuxRun(["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_pid}"]);
    if (!result || result.status !== 0) return [];
    return String(result.stdout || "")
      .split("\n")
      .map((line) => Number.parseInt(line.trim(), 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  }

  /** Signal a pane process group first (the pane leader's group reaches pi itself), then the bare pid. */
  signalProcessTree(pid, signal) {
    const kill = this.opsKillProcess || ((target, sig) => process.kill(target, sig));
    try {
      kill(-pid, signal);
      return;
    } catch {}
    try {
      kill(pid, signal);
    } catch {}
  }

  /**
   * Stop one launched pi:
   *  - tmux launch: SIGTERM -> grace -> SIGKILL -> kill-session + reap .code file.
   *  - Window launch (Windows console / macOS Terminal) with a recorded pidFile:
   *    write <pidFile>.stop so pi-remote-sync exits cleanly (and SIGTERM on POSIX),
   *    poll until exited, then fall back to taskkill /T /F (Windows) or SIGKILL (POSIX).
   *  - Window launch without a pidFile: cannot signal; report per process.
   */
  async stopLaunchedPi(target) {
    if (!target.tmuxSession) {
      if (!target.pidFile) {
        return { ok: false, error: "pi was launched in a separate window (Terminal/console) that attach cannot signal" };
      }
      const info = readPidFile(target.pidFile);
      if (!info) {
        return { ok: false, error: "pi was launched in a separate window (Terminal/console) that attach cannot signal" };
      }
      const kill = this.opsKillProcess || ((p, sig) => process.kill(p, sig));
      const isPidRunning = (pid) => {
        try {
          kill(pid, 0);
          return true;
        } catch (e) {
          return !(e && e.code === "ESRCH");
        }
      };
      const cleanPidFiles = () => {
        removeQuiet(target.pidFile);
        removeQuiet(`${target.pidFile}.stop`);
      };
      if (!isPidRunning(info.pid)) {
        cleanPidFiles();
        return { ok: true };
      }
      writeStopSignalFile(target.pidFile, info.pid);
      if (this.platform !== "win32") {
        try {
          kill(info.pid, "SIGTERM");
        } catch {}
      }
      const deadline = Date.now() + this.opsStopGraceMs;
      while (Date.now() < deadline) {
        if (!isPidRunning(info.pid)) {
          cleanPidFiles();
          return { ok: true };
        }
        await this.opsDelayImpl(200);
      }
      if (!isPidRunning(info.pid)) {
        cleanPidFiles();
        return { ok: true };
      }
      if (this.platform === "win32" && !this.opsKillProcess) {
        try {
          this.spawnSyncImpl("taskkill", ["/PID", String(info.pid), "/T", "/F"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 5000,
          });
        } catch {}
        if (isPidRunning(info.pid)) {
          try {
            kill(info.pid, "SIGKILL");
          } catch {}
        }
      } else {
        try {
          kill(info.pid, "SIGKILL");
        } catch {}
      }
      await this.opsDelayImpl(250);
      cleanPidFiles();
      return isPidRunning(info.pid) ? { ok: false, error: "pi did not exit after SIGKILL" } : { ok: true };
    }
    const session = target.tmuxSession;
    const reapDeadSession = () => {
      this.tmuxRun(["kill-session", "-t", "=" + session]);
      if (this.exitHome) removeQuiet(exitCodePath(session, this.exitHome));
    };
    for (const pid of this.tmuxPanePids(session)) this.signalProcessTree(pid, "SIGTERM");
    const deadline = Date.now() + this.opsStopGraceMs;
    while (Date.now() < deadline) {
      if (!this.tmuxAlive(session)) {
        reapDeadSession();
        return { ok: true };
      }
      await this.opsDelayImpl(200);
    }
    if (!this.tmuxAlive(session)) {
      reapDeadSession();
      return { ok: true };
    }
    for (const pid of this.tmuxPanePids(session)) this.signalProcessTree(pid, "SIGKILL");
    reapDeadSession();
    await this.opsDelayImpl(200);
    return this.tmuxAlive(session) ? { ok: false, error: "pi did not exit after SIGKILL" } : { ok: true };
  }

  /**
   * Restart one launched pi with its exact original launch parameters
   * (session resume when the session is known, otherwise the same cwd) and
   * wait for its room to re-register.
   */
  async restartLaunchedPi(target) {
    const stopped = await this.stopLaunchedPi(target);
    if (!stopped.ok) return { ok: false, roomId: target.roomId || null, error: stopped.error };
    // Clear the ledger entries and stale onlineRooms cache first, or the
    // relaunch reads as already_running before the relay broadcasts room_list.
    for (const claimKey of target.claimKeys) {
      if (claimKey.map === "session") this.spawnedBySession.delete(claimKey.key);
      else {
        this.spawnedByCwd.delete(claimKey.key);
        this.seenOnline.delete(claimKey.key);
      }
    }
    const targetIds = new Set([target.roomId, target.sessionId].filter(Boolean).map(String));
    const targetCwdKey = target.cwd ? normalizeDir(target.cwd, this.platform) : "";
    this.onlineRooms = (this.onlineRooms || []).filter((room) => {
      if (!room) return false;
      if (targetIds.size && targetIds.has(String(room.id))) return false;
      if (!target.sessionId && targetCwdKey && normalizeDir(room.cwd, this.platform) === targetCwdKey) return false;
      return true;
    });
    const source = target.source || "remote";
    const launchArgs = target.sessionId ? { sessionId: target.sessionId, source } : { cwd: target.cwd, source };
    let waiter = this.armLaunchWaiter(
      target.sessionId ? "session" : "cwd",
      target.sessionId ? String(target.sessionId) : normalizeDir(target.cwd, this.platform),
      this.opsRoomWaitMs,
      {},
    );
    let launched = await this.launch(launchArgs);
    // Brand-new empty session may not have flushed a .jsonl file yet: fall back to relaunching its cwd.
    if (!launched.ok && launched.code === "session_not_found" && target.sessionId && target.cwd) {
      if (waiter) waiter.fail("session_not_found_fallback");
      waiter = this.armLaunchWaiter("cwd", normalizeDir(target.cwd, this.platform), this.opsRoomWaitMs, {});
      launched = await this.launch({ cwd: target.cwd, source });
    }
    if (!launched.ok) {
      if (waiter) waiter.fail(launched.error || "launch failed");
      return { ok: false, roomId: target.roomId || null, error: launched.error || "launch failed" };
    }
    if (!waiter) return { ok: true, roomId: launched.roomId || target.roomId || null };
    const outcome = await waiter.promise;
    if (outcome && outcome.roomId) return { ok: true, roomId: outcome.roomId };
    if (outcome && outcome.failed) return { ok: false, roomId: target.roomId || null, error: outcome.failed };
    return {
      ok: false,
      roomId: target.roomId || null,
      error: `the session did not come back online within ${Math.max(1, Math.round(this.opsRoomWaitMs / 1000))}s (it may still appear later)`,
    };
  }

  /** Restart every launched pi, sequentially (launch() admits one start at a time). */
  async restartAllLaunchedPi() {
    const targets = this.launchedPiTargets();
    let restarted = 0;
    const failed = [];
    for (const target of targets) {
      const result = await this.restartLaunchedPi(target);
      if (result.ok) restarted += 1;
      else failed.push({ roomId: result.roomId || target.roomId || null, error: result.error || "restart failed" });
    }
    return { restarted, failed };
  }

  async onHarnessRestart(frame) {
    if (this.operationStatus.state === "running") return this.operationBusy(frame);
    if (!this.launchedPiTargets().length) {
      return this.reply(frame.id, { ok: false, code: "no_launched_pi", error: "这台设备上没有由 Pi-Remote 拉起的 Pi" });
    }
    const operationId = this.beginOperation("harness_restart");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId } });
    void this.runHarnessRestart();
  }

  async runHarnessRestart() {
    this.setOperationPhase("restarting");
    try {
      const summary = await this.restartAllLaunchedPi();
      const total = summary.restarted + summary.failed.length;
      if (summary.failed.length) {
        this.failOperation(summary.failed[0].error, `Restarted ${summary.restarted} of ${total} pi processes`, { result: summary });
      } else {
        this.completeOperation(`Pi restarted (${summary.restarted} process${summary.restarted === 1 ? "" : "es"})`, { result: summary });
      }
    } catch (e) {
      this.failOperation(e && e.message ? e.message : String(e));
    }
  }

  /** Run one fixed external command, capturing bounded output tails; resolves { code, stdoutTail, stderrTail }. */
  runOpsCommand(file, args, options = {}) {
    if (this.opsRunCommand) return this.opsRunCommand(file, args, options);
    const timeoutMs = options.timeoutMs || OPS_INSTALL_TIMEOUT_MS;
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(file, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      } catch (e) {
        resolve({ code: -1, stdoutTail: "", stderrTail: e && e.message ? e.message : String(e) });
        return;
      }
      if (!child || typeof child.on !== "function") {
        resolve({ code: -1, stdoutTail: "", stderrTail: "spawn returned no child handle" });
        return;
      }
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (code, extraError) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdoutTail: stdout.slice(-4000), stderrTail: (stderr + (extraError || "")).slice(-4000) });
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {}
        finish(-1, "\n[timed out]");
      }, timeoutMs);
      if (child.stdout && typeof child.stdout.on === "function") child.stdout.on("data", (chunk) => { stdout = (stdout + chunk).slice(-16000); });
      if (child.stderr && typeof child.stderr.on === "function") child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-16000); });
      child.on("error", (e) => finish(-1, e && e.message ? e.message : String(e)));
      child.on("exit", (code) => finish(code == null ? -1 : code));
    });
  }

  async onUpdatePi(frame) {
    if (this.operationStatus.state === "running") return this.operationBusy(frame);
    let info;
    try {
      info = await this.piUpdateInfo();
    } catch (e) {
      return this.reply(frame.id, { ok: false, code: "internal", error: "读取 Pi 更新信息失败：" + (e && e.message ? e.message : e) });
    }
    if (info.installMethod !== "npm-global") {
      return this.reply(frame.id, { ok: false, code: "unsupported_install_method", error: "这台设备上的 Pi 不是通过 npm 全局安装的，无法在这里更新" });
    }
    if (!info.latestVersion) {
      return this.reply(frame.id, { ok: false, code: "update_check_failed", error: "查不到 Pi 的最新版本：" + (info.checkError || "注册表没有回应") });
    }
    if (info.latestVersion === info.currentVersion) {
      return this.reply(frame.id, { ok: false, code: "already_latest", error: "Pi 已是最新版本 " + info.currentVersion });
    }
    const operationId = this.beginOperation("update_pi");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId } });
    void this.runUpdatePi(info);
  }

  async runUpdatePi(info) {
    try {
      this.setOperationPhase("checking");
      this.setOperationPhase("installing");
      // Fixed command only: the package spec is a module constant, never request
      // input. The one variable part is --prefix, and it only ever carries the
      // prefix probed from the local file system layout by detectPiInstallation
      // (pi installed with `npm i -g --prefix <dir>` must be updated into that
      // same prefix, not into the PATH npm's default one).
      const installArgs = ["install", "-g"];
      if (info.updatePrefix) installArgs.push("--prefix", info.updatePrefix);
      installArgs.push(PI_UPDATE_SPEC);
      const command =
        this.platform === "win32"
          ? { file: "cmd.exe", args: ["/c", "npm", ...installArgs] }
          : { file: "npm", args: installArgs };
      const result = await this.runOpsCommand(command.file, command.args, { timeoutMs: OPS_INSTALL_TIMEOUT_MS });
      if (result.code !== 0) {
        // Install failed: the existing pi stays installed and running; no restart.
        this.failOperation((result.stderrTail || result.stdoutTail || `npm exited with code ${result.code}`).trim());
        return;
      }
      this.piUpdateCache = null;
      this.setOperationPhase("restarting");
      const summary = await this.restartAllLaunchedPi();
      if (summary.failed.length) {
        this.failOperation(summary.failed[0].error, `Pi updated to ${info.latestVersion}, but ${summary.failed.length} pi process(es) did not restart`, { result: summary });
        return;
      }
      this.setOperationPhase("verifying");
      const detected = this.detectPiInstallation();
      if (detected.currentVersion !== info.latestVersion) {
        this.failOperation(`installed pi version is ${detected.currentVersion || "unknown"}, expected ${info.latestVersion}`);
        return;
      }
      this.completeOperation(`Pi updated, ${info.latestVersion} running`, { result: summary });
    } catch (e) {
      this.failOperation(e && e.message ? e.message : String(e));
    }
  }

  /**
   * Write the pending marker, let the accepted reply flush, then exit with
   * the supervisor's relaunch code. Only reachable when supervised.
   */
  async exitForSupervisedRestart(kind) {
    this.setOperationPhase("restarting");
    try {
      writeJsonAtomic(this.operationPendingFile, { kind, startedAt: this.operationStatus.startedAt });
    } catch (e) {
      this.failOperation("could not write the pending-operation marker: " + (e && e.message ? e.message : e));
      return;
    }
    await this.opsDelayImpl(this.opsExitFlushMs);
    this.shutdown("系统操作：按网页请求重启设备端", OPS_RESTART_EXIT_CODE);
  }

  async onRestartHost(frame) {
    if (this.operationStatus.state === "running") return this.operationBusy(frame);
    if (!this.supervised) {
      return this.reply(frame.id, { ok: false, code: "not_supervised", error: "这台设备的连接窗口不是由监督脚本拉起的，无法远程重启" });
    }
    const operationId = this.beginOperation("restart_host");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId } });
    void this.exitForSupervisedRestart("restart_host");
  }

  /** Copy the current deploy/ tree and extension source into the backup slot for this operation. */
  backupComponentFiles() {
    const backupDir = path.join(this.agentDir, "component-backup", String(this.operationStatus.startedAt || Date.now()));
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.mkdirSync(backupDir, { recursive: true });
    const deployDir = path.join(this.deployRoot, "deploy");
    if (fs.existsSync(deployDir)) fs.cpSync(deployDir, path.join(backupDir, "deploy"), { recursive: true });
    const extensionSource = path.join(this.deployRoot, "extension", "pi-remote-sync.ts");
    if (fs.existsSync(extensionSource)) fs.copyFileSync(extensionSource, path.join(backupDir, "extension-pi-remote-sync.ts"));
    return backupDir;
  }

  /**
   * Merge the extracted package over deploy/ and replace the extension
   * source. Package files overwrite or are added one by one; files the
   * package does not carry are never deleted — the release package ships a
   * curated subset of deploy/, while a repository-tree install carries the
   * full set, including files attach itself needs at runtime (start-pi.sh).
   * Added files are recorded as they land (even if the copy dies midway)
   * so restoreComponentBackup can remove exactly those again.
   */
  installComponentFiles(extractedDir) {
    const deploySource = path.join(extractedDir, "deploy");
    const deployTarget = path.join(this.deployRoot, "deploy");
    const addedFiles = [];
    const addedDirs = [];
    this.componentUpdateAddedFiles = addedFiles;
    this.componentUpdateAddedDirs = addedDirs;
    const mergeTree = (sourceDir, targetDir, relativeDir) => {
      if (relativeDir && !fs.existsSync(targetDir)) {
        addedDirs.push(relativeDir);
      }
      fs.mkdirSync(targetDir, { recursive: true });
      for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const sourcePath = path.join(sourceDir, entry.name);
        const targetPath = path.join(targetDir, entry.name);
        const relPath = relativeDir ? path.join(relativeDir, entry.name) : entry.name;
        if (entry.isDirectory()) {
          mergeTree(sourcePath, targetPath, relPath);
        } else {
          if (!fs.existsSync(targetPath)) {
            addedFiles.push(relPath);
          }
          fs.copyFileSync(sourcePath, targetPath);
        }
      }
    };
    mergeTree(deploySource, deployTarget, "");
    const extensionTarget = path.join(this.deployRoot, "extension", "pi-remote-sync.ts");
    fs.mkdirSync(path.dirname(extensionTarget), { recursive: true });
    fs.copyFileSync(path.join(extractedDir, "extension", "pi-remote-sync.ts"), extensionTarget);
    if (this.platform !== "win32") {
      // Zip extraction does not always preserve exec bits; entry scripts need them.
      const restoreExecBits = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) restoreExecBits(full);
          else if (entry.name.endsWith(".sh")) {
            try {
              fs.chmodSync(full, 0o755);
            } catch {}
          }
        }
      };
      restoreExecBits(deployTarget);
    }
  }

  /**
   * Undo a half-finished swap from the backup made by backupComponentFiles.
   * The snapshot is merged back over the live tree (restoring every file
   * the swap overwrote) and the files and newly created directories the swap
   * added — recorded by installComponentFiles — are deleted again; anything
   * else on disk was never the update's to touch and stays untouched.
   */
  restoreComponentBackup(backupDir) {
    const deployBackup = path.join(backupDir, "deploy");
    const deployTarget = path.join(this.deployRoot, "deploy");
    if (fs.existsSync(deployBackup)) {
      fs.mkdirSync(deployTarget, { recursive: true });
      fs.cpSync(deployBackup, deployTarget, { recursive: true });
    }
    for (const relativePath of this.componentUpdateAddedFiles || []) {
      removeQuiet(path.join(deployTarget, relativePath));
    }
    this.componentUpdateAddedFiles = [];
    // Prune newly created nested directories deepest-first (e.g. deploy/lib/...)
    // so rolling back a kit that introduced deploy/lib leaves no stray empty dirs.
    const dirsToPrune = (this.componentUpdateAddedDirs || []).slice().sort((a, b) => b.length - a.length);
    for (const relativeDir of dirsToPrune) {
      try {
        fs.rmdirSync(path.join(deployTarget, relativeDir));
      } catch {}
    }
    this.componentUpdateAddedDirs = [];
    const extensionBackup = path.join(backupDir, "extension-pi-remote-sync.ts");
    if (fs.existsSync(extensionBackup)) {
      fs.copyFileSync(extensionBackup, path.join(this.deployRoot, "extension", "pi-remote-sync.ts"));
    }
  }

  /**
   * The extension sync step of the component update (deploy/sync-extension.sh
   * equivalent): copy the repository extension into the pi extensions
   * directory atomically; a destination that already IS the source is skipped.
   */
  syncExtensionFile() {
    const source = path.join(this.deployRoot, "extension", "pi-remote-sync.ts");
    const target = this.extensionSyncTargetPath();
    let sameFile = false;
    try {
      const sourceStat = fs.statSync(source);
      const targetStat = fs.statSync(target);
      sameFile = sourceStat.dev === targetStat.dev && sourceStat.ino === targetStat.ino;
    } catch {}
    if (sameFile) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tempPath = `${target}.tmp.${process.pid}`;
    fs.copyFileSync(source, tempPath);
    fs.renameSync(tempPath, target);
  }

  releaseApiUrl() {
    return String(this.env.PI_REMOTE_RELEASE_API || "").trim() || DEFAULT_RELEASE_API_URL;
  }

  async onUpdateComponents(frame) {
    if (this.operationStatus.state === "running") return this.operationBusy(frame);
    // Supervision is validated before anything is downloaded or changed:
    // without a supervising launcher the post-swap restart cannot happen.
    if (!this.supervised) {
      return this.reply(frame.id, { ok: false, code: "not_supervised", error: "这台设备的连接窗口不是由监督脚本拉起的，无法远程更新组件" });
    }
    const operationId = this.beginOperation("update_components");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId } });
    void this.runUpdateComponents();
  }

  async runUpdateComponents() {
    const stagingDir = path.join(this.agentDir, "component-update");
    const cleanupStaging = () => {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {}
    };
    try {
      this.setOperationPhase("downloading");
      const fetchJson = this.opsFetchJson || httpsGetJson;
      const release = await fetchJson(this.releaseApiUrl());
      const platformTag = platformId(this.platform);
      const zipAsset = pickReleaseAsset(release && release.assets, new RegExp(`^Pi-Remote-device-${platformTag}-v.+\\.zip$`));
      const sumsAsset = pickReleaseAsset(release && release.assets, /^SHA256SUMS\.txt$/);
      if (!zipAsset || !sumsAsset) {
        throw new Error(`release ${(release && release.tag_name) || "?"} has no device package for ${platformTag}`);
      }
      cleanupStaging();
      fs.mkdirSync(stagingDir, { recursive: true });
      const downloadFile = this.opsDownloadFile || ((url, dest) => loadCloudflaredLib().downloadHttps(url, dest));
      const sumsPath = path.join(stagingDir, "SHA256SUMS.txt");
      const zipPath = path.join(stagingDir, zipAsset.name);
      await downloadFile(sumsAsset.browser_download_url, sumsPath);
      await downloadFile(zipAsset.browser_download_url, zipPath);
      this.setOperationPhase("verifying");
      const sums = parseSha256Sums(fs.readFileSync(sumsPath, "utf8"));
      const expected = sums.get(zipAsset.name);
      if (!expected) throw new Error(`SHA256SUMS.txt has no entry for ${zipAsset.name}`);
      const sha256File = this.opsSha256File || ((file) => loadCloudflaredLib().sha256File(file));
      const actual = String(await sha256File(zipPath)).toLowerCase();
      if (actual !== expected) {
        // Verification failed before the swap: no device file has been touched.
        throw new Error(`sha256 mismatch: expected ${expected}, got ${actual} (${zipAsset.name})`);
      }
      const extractedDir = path.join(stagingDir, "extracted");
      const extractZip = this.opsExtractZip || extractZipArchive;
      await extractZip(zipPath, extractedDir, { platform: this.platform, spawnSyncImpl: this.spawnSyncImpl });
      if (!fs.existsSync(path.join(extractedDir, "deploy", "attach.cjs")) || !fs.existsSync(path.join(extractedDir, "extension", "pi-remote-sync.ts"))) {
        throw new Error("the device package is missing deploy/attach.cjs or extension/pi-remote-sync.ts");
      }
      this.setOperationPhase("swapping");
      const backupDir = this.backupComponentFiles();
      try {
        this.installComponentFiles(extractedDir);
        this.syncExtensionFile();
      } catch (swapError) {
        this.restoreComponentBackup(backupDir);
        throw swapError;
      }
      cleanupStaging();
      await this.exitForSupervisedRestart("update_components");
    } catch (e) {
      cleanupStaging();
      this.failOperation(e && e.message ? e.message : String(e));
    }
  }

  shutdown(reason, code = 0) {
    if (this.closing) return;
    this.closing = true;
    this.clearTimers();
    if (this.launchWaiters.size) this.abandonLaunchWaiters();
    this.releaseKeepAwake();
    if (this.onShutdown) {
      try {
        this.onShutdown();
      } catch {}
    }
    this.unbindProcessSignals();
    if (this._onExit) {
      process.removeListener("exit", this._onExit);
      this._onExit = null;
    }
    if (this.ownsStateFile()) removeQuiet(this.attachFile);
    const ws = this.ws;
    this.ws = null;
    this.connected = false;
    this.authed = false;
    if (ws) {
      try {
        ws.close();
      } catch {}
    }
    if (reason) this.writeOut(reason);
    this.writeOwnExitCode(code);
    // 失败原因要反映到退出码：调用脚本（attach.cmd / 部署）不能把失败当成功
    if (this.exit) this.exit(code);
  }
}

function createBackgroundLogger(logFile) {
  const MAX_BYTES = 2 * 1024 * 1024;
  let calls = 0;
  return (...parts) => {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      if (++calls % 50 === 0) {
        try {
          if (fs.statSync(logFile).size > MAX_BYTES) fs.renameSync(logFile, logFile + ".old");
        } catch {}
      }
      const msg = parts.map((p) => (typeof p === "string" ? p : p instanceof Error ? p.message : JSON.stringify(p))).join(" ");
      fs.appendFileSync(logFile, `${new Date().toISOString()} [attach] ${msg}\n`, "utf8");
    } catch {}
  };
}

function formatDurationMs(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m`;
  return `${totalSec}s`;
}

function statusMain(envPath) {
  const attachFile = resolveAttachFile(envPath);
  const info = inspectAttachWindow(attachFile);
  if (!info.running) {
    console.log("Pi-Remote attach 未运行" + (info.stale ? "（检测到已过期或已退出的残留状态文件）" : ""));
    return 0;
  }
  const st = info.state || {};
  const modeLabel = st.mode === "auto-background" ? "后台自动运行" : "前台运行";
  console.log(`Pi-Remote attach 运行中（${modeLabel}）`);
  console.log(`  PID       : ${st.pid}`);
  console.log(`  Device ID : ${st.deviceId || "(未知)"}`);
  console.log(`  Relay     : ${st.relay || "(未知)"}`);
  console.log(`  剩余时长  : ${formatDurationMs(info.remainingMs)}`);
  console.log(`  状态文件  : ${attachFile}`);
  return 0;
}

function stopMain(envPath) {
  const attachFile = resolveAttachFile(envPath);
  const info = inspectAttachWindow(attachFile);
  if (!info.running) {
    if (info.stale) removeQuiet(attachFile);
    console.log("Pi-Remote attach 当前未运行" + (info.stale ? "（已清理残留状态文件）" : ""));
    return 0;
  }
  const pid = Number(info.state && info.state.pid);
  try {
    process.kill(pid, "SIGTERM");
    console.log(`已发送停止信号给 Pi-Remote attach (pid=${pid})`);
    return 0;
  } catch (e) {
    if (e && e.code === "ESRCH") {
      removeQuiet(attachFile);
      console.log("Pi-Remote attach 进程已退出，已清理状态文件");
      return 0;
    }
    console.error(`停止 Pi-Remote attach (pid=${pid}) 失败：${e && e.message ? e.message : e}`);
    return 1;
  }
}

function maybeSyncAutoProfile(envPath, envInfo) {
  // Never overwrite the real user ~/.pi/agent/pi-remote.json when an explicit temp --env is passed in tests
  if (envInfo && envInfo.explicit && !process.env.PI_CODING_AGENT_DIR) return;
  try {
    writeAutoProfile({ rootDir: ROOT, envFile: envPath, attachScript: __filename });
  } catch {}
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  // ① env 来源显式可配：--env > ATTACH_ENV_FILE > 默认仓库根 .env（默认保留旧行为，但打印来源+风险提示）
  const envInfo = resolveEnvFile(argv);
  const envPath = envInfo.path;
  if (args.status) return statusMain(envPath);
  if (args.stop) return stopMain(envPath);
  if (envInfo.explicit && !fs.existsSync(envPath)) {
    console.error("找不到 --env/ATTACH_ENV_FILE 指定的 env 文件：" + envPath);
    return 1;
  }
  const attachFile = resolveAttachFile(envPath);
  let bgLogger = null;
  if (args.autoBackground) {
    args.noBrowser = true;
    bgLogger = createBackgroundLogger(path.join(path.dirname(attachFile), "pi-remote-attach.log"));
    console.log = (...p) => bgLogger(...p);
    console.warn = (...p) => bgLogger("[warn]", ...p);
    console.error = (...p) => bgLogger("[error]", ...p);
  }
  if (envInfo.explicit) console.log(`[attach] env 文件：${envPath}（来源：${envInfo.source}）`);
  else console.log(`[attach] env 文件：${envPath}（来源：默认仓库根 .env；本地测试请用 --env 或 ATTACH_ENV_FILE 指向独立 env）`);
  if (args.doctor) return doctorMain(args, envPath);
  if (args.upgradeToKey) {
    const code = await upgradeMain(args, envPath, { enforceSafety: true });
    if (code === 0) maybeSyncAutoProfile(envPath, envInfo);
    return code;
  }
  if (args.pair) {
    const code = await pairMain(args, envPath, { enforceSafety: true });
    if (code === 0) maybeSyncAutoProfile(envPath, envInfo);
    return code;
  }
  if (args.link) {
    const code = await linkMain(args, envPath, { enforceSafety: true });
    if (code === 0) maybeSyncAutoProfile(envPath, envInfo);
    return code;
  }
  if (args.share) return shareMain(args, envPath);
  if (args.init) {
    const result = initEnvFile(envPath, { deviceName: macComputerName() });
    if (result.changed) console.log("已写入 .env：PI_REMOTE_DEVICE_ID=" + result.deviceId);
    else console.log("PI_REMOTE_DEVICE_ID 已存在，未修改 .env");
    maybeSyncAutoProfile(envPath, envInfo);
    return 0;
  }
  let config = loadConfig(envPath);
  // Auto-background first-run convenience: if legacy relay+token are set in .env but PI_REMOTE_DEVICE_ID was never initialized, initialize it once automatically.
  if (args.autoBackground && !config.deviceId && config.relay && config.token && fs.existsSync(envPath)) {
    const initRes = initEnvFile(envPath, { deviceName: macComputerName() });
    if (initRes && initRes.deviceId) {
      console.log("自动后台启动检测到缺少 PI_REMOTE_DEVICE_ID，已自动初始化：" + initRes.deviceId);
      config = loadConfig(envPath);
    }
  }
  // Merge optional --project dirs without launching duplicate pi terminals
  if (Array.isArray(args.extraProjects) && args.extraProjects.length) {
    const merged = Array.isArray(config.projects) ? [...config.projects] : [];
    for (const dir of args.extraProjects) {
      if (!dir) continue;
      if (!merged.includes(dir)) merged.push(dir);
    }
    config.projects = merged;
  }
  // If --auto-background and a live attach window already owns remote-attach.json for this device, exit 0 cleanly without fighting it.
  if (args.autoBackground && config.deviceId) {
    const existingWin = inspectAttachWindow(attachFile);
    if (existingWin.running && existingWin.state && existingWin.state.deviceId === config.deviceId) {
      console.log(`已有存活的 attach 窗口 (pid=${existingWin.state.pid})，后台自动启动直接退出`);
      return 0;
    }
  }
  // Allow configuring auto-background duration via PI_REMOTE_AUTO_ATTACH_HOURS in .env or process.env
  if (args.autoBackground && !args.maxHoursExplicit) {
    let rawHours = process.env.PI_REMOTE_AUTO_ATTACH_HOURS || "";
    if (!rawHours && fs.existsSync(envPath)) {
      try {
        const parsed = parseEnv(fs.readFileSync(envPath, "utf8"));
        if (parsed.PI_REMOTE_AUTO_ATTACH_HOURS) rawHours = parsed.PI_REMOTE_AUTO_ATTACH_HOURS;
      } catch {}
    }
    const h = Number(rawHours);
    if (Number.isFinite(h) && h > 0) args.maxHours = h;
  }
  // The pi sessions this window launches must resolve the SAME config from
  // piChildEnv (F2 / A3-F1). Both sides read the same sources, so a mismatch
  // here means the propagation contract itself broke: stop loudly instead of
  // starting a window whose pi children would silently bind elsewhere.
  const childEnv = piChildEnv(envPath);
  if (
    (config.relay && childEnv.PI_REMOTE_RELAY !== config.relay) ||
    (config.deviceId && childEnv.PI_REMOTE_DEVICE_ID !== config.deviceId)
  ) {
    console.error(
      "配置传播不一致：attach 解析出的 relay/设备编号与要传给 pi 的不一致，已停止启动（否则 pi 会静默连错目标）。relay=" +
        (childEnv.PI_REMOTE_RELAY || "(空)") +
        " deviceId=" +
        (childEnv.PI_REMOTE_DEVICE_ID || "(空)"),
    );
    return 1;
  }
  if (!config.deviceId) {
    console.error("缺少 PI_REMOTE_DEVICE_ID。请先配对：" + pairHint() + "，或扫码链接：" + linkHint() + "（或 " + initHint() + "）");
    return 1;
  }
  if (!config.relay || (!config.token && !config.deviceToken && !hasUsableDeviceKey(envPath, config.deviceId))) {
    console.error("缺少 PI_REMOTE_RELAY，或 PI_REMOTE_TOKEN 与设备令牌都没配。请先配对：" + pairHint() + "，或扫码链接：" + linkHint());
    return 1;
  }
  maybeSyncAutoProfile(envPath, envInfo);
  // ② 本地安全 guard：非 localhost relay 默认直接退出，必须 --allow-remote 显式确认
  const relaySafety = attachRelaySafetyError(config.relay, { allowRemote: args.allowRemote });
  if (relaySafety) {
    console.error(relaySafety);
    return 2;
  }
  if (!isLocalRelayHost(relayHostOf(config.relay) || "")) printRemoteRelayWarning(config.relay, envPath);
  // 免服务器模式：attach 当管家——先把本机 relay 拉起来并等就绪（控制器写状态文件放行扩展在那之后，
  // 顺序不能反，否则扩展连空端口白白退避）；--tunnel 按需顺带开公网隧道并自动输出手机扫码二维码。关窗时控制器 shutdown 钩子回收管家。
  let keeper = null;
  let qrWin = null;
  let ctl = null;
  const modeInfo = localModeInfo(config.relay);
  if (modeInfo.local) {
    const terminalWidth = (process.stdout && process.stdout.columns) || 80;
    const urlOnlyQr = !!args.urlOnlyQr;
    const viewerToken = urlOnlyQr ? "" : String((modeInfo.config && modeInfo.config.viewerToken) || "").trim();
    const serverName = String((modeInfo.config && modeInfo.config.serverName) || config.deviceName || "").trim();
    const wantQrUi = !!(args.tunnel || args.qr);
    const localQrState = {
      deviceName: config.deviceName || defaultDeviceName(HOST_PLATFORM),
      serverName,
      platformLabel: platformLabel(HOST_PLATFORM),
      lanUrl: "",
      lanCandidates: [],
      viewerToken,
      urlOnlyQr,
      tunnel: { status: args.tunnel ? "starting" : "off", url: "", error: "" },
    };
    let printedTunnelUrl = "";
    const writeClean = (fn) => {
      if (ctl) ctl.printBlock(fn);
      else fn();
    };
    keeper = createLocalKeeper({
      config: modeInfo.config,
      relay: config.relay,
      viewerPort: args.viewerPort || undefined,
      out: (line) => writeClean(() => console.log(line)),
      onTunnel: (t) => {
        localQrState.tunnel.status = t.status;
        if (t.url) localQrState.tunnel.url = t.url;
        if (t.error) localQrState.tunnel.error = t.error;
        const line = tunnelStatusLine(t);
        writeClean(() => {
          if (line) console.log(line);
          if (t.status === "ready" && t.url && t.url !== printedTunnelUrl) {
            printedTunnelUrl = t.url;
            printTunnelOffer(t.url, {
              out: (l) => console.log(l),
              terminalWidth,
              viewerToken,
              serverName,
              urlOnlyQr,
            });
            if (qrWin) console.log(`本机扫码页（高清二维码 / 可切换 App 直连码）：${qrWin.url}`);
          }
        });
      },
    });
    try {
      const ensured = await keeper.ensureRelay();
      console.log(
        ensured.owned
          ? "免服务器模式：本地 relay 已由 attach 拉起（关掉这个窗口，整套本地服务就停）"
          : "免服务器模式：本地 relay 已在运行（不是本窗口拉起的，本窗口不接管它）",
      );
      const lan = keeper.lanInfo();
      localQrState.lanUrl = lan.origin;
      localQrState.lanCandidates = lan.alternatives;
      if (wantQrUi) {
        qrWin = await startShareWindowServer(localQrState);
        if (args.qr) {
          printShareOffer(localQrState, {
            out: (l) => console.log(l),
            terminalWidth,
            viewerToken,
            serverName,
            urlOnlyQr,
          });
          if (qrWin && !args.noBrowser) openBrowserDefault(qrWin.url, HOST_PLATFORM, spawn);
        } else {
          printLocalAccessLines(keeper, (line) => console.log(line));
        }
        if (qrWin) console.log(`本机扫码页（仅 127.0.0.1 可访问，支持一键扫码加入 / App 直连码）：${qrWin.url}`);
      } else {
        printLocalAccessLines(keeper, (line) => console.log(line));
      }
      if (args.tunnel) Promise.resolve(keeper.startTunnel()).catch(() => {});
    } catch (e) {
      console.error("本地 relay 没能启动：" + (e && e.message ? e.message : e));
      if (qrWin) qrWin.close();
      await keeper.stop();
      return 1;
    }
    process.on("exit", () => keeper.killAllSync());
  }
  // 身份钥（阶段 1）：钥文件在且完好 → 窗口走挑战-签名鉴权；损坏时按设计 §3.1 明示后回退令牌路（不许静默）
  let deviceKeys = null;
  try {
    deviceKeys = loadDeviceKeys(deviceKeyFilePath(envPath));
  } catch (e) {
    console.error("设备钥文件不可用，本次窗口回退令牌鉴权：" + (e && e.message ? e.message : e));
  }
  ctl = new AttachController({
    relay: config.relay,
    token: config.token,
    deviceToken: config.deviceToken,
    deviceKeys,
    keyFilePath: deviceKeyFilePath(envPath),
    accountId: config.accountId,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    projects: config.projects,
    // P9 B/C：会话根目录反扫与文件夹浏览都由 loadConfig 解析后传进控制器
    browseRoots: config.browseRoots,
    libraryRescanMs: config.libraryRescanMs,
    launcher: config.launcher,
    terminalApp: config.terminalApp,
    keepAwake: (() => {
      const prefDir = resolveConfigAgentDir(process.env, path.dirname(resolveAttachFile(envPath)), false);
      const saved = readPreventSleepPref(prefDir);
      return saved && typeof saved.enabled === "boolean" ? saved.enabled : config.keepAwake;
    })(),
    launchWaitMs: config.launchWaitMs !== "" && Number.isFinite(Number(config.launchWaitMs)) ? Number(config.launchWaitMs) : undefined,
    dirs: args.dirs,
    maxHours: args.maxHours,
    viewerPort: args.viewerPort,
    viewerUrlProvider: keeper ? () => keeper.origin() : undefined,
    onShutdown: keeper
      ? () => {
          if (qrWin) qrWin.close();
          keeper.stop();
        }
      : undefined,
    attachFile,
    childEnv,
    bindSignals: true,
    status: !args.autoBackground,
    mode: args.autoBackground ? "auto-background" : undefined,
    writeOut: bgLogger || undefined,
    exit: (code) => process.exit(code),
  });
  ctl.start();
  return 0;
}

module.exports = {
  parseArgs,
  parseEnv,
  splitProjects,
  loadConfig,
  initEnvFile,
  macComputerName,
  defaultAttachFile,
  encodeCwdDir,
  normalizeDir,
  launchDir,
  cwdAllowed,
  parseBrowseRoots,
  insideRoots,
  matchedRoot,
  parseHarnessArgs,
  findSessionFile,
  findSessionFileAnywhere,
  defaultSessionFindAnywhere,
  sessionIdFromFileName,
  readSessionHeader,
  insideDir,
  hasTrashCommand,
  deleteLikePi,
  archiveBody,
  sealAckText,
  archiveWireBody,
  manifestWireRow,
  defaultSessionLookup,
  listSessionsCached,
  buildSpawnSpec,
  parseLivePiPanes,
  sessionIdFromSessionPath,
  piChildEnv,
  resolveAttachFile,
  probeTmux,
  tmuxArg,
  resolveLauncher,
  shellQuote,
  displayPathOf,
  deviceRegisterFrame,
  platformId,
  defaultDeviceName,
  startPiFor,
  formatRemain,
  viewerUrlFromRelay,
  statusText,
  AttachController,
  UNSAFE_PATH,
  START_PI,
  normalizePairCode,
  writeEnvVars,
  removeEnvVars,
  deviceKeyState,
  authPostureOf,
  probeKeyAuth,
  upgradeMain,
  upgradeHint,
  attachAuthFrame,
  attachKeyAuthFrame,
  signAuthResponse,
  newClientNonce,
  keyFingerprint,
  formatFingerprint,
  deviceKeyFilePath,
  writeDeviceKeyFile,
  loadDeviceKeys,
  hasUsableDeviceKey,
  generateDeviceKeys,
  ensureDeviceKeys,
  signPairPop,
  newDevicePairCode,
  accountAckOf,
  storeAccountAck,
  ensureAccountAck,
  syncDeviceKeyId,
  finalizePairKeys,
  pairResultFromMsg,
  requestPairing,
  pairMain,
  pairHint,
  linkHint,
  formatPairCode,
  persistPairResult,
  requestLinkAttempt,
  linkMain,
  startLinkWindowServer,
  renderLinkPage,
  linkWindowStateJson,
  openBrowserDefault,
  doctorHint,
  doctorMain,
  tcpProbe,
  findPiBinary,
  findPiInfo,
  piBinaryProblem,
  isExecutableFile,
  keepAwakeWanted,
  platformLabel,
  tmuxInstallHint,
  currentLocale,
  localeIsUtf8,
  canonicalLocaleName,
  availableUtf8Locale,
  tmuxLocaleOverride,
  tmuxEnvWithLocale,
  nvmNodeBins,
  exitCodeDir,
  exitCodePath,
  writeExitCodePath,
  readExitCodePath,
  readExitCode,
  removeExitCode,
  pidFilePath,
  readPidFile,
  writeStopSignalFile,
  isLocalRelayHost,
  relayHostOf,
  resolveEnvFile,
  attachRelaySafetyError,
  printRemoteRelayWarning,
  loadCloudflaredLib,
  keeperStatePath,
  readLocalRelayConfig,
  localModeInfo,
  rankLanCandidates,
  defaultRouteAddress,
  lanOrigin,
  currentViewerOrigin,
  httpHealthz,
  pidAlive,
  processCmdline,
  createLocalKeeper,
  tunnelStatusLine,
  printLocalAccessLines,
  shareMain,
  shareWindowStateJson,
  renderSharePage,
  startShareWindowServer,
  printShareOffer,
  printTunnelOffer,
  OPS_RESTART_EXIT_CODE,
  PI_PACKAGE_NAME,
  PI_UPDATE_SPEC,
  emptyOperationStatus,
  findPiPackageDir,
  npmShimPathForPackageDir,
  npmPrefixForPackageDir,
  piInstallPlan,
  classifyPiInstallMethod,
  parseSha256Sums,
  pickReleaseAsset,
  extractZipArchive,
  readPreventSleepPref,
  attachModelsReadConfig,
  attachMcpReadConfigList,
  attachWriteSettingsPatch,
  attachProjectRegistryModel,
  attachGetAvailableModelsFallback,
  attachGetProviderAuthFallback,
};

if (require.main === module) {
  // 早期失败（缺 .env、参数不对）也会在构造 AttachController 之前退出：进程级落盘兜底一次。
  // 控制器正常收尾时已经写过同一个文件，这里再写同值无害；--help 之类退出 0 也写 0。
  const processExitFile = String(process.env.PI_REMOTE_EXIT_FILE || "").trim();
  if (processExitFile) {
    process.on("exit", () => {
      if (process.__piRemoteExitWritten) return;
      if (writeExitCodePath(processExitFile, process.exitCode == null ? 0 : process.exitCode)) process.__piRemoteExitWritten = true;
    });
  }
  main(process.argv.slice(2)).then(
    (code) => {
      if (code) process.exit(code);
    },
    (e) => {
      console.error(e && e.message ? e.message : e);
      process.exit(1);
    },
  );
}
