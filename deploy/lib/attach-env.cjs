/**
 * Environment, platform, path/root normalization, CLI args, `.env` read/write,
 * relay safety guard, locale/tmux/nvm/exit-code helpers for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const {
  unescapeEnvValue,
  parseEnv,
  resolveEnvFile,
  piDirectory,
  agentDirectory,
  defaultAttachFile,
  resolveAttachFile,
} = require("./attach-paths.cjs");
const { profileDirectories } = require("./config-io.cjs");
const { sessionAccess: accessType } = require("./contract.generated.mjs");
const { spawnSync } = require("node:child_process");

const DEPLOY_DIR = path.resolve(__dirname, "..");
const ROOT = path.resolve(DEPLOY_DIR, "..");
const ENV_PATH = path.join(ROOT, ".env");
const HOST_PLATFORM = process.platform;
const PROTOCOL = require("../../protocol/v5.json");
const ATTACH_VERSION = "5.0.0";

/**
 * Capabilities declared by attach (sent in the auth frame; relay computes devices[].features from them):
 *   session.files     P9 B: delete session files by sessionId anywhere in the device session root
 *   fs.browse         P9 C: list subdirectories inside browse roots (directory names only, no file contents)
 *   device.ops        System operations: device-level restart / update commands
 *   session.file_ops  Device-level unloaded session file operations (rename/export/cold fork without an active room)
 */
const CLIENT_CAPS = ["err.v5", "device.token", "session.files", "fs.browse", "device.ops", "session.file_ops", "session.preview", "session.resync", "session.batch", "session.preview-status", "usage.activity.v1", "usage.cancel"];
const PAIR_TIMEOUT_MS = 15000;
/** Interval for reverse-sync scanning of the local session directory (P9 B): default 30s, PI_REMOTE_LIBRARY_RESCAN_MS, min 5s. */
const LIBRARY_RESCAN_MS = 30000;
const LIBRARY_RESCAN_MIN_MS = 5000;
/** Directory browse limits (mirrors protocol/v5.json limits; falls back to defaults if absent). */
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

// A project must survive both .env parsing and the launcher's list
// separator without becoming a different folder or multiple entries.
/** @param {string} directory */
function isWorkspacePath(directory) {
  return directory.length > 0 && directory.length <= 1024 && directory.trim() === directory &&
    !/[;\x00-\x1f\x7f]/.test(directory) && !unsafePath(directory);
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
function exitCodeDir(home = os.homedir(), env = {}) {
  return path.join(agentDirectory(env, home), "pi-remote-exit");
}

function exitCodePath(session, home = os.homedir(), env = {}) {
  const name = String(session || "session");
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 48) || "session";
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 12);
  return path.join(exitCodeDir(home, env), `${safe}-${hash}.code`);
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

function readExitCode(session, home = os.homedir(), env = {}) {
  return readExitCodePath(exitCodePath(session, home, env));
}

function removeExitCode(session, home = os.homedir(), env = {}) {
  try {
    fs.unlinkSync(exitCodePath(session, home, env));
  } catch {}
}

/** Per-launch process identity used for background, terminal and tmux restarts. */
function pidFilePath(launchId, home = os.homedir(), env = {}) {
  const name = String(launchId || "pi");
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 48) || "pi";
  const hash = crypto.createHash("sha1").update(name).digest("hex").slice(0, 12);
  return path.join(exitCodeDir(home, env), `${safe}-${hash}.pid`);
}

function readPidFile(file, onUnavailable) {
  if (!file) return null;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16384) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const pid = raw?.pid;
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return null;
    if (raw.birth != null && (typeof raw.birth !== "string" || !/^\d{1,24}$/.test(raw.birth))) return null;
    if (raw.instance != null && (typeof raw.instance !== "string" || !/^[a-f0-9]{12}$/.test(raw.instance))) return null;
    const ppid = Number(raw && raw.ppid);
    const startedAt = Number(raw && raw.startedAt);
    return {
      pid,
      ppid: Number.isSafeInteger(ppid) && ppid > 0 ? ppid : null,
      startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
      ...(raw.birth ? { birth: raw.birth } : {}),
      ...(raw.instance ? { instance: raw.instance } : {}),
      ...(raw.managed === true ? {
        managed: true,
        ...(typeof raw.sessionFile === "string" && path.isAbsolute(raw.sessionFile) && raw.sessionFile.endsWith(".jsonl") &&
          !unsafePath(raw.sessionFile) ? { sessionFile: raw.sessionFile } : {}),
        ...(raw.emptySession === true ? { emptySession: true } : {}),
        deviceId: typeof raw.deviceId === "string" ? raw.deviceId : "",
        sessionId: typeof raw.sessionId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(raw.sessionId) ? raw.sessionId : "",
      } : {}),
      cwd: typeof (raw && raw.cwd) === "string" ? raw.cwd : "",
    };
  } catch (error) {
    if (error.code && error.code !== "ENOENT") onUnavailable?.(error);
    return null;
  }
}

function writeStopSignalFile(pidFile, pid, info = {}) {
  if (!pidFile || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const stopFile = `${pidFile}.stop`;
  try {
    fs.mkdirSync(path.dirname(stopFile), { recursive: true, mode: 0o700 });
    writeJsonAtomic(stopFile, {
      pid, requestedAt: Date.now(),
      ...(info.instance ? { instance: info.instance } : {}),
      ...(info.sessionId ? { sessionId: info.sessionId } : {}),
      ...(info.birth ? { birth: info.birth } : {}),
    });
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
/**
 * Compare a resolved allowlist/browse directory path with its realpathSync.native target.
 * Allows OS system symlinks on macOS (/tmp, /var, /etc -> /private/*) and case differences
 * on Windows (and macOS non-symlink paths on APFS), while still rejecting symlink escapes.
 */
function samePinnedDir(resolved, real, platform = HOST_PLATFORM) {
  if (resolved === real) return true;
  if (platform === "win32") {
    const cleanWin = (p) => String(p).replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").replace(/[\\/]+$/, "");
    return cleanWin(resolved).toLowerCase() === cleanWin(real).toLowerCase();
  }
  const strip = (p) => String(p).replace(/\/+$/, "") || "/";
  const a = strip(resolved);
  const b = strip(real);
  if (a === b) return true;
  if (platform === "darwin") {
    const match = /^\/(tmp|var|etc)(?=\/|$)/i.exec(a);
    let canonical = a;
    let aliasRoot = "";
    if (match) {
      const rawRoot = "/" + match[1];
      const lowerRoot = rawRoot.toLowerCase();
      try {
        const target = fs.realpathSync.native(rawRoot);
        if (target === "/private" + lowerRoot) {
          canonical = target + a.slice(rawRoot.length);
          aliasRoot = rawRoot;
        }
      } catch {}
    }
    if (canonical === b && (!aliasRoot || aliasRoot === aliasRoot.toLowerCase())) return true;
    // Only fold case when neither the directory nor any ancestor (except macOS /tmp, /var, /etc) is a symlink.
    if (canonical.toLowerCase() === b.toLowerCase()) {
      if (!a.startsWith("/")) return false;
      const parts = a.split("/").filter(Boolean);
      let cur = "";
      try {
        for (let i = 0; i < parts.length; i++) {
          if (parts[i] === "." || parts[i] === "..") return false;
          cur += "/" + parts[i];
          if (fs.lstatSync(cur).isSymbolicLink()) {
            if (!(i === 0 && aliasRoot && cur === aliasRoot)) return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
  return false;
}

function realDir(p, platform = HOST_PLATFORM) {
  let resolved = pathApi(platform).resolve(String(p));
  if (platform === HOST_PLATFORM) {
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
  if (!resolved && platform !== "win32") return "/";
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
    const home = String(deps.home || os.homedir() || "").trim();
    if (!home) return [];
    const resolved = resolveBrowseRoot(home, platform, deps);
    if (!resolved) return [];
    return isDir(resolved) ? [resolved] : [];
  }
  if (/^(off|0|false)$/i.test(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of profileDirectories(raw, platform, deps.home || os.homedir(), deps.base || process.cwd())) {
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
    if (target.startsWith(base.endsWith(sep) ? base : base + sep)) return root;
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

// This legacy value no longer goes into a timestamp. In particular,
// scripts that used zero for unlimited access must still start normally.
function validLegacyHours(value) {
  return String(value ?? "").trim() !== "" && Number.isFinite(Number(value)) && Number(value) >= 0;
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
    else if (a === "--pause") out.pause = true;
    else if (a === "--resume") out.resume = true;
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
      if (!validLegacyHours(raw)) throw new Error("--max-hours expects a non-negative number in older scripts");
      // Older tmux and LaunchAgent scripts may still pass this flag.
      // Consume it without enabling an expiry timer.
      out.ignoredMaxHours = true;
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
  if ([out.stop, out.pause, out.resume, out.status].filter(Boolean).length > 1 ||
      ((out.stop || out.pause || out.resume) && (out.maxHoursExplicit || out.dirs.length || out.autoBackground || out.pair || out.link || out.share || out.upgradeToKey || out.init || out.doctor))) {
    throw new Error("Use only one of --stop, --pause, --resume or --status with --env.");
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

function projectBase(key, fileVars, envPath) {
  return envPath && String(fileVars[key] || "").trim() ? path.dirname(path.resolve(envPath)) : process.cwd();
}

/** Use the same executable for setup, diagnostics, updates and launches.
 * Resolve relative pins before changing cwd, without forwarding .env secrets. */
function resolvePiBinary(envPath, environ = process.env, fileVars = {}) {
  const value = String(fileVars.PI_REMOTE_PI_BIN || "").trim() || String(environ?.PI_REMOTE_PI_BIN || "").trim();
  if (!value || value === "pi") return value;
  if (/^~([\\/]|$)/.test(value)) return piDirectory(value, environ?.HOME || environ?.USERPROFILE || os.homedir());
  return path.resolve(projectBase("PI_REMOTE_PI_BIN", fileVars, envPath), value);
}

function configuredProjects(raw, fileVars, envPath, platform, home) {
  const base = projectBase("PI_REMOTE_PROJECTS", fileVars, envPath);
  return profileDirectories(raw, platform, home, base).filter(item => !unsafePath(item, platform));
}

function sessionAccess(value) {
  if (value === undefined) return "all";
  if (accessType.is(value)) return value;
  throw new Error("PI_REMOTE_SESSION_ACCESS must be all or projects");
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
  const access = sessionAccess(Object.hasOwn(fileVars, "PI_REMOTE_SESSION_ACCESS")
    ? fileVars.PI_REMOTE_SESSION_ACCESS : environ.PI_REMOTE_SESSION_ACCESS);
  const list = access === "projects" && Object.hasOwn(fileVars, "PI_REMOTE_PROJECTS")
    ? fileVars.PI_REMOTE_PROJECTS : pick("PI_REMOTE_PROJECTS");
  return {
    relay: pick("PI_REMOTE_RELAY"),
    token: pick("PI_REMOTE_TOKEN"),
    deviceToken: pick("PI_REMOTE_DEVICE_TOKEN"),
    accountId: pick("PI_REMOTE_ACCOUNT", "admin") || "admin",
    deviceId: pick("PI_REMOTE_DEVICE_ID"),
    deviceName: pick("PI_REMOTE_DEVICE_NAME", deviceName) || deviceName,
    sessionAccess: access,
    projects: configuredProjects(list, fileVars, envPath, platform, os.homedir()),
    piBin: resolvePiBinary(envPath, environ, fileVars),
    launcher: pick("PI_REMOTE_LAUNCHER"),
    terminalApp: pick("PI_REMOTE_TERMINAL_APP"),
    keepAwake: keepAwakeWanted(pick("PI_REMOTE_KEEP_AWAKE"), platform),
    // P9 C: browse roots allowed for web folder browsing and new sessions (empty = home dir; off/0/false = disabled).
    browseRoots: parseBrowseRoots(pick("PI_REMOTE_BROWSE_ROOTS"), platform, { base: projectBase("PI_REMOTE_BROWSE_ROOTS", fileVars, envPath) }),
    // P9 B: reverse-sync scan interval (empty = 30s; controller clamps minimum to 5s).
    libraryRescanMs: pick("PI_REMOTE_LIBRARY_RESCAN_MS"),
    // Empty = platform default (hidden 15000ms, macOS Terminal 4000ms, Windows console 6000ms, others 0); 0 disables wait explicitly.
    launchWaitMs: pick("PI_REMOTE_LAUNCH_WAIT_MS"),
    // Optional cleanup for idle background sessions in minutes. Disabled by default.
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
  "PI_REMOTE_SESSION_ACCESS",
  "PI_REMOTE_LABEL",
  "PI_REMOTE_ATTACH_FILE",
  "PI_REMOTE_ALWAYS_ONLINE",
  "PI_REMOTE_DISABLE_SHELL",
  "PI_REMOTE_ALLOW_BASH",
  "PI_REMOTE_ALLOW_SHELL",
  "PI_REMOTE_LAUNCHER",
  "PI_REMOTE_PI_BIN",
  "PI_REMOTE_IDLE_TIMEOUT_MINUTES",
];

const DEVICE_KEY_FILE_NAME = "pi-remote-device.key.json";
const DEVICE_KEY_PATH_VAR = "PI_REMOTE_DEVICE_KEY_FILE";

/**
 * Key file path resolution: explicit option > the selected .env > the process environment > the file beside .env.
 * attach writes absolute paths; relative paths in .env resolve against .env's directory (never cwd).
 */
function deviceKeyFilePath(envPath, options = {}) {
  if (options.keyFilePath) return path.resolve(String(options.keyFilePath));
  const environ = options.env || process.env;
  const fromEnv = environ && typeof environ[DEVICE_KEY_PATH_VAR] === "string" ? environ[DEVICE_KEY_PATH_VAR].trim() : "";
  const dir = path.dirname(envPath || ENV_PATH);
  if (envPath && fs.existsSync(envPath)) {
    try {
      const vars = parseEnv(fs.readFileSync(envPath, "utf8"));
      const fromFile = typeof vars[DEVICE_KEY_PATH_VAR] === "string" ? vars[DEVICE_KEY_PATH_VAR].trim() : "";
      if (fromFile) return path.resolve(dir, fromFile);
    } catch {}
  }
  return fromEnv ? path.resolve(fromEnv) : path.join(dir, DEVICE_KEY_FILE_NAME);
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
  if (out.PI_REMOTE_PI_BIN) out.PI_REMOTE_PI_BIN = resolvePiBinary(envPath, environ, fileVars);
  if (out.PI_REMOTE_SESSION_ACCESS === "projects" && Object.hasOwn(fileVars, "PI_REMOTE_PROJECTS") && !fileVars.PI_REMOTE_PROJECTS) {
    delete out.PI_REMOTE_PROJECTS;
  }
  if (out.PI_REMOTE_PROJECTS) {
    out.PI_REMOTE_PROJECTS = configuredProjects(out.PI_REMOTE_PROJECTS, fileVars, envPath, HOST_PLATFORM, os.homedir()).join(";");
  }
  // Resolve at the parent location, before starting Pi in a project cwd.
  for (const key of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]) {
    if (String(environ?.[key] || "").trim()) out[key] = piDirectory(environ[key]);
  }
  if (envPath && fs.existsSync(envPath)) out[PI_ENV_FILE_VAR] = path.resolve(envPath);
  if (Object.keys(out).length) out.PI_REMOTE_PROFILE_BOUND = "1";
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
  // Reinstalling the launcher must not strand the identity that is still
  // registered to this profile. A damaged file is left for local repair.
  const prior = require("./attach-keys.cjs").loadDeviceKeys(deviceKeyFilePath(envPath, options));
  const uuid = prior?.deviceId || options.uuid || crypto.randomUUID();
  const vars = parseEnv(text);
  // The example already has empty assignments. Fill them in place so
  // launchers that read the first assignment see the same device as Pi.
  const updates = { PI_REMOTE_DEVICE_ID: uuid };
  if (!vars.PI_REMOTE_ACCOUNT) updates.PI_REMOTE_ACCOUNT = "admin";
  if (!vars.PI_REMOTE_DEVICE_NAME) {
    const display = String(options.deviceName || "").trim() || defaultDeviceName(platform);
    updates.PI_REMOTE_DEVICE_NAME = display.replace(/[\r\n]+/g, " ");
  }
  if (!vars.PI_REMOTE_RELAY) updates.PI_REMOTE_RELAY = "ws://127.0.0.1:7001";
  writeEnvVars(envPath, updates);
  return { changed: true, deviceId: uuid };
}

/**
 * Write keys into .env: replace existing non-comment lines in place, append new ones.
 * Preserves line endings (CRLF on Windows) and forces mode 0600 atomically.
 */
function withEnvValues(text, vars) {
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
  return bom + lines.join(eol) + eol;
}

function writeEnvVars(envPath, vars) {
  let text = "";
  if (fs.existsSync(envPath)) {
    text = fs.readFileSync(envPath, "utf8");
  }
  const updated = withEnvValues(text, vars);
  fs.mkdirSync(path.dirname(envPath), { recursive: true });
  const tempPath = `${envPath}.${process.pid}.tmp`;
  try {
    fs.rmSync(tempPath, { force: true });
    fs.writeFileSync(tempPath, updated, { encoding: "utf8", mode: 0o600 });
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
  const tempPath = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(obj), { mode: 0o600, flag: "wx", flush: true });
    fs.renameSync(tempPath, file);
  } finally { removeQuiet(tempPath); }
}

function removeQuiet(file) {
  try {
    fs.unlinkSync(file);
  } catch {}
}

function autoProfilePath(environ = process.env, home = os.homedir()) {
  return path.join(agentDirectory(environ, home), "pi-remote.json");
}

/**
 * Write ~/.pi/agent/pi-remote.json (mode 0600) so running plain `pi` in any terminal
 * automatically discovers `.env` and `deploy/attach.cjs` without wrapper scripts.
 * Preserves an existing `autoAttach: false` opt-out unless explicitly overridden.
 */
function planAutoProfile(options = {}) {
  const environ = options.env || process.env;
  const home = options.home || os.homedir();
  const profileFile = options.profilePath ? path.resolve(options.profilePath) : autoProfilePath(environ, home);
  let existing = null;
  let prior = null;
  const st = fs.lstatSync(profileFile, { throwIfNoEntry: false });
  if (st) {
    if (!st.isFile()) throw new Error("The Pi profile is not a regular file. It was kept unchanged.");
    try { prior = fs.readFileSync(profileFile); existing = JSON.parse(prior.toString("utf8").replace(/^\uFEFF/, "")); }
    catch { throw new Error("Cannot read pi-remote.json. Restore the profile before installing."); }
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
      throw new Error("Invalid pi-remote.json. Existing settings were kept.");
    }
  }
  const rootDir = path.resolve(options.rootDir || ROOT);
  const envFile = path.resolve(options.envFile || ENV_PATH);
  const attachScript = path.resolve(options.attachScript || path.join(rootDir, "deploy", "attach.cjs"));
  if (existing) {
    const expected = { rootDir, envFile, attachScript };
    const mismatch = Object.keys(expected).some(key => {
      const old = existing[key];
      if (old == null && key !== "rootDir") return false;
      return typeof old !== "string" || !path.isAbsolute(old) || path.relative(old, expected[key]) !== "";
    });
    if (mismatch) throw new Error("The Pi profile belongs to another installation. Use its checkout or a separate PI_CODING_AGENT_DIR.");
    if ((existing.version != null && existing.version !== 1) ||
        (existing.autoAttach != null && typeof existing.autoAttach !== "boolean")) {
      throw new Error("Unsupported Pi profile. Existing settings were kept.");
    }
  }
  const autoAttach =
    typeof options.autoAttach === "boolean"
      ? options.autoAttach
      : existing && typeof existing.autoAttach === "boolean"
        ? existing.autoAttach
        : true;
  const payload = {
    ...existing,
    version: 1,
    rootDir,
    envFile,
    attachScript,
    autoAttach,
  };
  const same = existing && Object.keys(payload).every(k => existing[k] === payload[k]);
  const next = same ? prior : Buffer.from(JSON.stringify(payload, null, 2) + "\n");
  return { path: profileFile, profile: payload, prior, next };
}

function writeAutoProfile(options = {}) {
  const plan = planAutoProfile(options);
  const dest = plan.path;
  if (plan.next !== plan.prior) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const temp = dest + "." + crypto.randomUUID() + ".tmp";
    try {
      fs.writeFileSync(temp, plan.next, { flag: "wx", mode: 0o600, flush: true });
      if (!plan.prior) fs.linkSync(temp, dest);
      else {
        if (!fs.readFileSync(dest).equals(plan.prior)) throw new Error("The Pi profile changed during setup. Retry after checking it.");
        fs.renameSync(temp, dest);
      }
    } finally { fs.rmSync(temp, { force: true }); }
  }
  if (process.platform !== "win32" && (fs.statSync(dest).mode & 0o077)) fs.chmodSync(dest, 0o600);
  return { path: dest, profile: plan.profile };
}

function attachPidAlive(pid, birth) {
  return require("../../relay/dirLock").processActive(pid, birth);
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
  const isAlive = Number.isInteger(pid) && pid > 0 && alive(pid, state.birth);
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
  --pair            Register this computer with a one-time code from the web UI, save the identity key locally, and exit
  --upgrade-to-key  Upgrade a token-paired device to identity keys using a new pairing code; registers the public key and revokes the old token
  --link            Display a QR code and pairing code locally; after approval on mobile, saves credentials to .env and exits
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
  --stop            Close this window until a new Pi starts or you resume it
  --pause           Stay offline across Pi launches and restarts
  --resume          Allow auto-attach again (also available as /pi-remote online)
  --auto-background Run silently in the background (invoked automatically by the pi extension; exits if already running)
  --project <dir>   Add a project directory to the allowlist without launching a new pi window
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
  isWorkspacePath,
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
  samePinnedDir,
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
  validLegacyHours,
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
  sessionAccess,
  loadConfig,
  agentDirectory,
  resolvePiBinary,
  piDirectory,
  defaultAttachFile,
  deviceKeyFilePath,
  resolveAttachFile,
  piChildEnv,
  restrictEnvFileMode,
  initEnvFile,
  withEnvValues,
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
  planAutoProfile,
  writeAutoProfile,
  attachPidAlive,
  inspectAttachWindow,
  launcherText,
  printHelp,
};
