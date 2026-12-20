/**
 * Session-file discovery, trash/delete, archive/manifest wire encoding,
 * tmux/Terminal/Windows spawn specs, live tmux pane parsing, browser opening,
 * and status formatting for `deploy/attach.cjs`.
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");

const { manifestRow } = require("../session-library.cjs");
const {
  HOST_PLATFORM,
  unsafePath,
  platformId,
  defaultDeviceName,
  caseInsensitivePaths,
  pathApi,
  realDir,
  isDirSafe,
  exitCodePath,
  pidFilePath,
} = require("./attach-env.cjs");

function sessionRootFromEnv(environ = process.env) {
  const custom = environ.PI_CODING_AGENT_SESSION_DIR;
  if (custom && String(custom).trim()) return path.resolve(String(custom).trim());
  return path.join(os.homedir(), ".pi", "agent", "sessions");
}

/**
 * pi session directory name: strip leading slashes, replace / \ : with -, wrap with --.
 * D:\pi-myself -> --D--pi-myself--; /Users/user/CLI/Pi-Remote -> --Users-user-CLI-Pi-Remote-- (using realpath, so /tmp -> --private-tmp--).
 */
function encodeCwdDir(cwd, platform = HOST_PLATFORM) {
  const resolved = realDir(cwd, platform);
  const body = resolved.replace(/^[\\/]+/, "").replace(/[\\/:]/g, "-");
  return `--${body}--`;
}

const SPAWN_CLAIM_MS = 10 * 60 * 1000;

function parseHarnessArgs(args) {
  const src = args && typeof args === "object" ? args : {};
  const cwd = src.cwd == null ? "" : String(src.cwd).trim();
  const sessionId = src.sessionId == null ? "" : String(src.sessionId).trim();
  const hasCwd = cwd !== "";
  const hasSid = sessionId !== "";
  if (hasCwd === hasSid) return { ok: false, error: "Invalid arguments: provide either cwd or sessionId (not both)" };
  if (hasCwd) return { ok: true, cwd };
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return { ok: false, code: "session_not_found", error: "This session does not exist on this device" };
  return { ok: true, sessionId };
}

let sessionManagerApi;
async function loadSessionManager() {
  if (sessionManagerApi !== undefined) return sessionManagerApi;
  try {
    const pkg = await import("@earendil-works/pi-coding-agent");
    const SM = pkg && (pkg.SessionManager || (pkg.default && pkg.default.SessionManager));
    sessionManagerApi = SM && typeof SM.list === "function" ? SM : null;
  } catch {
    sessionManagerApi = null;
  }
  return sessionManagerApi;
}

/** Prefer SessionManager.list; fall back to scanning session filenames when pi package is not resolvable. */
const SESSION_LOOKUP_TTL_MS = 30 * 1000;
const sessionListCache = new Map();

/** SessionManager.list synchronously stats the directory; cache per directory for 30s to stay under the 10s harness timeout. */
async function listSessionsCached(SM, dir, fresh = false) {
  const hit = sessionListCache.get(dir);
  if (!fresh && hit && Date.now() - hit.at < SESSION_LOOKUP_TTL_MS) return hit.list;
  const list = (await SM.list(dir)) || [];
  sessionListCache.set(dir, { at: Date.now(), list });
  return list;
}

async function defaultSessionLookup(sessionId, projects, root, smOverride, platform = HOST_PLATFORM) {
  const SM = smOverride !== undefined ? smOverride : await loadSessionManager();
  if (SM) {
    // Check cache first, then force-refresh (sessions newer than 30s may not be cached yet).
    for (const fresh of [false, true]) {
      for (const dir of projects || []) {
        let list = [];
        try {
          list = await listSessionsCached(SM, dir, fresh);
        } catch {
          continue;
        }
        for (const row of list) {
          if (!row || row.deleted || String(row.id) !== String(sessionId) || !row.path) continue;
          return { id: String(row.id), path: String(row.path), cwd: row.cwd ? String(row.cwd) : pathApi(platform).resolve(String(dir)), deleted: false };
        }
      }
    }
    return null;
  }
  return findSessionFile(sessionId, projects, root, platform);
}

/**
 * Locate `<timestamp>_<sessionId>.jsonl` under allowlisted project session folders.
 * Matches filenames only; does not read transcript contents.
 */
function findSessionFile(sessionId, projects, root, platform = HOST_PLATFORM) {
  const id = String(sessionId || "");
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
  const base = root || sessionRootFromEnv();
  for (const dir of projects || []) {
    if (!dir || unsafePath(dir, platform)) continue;
    let folder;
    try {
      folder = path.join(base, encodeCwdDir(dir, platform));
    } catch {
      continue;
    }
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    const hit = names.find((name) => name === `${id}.jsonl` || name.endsWith(`_${id}.jsonl`));
    if (!hit) continue;
    return { id, path: path.join(folder, hit), cwd: pathApi(platform).resolve(String(dir)), deleted: false };
  }
  return null;
}

/**
 * P9 B: search the entire session root by sessionId (not just allowlisted projects).
 * Matches `<timestamp>_<id>.jsonl` or `<id>.jsonl` one directory below root; checks filename only.
 * The file itself must be a regular file via lstat (symlinks rejected to prevent escaping root).
 * Directory symlinks are traversed; callers enforce the realpath jail with insideDir.
 */
function findSessionFileAnywhere(root, sessionId, platform = HOST_PLATFORM) {
  const id = String(sessionId || "");
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) return null;
  const base = root || sessionRootFromEnv();
  let dirs = [];
  try {
    dirs = fs.readdirSync(base, { withFileTypes: true });
  } catch {
    return null;
  }
  const want = `${id}.jsonl`;
  const suffix = `_${id}.jsonl`;
  for (const dirent of dirs) {
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;
    const folder = path.join(base, dirent.name);
    if (!isDirSafe(folder)) continue;
    let names = [];
    try {
      names = fs.readdirSync(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name !== want && !name.endsWith(suffix)) continue;
      const full = path.join(folder, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isFile()) return full;
    }
  }
  return null;
}

/** Extract the session id from `<timestamp>_<sessionId>.jsonl` (filename only, no file read). */
function sessionIdFromFileName(file) {
  const base = path.basename(String(file || "")).replace(/\.jsonl$/i, "");
  if (!base) return "";
  const i = base.lastIndexOf("_");
  const id = i >= 0 ? base.slice(i + 1) : base;
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : "";
}

/** Read only the first line (pi session header) of a session file; returns null if unreadable/invalid. */
function readSessionHeader(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const line = buf.slice(0, n).toString("utf8").split(/\r?\n/, 1)[0];
    const header = JSON.parse(line);
    return header && typeof header === "object" ? header : null;
  } catch {
    return null;
  } finally {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/** P9 C: find a session file anywhere under the session root and read cwd from its header (for launching). */
function defaultSessionFindAnywhere(sessionId, platform = HOST_PLATFORM) {
  const file = findSessionFileAnywhere(sessionRootFromEnv(), sessionId, platform);
  if (!file) return null;
  const header = readSessionHeader(file);
  const cwd = header && header.cwd ? String(header.cwd) : "";
  if (!cwd) return null;
  return { id: String(sessionId), path: file, cwd, deleted: false };
}

/**
 * Containment check after realpath (P9 B path jail): target must be inside or equal to root.
 * Both inputs should come from fs.realpathSync.native; case sensitivity follows platform, accepting / on Windows.
 */
function insideDir(target, root, platform = HOST_PLATFORM) {
  const t = String(target || "");
  const r = String(root || "");
  if (!t || !r) return false;
  const trim = (p) => (platform === "win32" ? p.replace(/[\\/]+$/, "") : p.replace(/\/+$/, ""));
  const ci = caseInsensitivePaths(platform);
  const a = trim(ci ? t.toLowerCase() : t);
  const b = trim(ci ? r.toLowerCase() : r);
  if (!a || !b) return false;
  if (a === b) return true;
  const sep = platform === "win32" ? "\\" : "/";
  const alt = platform === "win32" ? "/" : null;
  return a.startsWith(b + sep) || (alt !== null && a.startsWith(b + alt));
}

/** Full path of the first executable `trash` on PATH (also checks trash.exe/cmd/bat on Windows); "" if missing. */
function findTrashCommand(platform = HOST_PLATFORM, environ = process.env) {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  const names = platform === "win32" ? ["trash.exe", "trash.cmd", "trash.bat", "trash"] : ["trash"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathApi(platform).join(dir, name);
      if (!fs.existsSync(candidate)) continue;
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        if (platform !== "win32") fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return "";
}

function hasTrashCommand(platform = HOST_PLATFORM, environ = process.env) {
  return findTrashCommand(platform, environ) !== "";
}

/**
 * Execute trash. npm's global trash on Windows is a trash.cmd batch shim that CreateProcess cannot spawn directly
 * (Node throws EINVAL), so run via cmd.exe and pass the target path through an env var to avoid % expansion.
 */
function runTrash(trash, target, platform, environ) {
  const args = target.startsWith("-") ? ["--", target] : [target];
  const options = { encoding: "utf8", timeout: 10000, env: environ, windowsHide: true };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(trash)) return spawnSync(trash, args, options);
  const env = { ...(environ || process.env), PI_REMOTE_TRASH_TARGET: target };
  const comspec = String((environ && environ.ComSpec) || process.env.ComSpec || "cmd.exe");
  const quote = (s) => '"' + String(s).replace(/"/g, '""') + '"';
  const line = quote(trash) + (target.startsWith("-") ? " --" : "") + ' "%PI_REMOTE_TRASH_TARGET%"';
  return spawnSync(comspec, ["/d", "/s", "/c", `"${line}"`], { ...options, env, windowsVerbatimArguments: true });
}

/**
 * Delete a session file the same way pi does (P9 B/C, mirrored in the extension):
 * prefer `trash` (handling leading `-` filenames), fall back to `unlink` if missing or failed.
 */
function deleteLikePi(file, platform = HOST_PLATFORM, environ = process.env) {
  const target = String(file || "");
  const trash = findTrashCommand(platform, environ);
  if (trash) {
    let r = null;
    try {
      r = runTrash(trash, target, platform, environ);
    } catch (e) {
      r = { error: e };
    }
    const ran = r && !r.error;
    if (ran && (r.status === 0 || !fs.existsSync(target))) return { ok: true, method: "trash" };
  }
  try {
    fs.unlinkSync(target);
    return { ok: true, method: "unlink" };
  } catch (e) {
    const code = e && e.code;
    return {
      ok: false,
      error: code === "EACCES" || code === "EPERM" ? "You don't have permission to delete this file" : "Delete failed: " + (e && e.message ? e.message : e),
    };
  }
}

/** session_archive payload carries only body summary: strip local paths and file metadata. */
function archiveBody(archive) {
  const session = { ...archive };
  delete session.path;
  delete session.modified;
  delete session.sizeBytes;
  delete session.createdAt;
  delete session.updatedAt;
  delete session.parentSession;
  return session;
}

/**
 * Crypto Phase 3: seal one text under the account content key (ACK).
 * The envelope payload is base64( nonce(12) || AES-256-GCM(ACK, utf8(text)) || tag(16) ),
 * the same ACK-level layout the web end opens (decryptCtText) and the
 * extension produces for firstMessage previews. The nonce is fresh random
 * per seal and never reused.
 */
function sealAckText(ack, text) {
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", ack, nonce);
  const ct = Buffer.concat([cipher.update(String(text), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString("base64");
}

/**
 * Crypto Phase 3: the on-the-wire form of a session_archive payload.
 * Without an ACK (legacy token device) this is exactly archiveBody(archive),
 * byte for byte. With an ACK the body travels as one whole sealed blob
 * (design 4.1: the archive body is content, relay only forwards/caches
 * ciphertext): a session-level { enc:1, ct } whose plaintext is the JSON of
 * { messages }, an empty messages array on the outside (consumers gate on
 * it before decrypting), the tier-b metadata (id/cwd/name/counts) left in
 * the clear, and firstMessage replaced by its own ACK envelope { enc:1, ct }.
 * The local archive object is never mutated -- attach's own window/status
 * surfaces keep working on the plaintext in memory.
 */
const ARCHIVE_WIRE_MAX_BYTES = 200 * 1024;

function archiveWireBody(archive, ack) {
  const body = archiveBody(archive);
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const baseOmitted = Number(body.omitted) || 0;
  const baseTruncated = body.truncated === true;
  const wireAt = (start) => {
    const kept = messages.slice(start);
    const next = {
      ...body,
      messages: kept,
      truncated: baseTruncated || start > 0,
      omitted: baseOmitted + start,
    };
    if (!ack) return next;
    const sealed = { ...next, messages: [], enc: 1, ct: sealAckText(ack, JSON.stringify({ messages: kept })) };
    if (typeof next.firstMessage === "string" && next.firstMessage) {
      sealed.firstMessage = { enc: 1, ct: sealAckText(ack, next.firstMessage) };
    }
    return sealed;
  };
  const bytesOf = (wire) => Buffer.byteLength(JSON.stringify(wire), "utf8");
  const full = wireAt(0);
  if (bytesOf(full) <= ARCHIVE_WIRE_MAX_BYTES) return full;
  // Dropping the oldest messages is monotonic: find the smallest drop that fits.
  let low = 1;
  let high = messages.length;
  let fit = null;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const candidate = wireAt(mid);
    if (bytesOf(candidate) <= ARCHIVE_WIRE_MAX_BYTES) {
      fit = candidate;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  return fit || wireAt(messages.length);
}

/**
 * Crypto Phase 3: the on-the-wire form of one session_manifest row.
 * Without an ACK this is exactly manifestRow(archive), byte for byte. With
 * an ACK the preview is a body slice (design 4.1), so it must not cross in
 * plaintext: it travels as an ACK-level envelope in firstMessageEnc -- the
 * same field and shape the extension's manifest rows use -- and the
 * plaintext firstMessage is nulled. The rest of the row is tier-b metadata
 * and stays in the clear.
 */
function manifestWireRow(archive, ack) {
  const row = manifestRow(archive);
  if (!ack) return row;
  if (typeof row.firstMessage === "string" && row.firstMessage) {
    row.firstMessageEnc = { enc: 1, ct: sealAckText(ack, row.firstMessage) };
    row.firstMessage = null;
  }
  return row;
}

/**
 * P1-4: Include unreadable session files in the scope:"device" full manifest so relay reconciliation
 * does not tombstone and delete a file that still exists on disk.
 * P9 R2 BUG-2: Emit only id / path / updatedAt (leave other fields undefined so relay preserves old metadata).
 * P9 R3 R3-1: Set updatedAt to the file's real mtime so the session doesn't jump to the top as "just now".
 */
function fallbackManifestRow(file, id, mtimeMs) {
  const row = {
    id: String(id),
    path: String(file || ""),
  };
  const updatedAt = Number(mtimeMs);
  if (Number.isFinite(updatedAt) && updatedAt > 0) row.updatedAt = updatedAt;
  return row;
}

/**
 * Launcher selection (PI_REMOTE_LAUNCHER / settings.json piRemote.launcher):
 * Defaults to `hidden` (headless `pi --mode rpc`, no visible terminal window) on Windows, macOS, and Linux.
 * Explicit opt-ins remain supported: `console` on Windows; `terminal` / `tmux` on macOS; `tmux` on Linux.
 * Unsupported or unknown values fall back to `hidden` with a warning.
 */
function resolveLauncher(value, platform = HOST_PLATFORM) {
  const want = String(value || "").trim().toLowerCase();
  if (!want || want === "hidden") return { launcher: "hidden", warning: "" };
  if (platform === "win32") {
    if (want === "console") return { launcher: "console", warning: "" };
    return { launcher: "hidden", warning: `PI_REMOTE_LAUNCHER=${want} is not supported on Windows; using hidden instead` };
  }
  if (want === "tmux") return { launcher: "tmux", warning: "" };
  if (want === "terminal" && platform === "darwin") return { launcher: "terminal", warning: "" };
  return { launcher: "hidden", warning: `PI_REMOTE_LAUNCHER=${want} is not supported on this platform; using hidden instead` };
}

/** POSIX single-quote escaping: 'a'\''b'. */
function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

/**
 * Display path: unescape `\$` left by outer shells/tmux formats for printing only.
 * P13 deploy low-3: keep raw values for execution, allowlists, and state files.
 */
function displayPathOf(p) {
  return String(p == null ? "" : p).replace(/\\\$/g, "$");
}

function tmuxSessionName(cwd, platform = HOST_PLATFORM) {
  const slug = (pathApi(platform).basename(String(cwd)) || "pi").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 32) || "pi";
  return `pi-${slug}-${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`;
}

/** B-4: the shape of a tmux session name tmuxSessionName produces (slug + base36 timestamp + 4 hex = a 12+ char tail). */
const LIVE_PI_NAME_RE = /^pi-[A-Za-z0-9_-]+-[0-9a-z]{12,}$/;

/** pi session id from a session file path ("<ts>_<id>.jsonl" or "<id>.jsonl"); "" when it does not parse. */
function sessionIdFromSessionPath(p) {
  const base = path.basename(String(p == null ? "" : p));
  if (!base.endsWith(".jsonl")) return "";
  const stem = base.slice(0, -".jsonl".length);
  const cut = stem.lastIndexOf("_");
  const id = cut >= 0 ? stem.slice(cut + 1) : stem;
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : "";
}

/**
 * B-4: parse `tmux list-panes -a -F "#{session_name}\t#{pane_current_path}\t#{pane_dead}\t#{pane_start_command}"`
 * into the live pi sessions an earlier attach window launched on this host.
 * Neither signal alone is trusted: the session name must have attach's own
 * shape AND the pane's start command must run start-pi (a foreign session
 * that merely looks similar is not adopted). Dead panes kept by
 * remain-on-exit are not live. A "--session <path>" argument (sessionId-form
 * launches) is recovered from the start command when present.
 */
function parseLivePiPanes(stdout) {
  const out = [];
  for (const line of String(stdout == null ? "" : stdout).split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 4) continue;
    const name = parts[0];
    const cwd = parts[1];
    const dead = parts[2];
    const startCommand = parts.slice(3).join("\t");
    if (dead !== "0") continue;
    if (!LIVE_PI_NAME_RE.test(name)) continue;
    if (!/start-pi\.(?:sh|cmd)\b/.test(startCommand)) continue;
    if (!cwd) continue;
    let sessionPath = "";
    // tmux shows pane_start_command with tokens quoted ("--session" "<path>"),
    // so the argument separator may sit between two quote characters, and the
    // path itself may contain spaces inside quotes.
    const m = startCommand.match(/--session"?[\s=]+(?:"((?:\\.|[^"\\])+)"|'([^']+)'|([^\s"']+))/);
    if (m) sessionPath = m[1] ? m[1].replace(/\\(["\\])/g, "$1") : m[2] || m[3] || "";
    out.push({ tmuxSession: name, cwd, sessionPath });
  }
  return out;
}

/** tmux treats trailing `;` as a command separator; escape it as `\;` to keep it literal. */
function tmuxArg(a) {
  const s = String(a);
  return s.endsWith(";") ? s.slice(0, -1) + "\\;" : s;
}

/** Returns null if tmux is missing. `remain-on-exit failed` exists from 3.2+; unrecognized versions assume modern. */
function probeTmux(spawnSyncImpl = spawnSync) {
  let r;
  try {
    r = spawnSyncImpl("tmux", ["-V"], { encoding: "utf8", timeout: 5000 });
  } catch {
    return null;
  }
  if (!r || r.error || r.status !== 0) return null;
  const version = String(r.stdout || "").trim();
  const m = /(\d+)\.(\d+)/.exec(version);
  return { version, keepFailed: !m || Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 2) };
}

function hiddenLogPath(sessionKey, home = os.homedir()) {
  const safe = String(sessionKey || "pi").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "pi";
  return path.join(home, ".pi", "remote-hidden", `${safe}.log`);
}

function buildSpawnSpec({ cwd, sessionPath, startPi, platform = HOST_PLATFORM, launcher, terminalApp, scriptDir, keepFailed = false, exitHome = "", exitFile = "", pidFile = "", logFile = "", hiddenRunner = "", childEnv = null }) {
  const piArgs = sessionPath ? ["--session", sessionPath] : [];
  // childEnv carries attach's resolved PI_REMOTE_* config into the pi process
  // (piChildEnv). Only well-formed keys with non-empty string values pass;
  // anything else is dropped instead of breaking the spawn.
  const envEntries =
    childEnv && typeof childEnv === "object"
      ? Object.entries(childEnv).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v !== "")
      : [];
  const mode = resolveLauncher(launcher, platform).launcher;
  if (mode === "hidden") {
    const id = `hidden-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
    const resolvedPidFile = pidFile || (exitHome ? pidFilePath(id, exitHome) : "");
    const resolvedExitFile = exitFile || (exitHome ? exitCodePath(id, exitHome) : "");
    const resolvedLogFile = logFile || (exitHome ? hiddenLogPath(id, exitHome) : "");
    const runner = hiddenRunner || path.resolve(__dirname, "..", "run-pi-hidden.cjs");
    const mergedEnv = { ...Object.fromEntries(envEntries), PI_REMOTE_HIDDEN_SESSION: "1" };
    if (resolvedPidFile) mergedEnv.PI_REMOTE_PID_FILE = resolvedPidFile;
    if (resolvedExitFile) mergedEnv.PI_REMOTE_EXIT_FILE = resolvedExitFile;
    if (resolvedLogFile) mergedEnv.PI_REMOTE_HIDDEN_LOG_FILE = resolvedLogFile;
    const args = [runner, "--cwd", cwd];
    if (sessionPath) args.push("--session", sessionPath);
    if (mergedEnv.PI_REMOTE_PI_ENV_FILE) args.push("--env-file", mergedEnv.PI_REMOTE_PI_ENV_FILE);
    if (resolvedLogFile) args.push("--log-file", resolvedLogFile);
    return {
      file: process.execPath,
      args,
      options: {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        cwd,
        env: { ...process.env, ...mergedEnv },
      },
      hidden: true,
      exitFile: resolvedExitFile,
      logFile: resolvedLogFile,
      ...(resolvedPidFile ? { pidFile: resolvedPidFile } : {}),
    };
  }
  if (platform === "win32") {
    const resolvedPidFile = pidFile || (exitHome ? pidFilePath(`win-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`, exitHome) : "");
    const options = {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      cwd,
    };
    // `start` opens the new console with the env cmd.exe was spawned with, so
    // the values must be merged into the spawn env itself.
    // Windows `start` runs .cmd files under `cmd.exe /K`, which leaves dead shell
    // windows behind after pi exits unless start-pi.cmd runs `exit` (no /b).
    const mergedEnv = { PI_REMOTE_CLOSE_ON_EXIT: "1", ...Object.fromEntries(envEntries) };
    if (resolvedPidFile) mergedEnv.PI_REMOTE_PID_FILE = resolvedPidFile;
    options.env = { ...process.env, ...mergedEnv };
    return {
      file: "cmd.exe",
      args: ["/c", "start", "", "/D", cwd, startPi, ...piArgs],
      options,
      ...(resolvedPidFile ? { pidFile: resolvedPidFile } : {}),
    };
  }
  if (mode === "tmux") {
    // Pass argv directly so tmux execs without `sh -c`; spaces, quotes, and `$` are not re-parsed (only trailing `;` needs escaping).
    const session = tmuxSessionName(cwd, platform);
    // tmux 3.4 drops #{pane_dead_status} ~40% of the time: pass PI_REMOTE_EXIT_FILE so readers can fall back to the file.
    // A tmux pane inherits the tmux server's env, not attach's: every
    // propagated value rides the /usr/bin/env wrapper, like the exit file.
    const codeFile = exitFile || (exitHome ? exitCodePath(session, exitHome) : "");
    const assignments = envEntries.map(([k, v]) => `${k}=${v}`);
    if (codeFile) assignments.push(`PI_REMOTE_EXIT_FILE=${codeFile}`);
    const command = assignments.length
      ? ["/usr/bin/env", ...assignments, "/bin/bash", startPi, ...piArgs]
      : ["/bin/bash", startPi, ...piArgs];
    const args = ["new-session", "-d", "-s", session, "-c", cwd, ...command].map(tmuxArg);
    // Set remain-on-exit in the same tmux command so even instant failures keep the pane for inspection.
    if (keepFailed) args.push(";", "set-option", "-w", "-t", `=${session}:`, "remain-on-exit", "failed");
    return {
      file: "tmux",
      args,
      options: { detached: true, stdio: "ignore", cwd },
      tmuxSession: session,
      exitFile: codeFile,
    };
  }
  // Terminal accepts script files only: one-shot .command that deletes itself on line 1; single-quote all paths.
  const resolvedPidFile = pidFile || (exitHome ? pidFilePath(`term-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`, exitHome) : "");
  const file = path.join(scriptDir || os.tmpdir(), `pi-remote-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}.command`);
  const lines = [
    "#!/bin/bash",
    'rm -f -- "$0"',
    `cd -- ${shellQuote(cwd)} || exit 1`,
  ];
  // A .command script runs under Terminal's env, not attach's: export the
  // propagated values explicitly before exec.
  for (const [k, v] of envEntries) lines.push(`export ${k}=${shellQuote(v)}`);
  if (exitFile) lines.push(`export PI_REMOTE_EXIT_FILE=${shellQuote(exitFile)}`);
  if (resolvedPidFile) lines.push(`export PI_REMOTE_PID_FILE=${shellQuote(resolvedPidFile)}`);
  if (!terminalApp || terminalApp === "Terminal") {
    // Run start-pi.sh without leaving an idle "[Process completed]" Terminal.app window
    // behind on clean exit (exit code 0, e.g. /exit or remote Pi restart). Non-zero exits
    // stay open so startup/crash errors remain visible.
    lines.push(
      `/bin/bash ${[startPi, ...piArgs].map(shellQuote).join(" ")}`,
      "_pi_rc=$?",
      'if [ "$_pi_rc" -eq 0 ] && [ "${TERM_PROGRAM:-}" = "Apple_Terminal" ]; then',
      '  _pi_tty=$(tty 2>/dev/null || true)',
      '  if [ -n "$_pi_tty" ]; then',
      '    (sleep 0.2; osascript -e \'on run argv\' -e \'set targetTty to item 1 of argv\' -e \'tell application "Terminal" to close (every window whose (count of tabs) is 1 and tty of first tab is targetTty) saving no\' -e \'end run\' "$_pi_tty" >/dev/null 2>&1) &',
      "  fi",
      "fi",
      "exit $_pi_rc",
      "",
    );
  } else {
    lines.push(`exec /bin/bash ${[startPi, ...piArgs].map(shellQuote).join(" ")}`, "");
  }
  return {
    file: "open",
    args: ["-a", terminalApp || "Terminal", file],
    options: { detached: true, stdio: "ignore", cwd },
    script: { path: file, text: lines.join("\n"), mode: 0o700 },
    exitFile: exitFile || "",
    ...(resolvedPidFile ? { pidFile: resolvedPidFile } : {}),
  };
}

/**
 * Device registration frame. P9 added trash / browse / features:
 *   trash    whether `trash` is available on PATH (drives delete confirmation wording in the UI)
 *   browse   { roots } allowed browse roots; empty array disables browsing
 *   features declared subset including session.files / fs.browse (relay also derives from auth caps)
 */
function deviceRegisterFrame({ accountId, deviceId, deviceName, projects, windowExpiresAt, platform = HOST_PLATFORM, trash = false, browse = null, features = null }) {
  const device = {
    id: deviceId,
    name: deviceName || defaultDeviceName(platform),
    platform: platformId(platform),
    projects: Array.isArray(projects) ? projects.slice() : [],
    trash: !!trash,
    windowExpiresAt,
  };
  if (browse && Array.isArray(browse.roots)) device.browse = { roots: browse.roots.slice() };
  if (Array.isArray(features)) device.features = features.slice();
  return {
    type: "device_register",
    accountId: accountId || "admin",
    device,
  };
}

function formatRemain(ms) {
  const safe = Math.max(0, Math.floor(Number(ms) || 0));
  const total = Math.floor(safe / 1000);
  const hh = Math.floor(total / 3600);
  const mm = Math.floor((total % 3600) / 60);
  const ss = total % 60;
  const p = (n) => String(n).padStart(2, "0");
  if (hh > 0) return `${p(hh)}:${p(mm)}`;
  return `${p(mm)}:${p(ss)}`;
}

function viewerUrlFromRelay(relay, viewerPort) {
  try {
    const u = new URL(relay);
    u.protocol = u.protocol === "wss:" || u.protocol === "https:" ? "https:" : "http:";
    // Configurable port (PI_REMOTE_VIEWER_PORT / --viewer-port); avoids hardcoding 7002.
    u.port = String(viewerPort || 7002);
    u.pathname = "/";
    u.search = "";
    u.hash = "";
    return u.toString();
  } catch {
    return "http://127.0.0.1:7002/";
  }
}

function statusText({ connected, reconnecting, expiresAt, now, activeCount, viewer, authMode, keepAwake }) {
  const remainPart = expiresAt != null && Number.isFinite(Number(expiresAt)) && Number(expiresAt) > 0
    ? ` · ${formatRemain(Number(expiresAt) - now)} remaining`
    : "";
  const head = connected
    ? `Device connected${remainPart} · ${activeCount} active session${activeCount === 1 ? "" : "s"}${authMode === "legacy" ? " · shared token (pairing recommended)" : ""}${keepAwake ? " · keep awake" : ""}`
    : reconnecting
      ? "Reconnecting..."
      : "Connecting...";
  return `${head}\nviewer URL ${viewer}`;
}

/** Open the local window page in the default system browser (non-fatal; caller prints URL as fallback). */
function openBrowserDefault(url, platform = HOST_PLATFORM, spawnImpl = spawn) {
  try {
    let file;
    let args;
    if (platform === "win32") {
      file = "cmd.exe";
      args = ["/c", "start", "", String(url)];
    } else if (platform === "darwin") {
      file = "open";
      args = [String(url)];
    } else {
      file = "xdg-open";
      args = [String(url)];
    }
    const child = spawnImpl(file, args, { detached: true, stdio: "ignore", windowsHide: true });
    if (child && typeof child.on === "function") child.on("error", () => {});
    if (child && typeof child.unref === "function") child.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  SPAWN_CLAIM_MS,
  SESSION_LOOKUP_TTL_MS,
  LIVE_PI_NAME_RE,
  sessionRootFromEnv,
  encodeCwdDir,
  parseHarnessArgs,
  loadSessionManager,
  listSessionsCached,
  defaultSessionLookup,
  findSessionFile,
  findSessionFileAnywhere,
  sessionIdFromFileName,
  readSessionHeader,
  defaultSessionFindAnywhere,
  insideDir,
  findTrashCommand,
  hasTrashCommand,
  runTrash,
  deleteLikePi,
  archiveBody,
  sealAckText,
  archiveWireBody,
  manifestWireRow,
  fallbackManifestRow,
  resolveLauncher,
  hiddenLogPath,
  shellQuote,
  displayPathOf,
  tmuxSessionName,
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
};
