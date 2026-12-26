/**
 * pi-remote attach -- foreground connection window (Windows / macOS / Linux).
 *
 *   node deploy/attach.cjs [project-dir...] [--init]
 *   deploy\attach.cmd (Windows) / deploy/attach.sh (macOS, Linux)
 *
 * While open: writes ~/.pi/agent/remote-attach.json, connects to port 7001, sends device_register,
 * and handles harness_start. On exit / replacement: deletes state file and disconnects.
 * Already-launched pi processes stay running -- the only exception is system operations
 * requested explicitly by the user from Settings to stop/restart processes in this window's ledger.
 *
 * Reads the local session directory (PI_CODING_AGENT_SESSION_DIR,
 * default ~/.pi/agent/sessions) and relays manifests and archive summaries (in memory only);
 * directories come only from the allowlist, browse roots (P9 C), or CLI arguments.
 * Since P9, also handles device-level session deletion (trash preferred, reverse-syncing deleted files)
 * and listing subdirectories inside browse roots. When launching pi:
 *   Pi starts in hidden RPC mode by default. Optional launchers are
 *   Windows console, macOS Terminal and tmux on Linux or macOS.
 *
 * Domain modules under deploy/lib/:
 *   - config-bridge.cjs      device-level settings/models/auth/mcp/keep-awake read/write validation
 *   - attach-env.cjs         platform/paths/allowlist/.env/safety guard/locale/exit codes
 *   - attach-keys.cjs        device identity keys, challenge-response auth, pairing, auth posture
 *   - attach-launch.cjs      session discovery/deletion/sealing, tmux/Terminal/Windows launch & status
 *   - attach-sysops.cjs      pi install detection, update plan, release verification & system probes
 *   - attach-local-mode.cjs  serverless local keeper, QR window, doctor/pair/upgrade/link/share flows
 */
"use strict";

const { randomBytes } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn, spawnSync } = require("node:child_process");

const componentUpdate = require("./lib/component-update.cjs");
if (require.main === module) {
  try {
    componentUpdate.recoverAtStartup(path.resolve(__dirname, ".."), process.env, process.argv.slice(2));
  } catch (error) {
    const detail = /^Another device update|^Files changed after|^Unreadable private|^Check the checkout/.test(error.message)
      ? error.message : "Check the original Pi profile, permissions and private recovery record.";
    console.error("Device update recovery stopped. " + detail);
    process.exit(1);
  }
}

const { isLegacyExtension, recoverManagedPi, checkRestart, restartSession, matchManagedRooms, stopTmuxProcess, stopWindowProcess } = require("./lib/managed-pi.cjs");
const history = require("./lib/session-folders.cjs");
const library = require("./lib/attach-library.cjs");
const {
  renameSessionFileAsync,
  exportSessionFileOnDisk,
  forkSessionFileAsync,
} = require("./session-library.cjs");

const { redactDiagnosticText, appendPrivateLog } = require("./lib/diagnostic-text.cjs");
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
  DIR_LIST_MAX,
  DIR_NAME_MAX,
  BROWSE_ROOTS_MAX,
  CONTROL_CHARS,
  TMUX_EXIT_WAIT_MS,
  TMUX_SETTLE_MS,
  TERMINAL_LAUNCH_WAIT_MS,
  WIN_LAUNCH_WAIT_MS,
  TERMINAL_CLAIM_GRACE_MS,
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
  samePinnedDir,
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
  agentDirectory,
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
  locateForRemoval,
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

const folderOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
function compareFolderNames(a, b) {
  return folderOrder.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

// Pin configured aliases once. If the path is later replaced by a link,
// a new directory must not silently inherit access from the old one.
// Never return a command, terminal output or caller-supplied label. The
// viewer can identify a waiting terminal from this generated name alone.
function tmuxHint(name) {
  return typeof name === "string" && name.length <= 64 && launchMod.LIVE_PI_NAME_RE.test(name)
    ? { tmuxSession: name } : {};
}

function runningClaim(rec) {
  const data = !rec.roomId && tmuxHint(rec.tmuxSession);
  return { ok: true, status: "already_running", roomId: rec.roomId || null, ...(data?.tmuxSession ? { data } : {}) };
}

function pinDirectories(list, platform) {
  if (!Array.isArray(list)) return [];
  if (platform !== HOST_PLATFORM) return list.slice();
  return [...new Set(list.map(item => {
    try { return fs.realpathSync.native(item); } catch { return item; }
  }))];
}

function activeDirectories(list, platform, allowMissing = null) {
  if (platform !== HOST_PLATFORM) return list;
  return list.filter(item => {
    const resolved = path.resolve(item);
    try {
      return samePinnedDir(resolved, fs.realpathSync.native(item), platform);
    } catch (err) {
      // Tests may inject a mock existsDir with synthetic paths that do not exist on disk.
      // Still reject dangling symlinks (lstat succeeds) and non-ENOENT errors.
      if (err && err.code === "ENOENT" && typeof allowMissing === "function") {
        try {
          // Use resolved (trailing slashes stripped) so POSIX lstat does not follow a dangling symlink.
          fs.lstatSync(resolved);
          return false;
        } catch (lstatErr) {
          return lstatErr && lstatErr.code === "ENOENT" && !!allowMissing(item);
        }
      }
      return false;
    }
  });
}

// Do not copy arbitrary model output, log paths or terminal contents
// into command replies. These messages only use process exit codes.
function piExitHint(code) {
  if (Number(code) === 127) return ": [error] pi not found. Check PI_REMOTE_PI_BIN on this computer";
  if (Number(code) === 126) return ": check Pi executable permissions on this computer";
  return ". Check the Pi startup log on this computer";
}

class AttachController {
  constructor(options = {}) {
    const now = Number(options.now) || Date.now();
    this.platform = options.platform || HOST_PLATFORM;
    this.relay = options.relay || "";
    this.windowLease = options.windowLease || null;
    this.verifyLocal = options.verifyLocal === true;
    this.verifyTimer = null;
    this.token = options.token || "";
    this.deviceToken = options.deviceToken || "";
    /** Device identity keys (Phase 1): loaded by main(); enables challenge-response auth instead of tokens. */
    this.deviceKeys = options.deviceKeys || null;
    /** Key file path (Phase 3): lets archive sealing re-read the file so an ACK the extension persisted after this window started is still picked up. */
    this.keyFilePath = options.keyFilePath || "";
    /** Per-connection clientNonce sent in auth; signed when auth_challenge arrives. */
    this.pendingClientNonce = "";
    /** Auth mode reported by relay: token (device token) / legacy (shared token); null on older relays. */
    this.authMode = null;
    this.accountId = options.accountId || "admin";
    this.deviceId = options.deviceId || "";
    this.deviceName = options.deviceName || defaultDeviceName(this.platform);
    this.env = options.env || process.env;
    this.launcherDefault = options.launcher || "";
    this.customLaunchWaitMs = options.launchWaitMs;
    const savedLauncher = (() => {
      const override = configBridge.profileRuntimeOverrides({
        PI_REMOTE_LAUNCHER: options.childEnv?.PI_REMOTE_LAUNCHER ?? this.env.PI_REMOTE_LAUNCHER,
      }).launcher;
      if (override || options.launcher) return override || options.launcher;
      try {
        const cfgDir = resolveConfigAgentDir(this.env, options.agentDir || path.dirname(options.attachFile || defaultAttachFile(this.env)), !!options.agentDir);
        const saved = attachReadJsonObjectFile(path.join(cfgDir, "settings.json"), "settings.json").data;
        const val = saved && saved.piRemote && typeof saved.piRemote === "object" ? saved.piRemote.launcher : "";
        return typeof val === "string" ? val : "";
      } catch {
        return "";
      }
    })();
    const picked = resolveLauncher(savedLauncher, this.platform);
    this.launcher = picked.launcher;
    this.launcherWarning = picked.warning;
    this.terminalApp = options.terminalApp || "Terminal";
    this.scriptDir = options.scriptDir || null;
    /**
     * Wait for the first room, subject to the caller's reply deadline.
     * A slow hidden launch keeps its process record and can join later.
     */
    this.launchWaitMs = this.launchTimeoutFor(picked.launcher);
    /** Pending launch waiters awaiting room arrival: { kind: "cwd"|"session", key, resolve }. */
    this.launchWaiters = new Set();
    this.claimGraceMs = options.claimGraceMs != null ? Math.max(0, Number(options.claimGraceMs) || 0) : TERMINAL_CLAIM_GRACE_MS;
    /** Claim grace timers after soft timeout: key -> {timer, claim}; canceled when room appears or on shutdown. */
    this.claimGraces = new Map();
    /** macOS caffeinate / Linux systemd-inhibit; disabled by default unless enabled by main() from .env. */
    this.keepAwake = options.keepAwake === true && (this.platform === "darwin" || this.platform === "linux");
    this.awakeChild = null;
    /** Exit-code persistence contract: this window's file + child pi dir (defaults to home; injectable in tests). */
    this.exitFile = String(options.exitFile != null ? options.exitFile : this.env.PI_REMOTE_EXIT_FILE || "").trim();
    this.exitHome = options.exitHome || os.homedir();
    this._exitCodeWritten = false;
    /** tmux client locale probed once; undefined = unprobed, "" = no usable UTF-8 locale found. */
    this.tmuxLocale = undefined;
    this._tmuxEnv = null;
    this.projects = pinDirectories(options.projects, this.platform);
    /**
     * P9 C: browse roots allowed for web folder browsing and new sessions. Defaults to [] when
     * constructing AttachController directly (tests / Linux device.cjs) so home is never exposed accidentally.
     */
    this.browseRoots = pinDirectories(options.browseRoots, this.platform).slice(0, BROWSE_ROOTS_MAX);
    /** P9 B: reverse-sync state -- last published session ids, mtimes, and rescan timer. */
    this.publishedFiles = new Map();
    this.publishedPaths = new Map();
    this.publishedIds = new Set();
    this.publishedMtimes = new Map();
    /** P1-1: timestamp of last session_archive send per session id (throttled to 10 min). */
    this.archiveSentAt = new Map();
    this.rescanTimer = null;
    const rescanRaw = Number(options.libraryRescanMs);
    this.libraryRescanMs = Number.isFinite(rescanRaw) && rescanRaw > 0 ? Math.max(LIBRARY_RESCAN_MIN_MS, rescanRaw) : LIBRARY_RESCAN_MS;
    this.dirs = Array.isArray(options.dirs) ? options.dirs.slice() : [];
    this.attachFile = options.attachFile || defaultAttachFile(this.env);
    this.explicitAgentDir = !!options.agentDir;
    // Env handed to every pi this window launches (piChildEnv); empty in the
    // default layout, where start-pi reads the same env file attach did.
    this.childEnv = options.childEnv && typeof options.childEnv === "object" ? { ...options.childEnv } : {};
    if (options.agentDir) {
      // Keep the child in the same explicit profile as the settings editor.
      this.childEnv.PI_CODING_AGENT_DIR = path.resolve(options.agentDir);
    } else if (this.env.PI_CODING_AGENT_DIR && !this.childEnv.PI_CODING_AGENT_DIR) {
      this.childEnv.PI_CODING_AGENT_DIR = agentDirectory(this.env);
    }
    this.maxHours = null;
    this.startedAt = now;
    this.expiresAt = null;
    // Configurable viewer port (--viewer-port / PI_REMOTE_VIEWER_PORT) so status hints stay accurate.
    this.viewerPort = Number(options.viewerPort) > 0 ? Number(options.viewerPort) : (Number(process.env.PI_REMOTE_VIEWER_PORT) > 0 ? Number(process.env.PI_REMOTE_VIEWER_PORT) : 7002);
    /** Serverless mode: viewer URL provider from keeper (tunnel/LAN URL changes dynamically). */
    this.viewerUrlProvider = typeof options.viewerUrlProvider === "function" ? options.viewerUrlProvider : null;
    /** Extra cleanup hook on shutdown (e.g., local-mode keeper stops child processes). */
    this.onShutdown = typeof options.onShutdown === "function" ? options.onShutdown : null;
    this.startPi = options.startPi || startPiFor(this.platform);
    /** Claims for sessionId-form launches (keyed by session id, not cwd): id -> { at, tmuxSession? }. */
    this.spawnedBySession = new Map();
    this.spawnImpl = options.spawnImpl || spawn;
    /** Synchronous spawn helper for fast tmux version/liveness probes. */
    this.spawnSyncImpl = options.spawnSyncImpl || spawnSync;
    this.tmuxInfo = null;
    this.tmuxSettleMs = options.tmuxSettleMs != null ? Number(options.tmuxSettleMs) : TMUX_SETTLE_MS;
    this.tmuxExitWaitMs = options.tmuxExitWaitMs != null ? Number(options.tmuxExitWaitMs) : TMUX_EXIT_WAIT_MS;
    this.WebSocketImpl = options.WebSocketImpl || null;
    /**
     * P9 C: sessionId-form launches search the entire session root (reading cwd from header)
     * instead of only allowlisted projects; injectable for tests.
     */
    this.sessionLookup = options.sessionLookup || ((id) => history.find(this, id));
    this._customExistsDir = typeof options.existsDir === "function";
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
    /** Timestamp of the last frame, ping, or pong received from the relay on this socket. */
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
    this.operationHistory = new Map();
    this.checkingUpdate = false;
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
    this.opsProcessIdentity = typeof options.opsProcessIdentity === "function" ? options.opsProcessIdentity : null;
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
    this.advertisedTrash = hasTrashCommand(this.platform);
    return deviceRegisterFrame({
      accountId: this.accountId,
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      projects: this.projects,
      // P9 B/C: web UI uses `trash` for delete wording and `browse` to toggle folder browsing.
      trash: this.advertisedTrash,
      features: CLIENT_CAPS.filter(
        (cap) => cap === "session.files" || cap === "fs.browse" || cap === "device.ops" || cap === "session.file_ops",
      ),
      browse: { roots: this.browseRoots },
      windowExpiresAt: null,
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
      ...(this.verifyLocal ? { verifyLocal: true } : {}),
      ...(this.windowLease ? { windowId: this.windowLease.id, birth: this.windowLease.birth } : {}),
      ...(this.mode ? { mode: this.mode } : {}),
    });
  }

  ownsStateFile() {
    try {
      const cur = JSON.parse(fs.readFileSync(this.attachFile, "utf8"));
      return Number(cur.pid) === process.pid && (!this.windowLease || cur.windowId === this.windowLease.id);
    } catch {
      return false;
    }
  }

  /**
   * Remove leftover state files whose PID is gone (crash, OOM, taskkill /F) or whose window already expired.
   * Otherwise ownsStateFile() stays false and the extension thinks the window is still open.
   * Never touch a state file belonging to a live window (alive PID or EPERM).
   */
  clearStaleState(now = Date.now()) {
    let cur = null;
    try {
      if (!fs.existsSync(this.attachFile)) return;
      cur = JSON.parse(fs.readFileSync(this.attachFile, "utf8"));
    } catch {
      return; // Unreadable/unparseable: let the overwrite path handle it.
    }
    if (!cur || typeof cur !== "object") return;
    if (Number(cur.pid) === process.pid) return;
    // Expired window: treat as stale even if the PID was reused.
    if (cur.expiresAt != null && Number(cur.expiresAt) > 0 && Number(cur.expiresAt) <= now) {
      removeQuiet(this.attachFile);
      return;
    }
    const pid = Number(cur.pid);
    if (!Number.isInteger(pid) || pid <= 0) return;
    const alive = attachPidAlive(pid, cur.birth);
    if (!alive) removeQuiet(this.attachFile);
  }

  statusLine(now = Date.now()) {
    return statusText({
      connected: this.connected && this.authed,
      reconnecting: this.reconnecting,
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

  /** Print multi-line content (e.g., async tunnel QR code) without corrupting the live TTY status lines. */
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
      this.writeOut("Missing PI_REMOTE_DEVICE_ID. Run: " + initHint(this.platform));
      if (this.exit) this.exit(1);
      return;
    }
    if (this.launcherWarning) this.writeOut(this.launcherWarning);
    // Defer writing state file until auth succeeds so failed boots never look "open".
    if (this.windowLease) {
      this.stopWatchingWindow = this.windowLease.watch(() => {
        this.shutdown("Stopped by local request");
      });
      if (this.windowLease.stopped()) { this.shutdown("Stopped before connecting"); return; }
    }
    this.clearStaleState();
    this.armKeepAwake();
    this.armStatus();
    this.armLiveness();
    this.armProcessExit();
    this.bindProcessSignals();
    this.connect();
  }

  /**
   * macOS: `caffeinate -i -w <pid>`; Linux: `systemd-inhibit` wrapping a watcher shell.
   * Both block only idle sleep (screen dims and lid close still sleep) and exit automatically with attach.
   */
  armKeepAwake() {
    if (!this.keepAwake || this.awakeChild) return;
    const fail = (e) => this.writeOut("Keep-awake did not start (connection unaffected): " + (e && e.message ? e.message : e));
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
        // Non-zero exit on Linux usually means no polkit permission in a non-login session.
        if (wasOurs && code) fail(new Error(`${file} exited with code ${code}`));
      });
    }
    this.writeOut(
      this.platform === "linux"
        ? "Keep-awake: this Linux device will not idle-sleep while the window is open (set PI_REMOTE_KEEP_AWAKE=0 in .env to disable)"
        : "Keep-awake: this Mac will not idle-sleep while the window is open (closing the lid still sleeps; set PI_REMOTE_KEEP_AWAKE=0 in .env to disable)",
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

  /** Always remove the state file on process exit so the extension does not assume the window is open. */
  armProcessExit() {
    if (this._onExit) return;
    this._onExit = () => {
      if (this.ownsStateFile()) removeQuiet(this.attachFile);
      this.writeOwnExitCode(process.exitCode == null ? 0 : process.exitCode);
    };
    process.on("exit", this._onExit);
  }

  /** Persist this window's own exit code so device.sh can report failures when tmux 3.4 drops #{pane_dead_status}. */
  writeOwnExitCode(code) {
    if (!this.exitFile || this._exitCodeWritten) return;
    if (writeExitCodePath(this.exitFile, code)) {
      this._exitCodeWritten = true;
      // Tell the process-level fallback hook not to overwrite after device.sh down cleans up.
      process.__piRemoteExitWritten = true;
    }
  }

  armStatus() {
    if (!this.statusEnabled) return;
    this.paintStatus();
    this.statusTimer = setInterval(() => this.paintStatus(), STATUS_MS);
  }

  bindProcessSignals() {
    if (!this.bindSignals) return;
    this._onSignal = signal => {
      if (signal === "SIGINT" || signal === "SIGBREAK") {
        try { this.windowLease?.close(); } catch { this.writeOut("Could not preserve the manual stop setting."); }
      }
      this.shutdown("Disconnected");
    };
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
    clearTimeout(this.verifyTimer);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.statusTimer) {
      clearInterval(this.statusTimer);
      this.statusTimer = null;
    }
    if (this.bootFallbackTimer) {
      clearTimeout(this.bootFallbackTimer);
      this.bootFallbackTimer = null;
    }
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    // P9 B: stop reverse-sync scanning on shutdown.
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
        this.writeOut("Unable to load ws: " + (e && e.message ? e.message : e));
        this.scheduleReconnect();
        return;
      }
    }
    let ws, check;
    try {
      if (this.verifyLocal) check = require("../relay/readiness").socketCheck(this.relay, this.token);
      ws = check ? new WS(check.url, { handshakeTimeout: 5000 }) : new WS(this.relay);
    } catch (e) {
      this.writeOut("Connection failed: " + (e && e.message ? e.message : e));
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    const onOpen = () => {
      if (this.ws !== ws || this.closing) return;
      if (check) {
        this.verifyTimer = setTimeout(() => {
          if (this.ws === ws && check) ws.terminate();
        }, 3000);
        this.verifyTimer.unref?.();
        return;
      }
      this.connected = true;
      this.reconnecting = false;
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
      if (this.ws !== ws || this.closing) return;
      this.lastSeen = Date.now();
      let frame;
      try {
        frame = JSON.parse(typeof data === "string" ? data : String(data));
      } catch {
        return;
      }
      if (check) {
        clearTimeout(this.verifyTimer);
        if (!check.accepts(frame)) { ws.terminate(); return; }
        check = null;
        return onOpen();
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
    clearTimeout(this.verifyTimer);
    this.connected = false;
    this.authed = false;
    this.ws = null;
    library.cancelLibrary(this);
    // Online rooms are stale immediately on disconnect; clear before reconnecting.
    this.onlineRooms = [];
    if (this.launchWaiters.size) this.abandonLaunchWaiters();
    // Cancel pending boot fallback timer until next auth succeeds.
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
  }

  /** Runs every LIVENESS_TICK_MS; returns status string for tests. */
  checkLiveness(now = Date.now()) {
    const prev = this.lastTick || now;
    this.lastTick = now;
    if (this.closing || !this.ws || !this.connected) return "idle";
    if (now - prev > LIVENESS_TICK_MS + WAKE_GAP_MS) {
      this.dropConnection(`timer was ${Math.round((now - prev) / 1000)}s late (likely woke from sleep)`);
      return "wake";
    }
    // Keep an elapsed silence deadline after an OS clock correction.
    // The user's absolute access window is checked separately.
    if (this.lastSeen > now) this.lastSeen = now;
    const silent = now - (this.lastSeen || now);
    if (silent >= SILENCE_DEAD_MS) {
      this.dropConnection(`no traffic from relay for ${Math.round(silent / 1000)}s`);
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

  /** Drop a suspected half-open socket immediately (terminate skips close handshake) and reset backoff. */
  dropConnection(why) {
    const ws = this.ws;
    if (!ws) return;
    this.writeOut(`Connection unresponsive (${why}); reconnecting`);
    this.ws = null;
    try {
      if (typeof ws.terminate === "function") ws.terminate();
      else ws.close();
    } catch {}
    this.backoff = RECONNECT_MIN;
    this.onSocketClose();
  }

  /** Scan local pi sessions once connected. Failures log one line without interrupting the window. */
  scheduleLibrary() {
    if (this.libraryTimer) clearTimeout(this.libraryTimer);
    this.libraryTimer = setTimeout(() => {
      this.libraryTimer = null;
      this.publishLibrary();
    }, 400);
  }

  /** Local session root: honors PI_CODING_AGENT_SESSION_DIR (matches pi and the extension, P9 §4.5.2). */
  sessionRoot() {
    return sessionRootFromEnv(history.environment(this));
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
    return library.runScan(this, true);
  }

  /**
   * P9 B reverse sync: started on auth, stopped on shutdown.
   * Scans session root every ${libraryRescanMs}ms: emits removed ids and metadata rows for changes.
   * P1-1: sends full session_archive payloads only for newly seen or offline sessions, at most once per 10 min.
   */
  startRescan() {
    if (this.rescanTimer) return;
    this.rescanTimer = setInterval(() => {
      void this.rescanOnce();
    }, this.libraryRescanMs);
    if (typeof this.rescanTimer.unref === "function") this.rescanTimer.unref();
  }

  stopRescan() {
    library.cancelLibrary(this);
    if (!this.rescanTimer) return;
    clearInterval(this.rescanTimer);
    this.rescanTimer = null;
  }

  async rescanOnce() {
    return library.runScan(this, false);
  }

  sendRemoved(ids) {
    return library.sendRemoved(this, ids);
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
      // Only answer in key mode using DIK; if material is missing, let relay timeout and surface auth failure.
      if (this.deviceKeys && this.pendingClientNonce) {
        try {
          this.send({ type: "auth_response", sig: signAuthResponse(this.deviceKeys, this.deviceId, frame.nonce, this.pendingClientNonce) });
        } catch (e) {
          this.writeOut("Auth challenge response failed (local key unusable): " + (e && e.message ? e.message : e));
        }
      }
      return;
    }
    if (frame.type === "auth_result") {
      if (!frame.ok) {
        if (frame.code === "server_error" && frame.retryable === true) {
          this.writeOut("Device records are temporarily unavailable. The connection will retry.");
          this.ws?.close();
          return;
        }
        const reason = "Relay authentication failed: " + (frame.error || "Incorrect token");
        const repair = frame.code === "device_revoked" || frame.code === "device_mismatch" || ((this.deviceToken || this.deviceKeys) && frame.code === "auth_failed");
        this.shutdown(repair ? `${reason}. Generate a pairing code in the web UI and run: ${pairHint(this.platform)}` : reason, 1);
        return;
      }
      this.authed = true;
      this.trackLaunch = Array.isArray(frame.caps) && frame.caps.includes("session.launch");
      this.resyncEnabled = Array.isArray(frame.caps) && frame.caps.includes("session.resync");
      this.previewOnDemand = Array.isArray(frame.caps) && frame.caps.includes("session.preview");
      this.manifestBatch = Array.isArray(frame.caps) && frame.caps.includes("session.batch") ? frame.manifestBatch : null;
      this.legacyPreviews = false;
      this.authMode = typeof frame.auth === "string" ? frame.auth : null;
      // Write state on initial auth; on reconnect only overwrite if missing or owned by this window.
      if (!this.stateWritten || this.ownsStateFile() || !fs.existsSync(this.attachFile)) {
        this.writeState();
        this.stateWritten = true;
      }
      this.send(this.registerFrame());
      this.paintStatus();
      this.scheduleLibrary();
      // P9 B: reverse-sync timer tracks auth state.
      this.startRescan();
      if (!this.booted) {
        this.booted = true;
        // Wait for the first room_list before launching boot dirs or restarting pis after component update
        // so we do not duplicate already-running sessions or race bootDirs.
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
      this.shutdown("Replaced by another attach window");
      return;
    }
    if (frame.type === "session_manifest_applied" && this.authed && this.manifestBatch) {
      library.confirmed(this, frame);
      return;
    }
    if (frame.type === "session_resync" && this.authed && this.resyncEnabled) {
      if (frame.deviceId === this.deviceId && typeof frame.resyncId === "string" && /^[a-f0-9]{32}$/.test(frame.resyncId) &&
          !this.libraryScan) void library.runScan(this, true, frame.resyncId);
      return;
    }
    if (frame.type === "session_preview" && this.authed && this.previewOnDemand) {
      library.preview(this, frame);
      return;
    }
    if (frame.type === "error" && frame.code === "profile_mismatch") {
      this.shutdown("This device belongs to a different personal profile. Check the relay account on this computer.", 1);
      return;
    }
    if (frame.type === "error" && frame.code === "server_error" && frame.deviceId === this.deviceId) {
      this.writeOut("Device records are temporarily unavailable. The connection will retry.");
      return;
    }
    if (frame.type === "room_list") {
      // A TCP handshake can succeed while registration is still failing.
      if (this.authed) this.backoff = RECONNECT_MIN;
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
      // P9 §4.5.3: dispatch by command name; always reply to unknown commands so relay doesn't time out.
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
      this.reply(frame.id, { ok: false, code: "unknown_command", error: "This device's attach window does not support " + name });
      return;
    }
    if (frame.type === "error" && frame.code === "unknown_type") {
      if (!this._unknownLogged) {
        this._unknownLogged = true;
        this.writeOut("Relay does not recognize this device frame yet (window stays open pending relay upgrade): " + (frame.message || ""));
      }
    }
  }

  /**
   * Wait for a session to appear online after launching Terminal/console.
   * Resolves {roomId} on success or {failed}/{pending} on error/timeout; null if waiting is disabled.
   */
  armLaunchWaiter(kind, key, timeoutMs, options = {}) {
    if (!(timeoutMs > 0) || !key) return null;
    const waiter = { kind, key, launchId: options.launchId, resolve: null };
    let timer = null;
    const promise = new Promise((resolve) => {
      waiter.resolve = (value) => {
        if (!this.launchWaiters.has(waiter)) return;
        this.launchWaiters.delete(waiter);
        if (timer) clearTimeout(timer);
        resolve(value);
        return true;
      };
    });
    timer = setTimeout(() => {
      if (options.timeoutIsFailure) {
        // A console may return immediately even when Pi cannot start.
        waiter.resolve({ failed: options.timeoutMessage || `Session did not come online within ${Math.round(timeoutMs / 1000)}s` });
        return;
      }
      // Hand off to the room roster. Preserve ownership of the running child.
      waiter.resolve({ pending: true });
    }, timeoutMs);
    this.launchWaiters.add(waiter);
    return { promise, fail: (why) => waiter.resolve({ failed: why }), ready: roomId => waiter.resolve({ roomId }) };
  }

  /** On room_list arrival, resolve matching launch waiters with their room id. */
  settleLaunchWaiters(online) {
    for (const waiter of [...this.launchWaiters]) {
      const hit = waiter.kind === "session"
        ? online.find((r) => String(r.id) === waiter.key)
        : online.find((r) => (!waiter.launchId || r.launchId === waiter.launchId) && normalizeDir(r.cwd, this.platform) === waiter.key);
      if (hit) waiter.resolve({ roomId: hit.id ? String(hit.id) : null });
    }
  }

  /** Connection dropped or shutting down: resolve waiters as pending without deleting scripts or claims. */
  abandonLaunchWaiters() {
    for (const waiter of [...this.launchWaiters]) waiter.resolve({ pending: true });
  }

  /** Release claim if the room still has not appeared 30s after soft timeout (script stays intact). */
  scheduleClaimGrace(plan) {
    const sessionKey = plan.sessionId ? String(plan.sessionId) : "";
    const cwdKey = plan.sessionId ? "" : normalizeDir(plan.cwd, this.platform);
    const mapKey = sessionKey ? `session:${sessionKey}` : `cwd:${cwdKey}`;
    const claim = sessionKey ? this.spawnedBySession.get(sessionKey) : this.spawnedByCwd.get(cwdKey);
    if (!claim || (claim.hidden && claim.runnerPid)) return;
    const prior = this.claimGraces.get(mapKey);
    if (prior) clearTimeout(prior.timer);
    const timer = setTimeout(() => {
      if (this.claimGraces.get(mapKey)?.claim !== claim) return;
      this.claimGraces.delete(mapKey);
      // Identity check so we never delete a claim created by a newer launch.
      const current = sessionKey ? this.spawnedBySession.get(sessionKey) : this.spawnedByCwd.get(cwdKey);
      if (current !== claim) return;
      if (sessionKey) this.spawnedBySession.delete(sessionKey);
      else {
        this.spawnedByCwd.delete(cwdKey);
        this.seenOnline.delete(cwdKey);
      }
      this.writeOut(`Session did not come online within ${Math.round(this.claimGraceMs / 1000)}s; released claim (room can still be used if it appears later)`);
    }, this.claimGraceMs);
    if (typeof timer.unref === "function") timer.unref();
    this.claimGraces.set(mapKey, { timer, claim });
  }

  observeRooms(rooms) {
    const list = Array.isArray(rooms) ? rooms.filter(Boolean) : [];
    const tagged = list.some((r) => r.deviceId);
    const mine = tagged ? list.filter((r) => String(r.deviceId) === String(this.deviceId)) : list;
    const online = mine.filter((r) => r.online);
    const managed = matchManagedRooms(this, online);
    // A hidden child remains live during network churn. A room in the
    // same directory can belong to another Pi, so keep the process claim
    // tied to this launch until its runner exits.
    for (const r of online) {
      if (r.id == null) continue;
      const key = String(r.id);
      const claim = this.spawnedBySession.get(key);
      if (managed.has(claim) || claim?.process?.instance) continue;
      if (claim?.runnerPid) {
        claim.roomId = key;
        claim.process ??= readPidFile(claim.pidFile);
      } else this.spawnedBySession.delete(key);
    }
    const byCwd = new Map();
    const byLaunch = new Map();
    for (const r of online) {
      const key = normalizeDir(r.cwd, this.platform);
      if (key && !byCwd.has(key)) byCwd.set(key, r);
      if (r.launchId) byLaunch.set(r.launchId, r);
    }
    for (const [cwd, rec] of this.spawnedByCwd) {
      const room = managed.get(rec) || (rec?.process?.instance ? null : rec?.launchId ? byLaunch.get(rec.launchId)
        : rec?.sessionId ? online.find(r => r.id === rec.sessionId) : byCwd.get(cwd));
      if (room && normalizeDir(room.cwd, this.platform) === cwd) {
        if (rec && room.id) {
          rec.roomId = String(room.id);
          rec.sessionId = rec.roomId;
          if (rec.runnerPid) rec.process ??= readPidFile(rec.pidFile);
        }
        this.seenOnline.add(cwd);
      } else if (this.seenOnline.delete(cwd)) {
        if ((rec?.runnerPid || rec?.process?.instance || rec?.tmuxSession) && this.claimAlive(rec)) rec.roomId = null;
        else this.spawnedByCwd.delete(cwd);
      }
    }
    this.onlineRooms = online;
    if (this.launchWaiters.size) this.settleLaunchWaiters(online);
    // Room arrived within grace period: cancel the pending claim-release timer.
    if (this.claimGraces.size) {
      for (const [key, entry] of [...this.claimGraces]) {
        const hit = key.startsWith("session:")
          ? online.find((r) => String(r.id) === key.slice("session:".length))
          : online.find((r) => (!entry.claim.launchId || r.launchId === entry.claim.launchId) &&
            normalizeDir(r.cwd, this.platform) === key.slice("cwd:".length));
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
    recoverManagedPi(this);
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
      if (!result.ok) this.writeOut(result.error || "Launch failed: " + displayPathOf(dir));
      else if (result.status === "already_running") this.writeOut("Already running (skipped): " + displayPathOf(dir));
      else this.writeOut("Launched: " + displayPathOf(dir));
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
    // The relay already started its command timer. Reserve time for
    // transit and the reply, including time spent locating a session.
    const limit = Number(frame.timeoutMs);
    const replyBy = Number.isFinite(limit) && limit > 0
      ? performance.now() + limit - Math.min(2000, limit / 4) : Infinity;
    const result = await this.launch({ cwd: args.cwd, sessionId: args.sessionId, source: "remote", replyBy });
    this.reply(frame && frame.id, result);
  }

  /**
   * command_result frame (P9 §4.5.4): merges result.data fields into frame.data
   * (e.g. `method` for delete, `root`/`entries` for list_dirs).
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
      frame.error = src.error || "Execution failed";
      if (src.code) frame.code = src.code;
      frame.data = { ...extra, ok: false, error: frame.error };
      if (src.code) frame.data.code = src.code;
    }
    this.send(frame);
  }

  /**
   * P9 B: device-level session deletion (works even when no pi process is running).
   * Never trusts remote paths: resolves by sessionId under sessionRoot, checks realpath jail,
   * and deletes like pi (trash preferred).
   */
  async onDeleteSession(frame) {
    const sessionId = String((frame.args && frame.args.sessionId) || "").trim();
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "Invalid session id" });
    }
    // Same as pi: refuse to delete a currently active session.
    if ((this.onlineRooms || []).some((room) => String(room && room.id) === sessionId)) {
      return this.reply(frame.id, { ok: false, code: "session_running", error: "Session is running and can’t be deleted" });
    }
    const scope = history.folders(this);
    const hint = typeof frame.args?.pathHint === "string" ? frame.args.pathHint.trim() : "";
    if (hint && !history.flatFile(scope, hint) && this.pathHintOutsideRoot(hint, sessionId, scope.root)) {
      return this.reply(frame.id, { ok: false, code: "session_outside_root", error: PROTOCOL.errors.session_outside_root.message });
    }
    const found = history.locate(scope, sessionId, hint);
    if (!found.ok) return this.reply(frame.id, found);
    const file = found.file;
    if (!file) {
      this.sendRemoved([sessionId]);
      return this.reply(frame.id, { ok: true, status: "already_deleted", data: { method: null } });
    }
    const response = deleteLikePi(file, this.platform, process.env, this.advertisedTrash || frame.args?.requireTrash === true);
    if (!response.ok) return this.reply(frame.id, { ok: false, code: "internal", error: response.error });
    this.writeOut("Deleted session " + sessionId + " (" + response.method + ")");
    this.sendRemoved([sessionId]);
    this.reply(frame.id, { ok: true, status: "deleted", data: { method: response.method } });
  }

  /** Resolve and validate that a session file sits inside sessionRoot (lexical check, stat, then realpath). */
  resolveSessionFileInRoot(rawPath) {
    const raw = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!raw) return { ok: false, code: "bad_args", error: "Missing sessionPath" };
    if (unsafePath(raw, this.platform)) return { ok: false, code: "bad_args", error: "Session path contains disallowed characters" };
    const abs = path.resolve(raw);
    if (!abs.toLowerCase().endsWith(".jsonl")) return { ok: false, code: "bad_args", error: "Only .jsonl session files are supported" };
    const scope = history.folders(this);
    if (history.flatFile(scope, abs)) return { ok: true, file: abs, realFile: fs.realpathSync.native(abs) };
    const root = scope.tree;
    if (!root || scope.flat.has(path.dirname(abs))) {
      return { ok: false, code: "bad_args", error: "Session path is out of bounds" };
    }
    const rootAbs = path.resolve(root);
    let realRoot;
    try {
      realRoot = fs.realpathSync.native(root);
    } catch {
      realRoot = rootAbs;
    }
    if (!insideDir(abs, rootAbs, this.platform) && !insideDir(abs, realRoot, this.platform)) {
      return { ok: false, code: "bad_args", error: "Session path is out of bounds" };
    }
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      if (e && e.code === "ENOENT") return { ok: false, code: "not_found", error: "Session file not found: " + abs };
      return { ok: false, code: "internal", error: "Failed to read session file: " + (e && e.message ? e.message : e) };
    }
    if (!st.isFile()) return { ok: false, code: "bad_args", error: "Not a regular session file: " + abs };
    let realFile;
    try {
      realFile = fs.realpathSync.native(abs);
    } catch (e) {
      return { ok: false, code: "internal", error: "Failed to read session path: " + (e && e.message ? e.message : e) };
    }
    const [folder] = path.relative(realRoot, realFile).split(path.sep);
    if (!insideDir(realFile, realRoot, this.platform) || scope.excluded.has(folder)) {
      return { ok: false, code: "bad_args", error: "Session path is out of bounds" };
    }
    return { ok: true, file: abs, realFile };
  }

  /** Push an incremental manifest + archive update after file ops and schedule a rescan so the UI updates immediately. */
  pushSessionFileUpdate(res) {
    if (!res) return null;
    const wireSession = res.archive ? this.manifestWire(res.archive) : res.session;
    if (wireSession?.id) this.libraryScan?.changed.add(wireSession.id);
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
      return this.reply(frame.id, { ok: false, code: "session_running", error: "Session is running and cannot be renamed directly" });
    }
    let res;
    try {
      const owner = this.ws;
      res = await renameSessionFileAsync(resolved.realFile, args.name, {
        sessionId: args.sessionId || header?.id,
        ensureCurrent: () => {
          if (this.ws !== owner || (this.onlineRooms || []).some(room => idCandidates.has(room?.id))) {
            throw Object.assign(new Error("Session is running and cannot be renamed directly"), { code: "session_running" });
          }
        },
      });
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
      res = exportSessionFileOnDisk(resolved.realFile, args.format, { maxBytes: args.maxBytes, sessionId: args.sessionId });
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
      const owner = this.ws;
      res = await forkSessionFileAsync(resolved.realFile, {
        sessionId: args.sessionId,
        ensureCurrent: () => {
          if (this.ws !== owner) throw Object.assign(new Error("Session changed"), { code: "session_switched" });
        },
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
   * P1-3: check whether pathHint points to an existing file matching sessionId outside sessionRoot.
   * Used solely to choose the error code; never deletes from pathHint.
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
   * P9 C: list subdirectories inside browse roots (directory names only, no file contents).
   * Security rules (spec §5.3.3): disabled -> browse_disabled; unsafePath + absolute check;
   * realpath must fall within a browse root; non-recursive; capped at 500 entries.
   */
  onListDirs(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const roots = activeDirectories(this.browseRoots, this.platform);
    if (!roots.length) {
      return this.reply(frame.id, { ok: false, code: "browse_disabled", error: "Folder browsing is not enabled on this device" });
    }
    const after = args.after === undefined ? "" : args.after;
    if (typeof after !== "string" || after.length > DIR_NAME_MAX || CONTROL_CHARS.test(after) ||
        after.includes("/") || (this.platform === "win32" && after.includes("\\"))) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "Invalid folder position. Reopen the folder." });
    }
    let target = args.path == null ? "" : String(args.path).trim();
    if (!target) target = roots[0];
    if (unsafePath(target, this.platform)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "Path contains disallowed characters" });
    }
    const pApi = pathApi(this.platform);
    if (!pApi.isAbsolute(target)) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "path must be an absolute path" });
    }
    let real;
    try {
      // realpathSync.native resolves Windows junctions (spec §5.3.2).
      real = fs.realpathSync.native(target);
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    const root = matchedRoot(real, roots, this.platform);
    if (!root) {
      return this.reply(frame.id, { ok: false, code: "fs_outside_root", error: "Outside the allowed browsing area" });
    }
    let st;
    try {
      st = fs.statSync(real);
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    if (!st.isDirectory()) {
      return this.reply(frame.id, { ok: false, code: "fs_not_dir", error: "This is not a folder" });
    }
    const showHidden = args.showHidden === true;
    let dirents = [];
    try {
      dirents = fs.readdirSync(real, { withFileTypes: true });
    } catch (e) {
      return this.replyPathError(frame.id, e);
    }
    // Re-scan for every page, so a removed directory or a changed link
    // never keeps old permissions. The last name is an ordering boundary,
    // not a path. A deterministic tie break handles File1/file01 on Linux.
    const names = dirents.filter(entry =>
      (entry.isDirectory() || entry.isSymbolicLink()) &&
      entry.name && (showHidden || !entry.name.startsWith(".")) &&
      entry.name.length <= DIR_NAME_MAX && !CONTROL_CHARS.test(entry.name) &&
      !unsafePath(entry.name, this.platform) && (!after || compareFolderNames(entry.name, after) > 0));
    names.sort((a, b) => compareFolderNames(a.name, b.name));
    const entries = [];
    let truncated = false;
    for (const dirent of names) {
      const name = dirent.name;
      const full = pApi.join(real, name);
      if (dirent.isSymbolicLink()) {
        try {
          const linked = fs.realpathSync.native(full);
          if (!insideRoots(linked, roots, this.platform) || !fs.statSync(linked).isDirectory()) continue;
        } catch { continue; }
      }
      if (entries.length === DIR_LIST_MAX) { truncated = true; break; }
      entries.push({ name, path: full });
    }
    const atRoot = rootCompareKey(real, this.platform) === rootCompareKey(root, this.platform);
    this.reply(frame.id, {
      ok: true,
      status: "ok",
      data: {
        root,
        path: real,
        parent: atRoot ? null : pApi.dirname(real),
        entries,
        truncated,
        ...(truncated ? { nextAfter: entries.at(-1).name } : {}),
      },
    });
  }

  /** Map onListDirs filesystem errors to protocol error codes. */
  replyPathError(id, e) {
    const code = e && e.code;
    if (code === "ENOENT") return this.reply(id, { ok: false, code: "fs_not_found", error: "Folder doesn't exist" });
    if (code === "EACCES" || code === "EPERM") return this.reply(id, { ok: false, code: "fs_denied", error: "No permission to read this folder" });
    if (code === "ENOTDIR") return this.reply(id, { ok: false, code: "fs_not_dir", error: "This is not a folder" });
    return this.reply(id, { ok: false, code: "internal", error: "Failed to read folder: " + (e && e.message ? e.message : e) });
  }

  /**
   * Device-level read-only file preview (get_file) for archived/unloaded sessions or when no room is active.
   * Root selection (strict jail):
   *   1. With sessionId: use cwd from the real local session header (must match cwd if also provided)
   *   2. Otherwise with cwd: must pass launchAllowed (projects allowlist or browseRoots)
   *   3. Neither provided: match an allowed root enclosing absolute path, else fall back to projects[0]
   */
  async onGetFile(frame) {
    const args = frame && frame.args && typeof frame.args === "object" ? frame.args : {};
    const targetPath = typeof args.path === "string" ? args.path.trim() : "";
    if (!targetPath) {
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "get_file requires path" });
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
      if (!found || found.deleted || !found.cwd) {
        return this.reply(frame.id, { ok: false, code: "session_not_found", error: "This session does not exist on this device" });
      }
      if (found && !found.deleted && found.cwd) {
        if (wantCwd && normalizeDir(wantCwd, this.platform) !== normalizeDir(found.cwd, this.platform)) {
          return this.reply(frame.id, { ok: false, code: "cwd_not_allowed", error: "This path is outside the current session directory" });
        }
        root = String(found.cwd);
      }
    }

    if (!root && wantCwd) {
      if (unsafePath(wantCwd, this.platform) || !this.launchAllowed(wantCwd)) {
        return this.reply(frame.id, { ok: false, code: "cwd_not_allowed", error: "This path is outside the current session directory" });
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
      if (!root && this.projects.length && this.launchAllowed(this.projects[0])) root = this.projects[0];
    }

    if (!root) {
      return this.reply(frame.id, { ok: false, code: "not_ready", error: "Current session has no working directory; cannot read file" });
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

  /** P9 C: directories permitted for remote/local launches (allowlist or inside browseRoots). */
  launchAllowed(cwd) {
    // Tests injecting a mock existsDir control missing-dir spawn_failed checks in planLaunch,
    // not allowlist membership; activeDirectories still rejects real dangling symlinks.
    const allowMissing = this._customExistsDir ? () => true : null;
    if (cwdAllowed(cwd, activeDirectories(this.projects, this.platform, allowMissing), this.platform)) return true;
    const roots = activeDirectories(this.browseRoots, this.platform, allowMissing);
    if (!roots.length) return false;
    try { return insideRoots(realDir(String(cwd), this.platform), roots, this.platform); }
    catch { return false; }
  }

  /**
   * source=remote: cwd must be allowlisted (or under browseRoots). source=cli: allows unlisted paths.
   * Returns already_running if an online room or recent launch claim already covers the target.
   */
  async planLaunch({ cwd, sessionId, source, resume }) {
    const parsed = parseHarnessArgs({ cwd, sessionId });
    if (!parsed.ok) return parsed;
    // B-4: pick up pis left running by a previous window before deciding
    // anything; relay room state alone missed them during reconnect churn.
    this.adoptLivePi();
    if (!this.checkedWorkers) {
      launchMod.cleanLaunchValues(exitCodeDir(this.exitHome, this.childEnv));
      this.checkedWorkers = true;
    }
    let targetCwd = parsed.cwd || "";
    let sessionPath = null;
    if (parsed.sessionId) {
      // Check online rooms by sessionId first so another room in the same cwd does not shadow this session.
      const byId = (this.onlineRooms || []).find((r) => String(r && r.id) === String(parsed.sessionId));
      if (byId) return { ok: true, status: "already_running", roomId: String(byId.id) };
      let found = null;
      try {
        if (resume) {
          found = restartSession(this, parsed.sessionId, resume);
          if (!found.ok) return found;
        } else {
          found = await this.sessionLookup(parsed.sessionId, this.projects);
        }
      } catch (e) {
        return { ok: false, code: "spawn_failed", error: "Failed to start local device: " + (e && e.message ? e.message : e) };
      }
      if (!found || found.deleted || (!found.path && !(resume && found.emptySession))) {
        return { ok: false, code: "session_not_found", error: "This session does not exist on this device" };
      }
      targetCwd = found.cwd;
      sessionPath = found.path;
      // P9 C: session header cwd may reside under browseRoots instead of projects.
      if (!targetCwd || (source !== "cli" && !this.launchAllowed(targetCwd))) {
        return { ok: false, code: "cwd_not_allowed", error: "This directory isn't on this device's allowlist" };
      }
    } else if (source !== "cli" && !this.launchAllowed(targetCwd)) {
      return { ok: false, code: "cwd_not_allowed", error: "This directory isn't on this device's allowlist" };
    }
    if (!targetCwd || unsafePath(targetCwd, this.platform) || (sessionPath && unsafePath(sessionPath, this.platform))) {
      return { ok: false, code: "spawn_failed", error: "Failed to start local device: path contains disallowed characters" };
    }
    let resolved;
    try {
      resolved = launchDir(String(targetCwd), this.platform);
    } catch {
      return { ok: false, code: "spawn_failed", error: "Failed to start local device: invalid directory" };
    }
    if (!this.existsDir(resolved)) {
      return { ok: false, code: "spawn_failed", error: "Failed to start local device: directory does not exist" };
    }
    // Check existing online room by cwd only for cwd-form launches; sessionId-form checked by id above.
    if (!parsed.sessionId) {
      const online = this.findOnline(resolved);
      if (online) return { ok: true, status: "already_running", roomId: online.id ? String(online.id) : null };
    }
    // Session lookup may have yielded while a previous launch wrote its
    // marker or reconnected. The diagnostics cache cannot decide a launch.
    if (!recoverManagedPi(this, { beforeLaunch: true })) {
      return { ok: false, code: "busy", error: "Could not check for running Pi sessions. Check the Pi data folder on the computer and try again." };
    }
    if (parsed.sessionId) {
      // sessionId-form launches track claims per session id so sibling sessions in the same cwd don't collide.
      const sid = String(parsed.sessionId);
      if (this.onlineRooms.some(room => String(room.id) === sid)) {
        return { ok: true, status: "already_running", roomId: sid };
      }
      for (const claim of this.spawnedByCwd.values()) {
        if (claim?.hidden && claim.sessionId === sid && this.claimAlive(claim)) {
          return { ok: true, status: "already_running", roomId: claim.roomId || null };
        }
      }
      const rec = this.spawnedBySession.get(sid);
      // An adopted process can still be alive after many hours. Claim age
      // is irrelevant when process liveness is available, so
      // drop a dead claim as soon as the process exits.
      if (rec?.runnerPid || rec?.tmuxSession) {
        if (this.claimAlive(rec)) return runningClaim(rec);
        this.spawnedBySession.delete(sid);
      } else if (rec && Date.now() - (rec.at || 0) < SPAWN_CLAIM_MS && this.claimAlive(rec)) {
        return { ok: true, status: "already_running", roomId: null };
      } else {
        this.spawnedBySession.delete(sid);
      }
      return { ok: true, status: "spawn", cwd: resolved, sessionPath, sessionId: sid,
        ...(resume?.emptySession && !sessionPath ? { emptySessionId: sid } : {}), source: source || "remote" };
    }
    const key = normalizeDir(resolved, this.platform);
    for (const rec of this.spawnedBySession.values()) {
      if (rec?.hidden && rec.cwd && normalizeDir(rec.cwd, this.platform) === key && this.claimAlive(rec)) {
        return { ok: true, status: "already_running", roomId: rec.roomId || null };
      }
    }
    if (key && this.spawnedByCwd.has(key)) {
      const rec = this.spawnedByCwd.get(key) || {};
      // B-4: same rule for adopted cwd claims -- liveness, not claim age.
      if (rec.runnerPid || rec.tmuxSession) {
        if (this.claimAlive(rec)) {
          return runningClaim(rec);
        }
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
      } else {
        const age = Date.now() - (rec.at || 0);
        // Fall back to the claim age only when we cannot probe a process or terminal.
        if (age < SPAWN_CLAIM_MS && this.claimAlive(rec)) {
          return runningClaim(rec);
        }
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
      }
    }
    return { ok: true, status: "spawn", cwd: resolved, sessionPath, source: source || "remote" };
  }

  async launch({ cwd, sessionId, source, resume, replyBy = Infinity }) {
    // Return harness_busy so the web UI can prompt retry while a tmux launch settles (~1.5s).
    if (this.starting) return { ok: false, code: "harness_busy", error: "Another session is starting. Please wait." };
    this.starting = true;
    try {
      const plan = await this.planLaunch({ cwd, sessionId, source, resume });
      if (!plan.ok || plan.status !== "spawn") return plan;
      // Terminal waits for room arrival; tmux waits for new-session and early-exit settle.
      const track = this.trackLaunch && source === "remote" && !plan.sessionId;
      const legacy = track && isLegacyExtension(this.extensionSyncTargetPath());
      const launchId = track && !legacy ? randomBytes(16).toString("hex") : null;
      const spawned = await this.spawnPlanned(plan, { launchId, replyBy, legacy });
      if (spawned?.unconfirmed) {
        return { ok: false, code: "result_unknown",
          error: "Pi started but its session could not be confirmed. Check the session list and update the Pi extension." };
      }
      if (spawned?.failed) return { ok: false, code: "spawn_failed", error: "Failed to start local device: " + spawned.failed };
      const data = { ...(launchId ? { launchId } : {}), ...tmuxHint(spawned?.tmuxSession) };
      return { ok: true, status: "started", roomId: spawned?.roomId || undefined, ...(launchId || data.tmuxSession ? { data } : {}) };
    } catch (e) {
      return { ok: false, code: "spawn_failed", error: "Failed to start local device: " + (e && e.message ? e.message : e) };
    } finally {
      this.starting = false;
    }
  }

  runtimeEnv() {
    return {
      PI_REMOTE_IDLE_TIMEOUT_MINUTES: this.childEnv.PI_REMOTE_IDLE_TIMEOUT_MINUTES ?? this.env.PI_REMOTE_IDLE_TIMEOUT_MINUTES,
      PI_REMOTE_LAUNCHER: this.childEnv.PI_REMOTE_LAUNCHER ?? this.env.PI_REMOTE_LAUNCHER,
    };
  }

  launchTimeoutFor(mode) {
    if (this.customLaunchWaitMs != null) return Math.max(0, Number(this.customLaunchWaitMs) || 0);
    if (mode === "hidden") return 15000;
    if (this.platform === "win32") return WIN_LAUNCH_WAIT_MS;
    return this.platform === "darwin" && mode === "terminal" ? TERMINAL_LAUNCH_WAIT_MS : 0;
  }

  refreshLauncher(saved) {
    const override = configBridge.profileRuntimeOverrides(this.runtimeEnv());
    const picked = resolveLauncher(override.launcher || saved?.launcher || this.launcherDefault, this.platform);
    if (picked.launcher !== this.launcher) this.launchWaitMs = this.launchTimeoutFor(picked.launcher);
    this.launcher = picked.launcher;
    this.launcherWarning = picked.warning;
    return override;
  }

  /** Returns null when launched immediately, or a Promise<{failed?}|{roomId?}> for async launchers. */
  spawnPlanned(plan, { launchId = null, replyBy = Infinity, legacy = false } = {}) {
    // A different Pi process may have saved the preference since attach started.
    const saved = attachReadJsonObjectFile(path.join(this.configAgentDir(), "settings.json"), "settings.json").data;
    this.refreshLauncher(saved.piRemote);
    if (this.launcher !== "hidden" && !fs.existsSync(this.startPi)) throw new Error("Not found: " + this.startPi);
    let tmux = null;
    if (this.launcher === "tmux") {
      tmux = this.tmux();
      if (!tmux) throw new Error(`tmux not found (${tmuxInstallHint(this.platform)})`);
    }
    const spec = buildSpawnSpec({
      cwd: plan.cwd,
      sessionPath: plan.sessionPath,
      emptySessionId: plan.emptySessionId,
      startPi: this.startPi,
      platform: this.platform,
      launcher: this.launcher,
      terminalApp: this.terminalApp,
      scriptDir: this.scriptDir,
      keepFailed: !!(tmux && tmux.keepFailed),
      exitHome: this.exitHome,
      childEnv: launchId ? { ...this.childEnv, PI_REMOTE_LAUNCH_ID: launchId } : this.childEnv,
    });
    if (spec.script) {
      // wx: fail if file already exists rather than following a planted symlink.
      fs.writeFileSync(spec.script.path, spec.script.text, { mode: spec.script.mode, flag: "wx" });
    }
    // An older installed extension cannot echo launchId. For a hidden
    // child ask that exact Pi over RPC, never infer the target from cwd.
    const probe = spec.hidden && legacy;
    if (probe) spec.options.stdio = ["ignore", "ignore", "ignore", "ipc"];
    const bySession = !!plan.sessionId;
    const key = bySession ? String(plan.sessionId) : normalizeDir(plan.cwd, this.platform);
    const claims = bySession ? this.spawnedBySession : this.spawnedByCwd;
    const graceKey = (bySession ? "session:" : "cwd:") + key;
    const claim = {
      at: Date.now(), source: plan.source || "remote", cwd: plan.cwd,
      ...(!bySession ? { roomId: null } : {}),
      ...(launchId ? { launchId } : {}),
      ...(spec.tmuxSession ? { tmuxSession: spec.tmuxSession } : {}),
      ...(spec.hidden ? { hidden: true } : {}),
      ...(spec.exitFile ? { exitFile: spec.exitFile } : {}),
      ...(spec.logFile ? { logFile: spec.logFile } : {}),
      ...(spec.pidFile ? { pidFile: spec.pidFile } : {}),
    };
    let released = false;
    const release = (why) => {
      if (released) return;
      released = true;
      if (why) this.writeOut("Launch failed: " + why);
      if (spec.envFile) removeQuiet(spec.envFile.path);
      if (spec.script) removeQuiet(spec.script.path);
      if (spec.exitFile) removeQuiet(spec.exitFile);
      if (spec.pidFile) {
        removeQuiet(spec.pidFile);
        removeQuiet(spec.pidFile + ".stop");
      }
      // Delayed exit and error events from an old runner may arrive
      // after an explicit stop and a replacement launch.
      const grace = this.claimGraces.get(graceKey);
      if (grace?.claim === claim) {
        clearTimeout(grace.timer);
        this.claimGraces.delete(graceKey);
      }
      const current = bySession && claim.sessionId ? claim.sessionId : key;
      if (!current || claims.get(current) !== claim) return;
      claims.delete(current);
      if (!bySession) this.seenOnline.delete(key);
    };
    // A successful spawn does not imply readiness. If the command budget
    // runs out first, the viewer continues watching for the matching room.
    const wait = Math.min(this.launchWaitMs || (probe ? 8000 : 0), Math.max(1, Math.floor(replyBy - performance.now())));
    const waiter = (spec.hidden || spec.script || this.platform === "win32")
      ? this.armLaunchWaiter(bySession ? "session" : "cwd", key, wait, {
          launchId: probe ? "awaiting-rpc" : launchId,
          timeoutIsFailure: !spec.hidden && this.platform === "win32" && wait >= this.launchWaitMs,
          timeoutMessage: "Session did not come online. Check the new console for errors.",
        })
      : null;
    let child;
    try {
      launchMod.stageLaunchValues(spec);
      child = this.spawnImpl(spec.file, spec.args, spec.options);
    } catch (e) {
      const why = e?.message || String(e);
      waiter?.fail(why);
      release(why);
      throw e;
    }
    if (child && typeof child.unref === "function") child.unref();
    if (probe) {
      child.once("message", message => {
        const id = message?.sessionId;
        if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) return;
        claim.roomId = claim.sessionId = id;
        waiter?.ready(id);
      });
    }
    if (spec.hidden && Number.isInteger(child?.pid) && child.pid > 0) claim.runnerPid = child.pid;
    if (key) claims.set(key, claim);
    if (spec.tmuxSession) {
      return this.watchTmuxLaunch(child, spec.tmuxSession, tmux, release).then(why => why ? { failed: why } : { tmuxSession: spec.tmuxSession });
    }
    if (child && typeof child.on === "function") {
      child.on("error", (e) => {
        const why = e && e.message ? e.message : String(e);
        release(why);
        waiter?.fail(why);
      });
      child.on("exit", (code, signal) => {
        // open / cmd return normally once the terminal opens. The hidden
        // runner stays attached, so any early exit cancels its waiter.
        if (!spec.hidden && !code) return;
        const status = signal ? "signal " + signal : "code " + code;
        const why = spec.hidden
          ? "pi exited (" + status + ")" + piExitHint(code)
          : spec.file + " exited with code " + code;
        const early = waiter?.fail(why);
        release(early || (code && ![129, 130, 143].includes(code)) ? why : "");
      });
    }
    if (!waiter) return null;
    return waiter.promise.then((out) => {
      if (out?.failed) {
        release(out.failed);
        return { failed: out.failed };
      }
      if (out?.pending) {
        if (!released && claims.get(key) === claim) this.scheduleClaimGrace(plan);
        this.writeOut("Pi launch requested. Waiting for the session to appear in the web UI.");
        return { roomId: null, pending: true, ...(probe ? { unconfirmed: true } : {}) };
      }
      return { roomId: out?.roomId || null };
    });
  }

  /** Probe tmux version once; if missing, re-probe next time so installing tmux requires no restart. */
  tmux() {
    if (!this.tmuxInfo) this.tmuxInfo = probeTmux(this.spawnSyncImpl);
    return this.tmuxInfo;
  }

  /** tmux-client-only env: inject an available UTF-8 locale so tmux 3.4 does not sanitize tabs. */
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

  /** Check whether pi is still alive inside tmux (missing session or dead panes return false; probe errors return true). */
  tmuxAlive(session) {
    const r = this.tmuxRun(["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_dead}"]);
    if (!r) return true;
    if (r.status !== 0) return false;
    return String(r.stdout || "").split("\n").some((line) => line.trim() === "0");
  }

  claimAlive(rec) {
    if (!rec) return false;
    if (rec.tmuxSession) return this.tmuxAlive(rec.tmuxSession);
    if (rec.exitFile && readExitCodePath(rec.exitFile) !== null) return false;
    if (rec.hidden && rec.pidFile) {
      const info = readPidFile(rec.pidFile);
      if (info && Number.isInteger(info.pid) && info.pid > 0) {
        if (rec.process?.instance && info.instance !== rec.process.instance) return false;
        return pidAlive(info.pid, info.birth);
      }
      if (rec.adopted) return false;
      if (rec.runnerPid) return pidAlive(rec.runnerPid);
      // Grace period before the extension writes pidFile right after spawn.
      return Date.now() - (rec.at || 0) < 15000;
    }
    return true;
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
      if (!key) continue;
      const source = this.isBootDir(pane.cwd) ? "cli" : "remote";
      const file = pane.marked ? pidFilePath(pane.tmuxSession, this.exitHome, this.childEnv) : "";
      const record = file ? readPidFile(file) : null;
      if (file && (!record || (record.deviceId && record.deviceId !== this.deviceId) ||
          normalizeDir(record.cwd, this.platform) !== key)) continue;
      const sid = record?.sessionId || (pane.sessionPath ? sessionIdFromSessionPath(pane.sessionPath) : "");
      const identity = record ? { pidFile: file, process: record, cwd: record.cwd, sessionId: sid } : {};
      const shared = { at: now, tmuxSession: pane.tmuxSession, adopted: true, source, ...identity };
      if (!this.spawnedByCwd.has(key)) {
        this.spawnedByCwd.set(key, { ...shared, roomId: null });
        adopted++;
      }
      if (sid && !this.spawnedBySession.has(sid)) {
        this.spawnedBySession.set(sid, shared);
        adopted++;
      }
    }
    if (adopted) this.writeOut(`Found ${adopted} running pi process(es) from a previous attach window; adopted without relaunching`);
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
   * tmux new-session returns immediately: non-zero means it failed (name collision, missing dir).
   * After success, wait tmuxSettleMs to catch immediate pi exits (missing pi, broken config).
   * Resolves to a failure reason string, or null on success.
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
      // If tmux hangs, treat as started.
      timer = setTimeout(() => finish(null), this.tmuxExitWaitMs);
      child.on("error", (e) => finish(e && e.code === "ENOENT" ? `tmux not found (${tmuxInstallHint(this.platform)})` : (e && e.message) || String(e)));
      child.on("exit", (code) => {
        if (code) {
          finish(`tmux exited with code ${code}`);
          return;
        }
        clearTimeout(timer);
        timer = setTimeout(() => finish(this.tmuxEarlyExit(session, tmux)), this.tmuxSettleMs);
      });
    });
  }

  /** Exit codes are safe to report. A console line can contain credentials. */
  tmuxEarlyExit(session, tmux) {
    const r = this.tmuxRun(["list-panes", "-s", "-t", "=" + session, "-F", "#{pane_dead} #{pane_dead_status}"]);
    if (!r) return null;
    if (r.status !== 0) {
      const why = tmux && tmux.keepFailed ? "" : "; tmux < 3.2 cannot preserve failed panes -- run start-pi.sh manually to inspect";
      // Read the persisted exit code even when the session closed before remain-on-exit took effect.
      const code = readExitCode(session, this.exitHome, this.childEnv);
      return `pi exited immediately after launch (tmux session ${session} ended${code == null ? "" : `, exit code ${code}`}${why})`;
    }
    const dead = String(r.stdout || "")
      .split("\n")
      .map((line) => line.trim().split(" "))
      .find(([flag]) => flag === "1");
    if (!dead) return null;
    // tmux 3.4 drops #{pane_dead_status} ~40% of the time: fall back to persisted exit file.
    const paneCode = dead[1] == null || dead[1] === "" ? null : dead[1];
    const code = paneCode != null ? paneCode : readExitCode(session, this.exitHome, this.childEnv);
    return `pi exited (code ${code == null ? "?" : code})${piExitHint(code)}. Run \`tmux attach -t ${session}\` to inspect`;
  }

  /* ================= System operations ================= */

  opsDelayImpl(milliseconds) {
    const delay = this.opsDelay || ((wait) => new Promise((resolve) => setTimeout(resolve, wait)));
    return delay(Math.max(0, Number(milliseconds) || 0));
  }

  /** Start tracking a mutating operation; returns its operationId for the accepted reply. */
  beginOperation(kind) {
    // Keep a small, memory-only summary for viewers which poll just
    // after another command was accepted. Do not retain subprocess output.
    const previous = this.operationStatus;
    if (previous.operationId && ["succeeded", "failed"].includes(previous.state)) {
      const { operationId, kind, state, startedAt, finishedAt } = previous;
      this.operationHistory.set(operationId, {
        operationId, kind, state, startedAt, finishedAt, phase: null,
        detail: previous.detail?.slice(0, 512) || null, error: previous.error?.slice(0, 512) || null,
      });
      if (this.operationHistory.size > 16) this.operationHistory.delete(this.operationHistory.keys().next().value);
    }
    this.operationSequence += 1;
    const operationId = `op-${randomBytes(12).toString("hex")}-${this.operationSequence}`;
    this.currentOperationId = operationId;
    this.operationStatus = { operationId, state: "running", kind, phase: null, startedAt: Date.now(), finishedAt: null, detail: null, error: null };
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
    return this.reply(frame.id, { ok: false, code: "operation_in_progress", error: "A system operation is already running on this device" });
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
    const operation = typeof marker.operationId === "string" && /^op-[a-z0-9]+-[0-9]+$/.test(marker.operationId)
      ? { operationId: marker.operationId } : {};
    this.currentOperationId = operation.operationId || null;
    if (marker.kind === "restart_host") {
      this.operationStatus = {
        ...operation,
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
          ...operation,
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
        ...operation,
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
    const agentRoot = this.configAgentDir();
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
    const selected = this.childEnv.PI_REMOTE_PI_BIN || this.env.PI_REMOTE_PI_BIN;
    const info = findPiInfo(this.spawnSyncImpl, { ...this.env, PI_REMOTE_PI_BIN: selected }, this.platform);
    let packageInfo = null;
    const starts = [];
    if (info?.path && info.path !== "pi" && !piBinaryProblem(info.path, this.platform)) starts.push(info.path);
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
    if (!sysopsMod.piRelease(version)) throw new Error("The npm registry did not return a valid Pi version.");
    return version;
  }

  /** get_pi_update_info payload, with the registry answer cached for PI_UPDATE_CACHE_MS. */
  async piUpdateInfo({ refresh = false } = {}) {
    let latestVersion = null;
    let checkError = null;
    const age = Date.now() - (this.piUpdateCache?.at || 0);
    if (!refresh && this.piUpdateCache && age >= 0 && age < PI_UPDATE_CACHE_MS) {
      latestVersion = this.piUpdateCache.version;
    } else {
      try {
        latestVersion = await this.fetchLatestPiVersion();
        this.piUpdateCache = { at: Date.now(), version: latestVersion };
      } catch (e) {
        checkError = redactDiagnosticText(e?.message || String(e));
      }
    }
    // The npm prefix or installation may have changed since the last
    // lookup. Never reuse a cached path for an installation.
    const detected = this.detectPiInstallation();
    return {
      currentVersion: detected.currentVersion,
      latestVersion,
      installMethod: detected.installMethod,
      updatePrefix: detected.updatePrefix || null,
      canUpdate: detected.installMethod === "npm-global" && sysopsMod.piUpgradeAvailable(detected.currentVersion, latestVersion),
      checkError,
    };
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
      this.reply(frame.id, { ok: false, code: "internal", error: "Failed to read Pi update info: " + (e && e.message ? e.message : e) });
    }
  }

  /** get_operation_status payload: the attach-held operation status on its own
   *  direct route, so UI progress polling never depends on which side answers
   *  get_host_diag (the extension's fixed-shape reply has no such field). */
  onOperationStatus(frame) {
    const id = frame.args?.operationId;
    const status = id == null || id === this.operationStatus.operationId ? this.operationStatus : this.operationHistory.get(id);
    const data = status ? { operationStatus: { ...status } } : { operationUnavailable: true };
    this.reply(frame.id, { ok: true, status: "ok", data });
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
        attach: {
          active: true,
          version: ATTACH_VERSION,
          deviceId: this.deviceId,
        },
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
        this.reply(frame.id, { ok: false, code: "internal", error: "Failed to execute configuration command on device" });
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
      const saved = raw && raw.piRemote && typeof raw.piRemote === "object" && !Array.isArray(raw.piRemote) ? raw.piRemote : {};
      const override = this.refreshLauncher(saved);
      const idleTimeoutMinutes = override.idleTimeoutMinutes ??
        (Number.isSafeInteger(saved.idleTimeoutMinutes) && saved.idleTimeoutMinutes >= 0 && saved.idleTimeoutMinutes <= 1440
          ? saved.idleTimeoutMinutes : 0);
      const merged = {
        ...attachRedactDeep(raw),
        piRemote: {
          idleTimeoutMinutes,
          launcher: this.launcher,
          ...(override.idleTimeoutMinutes !== undefined ? { idleTimeoutLocked: true } : {}),
          ...(override.launcher ? { launcherLocked: true } : {}),
        },
      };
      return { settings: merged, fallbackSource: "device" };
    });
  }

  onSettingsSet(frame) {
    this.runConfigCommand(frame, () => {
      const dir = this.configAgentDir();
      const res = attachWriteSettingsPatch(dir, frame.args || {}, this.runtimeEnv());
      const appliedKeys = Object.keys(res.applied || {});
      const onlyPiRemote = appliedKeys.length > 0 && appliedKeys.every((k) => k.startsWith("piRemote."));
      if (typeof res.applied["piRemote.launcher"] === "string") {
        this.refreshLauncher({ launcher: res.applied["piRemote.launcher"] });
      }
      const hasLiveRooms = this.activeSessionCount() > 0;
      return {
        ok: true,
        applied: res.applied,
        restartRequired: onlyPiRemote ? false : hasLiveRooms,
        restartReason: onlyPiRemote
          ? "pi-remote settings saved; idle timeout applies immediately to running background sessions and launcher applies to newly opened sessions"
          : hasLiveRooms
            ? "Running pi reads settings from memory; writing settings.json will take effect the next time pi starts"
            : "No active pi sessions; newly opened sessions will read the saved settings directly",
        reloadHint: onlyPiRemote
          ? "No restart required."
          : "Takes effect in new sessions; run /reload or restart existing pi sessions in the terminal",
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
      const compact = frame.args?.availableOnly === true;
      if (!loaded || !loaded.registry) return compact ? { ...fb, models: [] } : fb;
      const regAll = !compact && typeof loaded.registry.getAll === "function" ? loaded.registry.getAll() : [];
      const regAvail = typeof loaded.registry.getAvailable === "function" ? loaded.registry.getAvailable() : [];
      const allMap = new Map();
      const availMap = new Map();
      for (const raw of regAll) {
        const proj = attachProjectRegistryModel(raw);
        if (!proj) continue;
        allMap.set(`${proj.provider}\0${proj.id}`, proj);
      }
      for (const proj of compact ? [] : fb.models) {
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
      return this.reply(frame.id, { ok: false, code: "bad_args", error: "set_prevent_sleep requires boolean parameter enabled" });
    }
    const supported = this.platform === "darwin" || this.platform === "linux";
    if (!supported) {
      return this.reply(frame.id, { ok: false, code: "unsupported", error: "Sleep prevention is not supported on this operating system" });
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
    recoverManagedPi(this);
    const targets = [];
    const seenTmuxSessions = new Set();
    const roomOnline = (roomId) => !!(roomId && (this.onlineRooms || []).some((room) => String(room && room.id) === String(roomId)));
    for (const [sessionId, claim] of [...this.spawnedBySession]) {
      if (!claim) {
        this.spawnedBySession.delete(sessionId);
        continue;
      }
      const alive = claim.tmuxSession || claim.runnerPid ? this.claimAlive(claim) : roomOnline(sessionId);
      if (!alive) {
        this.spawnedBySession.delete(sessionId);
        continue;
      }
      if (claim.tmuxSession) seenTmuxSessions.add(claim.tmuxSession);
      targets.push({
        sessionId: String(sessionId),
        cwd: claim.cwd || null,
        process: claim.process || readPidFile(claim.pidFile),
        hostInstance: (this.onlineRooms || []).find(r => r.id === sessionId)?.hostInstance,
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
      const alive = claim.tmuxSession || claim.runnerPid
        ? this.claimAlive(claim)
        : !!room || (this.onlineRooms || []).some((entry) => entry && entry.online && normalizeDir(entry.cwd, this.platform) === key);
      if (!alive) {
        this.spawnedByCwd.delete(key);
        this.seenOnline.delete(key);
        continue;
      }
      const resolvedCwd = room ? String(room.cwd) : claim.cwd || key;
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
        sessionId: claim.roomId ? String(claim.roomId) : claim.sessionId || null,
        cwd: resolvedCwd,
        process: claim.process || readPidFile(claim.pidFile),
        hostInstance: room?.hostInstance,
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

  async stopLaunchedPi(target) {
    return target.tmuxSession ? stopTmuxProcess(this, target) : stopWindowProcess(this, target);
  }

  /**
   * Restart one launched pi with its exact original launch parameters
   * (session resume when the session is known, otherwise the same cwd) and
   * wait for its room to re-register.
   */
  async restartLaunchedPi(target) {
    const check = checkRestart(this, target);
    if (!check.ok) return { ok: false, roomId: target.roomId || null, error: check.error };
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
    const launchArgs = target.sessionId ? { sessionId: target.sessionId, source, resume: check.resume } : { cwd: target.cwd, source };
    let waiter = this.armLaunchWaiter(
      target.sessionId ? "session" : "cwd",
      target.sessionId ? String(target.sessionId) : normalizeDir(target.cwd, this.platform),
      this.opsRoomWaitMs,
      {},
    );
    let launched = await this.launch(launchArgs);
    // Older, unmarked launchers have no per-session recovery information.
    if (!check.resume && !launched.ok && launched.code === "session_not_found" && target.sessionId && target.cwd) {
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
    if (this.checkingUpdate || this.operationStatus.state === "running") return this.operationBusy(frame);
    if (this.starting) return this.reply(frame.id, { ok: false, code: "harness_busy", error: "Another session is starting. Please wait." });
    if (!this.launchedPiTargets().length) {
      return this.reply(frame.id, { ok: false, code: "no_launched_pi", error: "No Pi processes launched by Pi-Remote are running on this device" });
    }
    const operationId = this.beginOperation("harness_restart");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId, operationStatusById: true } });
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
    if (this.checkingUpdate || this.operationStatus.state === "running") return this.operationBusy(frame);
    // Claim the device before awaiting the registry, and abandon the
    // request if the connection that requested it is no longer current.
    this.checkingUpdate = true;
    const connection = this.ws;
    const started = performance.now();
    let info;
    try {
      info = await this.piUpdateInfo({ refresh: true });
    } catch {
      return this.reply(frame.id, { ok: false, code: "internal", error: "Failed to read Pi update information" });
    } finally {
      this.checkingUpdate = false;
    }
    if (this.closing || this.ws !== connection) return;
    if (frame.timeoutMs > 0 && performance.now() - started >= frame.timeoutMs) {
      return this.reply(frame.id, { ok: false, code: "timeout", error: "Update check timed out. Pi installation was not started." });
    }
    if (info.installMethod !== "npm-global") {
      return this.reply(frame.id, { ok: false, code: "unsupported_install_method", error: "Pi on this device was not installed globally via npm and cannot be updated here" });
    }
    if (!info.latestVersion) {
      return this.reply(frame.id, { ok: false, code: "update_check_failed", error: "Unable to check the latest Pi version: " + (info.checkError || "registry did not respond") });
    }
    if (!info.canUpdate) {
      return this.reply(frame.id, { ok: false, code: "already_latest", error: "No newer Pi version is available for this installation." });
    }
    if (frame.args?.expectedVersion && frame.args.expectedVersion !== info.latestVersion) {
      return this.reply(frame.id, { ok: false, code: "update_version_changed", error: "The available Pi version changed. Check again before updating." });
    }
    const operationId = this.beginOperation("update_pi");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId, operationStatusById: true } });
    void this.runUpdatePi(info);
  }

  async runUpdatePi(info) {
    try {
      this.setOperationPhase("checking");
      this.setOperationPhase("installing");
      // Pin the version just verified by this device. The optional prefix
      // is always probed locally and never comes from a remote argument.
      const installArgs = ["install", "-g"];
      if (info.updatePrefix) installArgs.push("--prefix", info.updatePrefix);
      if (!sysopsMod.piRelease(info.latestVersion)) throw new Error("Invalid Pi version");
      installArgs.push(PI_PACKAGE_NAME + "@" + info.latestVersion);
      const command =
        this.platform === "win32"
          ? { file: "cmd.exe", args: ["/c", "npm", ...installArgs] }
          : { file: "npm", args: installArgs };
      const result = await this.runOpsCommand(command.file, command.args, { timeoutMs: OPS_INSTALL_TIMEOUT_MS });
      if (result.code !== 0) {
        // Install failed: the existing pi stays installed and running; no restart.
        this.failOperation(sysopsMod.piInstallFailure(result));
        return;
      }
      this.piUpdateCache = null;
      this.setOperationPhase("verifying");
      const detected = this.detectPiInstallation();
      if (detected.currentVersion !== info.latestVersion) {
        this.failOperation(`installed pi version is ${detected.currentVersion || "unknown"}, expected ${info.latestVersion}`);
        return;
      }
      this.setOperationPhase("restarting");
      const summary = await this.restartAllLaunchedPi();
      if (summary.failed.length) {
        this.failOperation(summary.failed[0].error, `Pi updated to ${info.latestVersion}, but ${summary.failed.length} pi process(es) did not restart`, { result: summary, installedVersion: info.latestVersion });
        return;
      }
      const detail = summary.restarted ? `Pi updated, ${info.latestVersion} running` : `Pi ${info.latestVersion} installed. No managed Pi processes needed a restart.`;
      this.completeOperation(detail, { result: summary, installedVersion: info.latestVersion });
    } catch (e) {
      this.failOperation(e && e.message ? e.message : String(e));
    }
  }

  /**
   * Write the pending marker, let the accepted reply flush, then exit with
   * the supervisor's relaunch code. Only reachable when supervised.
   */
  async exitForSupervisedRestart(kind, markerReady = false) {
    this.setOperationPhase("restarting");
    try {
      if (!markerReady) writeJsonAtomic(this.operationPendingFile, { kind, startedAt: this.operationStatus.startedAt, operationId: this.currentOperationId });
    } catch (e) {
      this.failOperation("could not write the pending-operation marker: " + (e && e.message ? e.message : e));
      return;
    }
    await this.opsDelayImpl(this.opsExitFlushMs);
    this.shutdown("System operation: restarting device per web request", OPS_RESTART_EXIT_CODE);
  }

  async onRestartHost(frame) {
    if (this.checkingUpdate || this.operationStatus.state === "running") return this.operationBusy(frame);
    if (!this.supervised) {
      return this.reply(frame.id, { ok: false, code: "not_supervised", error: "This device's attach window is not managed by a supervisor script and cannot restart remotely" });
    }
    const operationId = this.beginOperation("restart_host");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId, operationStatusById: true } });
    void this.exitForSupervisedRestart("restart_host");
  }

  backupComponentFiles() {
    const dest = componentUpdate.copyBackup(this.deployRoot, this.agentDir, this.extensionSyncTargetPath());
    this.componentBackupDir = dest;
    return dest;
  }

  /** Stage the project, installed extension and restart marker together.
   * The marker always lands last, after every required runtime file. */
  installComponentFiles(extractedDir, names = null, restart = null) {
    const paths = {
      root: this.deployRoot, installed: this.extensionSyncTargetPath(), marker: this.operationPendingFile,
    };
    const files = names || componentUpdate.filesUnder(extractedDir, true);
    const plan = componentUpdate.prepare(paths, extractedDir, files, restart);
    this.componentUpdateAddedFiles = plan.record.entries
      .filter(row => row.name.startsWith("deploy/") && row.before === null)
      .map(row => row.name.slice("deploy/".length).split("/").join(path.sep));
    plan.begin();
    this.componentPlan = plan;
    try {
      plan.apply("source");
      if (restart) {
        this.syncExtensionFile();
        plan.apply("@restart");
      }
      plan.commit();
    } catch (e) {
      this.restoreComponentBackup(this.componentBackupDir);
      throw e;
    }
    if (restart) this.componentPlan = null;
  }

  restoreComponentBackup(backupDir) {
    if (backupDir !== this.componentBackupDir || !this.componentPlan) throw new Error("No matching component update to undo.");
    this.componentPlan.restore();
    this.componentPlan = null;
    this.componentUpdateAddedFiles = [];
  }

  syncExtensionFile() {
    this.componentPlan.apply("@installed");
    if (!this.extensionInSync()) throw new Error("The installed extension does not match the device package.");
  }

  releaseApiUrl() {
    return String(this.env.PI_REMOTE_RELEASE_API || "").trim() || DEFAULT_RELEASE_API_URL;
  }

  async onUpdateComponents(frame) {
    if (this.checkingUpdate || this.operationStatus.state === "running") return this.operationBusy(frame);
    // Supervision is validated before anything is downloaded or changed:
    // without a supervising launcher the post-swap restart cannot happen.
    if (!this.supervised) {
      return this.reply(frame.id, { ok: false, code: "not_supervised", error: "This device's attach window is not managed by a supervisor script and cannot update components remotely" });
    }
    const operationId = this.beginOperation("update_components");
    this.reply(frame.id, { ok: true, status: "accepted", data: { accepted: true, operationId, operationStatusById: true } });
    void this.runUpdateComponents();
  }

  async runUpdateComponents() {
    let stagingDir = null;
    const cleanupStaging = () => {
      try {
        if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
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
      fs.mkdirSync(this.agentDir, { recursive: true, mode: 0o700 });
      stagingDir = fs.mkdtempSync(path.join(this.agentDir, "component-update-"));
      const downloadFile = this.opsDownloadFile || sysopsMod.downloadDeviceAsset;
      const sumsPath = path.join(stagingDir, "SHA256SUMS.txt");
      const zipPath = path.join(stagingDir, "device.zip");
      await downloadFile(sumsAsset.browser_download_url, sumsPath);
      await downloadFile(zipAsset.browser_download_url, zipPath);
      this.setOperationPhase("verifying");
      const sums = parseSha256Sums(fs.readFileSync(sumsPath, "utf8"));
      const expected = sums.get(zipAsset.name);
      if (!expected) throw new Error(`SHA256SUMS.txt has no entry for ${zipAsset.name}`);
      const sha256File = this.opsSha256File || sysopsMod.deviceAssetChecksum;
      const actual = String(await sha256File(zipPath)).toLowerCase();
      if (actual !== expected) {
        // Verification failed before the swap: no device file has been touched.
        throw new Error(`sha256 mismatch: expected ${expected}, got ${actual} (${zipAsset.name})`);
      }
      const extractedDir = path.join(stagingDir, "extracted");
      const extractZip = this.opsExtractZip || extractZipArchive;
      await extractZip(zipPath, extractedDir, { platform: this.platform, spawnSyncImpl: this.spawnSyncImpl });
      const incoming = componentUpdate.validatePackage(this.deployRoot, extractedDir);
      if (this.closing) throw new Error("The device is shutting down. Component update canceled.");
      this.setOperationPhase("swapping");
      this.backupComponentFiles();
      this.installComponentFiles(extractedDir, incoming, {
        kind: "update_components", startedAt: this.operationStatus.startedAt, operationId: this.currentOperationId,
      });
      cleanupStaging();
      await this.exitForSupervisedRestart("update_components", true);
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
    this.stopWatchingWindow?.();
    let closing;
    if (this.onShutdown) {
      try { closing = this.onShutdown(); }
      catch { this.writeOut("The local background service could not be stopped cleanly."); code = code || 1; }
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
    const finish = () => {
      this.windowLease?.release();
      this.writeOwnExitCode(code);
      if (this.exit) this.exit(code);
    };
    if (!closing || typeof closing.then !== "function") return finish();
    return Promise.resolve(closing).catch(() => {
      this.writeOut("The local background service could not be stopped cleanly.");
      code = code || 1;
    }).then(finish);
  }
}

function createBackgroundLogger(logFile, credentials = {}) {
  const limit = 2 * 1024 * 1024;
  const secrets = [credentials.token, credentials.deviceToken, process.env.PI_REMOTE_ADMIN_TOKEN, process.env.PI_REMOTE_VIEWER_TOKEN]
    .filter(value => typeof value === "string" && value.length >= 4).sort((a, b) => b.length - a.length);
  return (...parts) => {
    try {
      const msg = parts.map(p => typeof p === "string" ? p : p instanceof Error ? p.message : JSON.stringify(p)).join(" ");
      const text = redactDiagnosticText(msg, "***", secrets);
      const line = `${new Date().toISOString()} [attach] ${Buffer.byteLength(text) > 8192 ? "[oversized diagnostic entry omitted]" : text}\n`;
      fs.mkdirSync(path.dirname(logFile), { recursive: true, mode: 0o700 });
      appendPrivateLog(logFile, line, limit);
    } catch {}
  };
}

function statusMain(envPath) {
  const attachFile = resolveAttachFile(envPath);
  const info = inspectAttachWindow(attachFile);
  if (!info.running) {
    const { pauseHint, liveOwner } = require("./lib/window-control.cjs");
    const hint = pauseHint(attachFile, loadConfig(envPath).deviceId);
    if (liveOwner(attachFile)) console.log("Pi-Remote attach is starting or stopping.");
    else console.log("Pi-Remote attach is not running" + (info.stale ? " (stale or expired state file detected)" : ""));
    if (hint) console.log(hint);
    return 0;
  }
  const st = info.state || {};
  const selected = loadConfig(envPath);
  if ((selected.deviceId && selected.deviceId !== st.deviceId) || (selected.relay && st.relay && selected.relay !== st.relay)) {
    console.error("Another device or relay is using this Pi profile. Check PI_CODING_AGENT_DIR.");
    return 1;
  }
  const modeLabel = st.mode === "auto-background" ? "auto-background" : "foreground";
  console.log(`Pi-Remote attach running (${modeLabel})`);
  console.log(`  PID        : ${st.pid}`);
  console.log(`  Device ID  : ${st.deviceId || "(unknown)"}`);
  console.log(`  Relay      : ${redactDiagnosticText(st.relay || "(unknown)")}`);
  console.log(`  State file : ${attachFile}`);
  return 0;
}

function stopMain(envPath) {
  return require("./lib/window-control.cjs").controlWindow("stop", envPath);
}

function maybeSyncAutoProfile(envPath, envInfo) {
  // Never overwrite the real user ~/.pi/agent/pi-remote.json when an explicit temp --env is passed in tests
  if (envInfo && envInfo.explicit && !process.env.PI_CODING_AGENT_DIR) return;
  try {
    writeAutoProfile({ rootDir: ROOT, envFile: envPath, attachScript: __filename });
  } catch {
    console.error("Pi profile was not updated. Check pi-remote.json and PI_CODING_AGENT_DIR before relying on auto-attach.");
  }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return 0;
  }
  // env source precedence: --env > ATTACH_ENV_FILE > repo-root .env (prints source and safety hint).
  const envInfo = resolveEnvFile(argv);
  const envPath = envInfo.path;
  if (args.status) return statusMain(envPath);
  if (args.stop) return stopMain(envPath);
  if (args.pause || args.resume) return require("./lib/window-control.cjs").controlWindow(args.pause ? "pause" : "resume", envPath);
  if (envInfo.explicit && !fs.existsSync(envPath)) {
    console.error("Env file specified by --env/ATTACH_ENV_FILE not found: " + envPath);
    return 1;
  }
  const attachFile = resolveAttachFile(envPath);
  let bgLogger = null;
  if (args.autoBackground) {
    args.noBrowser = true;
    bgLogger = createBackgroundLogger(path.join(path.dirname(attachFile), "pi-remote-attach.log"), loadConfig(envPath));
    console.log = (...p) => bgLogger(...p);
    console.warn = (...p) => bgLogger("[warn]", ...p);
    console.error = (...p) => bgLogger("[error]", ...p);
  }
  if (envInfo.explicit) console.log(`[attach] env file: ${envPath} (source: ${envInfo.source})`);
  else console.log(`[attach] env file: ${envPath} (source: default repo-root .env; use --env or ATTACH_ENV_FILE for local tests)`);
  if (args.ignoredMaxHours) console.warn("--max-hours is ignored. Attach stays online until stopped.");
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
    if (result.changed) console.log("Wrote .env: PI_REMOTE_DEVICE_ID=" + result.deviceId);
    else console.log("PI_REMOTE_DEVICE_ID already exists; .env unchanged");
    maybeSyncAutoProfile(envPath, envInfo);
    return 0;
  }
  let config = loadConfig(envPath);
  // Auto-background first-run convenience: if legacy relay+token are set in .env but PI_REMOTE_DEVICE_ID was never initialized, initialize it once automatically.
  if (args.autoBackground && !config.deviceId && config.relay && config.token && fs.existsSync(envPath)) {
    const initRes = initEnvFile(envPath, { deviceName: macComputerName() });
    if (initRes && initRes.deviceId) {
      console.log("Auto-background startup initialized missing PI_REMOTE_DEVICE_ID: " + initRes.deviceId);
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
      "Config propagation mismatch: relay/deviceId resolved by attach differs from values passed to pi; aborting to prevent silent misbinding. relay=" +
        (childEnv.PI_REMOTE_RELAY || "(empty)") +
        " deviceId=" +
        (childEnv.PI_REMOTE_DEVICE_ID || "(empty)"),
    );
    return 1;
  }
  if (!config.deviceId) {
    console.error("Missing PI_REMOTE_DEVICE_ID. Pair first: " + pairHint() + ", or QR link: " + linkHint() + " (or " + initHint() + ")");
    return 1;
  }
  if (!config.relay || (!config.token && !config.deviceToken && !hasUsableDeviceKey(envPath, config.deviceId))) {
    console.error("Missing PI_REMOTE_RELAY, or neither PI_REMOTE_TOKEN nor a device token/key is configured. Pair first: " + pairHint() + ", or QR link: " + linkHint());
    return 1;
  }
  maybeSyncAutoProfile(envPath, envInfo);
  // Local safety guard: reject non-localhost relays unless --allow-remote is passed explicitly.
  const relaySafety = attachRelaySafetyError(config.relay, { allowRemote: args.allowRemote });
  if (relaySafety) {
    console.error(relaySafety);
    return 2;
  }
  if (!isLocalRelayHost(relayHostOf(config.relay) || "")) printRemoteRelayWarning(config.relay, envPath);
  // Serverless mode: start and wait for the local relay before allowing the extension to connect;
  // with --tunnel, start the public tunnel and print QR codes. Cleaned up via controller onShutdown.
  let keeper = null;
  let qrWin = null;
  let ctl = null;
  const modeInfo = localModeInfo(config.relay);
  if (modeInfo.invalid && isLocalRelayHost(relayHostOf(config.relay) || "")) {
    console.error("Cannot read relay/config.json. Restore the configuration before starting local access.");
    return 1;
  }
  if (modeInfo.config?.personalAccess && isLocalRelayHost(relayHostOf(config.relay) || "") &&
      (!modeInfo.local || config.token !== String(modeInfo.config.localToken || "").trim())) {
    console.error("Personal relay settings do not match the device. Check PI_REMOTE_RELAY and PI_REMOTE_TOKEN against relay/config.json.");
    return 1;
  }
  const { claimWindow, releaseLaunchLock } = require("./lib/window-control.cjs");
  let windowLease;
  try { windowLease = claimWindow(attachFile, config, args); }
  finally { releaseLaunchLock(attachFile, process.env); }
  if (!windowLease) return 0;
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
      attachFile,
      stateFile: keeperStatePath({ PI_REMOTE_ATTACH_FILE: attachFile }),
      config: modeInfo.config,
      relay: config.relay,
      viewerPort: args.viewerPort || undefined,
      out: (line) => writeClean(() => console.log(line)),
      onLan: next => {
        localQrState.lanUrl = "";
        localQrState.lanCandidates = [];
        localQrState.lanHint = next.hint;
        localQrState._svgCache = {};
      },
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
            if (qrWin) console.log(`Local QR page (high-res QR / App link switch): ${qrWin.url}`);
          }
        });
      },
    });
    let ending = null;
    const cancelBoot = windowLease.watch(() => { ending ??= keeper.stop(); });
    try {
      const ensured = await keeper.ensureRelay();
      if (ending || windowLease.stopped()) throw new Error("Startup canceled.");
      console.log(
        ensured.owned
          ? "Serverless mode: local relay started by attach (stops automatically when this window closes)"
          : "Serverless mode: local relay is already running (not managed by this window)",
      );
      const lan = keeper.lanInfo();
      localQrState.lanUrl = lan.origin;
      localQrState.lanHint = lan.hint;
      localQrState.lanCandidates = lan.alternatives;
      if (wantQrUi && (lan.origin || args.tunnel)) {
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
        if (qrWin) console.log(`Local QR page (127.0.0.1 only; one-tap join / App link): ${qrWin.url}`);
      } else {
        printLocalAccessLines(keeper, (line) => console.log(line));
      }
      if (args.tunnel) Promise.resolve(keeper.startTunnel()).catch(() => {});
    } catch (e) {
      const canceled = !!ending || windowLease.stopped();
      if (!canceled) console.error("Failed to start local relay: " + (e && e.message ? e.message : e));
      if (qrWin) qrWin.close();
      await (ending || keeper.stop());
      windowLease.release();
      return canceled ? 0 : 1;
    } finally { cancelBoot(); }
    process.on("exit", () => keeper.killAllSync());
  }
  // Identity key (Phase 1): use challenge-response auth if intact; warn loudly and fall back to token if corrupt.
  let deviceKeys = null;
  try {
    deviceKeys = loadDeviceKeys(deviceKeyFilePath(envPath));
  } catch (e) {
    console.error("Device key file unavailable; falling back to token auth for this window: " + (e && e.message ? e.message : e));
  }
  ctl = new AttachController({
    windowLease,
    now: windowLease.at,
    relay: config.relay,
    verifyLocal: !!keeper && !!config.token && config.token === String(modeInfo.config?.localToken || "").trim(),
    token: config.token,
    deviceToken: config.deviceToken,
    deviceKeys,
    keyFilePath: deviceKeyFilePath(envPath),
    accountId: config.accountId,
    deviceId: config.deviceId,
    deviceName: config.deviceName,
    projects: config.projects,
    // P9 B/C: reverse-sync and folder browsing config from loadConfig.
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
    viewerPort: args.viewerPort,
    viewerUrlProvider: keeper ? () => keeper.origin() : undefined,
    onShutdown: keeper
      ? () => {
          if (qrWin) qrWin.close();
          return keeper.stop();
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
  agentDirectory,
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
  // Process-level exit-code fallback for early exits before AttachController is created.
  // No-op if the controller already wrote the same file; --help writes 0.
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
