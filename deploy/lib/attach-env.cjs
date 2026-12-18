/**
 * Environment, platform, path/root normalization, CLI args, `.env` read/write,
 * relay safety guard, locale/tmux/nvm/exit-code helpers for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const DEPLOY_DIR = path.resolve(__dirname, "..");
const ROOT = path.resolve(DEPLOY_DIR, "..");
const ENV_PATH = path.join(ROOT, ".env");
const HOST_PLATFORM = process.platform;
const PROTOCOL = require("../../protocol/v4.json");
const ATTACH_VERSION = "4.0.0";

/**
 * attach 声明的能力位（随 auth 帧发出；relay 据此算 devices[].features）：
 *   session.files     P9 B：按 sessionId 在设备整个会话根目录里删除会话文件
 *   fs.browse         P9 C：列出浏览根目录内的子目录（只读目录名，不传文件内容）
 *   device.ops        System operations: device-level restart / update commands
 *   session.file_ops  设备级未载入会话文件操作（跨项目目录 / 无活动房间也可执行改名/导出/冷分叉）
 */
const CLIENT_CAPS = ["err.v4", "device.token", "session.files", "fs.browse", "device.ops", "session.file_ops"];
const PAIR_TIMEOUT_MS = 15000;
/** 反向同步扫描本机会话目录的间隔（P9 B）：默认 30s，PI_REMOTE_LIBRARY_RESCAN_MS 可改，下限 5s */
const LIBRARY_RESCAN_MS = 30000;
const LIBRARY_RESCAN_MIN_MS = 5000;
/**
 * P1-1：反向同步时"同一会话 10 分钟内最多补发一次正文"（session_archive 最大约 200KB，
 * relay 会广播给每个网页；在线会话每轮都在写文件，不能每次 mtime 变化都重发全文）。
 */
const ARCHIVE_RESEND_MS = 10 * 60 * 1000;
/** 目录浏览上限（与 protocol/v4.json 的 limits 同源；读不到时退回缺省值） */
const DIR_LIST_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.dirListMax) || 500;
const DIR_NAME_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.dirNameMax) || 255;
const BROWSE_ROOTS_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.browseRootsMax) || 8;
/** 目录名里的控制字符：不上报、不展示 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** tmux new-session 正常几十毫秒就回话；卡住时按已拉起处理，不拖过 relay 的 harness_start 超时（10s） */
const TMUX_EXIT_WAIT_MS = 5000;
/** tmux 开成之后再等这么久，看 pi 是不是当场就退了（找不到 pi、配置坏了） */
const TMUX_SETTLE_MS = 1500;
/** macOS Terminal 拉起后等会话上线：实测冷启动约 2s，留足余量又不超过 relay 的 10s 受理超时 */
const TERMINAL_LAUNCH_WAIT_MS = 4000;
/** Windows 新控制台拉起后等会话上线：cmd 的 start 立刻返回，失败（pi 没装、配置坏了）只能靠这段等待发现 */
const WIN_LAUNCH_WAIT_MS = 6000;
/** 软超时后占用再保留这么久：给 Terminal / 新控制台冷启动留时间，又不把目录锁 10 分钟 */
const TERMINAL_CLAIM_GRACE_MS = 30000;
/** tmux 3.4 在非 UTF-8 locale 下把格式化输出里的制表符净化成下划线；优先注入这几个 locale 规避 */
const PREFERRED_UTF8_LOCALES = ["C.UTF-8", "en_US.UTF-8"];
const START_PI_WIN = path.join(DEPLOY_DIR, "start-pi.cmd");
const START_PI_POSIX = path.join(DEPLOY_DIR, "start-pi.sh");
const DEFAULT_MAX_HOURS = null;
const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 20000;
const STATUS_MS = 5000;
/**
 * 合盖睡眠、换 Wi‑Fi 后 socket 成了半开连接：relay 90s 就判设备离线，这边却收不到 close，终端一直显示「设备已连接」。
 * 每 LIVENESS_TICK_MS 看一次：定时器晚到 WAKE_GAP_MS 以上 = 刚睡醒，直接重连；relay 每 30s ping 一次，
 * SILENCE_PING_MS 没收到任何东西就自己 ping，SILENCE_DEAD_MS 还没动静就判死重连。
 */
const LIVENESS_TICK_MS = 10000;
const WAKE_GAP_MS = 30000;
const SILENCE_PING_MS = 30000;
const SILENCE_DEAD_MS = 75000;

/** cmd.exe 会再次解析 start 的参数；这些字符不进入 argv。 */
const UNSAFE_PATH = /[\0\r\n"&|<>^%]/;
/** POSIX 上路径只进 argv 或单引号字符串，只拦控制字符。 */
const UNSAFE_PATH_POSIX = /[\0\r\n]/;

function unsafePath(p, platform = HOST_PLATFORM) {
  return (platform === "win32" ? UNSAFE_PATH : UNSAFE_PATH_POSIX).test(String(p));
}

/** 设备平台标识（device_register.platform）：win32→windows、darwin→macos，其余沿用 Node 的叫法（linux…）。 */
function platformId(platform = HOST_PLATFORM) {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return String(platform || "unknown");
}

function defaultDeviceName(platform = HOST_PLATFORM) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "Mac";
  if (platform === "linux") return "Linux";
  return platformId(platform);
}

/**
 * 窗口开着时挡住空闲睡眠：macOS 用 `caffeinate -i`，Linux 用 `systemd-inhibit`。
 * 睡过去 relay 连接就断了，网页上这台设备和它的会话全部离线。缺省开，PI_REMOTE_KEEP_AWAKE=0 / false / off / no 关掉；
 * Windows 没有对等机制，不管。
 */
function keepAwakeWanted(value, platform = HOST_PLATFORM) {
  if (platform !== "darwin" && platform !== "linux") return false;
  return !/^(0|false|off|no)$/i.test(String(value == null ? "" : value).trim());
}

/** doctor 顶栏用：darwin → macOS，win32 → Windows，linux → Linux；不认识的也按首字母大写（不能是 "linux" 这种小写） */
function platformLabel(platform = HOST_PLATFORM) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  const raw = String(platform || "unknown").trim() || "unknown";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * tmux 安装提示：按平台/发行版给对应的包管理器。
 * P13 deploy 低-1：Linux 上不能给 macOS 的 brew 提示（Ubuntu 云镜像用 apt、Fedora 用 dnf、Arch 用 pacman…），
 * 探测不到包管理器时给一条同时含 apt / dnf 的兜底，不猜用户的发行版。
 */
const TMUX_INSTALL_FALLBACK = "用发行版的包管理器安装 tmux（Ubuntu/Debian：sudo apt install -y tmux；Fedora/RHEL：sudo dnf install -y tmux）";
function tmuxInstallHint(platform = HOST_PLATFORM, deps = {}) {
  if (platform === "win32") return "Windows 不需要 tmux（用新控制台拉起）";
  if (platform === "darwin") return "macOS 可 brew install tmux";
  const exists = typeof deps.exists === "function" ? deps.exists : (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  const managers = [
    ["/usr/bin/apt-get", "Ubuntu/Debian：sudo apt install -y tmux"],
    ["/usr/bin/apt", "Ubuntu/Debian：sudo apt install -y tmux"],
    ["/usr/bin/dnf", "Fedora/RHEL：sudo dnf install -y tmux"],
    ["/usr/bin/yum", "CentOS/RHEL：sudo yum install -y tmux"],
    ["/usr/bin/pacman", "Arch：sudo pacman -S --noconfirm tmux"],
    ["/usr/bin/zypper", "openSUSE：sudo zypper install -y tmux"],
    ["/sbin/apk", "Alpine：sudo apk add tmux"],
    ["/usr/bin/apk", "Alpine：sudo apk add tmux"],
  ];
  for (const [file, hint] of managers) {
    if (exists(file)) return hint;
  }
  return TMUX_INSTALL_FALLBACK;
}

/** 当前生效的 locale（LC_ALL > LC_CTYPE > LANG，与 libc 的优先级一致） */
function currentLocale(environ = process.env) {
  return String((environ && (environ.LC_ALL || environ.LC_CTYPE || environ.LANG)) || "").trim();
}

function localeIsUtf8(value) {
  return /utf-?8/i.test(String(value || ""));
}

/** `locale -a` 的名字是 C.utf8 / en_US.utf8；注入时统一写成 glibc 认识的 C.UTF-8 / en_US.UTF-8。 */
function canonicalLocaleName(name) {
  const s = String(name || "").trim();
  if (!s) return "";
  const at = s.indexOf("@");
  const mod = at >= 0 ? s.slice(at) : "";
  const base = at >= 0 ? s.slice(0, at) : s;
  const m = /^(.+?)\.(utf-?8)$/i.exec(base);
  if (m) return `${m[1]}.UTF-8${mod}`;
  return s;
}

/**
 * 本机真实存在的 UTF-8 locale：先 `locale -a`，优先 C.UTF-8 / en_US.UTF-8，再按名字取第一个。
 * 探不到返回空串（调用方走兼容解析，绝不瞎注入一个不存在的 locale）。
 */
function availableUtf8Locale(spawnSyncImpl = spawnSync, environ = process.env, platform = HOST_PLATFORM) {
  if (platform === "win32") return "";
  let list = "";
  try {
    const r = spawnSyncImpl("locale", ["-a"], { encoding: "utf8", timeout: 2000, env: environ });
    if (r && !r.error && r.status === 0) list = String(r.stdout || "");
  } catch {}
  const names = [];
  for (const line of list.split(/\r?\n/)) {
    const name = canonicalLocaleName(line);
    if (name && localeIsUtf8(name) && !names.includes(name)) names.push(name);
  }
  if (!names.length) return "";
  const rank = (name) => {
    const i = PREFERRED_UTF8_LOCALES.indexOf(name);
    return i >= 0 ? i : PREFERRED_UTF8_LOCALES.length;
  };
  names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  return names[0];
}

/** 当前 locale 不是 UTF-8 时给 tmux 客户端注入的 locale；已经是 UTF-8 或探不到时返回空串 */
function tmuxLocaleOverride(spawnSyncImpl = spawnSync, environ = process.env, platform = HOST_PLATFORM) {
  if (platform === "win32") return "";
  if (localeIsUtf8(currentLocale(environ))) return "";
  return availableUtf8Locale(spawnSyncImpl, environ, platform);
}

/** tmux 客户端专用环境：只改 LANG/LC_ALL，不动当前进程、也不动 pi 子进程的环境 */
function tmuxEnvWithLocale(environ, locale) {
  if (!locale) return environ;
  return { ...environ, LANG: locale, LC_ALL: locale };
}

/** nvm 的 node 版本目录：~/.nvm/versions/node/v22.23.4/bin（也认 NVM_DIR），按版本从新到旧 */
function compareNodeVersions(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return b[i] - a[i];
  return 0;
}

function nvmNodeBins(home = os.homedir(), environ = process.env) {
  const bases = [];
  const envDir = environ && environ.NVM_DIR ? String(environ.NVM_DIR).trim() : "";
  if (envDir) bases.push(path.join(envDir, "versions", "node"));
  bases.push(path.join(home, ".nvm", "versions", "node"));
  const found = [];
  const seen = new Set();
  for (const base of bases) {
    let names = [];
    try {
      names = fs.readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(name);
      if (!m) continue;
      const dir = path.join(base, name, "bin");
      if (seen.has(dir)) continue;
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(dir);
      found.push({ dir, version: [Number(m[1]), Number(m[2]), Number(m[3])] });
    }
  }
  found.sort((a, b) => compareNodeVersions(a.version, b.version));
  return found.map((item) => item.dir);
}

/** 退出码落盘契约：<home>/.pi/agent/pi-remote-exit/<安全名>-<hash>.code；会话名不进路径拼接，避免穿越 */
function exitCodeDir(home = os.homedir()) {
  return path.join(home, ".pi", "agent", "pi-remote-exit");
}

function exitCodePath(session, home = os.homedir()) {
  const name = String(session || "session");
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 48) || "session";
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 12);
  return path.join(exitCodeDir(home), `${safe}-${hash}.code`);
}

/** 写退出码；目录不存在就建（0700）。返回是否写成功，调用方不能因为写不了就改变退出码 */
function writeExitCodePath(file, code) {
  const n = Number(code);
  if (!file || !Number.isInteger(n)) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${n}\n`, { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

function readExitCodePath(file) {
  if (!file) return null;
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    return /^-?\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

function readExitCode(session, home = os.homedir()) {
  return readExitCodePath(exitCodePath(session, home));
}

function removeExitCode(session, home = os.homedir()) {
  try {
    fs.unlinkSync(exitCodePath(session, home));
  } catch {}
}

/** 独立窗口（Windows 控制台 / macOS Terminal）拉起 pi 的 PID 落盘路径，供重启时安全发停机信号。 */
function pidFilePath(launchId, home = os.homedir()) {
  const name = String(launchId || "pi");
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 48) || "pi";
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 12);
  return path.join(exitCodeDir(home), `${safe}-${hash}.pid`);
}

function readPidFile(file) {
  if (!file) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const pid = Number(raw && raw.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) return null;
    const ppid = Number(raw && raw.ppid);
    const startedAt = Number(raw && raw.startedAt);
    return {
      pid,
      ppid: Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null,
      startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
      cwd: typeof (raw && raw.cwd) === "string" ? raw.cwd : "",
    };
  } catch {
    return null;
  }
}

function writeStopSignalFile(pidFile, pid) {
  if (!pidFile || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const stopFile = `${pidFile}.stop`;
  try {
    fs.mkdirSync(path.dirname(stopFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stopFile, JSON.stringify({ pid, requestedAt: Date.now() }) + "\n", { encoding: "utf8", mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Windows 与 macOS（APFS 默认）路径不分大小写；Linux 区分。 */
function caseInsensitivePaths(platform = HOST_PLATFORM) {
  return platform === "win32" || platform === "darwin";
}

function pathApi(platform = HOST_PLATFORM) {
  return platform === "win32" ? path.win32 : path.posix;
}

function startPiFor(platform = HOST_PLATFORM) {
  return platform === "win32" ? START_PI_WIN : START_PI_POSIX;
}

const START_PI = startPiFor();

function initHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --init" : "deploy/attach.sh --init";
}

/**
 * 绝对路径。本机 POSIX 上再解开符号链接：pi 报上来的 cwd 是 getcwd() 给的真实路径
 * （macOS 的 /tmp 是 /private/tmp，大小写也以磁盘为准），白名单写的可能是链接或别的大小写。
 */
function realDir(p, platform = HOST_PLATFORM) {
  let resolved = pathApi(platform).resolve(String(p));
  if (platform === HOST_PLATFORM && platform !== "win32") {
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {}
  }
  return resolved;
}

/**
 * 拉起 pi 用的目录写法：realDir（反斜杠、去尾分隔符）之外 Windows 盘符大写。
 * path.win32.resolve 保留输入的小写盘符，pi 会把 d:\x 原样写进会话头、房间 cwd 和会话目录名。
 */
function launchDir(p, platform = HOST_PLATFORM) {
  const resolved = realDir(p, platform);
  return platform === "win32" ? resolved.replace(/^([a-z]):/, (m, c) => c.toUpperCase() + ":") : resolved;
}

function isDirSafe(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normalizeDir(p, platform = HOST_PLATFORM) {
  if (p == null) return "";
  const raw = String(p).trim();
  if (!raw || unsafePath(raw, platform)) return "";
  let resolved;
  try {
    resolved = realDir(raw, platform);
  } catch {
    return "";
  }
  resolved = platform === "win32" ? resolved.replace(/[\\/]+$/, "") : resolved.replace(/\/+$/, "");
  return caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
}

function cwdAllowed(cwd, projects, platform = HOST_PLATFORM) {
  const key = normalizeDir(cwd, platform);
  if (!key) return false;
  return (projects || []).some((p) => normalizeDir(p, platform) === key);
}

/**
 * P2-4：浏览根目录的解析。POSIX 上 realDir 已经解过符号链接；win32 上 realDir 只做
 * path.win32.resolve、**不解析真实路径**，而浏览目标是用 fs.realpathSync.native 解析的。
 * 根目录本身是 junction 时两边会不一致、被误判成「不在允许范围」，所以 win32 上再解一次。
 * deps 仅用于纯函数测试（注入 realpathNative / isDir），生产调用不传。
 */
function resolveBrowseRoot(item, platform = HOST_PLATFORM, deps = {}) {
  const realpathNative = deps.realpathNative || ((p) => fs.realpathSync.native(p));
  let resolved;
  try {
    resolved = realDir(item, platform);
  } catch {
    return "";
  }
  if (platform === "win32") {
    try {
      resolved = realpathNative(resolved);
    } catch {}
  }
  return resolved;
}

/**
 * PI_REMOTE_BROWSE_ROOTS（P9 C）：网页能浏览、能在下面新建会话的根目录。
 *   空值        → [os.homedir()]（不写这一项时，缺省只放自己的家目录）
 *   off/0/false → []（关闭浏览；网页上「打开文件夹…」置灰）
 *   其它        → 按 ; 拆开；每项 realDir 解析成绝对路径，丢掉不存在/不是目录的，最多 8 个
 */
function parseBrowseRoots(value, platform = HOST_PLATFORM, deps = {}) {
  const isDir = deps.isDir || isDirSafe;
  const raw = String(value == null ? "" : value).trim();
  if (!raw) {
    const home = String(os.homedir() || "").trim();
    if (!home) return [];
    const resolved = resolveBrowseRoot(home, platform, deps);
    if (!resolved) return [];
    return isDir(resolved) ? [resolved] : [];
  }
  if (/^(off|0|false)$/i.test(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const part of raw.split(";")) {
    const item = part.trim();
    if (!item || unsafePath(item, platform)) continue;
    const resolved = resolveBrowseRoot(item, platform, deps);
    if (!resolved || !isDir(resolved)) continue;
    const key = caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
    if (out.length >= BROWSE_ROOTS_MAX) break;
  }
  return out;
}

/** Windows 上是 UNC 路径（\\server\share）？ */
function isUncPath(p, platform = HOST_PLATFORM) {
  return platform === "win32" && /^[\\/]{2}[^\\/]/.test(String(p || ""));
}

/** 路径比较键：先 normalizeDir（realDir + 去掉末尾分隔符），Windows 盘符统一大写。"" = 不安全路径。 */
function rootCompareKey(p, platform = HOST_PLATFORM) {
  let key = normalizeDir(p, platform);
  if (!key) return "";
  if (platform === "win32") key = key.replace(/^([a-z]):/, (m, c) => c.toUpperCase() + ":");
  return key;
}

/** 返回 p 落在哪个根目录里（原样返回该根目录字符串）；不在任何根目录里返回 null。 */
function matchedRoot(p, roots, platform = HOST_PLATFORM) {
  const target = rootCompareKey(p, platform);
  if (!target) return null;
  const targetUnc = isUncPath(target, platform);
  const sep = platform === "win32" ? "\\" : "/";
  for (const root of roots || []) {
    const base = rootCompareKey(root, platform);
    if (!base) continue;
    // UNC 路径只认 UNC 根目录：普通盘符根目录不能把它当子目录放进来
    if (targetUnc && !isUncPath(base, platform)) continue;
    if (target === base) return root;
    if (target.startsWith(base + sep)) return root;
  }
  return null;
}

/**
 * p 是否等于某个浏览根目录、或在它下面（P9 C）。
 * 按 normalizeDir 之后的路径比（大小写按平台：Windows/macOS 不分大小写；Windows 盘符统一大写）。
 */
function insideRoots(p, roots, platform = HOST_PLATFORM) {
  return matchedRoot(p, roots, platform) !== null;
}

/** 配对码：忽略大小写、空格和连字符；只认协议字母表（去掉了 0/O/1/I） */
function normalizePairCode(raw) {
  const code = String(raw == null ? "" : raw).toUpperCase().replace(/[\s-]+/g, "");
  const { pairCodeLength, pairCodeAlphabet } = PROTOCOL.limits;
  if (code.length !== pairCodeLength || [...code].some((ch) => !pairCodeAlphabet.includes(ch))) {
    throw new Error(`配对码应为 ${pairCodeLength} 位（形如 XXXX-XXXX），只含 ${pairCodeAlphabet}`);
  }
  return code;
}

/** 配对码的展示形态：裸码按一半分组（8 位 → XXXX-XXXX），与 relay 的 formatPairCode 同口径 */
function formatPairCode(code) {
  const raw = String(code == null ? "" : code).toUpperCase().replace(/[\s-]+/g, "");
  const len = Number(PROTOCOL.limits && PROTOCOL.limits.pairCodeLength) || 8;
  return raw.length === len && len % 2 === 0 ? raw.slice(0, len / 2) + "-" + raw.slice(len / 2) : raw;
}

function parseArgs(argv) {
  const out = { dirs: [], extraProjects: [], maxHours: DEFAULT_MAX_HOURS, maxHoursExplicit: false, viewerPort: 0, init: false, help: false, pair: "", upgradeToKey: "", link: false, share: false, tunnel: false, qr: false, urlOnlyQr: false, noBrowser: false, relay: "", doctor: false, env: "", allowRemote: false, autoBackground: false, stop: false, status: false };
  const args = Array.isArray(argv) ? argv : [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--init") out.init = true;
    else if (a === "--doctor") out.doctor = true;
    else if (a === "--auto-background") out.autoBackground = true;
    else if (a === "--stop") out.stop = true;
    else if (a === "--status") out.status = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--pair" || a.startsWith("--pair=")) {
      out.pair = normalizePairCode(a.startsWith("--pair=") ? a.slice("--pair=".length) : args[++i]);
    }
    else if (a === "--upgrade-to-key" || a.startsWith("--upgrade-to-key=")) {
      out.upgradeToKey = normalizePairCode(a.startsWith("--upgrade-to-key=") ? a.slice("--upgrade-to-key=".length) : args[++i]);
    }
    else if (a === "--link") out.link = true;
    else if (a === "--share") out.share = true;
    else if (a === "--tunnel") out.tunnel = true;
    else if (a === "--qr") out.qr = true;
    else if (a === "--url-only-qr" || a === "--url-only") out.urlOnlyQr = true;
    else if (a === "--no-browser") out.noBrowser = true;
    else if (a === "--relay" || a.startsWith("--relay=")) {
      const raw = String(a.startsWith("--relay=") ? a.slice("--relay=".length) : args[++i] ?? "").trim();
      if (!/^wss?:\/\/\S+$/.test(raw)) throw new Error("--relay 需要 ws:// 或 wss:// 地址");
      out.relay = raw;
    }
    else if (a === "--allow-remote") out.allowRemote = true;
    else if (a === "--env" || a.startsWith("--env=")) {
      const raw = a.startsWith("--env=") ? a.slice("--env=".length) : args[++i] == null ? "" : args[i];
      const file = String(raw == null ? "" : raw).trim();
      if (!file) throw new Error("--env 需要 env 文件路径");
      out.env = file;
    }
    else if (a === "--project" || a.startsWith("--project=")) {
      const raw = a.startsWith("--project=") ? a.slice("--project=".length) : args[++i] == null ? "" : args[i];
      const dir = String(raw == null ? "" : raw).trim();
      if (!dir) throw new Error("--project 需要目录路径");
      out.extraProjects.push(dir);
    }
    else if (a === "--headless") throw new Error("本期不支持 --headless");
    else if (a === "--max-hours" || a.startsWith("--max-hours=")) {
      const raw = a.startsWith("--max-hours=") ? a.slice("--max-hours=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) throw new Error("--max-hours 需要正数（小时）");
      out.maxHours = v;
      out.maxHoursExplicit = true;
    } else if (a === "--viewer-port" || a.startsWith("--viewer-port=")) {
      const raw = a.startsWith("--viewer-port=") ? a.slice("--viewer-port=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0 || v > 65535) throw new Error("--viewer-port 需要 1-65535 的端口");
      out.viewerPort = v;
    } else if (a.startsWith("-")) {
      throw new Error("未知参数：" + a);
    } else {
      out.dirs.push(a);
    }
  }
  return out;
}

function unescapeEnvValue(value) {
  let v = String(value ?? "").trim();
  if ((v.startsWith('"') && v.endsWith('"') && v.length >= 2) || (v.startsWith("'") && v.endsWith("'") && v.length >= 2)) {
    v = v.slice(1, -1);
  }
  return v.trim();
}

function parseEnv(text) {
  const out = {};
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const i = s.indexOf("=");
    if (i <= 0) continue;
    out[s.slice(0, i).trim()] = unescapeEnvValue(s.slice(i + 1));
  }
  return out;
}

/**
 * 本地真实测试安全 guard（Round 1 事故后的硬规则）：
 * - `deploy/attach.cjs` 默认读仓库根 `.env`（可能含生产 relay/token）。本地真实测试**禁止**直接运行它；
 *   只能用 127.0.0.1 relay + 临时 data + 独立 env（`--env <file>` 或 `ATTACH_ENV_FILE`）。
 * - 下列纯函数不联网、不读文件，供 main / pair / doctor 与单测复用。
 */

/** relay host 是否本地：localhost / 127.0.0.0/8 / ::1 */
function isLocalRelayHost(host) {
  const h = String(host == null ? "" : host).trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1") return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = m.slice(1).map(Number);
  if (octets.some((n) => n > 255)) return false;
  return octets[0] === 127;
}

/** relay URL → host（非法 URL 返回 null） */
function relayHostOf(relayUrl) {
  try {
    return new URL(String(relayUrl == null ? "" : relayUrl)).hostname;
  } catch {
    return null;
  }
}

/**
 * 解析 env 文件路径：`--env <file>` > `ATTACH_ENV_FILE` > 默认仓库根 `.env`。
 * 返回 { path, source, explicit }；只算路径，不读文件、不联网。
 */
function resolveEnvFile(argv = [], environ = process.env, root = ROOT) {
  const args = Array.isArray(argv) ? argv : [];
  let fromCli = "";
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === "--env") {
      fromCli = String(args[i + 1] == null ? "" : args[i + 1]).trim();
      i++;
    } else if (a.startsWith("--env=")) fromCli = a.slice("--env=".length).trim();
  }
  const fromVar = String((environ && environ.ATTACH_ENV_FILE) || "").trim();
  if (fromCli) return { path: path.resolve(fromCli), source: "--env", explicit: true };
  if (fromVar) return { path: path.resolve(fromVar), source: "ATTACH_ENV_FILE", explicit: true };
  return { path: path.join(root, ".env"), source: "默认根 .env", explicit: false };
}

/**
 * 非本地 relay 且未 `--allow-remote` → 返回阻止原因（字符串）；本地 / 显式允许 → null。
 * 纯函数：测试用它验证 guard，不会真实连接。
 */
function attachRelaySafetyError(relayUrl, options = {}) {
  const host = relayHostOf(relayUrl);
  if (!host) return "relay 地址无法解析：" + String(relayUrl == null ? "" : relayUrl);
  if (isLocalRelayHost(host)) return null;
  if (options.allowRemote) return null;
  return [
    "⛔ 检测到非本地 relay：host=" + host + "（可能连接生产 relay / 读取生产令牌）。",
    "本地真实测试只允许 127.0.0.1 / localhost / ::1；",
    "如确需连远端（部署/冒烟），显式加 --allow-remote 重新运行；",
    "本地测试请用 --env <独立 env 文件>（或 ATTACH_ENV_FILE）指向临时 data 的 relay。",
  ].join("\n");
}

/** 远端 relay 已显式放行：醒目警告（不退出） */
function printRemoteRelayWarning(relayUrl, envPath) {
  console.warn("⚠️  [attach] 正在连接非本地 relay：" + String(relayUrl));
  console.warn("⚠️  [attach] env 文件：" + envPath + "；确认这是显式部署/冒烟目标，不是本地真实测试。");
}

/** 文件里任一非空设备编号都算已配置。后面的空赋值不会把它清掉（与 start-pi.cmd 一致）。 */
function deviceIdInText(text) {
  let found = "";
  const src = String(text || "").replace(/^\uFEFF/, "");
  for (const line of src.split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const i = s.indexOf("=");
    if (i <= 0) continue;
    if (s.slice(0, i).trim() !== "PI_REMOTE_DEVICE_ID") continue;
    const value = unescapeEnvValue(s.slice(i + 1));
    if (value) found = value;
  }
  return found;
}

function splitProjects(value) {
  return String(value || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadConfig(envPath, environ = process.env, platform = HOST_PLATFORM) {
  let fileVars = {};
  if (envPath && fs.existsSync(envPath)) {
    fileVars = parseEnv(fs.readFileSync(envPath, "utf8"));
  }
  const pick = (key, dflt = "") => {
    const fromFile = fileVars[key];
    if (fromFile != null && String(fromFile).trim() !== "") return String(fromFile).trim();
    const fromEnv = environ[key];
    if (fromEnv != null && String(fromEnv).trim() !== "") return String(fromEnv).trim();
    return dflt;
  };
  const deviceName = defaultDeviceName(platform);
  return {
    relay: pick("PI_REMOTE_RELAY"),
    token: pick("PI_REMOTE_TOKEN"),
    deviceToken: pick("PI_REMOTE_DEVICE_TOKEN"),
    accountId: pick("PI_REMOTE_ACCOUNT", "admin") || "admin",
    deviceId: pick("PI_REMOTE_DEVICE_ID"),
    deviceName: pick("PI_REMOTE_DEVICE_NAME", deviceName) || deviceName,
    projects: splitProjects(pick("PI_REMOTE_PROJECTS")),
    launcher: pick("PI_REMOTE_LAUNCHER"),
    terminalApp: pick("PI_REMOTE_TERMINAL_APP"),
    keepAwake: keepAwakeWanted(pick("PI_REMOTE_KEEP_AWAKE"), platform),
    // P9 C：网页能浏览/能在下面新建会话的根目录（空 = 家目录；off/0/false = 关闭）
    browseRoots: parseBrowseRoots(pick("PI_REMOTE_BROWSE_ROOTS"), platform),
    // P9 B：反向同步扫描间隔（空 = 30s；控制器里再夹下限 5s）
    libraryRescanMs: pick("PI_REMOTE_LIBRARY_RESCAN_MS"),
    // 空 = 用平台缺省（macOS Terminal 4000ms、Windows 新控制台 6000ms，其余不等）；0 = 显式关掉等待
    launchWaitMs: pick("PI_REMOTE_LAUNCH_WAIT_MS"),
  };
}

/**
 * Env file the launched pi must read (consumed by start-pi.sh / start-pi.cmd).
 * Deliberately NOT PI_REMOTE_ENV_FILE: that name already means the relay
 * server's systemd env file in deploy/deploy-relay.sh.
 */
const PI_ENV_FILE_VAR = "PI_REMOTE_PI_ENV_FILE";

/**
 * Keys the pi extension resolves from its own process env (see the header of
 * extension/pi-remote-sync.ts). Every pi attach launches must see the SAME
 * values attach itself resolved, or the extension stays inert / binds to the
 * wrong device and nothing anywhere reports it (defects F2 / A3-F1).
 */
const PI_CHILD_ENV_KEYS = [
  "PI_REMOTE_RELAY",
  "PI_REMOTE_TOKEN",
  "PI_REMOTE_DEVICE_TOKEN",
  "PI_REMOTE_ACCOUNT",
  "PI_REMOTE_DEVICE_ID",
  "PI_REMOTE_DEVICE_NAME",
  "PI_REMOTE_DEVICE_KEY_FILE",
  "PI_REMOTE_PROJECTS",
  "PI_REMOTE_LABEL",
  "PI_REMOTE_ATTACH_FILE",
  "PI_REMOTE_ALWAYS_ONLINE",
];

const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";
const DEVICE_KEY_PATH_VAR = "PI_REMOTE_DEVICE_KEY_FILE";

function defaultAttachFile(environ = process.env) {
  const override = environ.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(os.homedir(), ".pi", "agent", "remote-attach.json");
}

/**
 * 钥文件路径解析：显式入参 > 环境变量 > .env 文件里的 PI_REMOTE_DEVICE_KEY_FILE > .env 同目录缺省名。
 * attach 落盘时只写绝对路径；手写相对路径按 .env 所在目录解析，不许随 cwd 漂移。
 */
function deviceKeyFilePath(envPath, options = {}) {
  if (options.keyFilePath) return path.resolve(String(options.keyFilePath));
  const environ = options.env || process.env;
  const fromEnv = environ && typeof environ[DEVICE_KEY_PATH_VAR] === "string" ? environ[DEVICE_KEY_PATH_VAR].trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  const dir = path.dirname(envPath || ENV_PATH);
  if (envPath && fs.existsSync(envPath)) {
    try {
      const vars = parseEnv(fs.readFileSync(envPath, "utf8"));
      const fromFile = typeof vars[DEVICE_KEY_PATH_VAR] === "string" ? vars[DEVICE_KEY_PATH_VAR].trim() : "";
      if (fromFile) return path.resolve(dir, fromFile);
    } catch {}
  }
  return path.join(dir, DEVICE_KEY_FILE_NAME);
}

/**
 * Attach window state file with loadConfig's precedence: env file (non-empty)
 * > process env > default path. A relative value from the env file resolves
 * against that file's directory (same rule as deviceKeyFilePath: the path
 * must not drift with the launch cwd); a relative process-env value resolves
 * against the cwd. defaultPath replaces only the built-in default location
 * (deploy/linux/device.cjs resolves its agent home through injected options).
 */
function resolveAttachFile(envPath, environ = process.env, defaultPath = "") {
  let fileVars = {};
  if (envPath && fs.existsSync(envPath)) {
    try {
      fileVars = parseEnv(fs.readFileSync(envPath, "utf8"));
    } catch {}
  }
  const fromFile = typeof fileVars.PI_REMOTE_ATTACH_FILE === "string" ? fileVars.PI_REMOTE_ATTACH_FILE.trim() : "";
  if (fromFile) return path.resolve(path.dirname(envPath), fromFile);
  const fromEnv = environ && typeof environ.PI_REMOTE_ATTACH_FILE === "string" ? environ.PI_REMOTE_ATTACH_FILE.trim() : "";
  if (fromEnv) return path.resolve(fromEnv);
  if (defaultPath) return path.resolve(defaultPath);
  return defaultAttachFile(environ);
}

/**
 * The environment attach hands to every pi it launches, resolved from the
 * same sources with the same precedence as loadConfig (env file non-empty
 * wins, then the process env). Two entries are normalized beyond the raw
 * sources so attach and pi cannot drift apart:
 *  - PI_REMOTE_PI_ENV_FILE points start-pi at the very env file attach
 *    loaded; without it start-pi reads the install-root .env and overwrites
 *    the propagated values with that file's (F2).
 *  - PI_REMOTE_DEVICE_KEY_FILE / PI_REMOTE_ATTACH_FILE are absolutized:
 *    the key path may come from attach's fallback chain (a default beside
 *    the env file) that pi cannot reproduce on its own, and a relative
 *    attach-file override must not depend on pi's cwd (A3-F1).
 * Values are non-empty strings only; an empty result means "nothing to
 * propagate" (default install-root layout, start-pi reads the same file).
 */
function piChildEnv(envPath, environ = process.env) {
  let fileVars = {};
  if (envPath && fs.existsSync(envPath)) {
    try {
      fileVars = parseEnv(fs.readFileSync(envPath, "utf8"));
    } catch {}
  }
  const pick = (key) => {
    const fromFile = fileVars[key];
    if (fromFile != null && String(fromFile).trim() !== "") return String(fromFile).trim();
    const fromEnv = environ ? environ[key] : "";
    if (fromEnv != null && String(fromEnv).trim() !== "") return String(fromEnv).trim();
    return "";
  };
  const out = {};
  for (const key of PI_CHILD_ENV_KEYS) {
    const value = pick(key);
    if (value) out[key] = value;
  }
  if (envPath && fs.existsSync(envPath)) out[PI_ENV_FILE_VAR] = path.resolve(envPath);
  const keyPath = deviceKeyFilePath(envPath, { env: environ });
  if (out[DEVICE_KEY_PATH_VAR] || fs.existsSync(keyPath)) out[DEVICE_KEY_PATH_VAR] = keyPath;
  if (out.PI_REMOTE_ATTACH_FILE) out.PI_REMOTE_ATTACH_FILE = resolveAttachFile(envPath, environ);
  return out;
}

/**
 * .env 里有共享令牌或设备令牌：统一 0600。
 * 收紧失败时直接报错，不能留下同机其他用户可读的令牌文件。
 */
function restrictEnvFileMode(envPath) {
  try {
    fs.chmodSync(envPath, 0o600);
  } catch (e) {
    throw new Error(`无法把 ${envPath} 的权限收紧到 0600（里面有令牌）：${e && e.message ? e.message : e}`);
  }
}

/**
 * 没配 deviceId 时追加 .env 片段（uuid + 显示名 + 缺省账户/relay）。
 * 文件里已有非空编号，或环境变量里已有编号，则原文件不动，不另生成一个。
 * 无论新建还是追加，落盘后都收紧到 0600（里面可能有共享令牌）。
 */
function initEnvFile(envPath, options = {}) {
  const environ = options.env || process.env;
  const platform = options.platform || HOST_PLATFORM;
  const uuid = options.uuid || crypto.randomUUID();
  let text = "";
  if (fs.existsSync(envPath)) {
    // 已有 .env 可能带着 0644：--init 时顺手收紧，早退分支也不漏
    restrictEnvFileMode(envPath);
    text = fs.readFileSync(envPath, "utf8").replace(/^\uFEFF/, "");
  }
  const fromFile = deviceIdInText(text);
  if (fromFile) return { changed: false, deviceId: fromFile };
  const fromEnv = environ && environ.PI_REMOTE_DEVICE_ID != null ? String(environ.PI_REMOTE_DEVICE_ID).trim() : "";
  if (fromEnv) return { changed: false, deviceId: fromEnv };
  const vars = parseEnv(text);
  const lines = [`PI_REMOTE_DEVICE_ID=${uuid}`];
  if (!vars.PI_REMOTE_ACCOUNT || !String(vars.PI_REMOTE_ACCOUNT).trim()) lines.push("PI_REMOTE_ACCOUNT=admin");
  if (!vars.PI_REMOTE_DEVICE_NAME || !String(vars.PI_REMOTE_DEVICE_NAME).trim()) {
    const display = String(options.deviceName || "").trim() || defaultDeviceName(platform);
    lines.push(`PI_REMOTE_DEVICE_NAME=${display}`);
  }
  if (!vars.PI_REMOTE_RELAY || !String(vars.PI_REMOTE_RELAY).trim()) lines.push("PI_REMOTE_RELAY=ws://127.0.0.1:7001");
  const prefix = text && !text.endsWith("\n") ? "\n" : "";
  const block = `${prefix}\n# pi-remote attach --init\n${lines.join("\n")}\n`;
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  // 新建时就用 0600（appendFileSync 在文件不存在时按 mode 创建），追加后统一再 chmod 一次
  fs.appendFileSync(envPath, block, { encoding: "utf8", mode: 0o600 });
  restrictEnvFileMode(envPath);
  return { changed: true, deviceId: uuid };
}

/**
 * 把若干键写进 .env：已有的（非注释）行就地替换，没有的追加到末尾。保留原文件的换行风格（Windows 上是 CRLF）。
 * 里面有令牌，所以不沿用旧权限：新建和改写都统一 0600。
 */
function writeEnvVars(envPath, vars) {
  let text = "";
  if (fs.existsSync(envPath)) {
    text = fs.readFileSync(envPath, "utf8");
  }
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (bom) text = text.slice(1);
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const pending = new Map(Object.entries(vars));
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    if (!Object.prototype.hasOwnProperty.call(vars, key)) continue;
    lines[i] = `${key}=${vars[key]}`;
    pending.delete(key);
  }
  for (const [key, value] of pending) lines.push(`${key}=${value}`);
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  const tempPath = `${envPath}.${process.pid}.tmp`;
  try {
    fs.rmSync(tempPath, { force: true });
    fs.writeFileSync(tempPath, bom + lines.join(eol) + eol, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, envPath);
  } catch (e) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw e;
  }
  restrictEnvFileMode(envPath);
}

/**
 * Delete whole KEY= lines from .env (the upgrade flow removes the device
 * token line outright once the relay has revoked it — a blanked
 * "PI_REMOTE_DEVICE_TOKEN=" line would still invite readers and tooling to
 * treat the install as token-based). Same write discipline as writeEnvVars:
 * BOM and newline style preserved, comment lines untouched, atomic
 * tmp + rename, mode forced to 0600.
 */
function removeEnvVars(envPath, keysToRemove) {
  if (!fs.existsSync(envPath)) return;
  const drop = new Set(keysToRemove || []);
  if (!drop.size) return;
  let text = fs.readFileSync(envPath, "utf8");
  const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
  if (bom) text = text.slice(1);
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const lines = text ? text.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const kept = lines.filter((line) => {
    const s = line.trim();
    if (!s || s.startsWith("#")) return true;
    const eq = s.indexOf("=");
    if (eq <= 0) return true;
    return !drop.has(s.slice(0, eq).trim());
  });
  if (kept.length === lines.length) return;
  const tempPath = `${envPath}.${process.pid}.tmp`;
  try {
    fs.rmSync(tempPath, { force: true });
    fs.writeFileSync(tempPath, bom + kept.join(eol) + eol, { encoding: "utf8", mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, envPath);
  } catch (e) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw e;
  }
  restrictEnvFileMode(envPath);
}

function pairHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --pair <配对码>" : "deploy/attach.sh --pair <配对码>";
}

/** 扫码链接命令：与 pairHint 并列的第二条配对路径（pi 运行端出示二维码，手机确认） */
function linkHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --link" : "deploy/attach.sh --link";
}

/** 本机自检命令：启动失败时要指给用户看的那条 */
function doctorHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --doctor" : "deploy/attach.sh --doctor";
}

/** 令牌→钥一键升级命令：doctor 的姿态段与升级流互相指路用 */
function upgradeHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --upgrade-to-key <配对码>" : "deploy/attach.sh --upgrade-to-key <配对码>";
}

/** macOS 的电脑名：默认设备名用 "Mac" 时，两台 Mac 在名册里分不出来 */
function macComputerName(spawnSyncImpl = spawnSync) {
  if (process.platform !== "darwin") return "";
  try {
    const r = spawnSyncImpl("scutil", ["--get", "ComputerName"], { encoding: "utf8", timeout: 2000 });
    const name = r && !r.error && r.status === 0 ? String(r.stdout || "").trim() : "";
    if (name) return name;
  } catch {}
  return String(os.hostname() || "").replace(/\.local$/, "");
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tempPath = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(obj), "utf8");
  fs.renameSync(tempPath, file);
}

function removeQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch {}
}

function autoProfilePath(environ = process.env, home = os.homedir()) {
  const custom = environ && typeof environ.PI_CODING_AGENT_DIR === "string" ? environ.PI_CODING_AGENT_DIR.trim() : "";
  const agentDir = custom ? path.resolve(custom) : path.join(home, ".pi", "agent");
  return path.join(agentDir, "pi-remote.json");
}

/**
 * Write ~/.pi/agent/pi-remote.json (mode 0600) so running plain `pi` in any terminal
 * automatically discovers `.env` and `deploy/attach.cjs` without wrapper scripts.
 * Preserves an existing `autoAttach: false` opt-out unless explicitly overridden.
 */
function writeAutoProfile(options = {}) {
  const environ = options.env || process.env;
  const home = options.home || os.homedir();
  const profileFile = options.profilePath ? path.resolve(options.profilePath) : autoProfilePath(environ, home);
  let existing = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(profileFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
  } catch {}
  const rootDir = path.resolve(options.rootDir || ROOT);
  const envFile = path.resolve(options.envFile || ENV_PATH);
  const attachScript = path.resolve(options.attachScript || path.join(rootDir, "deploy", "attach.cjs"));
  const autoAttach =
    typeof options.autoAttach === "boolean"
      ? options.autoAttach
      : existing && typeof existing.autoAttach === "boolean"
        ? existing.autoAttach
        : true;
  const payload = {
    version: 1,
    rootDir,
    envFile,
    attachScript,
    autoAttach,
  };
  fs.mkdirSync(path.dirname(profileFile), { recursive: true });
  const tempPath = `${profileFile}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tempPath, profileFile);
  try {
    fs.chmodSync(profileFile, 0o600);
  } catch {}
  return { path: profileFile, profile: payload };
}

function attachPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === "EPERM");
  }
}

function inspectAttachWindow(attachFile, now = Date.now(), alive = attachPidAlive) {
  let state = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(attachFile, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
  } catch {
    return { running: false, state: null, remainingMs: 0, stale: false };
  }
  if (!state) return { running: false, state: null, remainingMs: 0, stale: false };
  const pid = Number(state.pid);
  const hasExp = state.expiresAt != null && state.expiresAt !== "";
  const exp = hasExp ? Number(state.expiresAt) : NaN;
  const isAlive = Number.isInteger(pid) && pid > 0 && alive(pid);
  const notExpired = !hasExp || (Number.isFinite(exp) && exp > now);
  const running = isAlive && notExpired;
  return {
    running,
    state,
    remainingMs: running && hasExp && Number.isFinite(exp) ? Math.max(0, exp - now) : null,
    stale: !running,
  };
}

function launcherText(platform = HOST_PLATFORM) {
  if (platform === "win32") return "新控制台";
  if (platform === "darwin") return "Terminal 新窗口；.env 设 PI_REMOTE_LAUNCHER=tmux 则开 tmux 后台会话";
  return "tmux 后台会话，tmux attach 可接管";
}

function printHelp() {
  console.log(`pi-remote attach [项目目录...] [--init]
pi-remote attach --pair XXXX-XXXX [--relay ws://<服务器>:7001]
pi-remote attach --upgrade-to-key XXXX-XXXX [--relay ws://<服务器>:7001]
pi-remote attach --link [--relay ws://<服务器>:7001]
pi-remote attach --share
pi-remote attach --doctor

开一个连接窗口：登记本机设备，窗口内扩展才连 relay。
  --pair        用网页上「添加或管理设备」给的配对码换这台电脑自己的设备令牌，写进 .env 后退出
  --upgrade-to-key 已用设备令牌配对的电脑改走身份钥：拿一枚新配对码运行，登记公钥并当场作废旧令牌（已是钥模式会直接说明，不做更改）
  --link        在本机出示二维码与对照码，手机扫码确认后把设备令牌写进 .env 后退出（relay 需支持扫码链接；太旧时改用 --pair）
  --share       免服务器模式：拉起本机 relay 并开公网隧道，出示局域网 + 随机域名一键扫码二维码（支持浏览器与手机 App），不配对
  --tunnel      连接窗口 / --link 时顺带开 Cloudflare 临时公网隧道，拿到随机域名后自动打印手机一键加入二维码并启动本机扫码页（仅免服务器模式）
  --qr          免服务器模式开连接窗口时在终端打印局域网扫码二维码，并自动打开本机 127.0.0.1 高清扫码页（可与 --tunnel 同用）
  --url-only-qr 二维码仅包含访问网址，不内嵌查看端令牌（适合投屏或公开分享；文本地址永不回显明文令牌）
  --no-browser  --qr / --share 模式下不自动打开本机浏览器，只在终端打印本机扫码页网址与字符二维码
  --relay       配对时使用的 relay 地址（.env 还没配 PI_REMOTE_RELAY 时用）
  --env <file>  显式指定 env 文件（默认仓库根 .env；也可用 ATTACH_ENV_FILE）
                本地真实测试必须用独立 env + 127.0.0.1 relay，禁止连生产
  --allow-remote 允许连接非 localhost relay（默认拒绝；部署/冒烟才用，需显式确认）
  --init        尚未配置 PI_REMOTE_DEVICE_ID 时写入 .env 片段，已有则不动
  --doctor      本机自检（只读）：node / pi / 扩展 / .env / relay 端口 / 连接窗口 / 拉起方式
  --status      查看当前连接窗口（含后台自动拉起窗口）的运行状态
  --stop        停止当前运行中的连接窗口（适合关闭由 pi 自动后台拉起的窗口）
  --auto-background 后台静默运行（由 pi 扩展自动调用；已有存活窗口时直接退出）
  --project <dir> 额外登记项目目录到白名单，但不自动拉起新 pi 窗口
  --max-hours   （可选）窗口最长小时数，默认不限时；仅在显式指定时到点断开
  --viewer-port viewer 端口（默认 7002；也可用 PI_REMOTE_VIEWER_PORT），状态行提示用
无目录参数时只开窗口；带目录则在每个目录拉起一份 pi（${launcherText()}）。
Ctrl+C / 关终端即断开。已经拉起的 pi 不会被关掉。${
    HOST_PLATFORM === "darwin" ? "\n窗口开着时这台 Mac 不会空闲睡眠（合盖照常睡；.env 设 PI_REMOTE_KEEP_AWAKE=0 关掉）。" : ""
  }`);
}

module.exports = {
  DEPLOY_DIR,
  ROOT,
  ENV_PATH,
  HOST_PLATFORM,
  PROTOCOL,
  ATTACH_VERSION,
  CLIENT_CAPS,
  PAIR_TIMEOUT_MS,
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
  PREFERRED_UTF8_LOCALES,
  START_PI_WIN,
  START_PI_POSIX,
  DEFAULT_MAX_HOURS,
  RECONNECT_MIN,
  RECONNECT_MAX,
  STATUS_MS,
  LIVENESS_TICK_MS,
  WAKE_GAP_MS,
  SILENCE_PING_MS,
  SILENCE_DEAD_MS,
  UNSAFE_PATH,
  UNSAFE_PATH_POSIX,
  TMUX_INSTALL_FALLBACK,
  START_PI,
  PI_ENV_FILE_VAR,
  PI_CHILD_ENV_KEYS,
  DEVICE_KEY_FILE_NAME,
  DEVICE_KEY_PATH_VAR,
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
  compareNodeVersions,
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
  caseInsensitivePaths,
  pathApi,
  startPiFor,
  initHint,
  realDir,
  launchDir,
  isDirSafe,
  normalizeDir,
  cwdAllowed,
  resolveBrowseRoot,
  parseBrowseRoots,
  isUncPath,
  rootCompareKey,
  matchedRoot,
  insideRoots,
  normalizePairCode,
  formatPairCode,
  parseArgs,
  unescapeEnvValue,
  parseEnv,
  isLocalRelayHost,
  relayHostOf,
  resolveEnvFile,
  attachRelaySafetyError,
  printRemoteRelayWarning,
  deviceIdInText,
  splitProjects,
  loadConfig,
  defaultAttachFile,
  deviceKeyFilePath,
  resolveAttachFile,
  piChildEnv,
  restrictEnvFileMode,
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
  launcherText,
  printHelp,
};
