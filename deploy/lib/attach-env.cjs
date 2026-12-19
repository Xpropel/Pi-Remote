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
 * Capabilities declared by attach (sent in the auth frame; relay computes devices[].features from them):
 *   session.files     P9 B: delete session files by sessionId anywhere in the device session root
 *   fs.browse         P9 C: list subdirectories inside browse roots (directory names only, no file contents)
 *   device.ops        System operations: device-level restart / update commands
 *   session.file_ops  Device-level unloaded session file operations (rename/export/cold fork without an active room)
 */
const CLIENT_CAPS = ["err.v4", "device.token", "session.files", "fs.browse", "device.ops", "session.file_ops"];
const PAIR_TIMEOUT_MS = 15000;
/** Interval for reverse-sync scanning of the local session directory (P9 B): default 30s, PI_REMOTE_LIBRARY_RESCAN_MS, min 5s. */
const LIBRARY_RESCAN_MS = 30000;
const LIBRARY_RESCAN_MIN_MS = 5000;
/**
 * P1-1: During reverse sync, re-send a session's full body (session_archive, up to ~200 KB,
 * broadcast to every viewer by relay) at most once every 10 minutes per session.
 */
const ARCHIVE_RESEND_MS = 10 * 60 * 1000;
/** Directory browse limits (mirrors protocol/v4.json limits; falls back to defaults if absent). */
const DIR_LIST_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.dirListMax) || 500;
const DIR_NAME_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.dirNameMax) || 255;
const BROWSE_ROOTS_MAX = Number(PROTOCOL.limits && PROTOCOL.limits.browseRootsMax) || 8;
/** Control characters in directory names are neither reported nor displayed. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** tmux new-session normally returns in tens of ms; if stuck, treat as started so we stay within relay's 10s harness_start timeout. */
const TMUX_EXIT_WAIT_MS = 5000;
/** Grace period after tmux starts to catch immediate pi exits (missing pi, broken config). */
const TMUX_SETTLE_MS = 1500;
/** Wait after launching macOS Terminal: cold start takes ~2s; leaves headroom under relay's 10s timeout. */
const TERMINAL_LAUNCH_WAIT_MS = 4000;
/** Wait after opening a new Windows console: `cmd /c start` returns immediately, so failures are detected here. */
const WIN_LAUNCH_WAIT_MS = 6000;
/** Extra claim grace after soft timeout: gives Terminal / console cold start room without locking a directory for 10 min. */
const TERMINAL_CLAIM_GRACE_MS = 30000;
/** tmux 3.4 sanitizes tabs to underscores under non-UTF-8 locales; inject one of these locales to avoid it. */
const PREFERRED_UTF8_LOCALES = ["C.UTF-8", "en_US.UTF-8"];
const START_PI_WIN = path.join(DEPLOY_DIR, "start-pi.cmd");
const START_PI_POSIX = path.join(DEPLOY_DIR, "start-pi.sh");
const DEFAULT_MAX_HOURS = null;
const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 20000;
const STATUS_MS = 5000;
/**
 * After sleep or a Wi-Fi switch, sockets can become half-open: relay marks the device offline after 90s
 * while this side never sees `close` and keeps showing "Device connected".
 * Every LIVENESS_TICK_MS: if the timer is late by WAKE_GAP_MS+, assume wake from sleep and reconnect;
 * relay pings every 30s, so send our own ping after SILENCE_PING_MS and drop/reconnect after SILENCE_DEAD_MS.
 */
const LIVENESS_TICK_MS = 10000;
const WAKE_GAP_MS = 30000;
const SILENCE_PING_MS = 30000;
const SILENCE_DEAD_MS = 75000;

/** cmd.exe re-parses arguments passed to `start`; reject these characters from argv. */
const UNSAFE_PATH = /[\0\r\n"&|<>^%]/;
/** On POSIX, paths go only into argv or single-quoted strings; reject control characters only. */
const UNSAFE_PATH_POSIX = /[\0\r\n]/;

function unsafePath(p, platform = HOST_PLATFORM) {
  return (platform === "win32" ? UNSAFE_PATH : UNSAFE_PATH_POSIX).test(String(p));
}

/** Device platform identifier (device_register.platform): win32->windows, darwin->macos, otherwise Node's name (linux...). */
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
 * Prevent idle sleep while the attach window is open: `caffeinate -i` on macOS, `systemd-inhibit` on Linux.
 * Sleeping drops the relay connection and marks the device offline. Enabled by default;
 * disable with PI_REMOTE_KEEP_AWAKE=0 / false / off / no. No equivalent on Windows.
 */
function keepAwakeWanted(value, platform = HOST_PLATFORM) {
  if (platform !== "darwin" && platform !== "linux") return false;
  return !/^(0|false|off|no)$/i.test(String(value == null ? "" : value).trim());
}

/** Used in doctor header: darwin -> macOS, win32 -> Windows, linux -> Linux; capitalize unknowns. */
function platformLabel(platform = HOST_PLATFORM) {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  const raw = String(platform || "unknown").trim() || "unknown";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * tmux install hint tailored to the platform/distro package manager.
 * P13 deploy low-1: do not suggest Homebrew on Linux; fall back to apt/dnf when undetected.
 */
const TMUX_INSTALL_FALLBACK = "Install tmux with your distro's package manager (Ubuntu/Debian: sudo apt install -y tmux; Fedora/RHEL: sudo dnf install -y tmux)";
function tmuxInstallHint(platform = HOST_PLATFORM, deps = {}) {
  if (platform === "win32") return "tmux is not needed on Windows (launches in a new console)";
  if (platform === "darwin") return "On macOS, run: brew install tmux";
  const exists = typeof deps.exists === "function" ? deps.exists : (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };
  const managers = [
    ["/usr/bin/apt-get", "Ubuntu/Debian: sudo apt install -y tmux"],
    ["/usr/bin/apt", "Ubuntu/Debian: sudo apt install -y tmux"],
    ["/usr/bin/dnf", "Fedora/RHEL: sudo dnf install -y tmux"],
    ["/usr/bin/yum", "CentOS/RHEL: sudo yum install -y tmux"],
    ["/usr/bin/pacman", "Arch: sudo pacman -S --noconfirm tmux"],
    ["/usr/bin/zypper", "openSUSE: sudo zypper install -y tmux"],
    ["/sbin/apk", "Alpine: sudo apk add tmux"],
    ["/usr/bin/apk", "Alpine: sudo apk add tmux"],
  ];
  for (const [file, hint] of managers) {
    if (exists(file)) return hint;
  }
  return TMUX_INSTALL_FALLBACK;
}

/** Active locale (LC_ALL > LC_CTYPE > LANG, matching libc precedence). */
function currentLocale(environ = process.env) {
  return String((environ && (environ.LC_ALL || environ.LC_CTYPE || environ.LANG)) || "").trim();
}

function localeIsUtf8(value) {
  return /utf-?8/i.test(String(value || ""));
}

/** `locale -a` prints C.utf8 / en_US.utf8; normalize to glibc's C.UTF-8 / en_US.UTF-8 when injecting. */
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
 * First UTF-8 locale installed locally (via `locale -a`), preferring C.UTF-8 / en_US.UTF-8.
 * Returns "" if none is found (never inject a nonexistent locale).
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

/** Locale to inject for tmux clients when the current locale is not UTF-8; "" if already UTF-8 or unavailable. */
function tmuxLocaleOverride(spawnSyncImpl = spawnSync, environ = process.env, platform = HOST_PLATFORM) {
  if (platform === "win32") return "";
  if (localeIsUtf8(currentLocale(environ))) return "";
  return availableUtf8Locale(spawnSyncImpl, environ, platform);
}

/** tmux-client-only env: overrides LANG/LC_ALL without altering this process or launched pi processes. */
function tmuxEnvWithLocale(environ, locale) {
  if (!locale) return environ;
  return { ...environ, LANG: locale, LC_ALL: locale };
}

/** nvm Node bin directories (~/.nvm/versions/node/v22.23.4/bin; also honors NVM_DIR), newest first. */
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

/** Exit-code file contract: <home>/.pi/agent/pi-remote-exit/<safe>-<hash>.code (avoids path traversal). */
function exitCodeDir(home = os.homedir()) {
  return path.join(home, ".pi", "agent", "pi-remote-exit");
}

function exitCodePath(session, home = os.homedir()) {
  const name = String(session || "session");
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 48) || "session";
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 12);
  return path.join(exitCodeDir(home), `${safe}-${hash}.code`);
}

/** Write exit code (creating dir with 0700 if missing). Returns success flag; callers must not change exit code on failure. */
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

/** PID file path for pi launched in a standalone window (Windows console / macOS Terminal) for safe restarts. */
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

/** Windows and macOS (default APFS) paths are case-insensitive; Linux is case-sensitive. */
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
 * Absolute path. On local POSIX, resolve symlinks because pi reports getcwd()'s real path
 * (e.g. /tmp is /private/tmp on macOS), while allowlists may use symlinks or different casing.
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
 * Directory format used when launching pi: realDir plus uppercase Windows drive letters.
 * path.win32.resolve preserves lowercase drive letters, which pi would write verbatim into session headers and room cwds.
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
 * P2-4: Resolve a browse root. POSIX realDir already resolves symlinks; on win32 realDir only calls
 * path.win32.resolve without resolving junctions, whereas browse targets use fs.realpathSync.native.
 * Resolve junctions on win32 too so root comparisons match. `deps` is for unit-test injection only.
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
 * PI_REMOTE_BROWSE_ROOTS (P9 C): roots the web UI may browse and create sessions under.
 *   empty       -> [os.homedir()] (defaults to the user's home directory)
 *   off/0/false -> [] (disable folder browsing)
 *   other       -> semicolon-separated list; each resolved via realDir, filtered to existing dirs, max 8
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

/** True if p is a Windows UNC path (\\server\share). */
function isUncPath(p, platform = HOST_PLATFORM) {
  return platform === "win32" && /^[\\/]{2}[^\\/]/.test(String(p || ""));
}

/** Path comparison key: normalizeDir (realDir + strip trailing slash) with uppercase Windows drive letter. "" if unsafe. */
function rootCompareKey(p, platform = HOST_PLATFORM) {
  let key = normalizeDir(p, platform);
  if (!key) return "";
  if (platform === "win32") key = key.replace(/^([a-z]):/, (m, c) => c.toUpperCase() + ":");
  return key;
}

/** Return the root string containing p, or null if outside all roots. */
function matchedRoot(p, roots, platform = HOST_PLATFORM) {
  const target = rootCompareKey(p, platform);
  if (!target) return null;
  const targetUnc = isUncPath(target, platform);
  const sep = platform === "win32" ? "\\" : "/";
  for (const root of roots || []) {
    const base = rootCompareKey(root, platform);
    if (!base) continue;
    // UNC paths only match UNC roots: drive-letter roots cannot contain UNC paths.
    if (targetUnc && !isUncPath(base, platform)) continue;
    if (target === base) return root;
    if (target.startsWith(base + sep)) return root;
  }
  return null;
}

/**
 * True if p equals or sits inside one of the browse roots (P9 C).
 * Compared via normalizeDir (case-insensitive on Windows/macOS, uppercase drive letter on Windows).
 */
function insideRoots(p, roots, platform = HOST_PLATFORM) {
  return matchedRoot(p, roots, platform) !== null;
}

/** Pairing code normalization: ignores case, spaces, and hyphens; enforces protocol alphabet (excludes 0/O/1/I). */
function normalizePairCode(raw) {
  const code = String(raw == null ? "" : raw).toUpperCase().replace(/[\s-]+/g, "");
  const { pairCodeLength, pairCodeAlphabet } = PROTOCOL.limits;
  if (code.length !== pairCodeLength || [...code].some((ch) => !pairCodeAlphabet.includes(ch))) {
    throw new Error(`Pairing code must be ${pairCodeLength} characters (e.g. XXXX-XXXX) using only ${pairCodeAlphabet}`);
  }
  return code;
}

/** Display form of a pairing code: split in half with a hyphen (e.g. XXXX-XXXX), matching relay formatPairCode. */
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
      if (!/^wss?:\/\/\S+$/.test(raw)) throw new Error("--relay requires a ws:// or wss:// URL");
      out.relay = raw;
    }
    else if (a === "--allow-remote") out.allowRemote = true;
    else if (a === "--env" || a.startsWith("--env=")) {
      const raw = a.startsWith("--env=") ? a.slice("--env=".length) : args[++i] == null ? "" : args[i];
      const file = String(raw == null ? "" : raw).trim();
      if (!file) throw new Error("--env requires an env file path");
      out.env = file;
    }
    else if (a === "--project" || a.startsWith("--project=")) {
      const raw = a.startsWith("--project=") ? a.slice("--project=".length) : args[++i] == null ? "" : args[i];
      const dir = String(raw == null ? "" : raw).trim();
      if (!dir) throw new Error("--project requires a directory path");
      out.extraProjects.push(dir);
    }
    else if (a === "--headless") throw new Error("--headless is not supported in this version");
    else if (a === "--max-hours" || a.startsWith("--max-hours=")) {
      const raw = a.startsWith("--max-hours=") ? a.slice("--max-hours=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) throw new Error("--max-hours requires a positive number of hours");
      out.maxHours = v;
      out.maxHoursExplicit = true;
    } else if (a === "--viewer-port" || a.startsWith("--viewer-port=")) {
      const raw = a.startsWith("--viewer-port=") ? a.slice("--viewer-port=".length) : args[++i];
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0 || v > 65535) throw new Error("--viewer-port requires a port between 1 and 65535");
      out.viewerPort = v;
    } else if (a.startsWith("-")) {
      throw new Error("Unknown argument: " + a);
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
 * Safety guard for local live tests (hard rule after Round 1 incident):
 * - `deploy/attach.cjs` defaults to the repo-root `.env` (which may hold a production relay/token).
 *   Never run it directly in local tests; use a 127.0.0.1 relay + temp data + isolated env (`--env <file>` or `ATTACH_ENV_FILE`).
 * - Pure helpers below do no network or disk IO; shared by main / pair / doctor and unit tests.
 */

/** Whether relay host is local: localhost / 127.0.0.0/8 / ::1. */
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

/** relay URL -> host (returns null for invalid URLs). */
function relayHostOf(relayUrl) {
  try {
    return new URL(String(relayUrl == null ? "" : relayUrl)).hostname;
  } catch {
    return null;
  }
}

/**
 * Resolve env file path: `--env <file>` > `ATTACH_ENV_FILE` > repo-root `.env`.
 * Returns { path, source, explicit } without reading files or touching the network.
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
  return { path: path.join(root, ".env"), source: "default root .env", explicit: false };
}

/**
 * Non-local relay without `--allow-remote` -> returns block reason string; local / allowed -> null.
 * Pure function used by tests to verify the guard without connecting.
 */
function attachRelaySafetyError(relayUrl, options = {}) {
  const host = relayHostOf(relayUrl);
  if (!host) return "Unable to parse relay URL: " + String(relayUrl == null ? "" : relayUrl);
  if (isLocalRelayHost(host)) return null;
  if (options.allowRemote) return null;
  return [
    "⛔ Non-local relay detected: host=" + host + " (may connect to a production relay or read production tokens).",
    "Local live tests only allow 127.0.0.1 / localhost / ::1.",
    "If you intentionally need a remote relay (deploy/smoke test), re-run with --allow-remote.",
    "For local testing, use --env <isolated env file> (or ATTACH_ENV_FILE) pointing to a temporary relay.",
  ].join("\n");
}

/** Remote relay explicitly allowed: print a prominent warning (do not exit). */
function printRemoteRelayWarning(relayUrl, envPath) {
  console.warn("⚠️  [attach] Connecting to non-local relay: " + String(relayUrl));
  console.warn("⚠️  [attach] env file: " + envPath + "; confirm this is an intentional deploy/smoke target, not a local test.");
}

/** Any non-empty device ID in the file counts as configured; later empty assignments do not clear it (matches start-pi.cmd). */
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
    // P9 C: browse roots allowed for web folder browsing and new sessions (empty = home dir; off/0/false = disabled).
    browseRoots: parseBrowseRoots(pick("PI_REMOTE_BROWSE_ROOTS"), platform),
    // P9 B: reverse-sync scan interval (empty = 30s; controller clamps minimum to 5s).
    libraryRescanMs: pick("PI_REMOTE_LIBRARY_RESCAN_MS"),
    // Empty = platform default (hidden 15000ms, macOS Terminal 4000ms, Windows console 6000ms, others 0); 0 disables wait explicitly.
    launchWaitMs: pick("PI_REMOTE_LAUNCH_WAIT_MS"),
    // Idle auto-kill timeout for background sessions in minutes (0 = disabled; default 30).
    idleTimeoutMinutes: pick("PI_REMOTE_IDLE_TIMEOUT_MINUTES"),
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
  "PI_REMOTE_IDLE_TIMEOUT_MINUTES",
];

const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";
const DEVICE_KEY_PATH_VAR = "PI_REMOTE_DEVICE_KEY_FILE";

function defaultAttachFile(environ = process.env) {
  const override = environ.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(os.homedir(), ".pi", "agent", "remote-attach.json");
}

/**
 * Key file path resolution: explicit option > env var > PI_REMOTE_DEVICE_KEY_FILE in .env > default beside .env.
 * attach writes absolute paths; relative paths in .env resolve against .env's directory (never cwd).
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
 * .env contains shared or device tokens: enforce mode 0600.
 * Fail loudly if chmod fails rather than leaving tokens readable by other local users.
 */
function restrictEnvFileMode(envPath) {
  try {
    fs.chmodSync(envPath, 0o600);
  } catch (e) {
    throw new Error(`Unable to restrict permissions of ${envPath} to 0600 (contains tokens): ${e && e.message ? e.message : e}`);
  }
}

/**
 * Append a snippet (uuid + display name + default account/relay) when deviceId is unset.
 * Leaves the file untouched if a non-empty deviceId exists in the file or env.
 * Enforces mode 0600 whether creating or updating (file may hold shared tokens).
 */
function initEnvFile(envPath, options = {}) {
  const environ = options.env || process.env;
  const platform = options.platform || HOST_PLATFORM;
  const uuid = options.uuid || crypto.randomUUID();
  let text = "";
  if (fs.existsSync(envPath)) {
    // Tighten permissions on existing .env (may be 0644) even on early return.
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
  // Create with mode 0600 and re-apply chmod after append.
  fs.appendFileSync(envPath, block, { encoding: "utf8", mode: 0o600 });
  restrictEnvFileMode(envPath);
  return { changed: true, deviceId: uuid };
}

/**
 * Write keys into .env: replace existing non-comment lines in place, append new ones.
 * Preserves line endings (CRLF on Windows) and forces mode 0600 atomically.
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
  return platform === "win32" ? "node deploy\\attach.cjs --pair <code>" : "deploy/attach.sh --pair <code>";
}

/** QR link command: alternative pairing flow where this host displays a QR code and the phone confirms. */
function linkHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --link" : "deploy/attach.sh --link";
}

/** Local diagnostic command shown on startup errors. */
function doctorHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --doctor" : "deploy/attach.sh --doctor";
}

/** One-command token-to-key upgrade hint shared by doctor and the upgrade flow. */
function upgradeHint(platform = HOST_PLATFORM) {
  return platform === "win32" ? "node deploy\\attach.cjs --upgrade-to-key <code>" : "deploy/attach.sh --upgrade-to-key <code>";
}

/** macOS ComputerName so two Macs can be distinguished instead of both appearing as "Mac". */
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
  if (platform === "win32") return "hidden background process by default; set PI_REMOTE_LAUNCHER=console in .env for a visible console window";
  if (platform === "darwin") return "hidden background process by default; set PI_REMOTE_LAUNCHER=terminal or tmux in .env to opt into a visible/tmux session";
  return "hidden background process by default; set PI_REMOTE_LAUNCHER=tmux in .env to use tmux background sessions";
}

function printHelp() {
  console.log(`pi-remote attach [project-dir...] [--init]
pi-remote attach --pair XXXX-XXXX [--relay ws://<server>:7001]
pi-remote attach --upgrade-to-key XXXX-XXXX [--relay ws://<server>:7001]
pi-remote attach --link [--relay ws://<server>:7001]
pi-remote attach --share
pi-remote attach --doctor

Open a connection window: registers this device so the extension connects to the relay while open.
  --pair            Exchange a pairing code from the web UI ("Add or manage devices") for a device token, save to .env, and exit
  --upgrade-to-key  Upgrade a token-paired device to identity keys using a new pairing code; registers the public key and revokes the old token
  --link            Display a QR code and pairing code locally; after approval on mobile, saves credentials to .env and exits (use --pair if the relay is older)
  --share           Serverless mode: start the local relay and a public tunnel, display LAN + random-domain QR codes (browser and mobile App), without pairing
  --tunnel          Also start a temporary Cloudflare public tunnel during attach / --link, print mobile join QR codes, and open the local QR page (serverless mode only)
  --qr              In serverless mode, print a LAN QR code in the terminal and open the local 127.0.0.1 QR page (can be combined with --tunnel)
  --url-only-qr     Embed only the URL in QR codes without the viewer token (for screen sharing or public display; plain text never prints the token)
  --no-browser      Do not open the local browser automatically in --qr / --share mode; print the local QR page URL and terminal QR code only
  --relay           Relay URL to use when pairing (if PI_REMOTE_RELAY is not set in .env yet)
  --env <file>      Explicitly specify the env file (default: repo-root .env; or set ATTACH_ENV_FILE)
                    Local live tests must use an isolated env + 127.0.0.1 relay, never production
  --allow-remote    Allow connecting to a non-localhost relay (rejected by default; explicit confirmation for deploy/smoke tests)
  --init            Write a .env snippet if PI_REMOTE_DEVICE_ID is not yet configured (no-op if already set)
  --doctor          Local diagnostics (read-only): node / pi / extension / .env / relay port / attach window / launcher
  --status          Show status of the current attach window (including auto-background windows)
  --stop            Stop the running attach window (useful for closing auto-background windows)
  --auto-background Run silently in the background (invoked automatically by the pi extension; exits if already running)
  --project <dir>   Add a project directory to the allowlist without launching a new pi window
  --max-hours       (Optional) maximum window duration in hours; unlimited by default unless explicitly specified
  --viewer-port     Viewer port (default 7002; or set PI_REMOTE_VIEWER_PORT), used for the status line hint
Without directory arguments, only opens the window. With directory arguments, launches one pi per directory (${launcherText()}).
Press Ctrl+C or close the terminal to disconnect. Already-launched pi processes stay running.${
    HOST_PLATFORM === "darwin" ? "\nWhile the window is open, this Mac will not idle-sleep (closing the lid still sleeps; set PI_REMOTE_KEEP_AWAKE=0 in .env to disable)." : ""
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
