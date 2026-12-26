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

const { manifestRow, sessionIdFromFileName } = require("../session-library.cjs");
const {
  agentDirectory,
  piDirectory,
  HOST_PLATFORM,
  unsafePath,
  platformId,
  defaultDeviceName,
  caseInsensitivePaths,
  pathApi,
  realDir,
  isDirSafe,
  parseEnv,
  exitCodeDir,
  exitCodePath,
  pidFilePath,
} = require("./attach-env.cjs");

function sessionRootFromEnv(environ = process.env) {
  const custom = environ.PI_CODING_AGENT_SESSION_DIR;
  if (custom && String(custom).trim()) return piDirectory(custom);
  return path.join(agentDirectory(environ), "sessions");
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
    const hit = names.find(name => name.endsWith(".jsonl") && sessionIdFromFileName(name) === id);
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
  let found = null;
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
      if (!name.endsWith(".jsonl") || sessionIdFromFileName(name) !== id) continue;
      const full = path.join(folder, name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isFile()) {
        if (found) return null;
        found = full;
      }
    }
  }
  return found;
}

/** Read only the first line (pi session header) of a session file; returns null if unreadable/invalid. */
function readSessionHeader(file) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1) return null;
    const maximum = Math.min(64 * 1024, info.size);
    let buf = Buffer.allocUnsafe(Math.min(512, maximum));
    let length = 0;
    while (length < maximum) {
      const read = fs.readSync(fd, buf, length, buf.length - length, length);
      if (!read) return null;
      const newline = buf.subarray(length, length + read).indexOf(10);
      length += newline >= 0 ? newline : read;
      if (newline >= 0) break;
      if (length === maximum && length < info.size) return null;
      if (length === buf.length && length < maximum) {
        const larger = Buffer.allocUnsafe(maximum);
        buf.copy(larger, 0, 0, length);
        buf = larger;
      }
    }
    const line = buf.subarray(0, length).toString("utf8");
    const header = JSON.parse(line.replace(/^\uFEFF/, ""));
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

/** Destructive lookups need a complete scan and a matching Pi header.
 * A partial scan is not proof that the original has disappeared. The hint
 * can rule out a deletion, but is never used as a deletion target. */
function locateForRemoval(root, id, hint, platform = HOST_PLATFORM, excluded) {
  const changed = { ok: false, code: "session_switched", error: "The selected session file has changed. Refresh the list and try again." };
  const outside = { ok: false, code: "bad_args", error: "Session path is out of bounds" };
  try {
    const realRoot = fs.realpathSync.native(root);
    let found;
    let possibleSuffix = false;
    for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
      if (excluded?.has(dir.name)) continue;
      if (!dir.isDirectory() && !dir.isSymbolicLink()) continue;
      const folder = path.join(root, dir.name);
      if (dir.isSymbolicLink()) {
        if (!insideDir(fs.realpathSync.native(folder), realRoot, platform)) return outside;
        if (!fs.statSync(folder).isDirectory()) continue;
      }
      for (const name of fs.readdirSync(folder)) {
        if (!name.endsWith(".jsonl")) continue;
        if (sessionIdFromFileName(name) !== id) {
          if (name.endsWith("_" + id + ".jsonl")) possibleSuffix = true;
          continue;
        }
        const candidate = path.join(folder, name);
        if (!fs.lstatSync(candidate).isFile()) return changed;
        const real = fs.realpathSync.native(candidate);
        if (!insideDir(real, realRoot, platform)) return outside;
        if (found && found !== real) return {
          ok: false, code: "bad_args", error: "More than one file has this session ID. Check the files on the device.",
        };
        found = real;
      }
    }
    if (hint && !unsafePath(hint, platform) && sessionIdFromFileName(hint) === id) {
      let realHint;
      try { realHint = fs.realpathSync.native(hint); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
      if (realHint && realHint !== found) return changed;
    }
    if (!found) return possibleSuffix ? changed : { ok: true, file: null };
    const header = readSessionHeader(found);
    if (!header || header.type !== "session" || header.id !== id) return changed;
    return { ok: true, file: found };
  } catch {
    return { ok: false, code: "internal", error: "Could not check the session directory. Check the drive and permissions, then try again." };
  }
}

/** P9 C: find a session file anywhere under the session root and read cwd from its header (for launching). */
function defaultSessionFindAnywhere(sessionId, platform = HOST_PLATFORM, root = sessionRootFromEnv()) {
  const file = findSessionFileAnywhere(root, sessionId, platform);
  if (!file) return null;
  const header = readSessionHeader(file);
  if (header?.type !== "session" || header.id !== String(sessionId)) return null;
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
 * Only use unlink when Trash was never promised and is unavailable.
 * A failed or ineffective Trash command must leave the file alone.
 */
function deleteLikePi(file, platform = HOST_PLATFORM, environ = process.env, requireTrash = false) {
  const target = String(file || "");
  const trash = findTrashCommand(platform, environ);
  if (trash) {
    let moved = false;
    try {
      const result = runTrash(trash, target, platform, environ);
      moved = result?.status === 0 && !result.error;
    } catch {}
    // Some command shims report success even when the move failed.
    // Only ENOENT confirms absence. A permission error does not.
    try { fs.lstatSync(target); }
    catch (error) {
      if (error.code === "ENOENT" && moved) return { ok: true, method: "trash" };
    }
  }
  if (trash || requireTrash) return {
    ok: false, error: "Could not confirm the move to Trash. Check the file on the device.",
  };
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

/** Copy only viewer-facing metadata and visible text. Raw Pi entries can
 * contain tool data, untrusted fields and local paths. */
function archiveBody(archive) {
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const model = archive.lastModel;
  const messages = [];
  for (const entry of archive.messages || []) {
    if (!entry || (entry.role !== "user" && entry.role !== "assistant") || typeof entry.text !== "string") continue;
    messages.push({
      id: typeof entry.id === "string" ? entry.id : String(messages.length),
      role: entry.role, text: entry.text,
      ...(count(entry.timestamp) && { timestamp: entry.timestamp }),
    });
  }
  return {
    id: archive.id,
    name: typeof archive.name === "string" ? archive.name : null,
    ...(typeof archive.cwd === "string" && { cwd: archive.cwd }),
    firstMessage: typeof archive.firstMessage === "string" && archive.firstMessage ? archive.firstMessage : null,
    ...(count(archive.messageCount) && { messageCount: archive.messageCount }),
    ...(typeof model?.modelId === "string" && model.modelId && { lastModel: {
      modelId: model.modelId,
      ...(typeof model.provider === "string" && { provider: model.provider }),
      ...(typeof model.name === "string" && { name: model.name }),
    } }),
    ...(typeof archive.lastThinkingLevel === "string" && { lastThinkingLevel: archive.lastThinkingLevel }),
    ...(typeof archive.truncated === "boolean" && { truncated: archive.truncated }),
    ...(count(archive.omitted) && { omitted: archive.omitted }),
    messages,
  };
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

// Only authenticated bytes can reach JSON parsing. Callers must still
// verify the expected operation, device, selection and request binding.
function openAckJson(ack, ct) {
  const bytes = Buffer.from(ct, "base64");
  if (bytes.length <= 28 || bytes.toString("base64") !== ct) throw new Error("Invalid sealed payload");
  const cipher = crypto.createDecipheriv("aes-256-gcm", ack, bytes.subarray(0, 12));
  cipher.setAuthTag(bytes.subarray(-16));
  const raw = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
}

/**
 * Crypto Phase 3: the on-the-wire form of a session_archive payload.
 * For a plaintext device this is exactly archiveBody(archive),
 * byte for byte. With an ACK the body travels as one whole sealed blob
 * (design 4.1: the archive body is content, relay only forwards/caches
 * ciphertext): a session-level { enc:1, ct } whose plaintext is the JSON of
 * { messages }, an empty messages array on the outside (consumers gate on
 * it before decrypting), the tier-b metadata (id/cwd/name/counts) left in
 * the clear, and firstMessage replaced by its own ACK envelope { enc:1, ct }.
 * The local archive object is never mutated -- attach's own window/status
 * surfaces keep working on the plaintext in memory.
 */
function archiveWireBody(archive, ack, maxBytes = 200 * 1024) {
  const body = archiveBody(archive);
  const messages = body.messages || [];
  const preview = { ...body, messages: [] };
  if (ack) {
    preview.enc = 1;
    preview.ct = "";
    if (typeof body.firstMessage === "string" && body.firstMessage) {
      preview.firstMessage = { enc: 1, ct: sealAckText(ack, body.firstMessage) };
    }
  }
  // Relay admission is based on serialized bytes, not JS character count.
  // Budget for JSON escapes, the existing envelope and base64 padding, plus
  // a little room for the final omitted count. Seal only once, after fitting.
  const available = Math.min(maxBytes, 200 * 1024) - Buffer.byteLength(JSON.stringify(preview)) - 64;
  const wrapper = Buffer.byteLength('{"messages":[]}') + 12 + 16;
  let used = 0, start = messages.length;
  while (start > 0) {
    const bytes = used + (used ? 1 : 0) + Buffer.byteLength(JSON.stringify(messages[start - 1]));
    if ((ack ? 4 * Math.ceil((bytes + wrapper) / 3) : bytes) > available) break;
    used = bytes;
    start--;
  }
  const kept = start ? messages.slice(start) : messages;
  if (start) {
    preview.truncated = true;
    preview.omitted = (body.omitted || 0) + start;
  }
  if (ack) preview.ct = sealAckText(ack, JSON.stringify({ messages: kept }));
  else preview.messages = kept;
  return preview;
}

/**
 * Crypto Phase 3: the on-the-wire form of one session_manifest row.
 * Without an ACK this is exactly manifestRow(archive), byte for byte. With
 * an ACK the preview is a body slice (design 4.1), so it must not cross in
 * plaintext: it travels as an ACK-level envelope in firstMessageEnc -- the
 * dedicated field that the relay stores for a sealed preview -- and the
 * plaintext firstMessage is nulled. The rest of the row is tier-b metadata
 * and stays in the clear.
 */
function manifestWireRow(archive, ack) {
  const row = manifestRow(archive);
  if (!ack) return row;
  if (typeof row.firstMessage === "string" && row.firstMessage) {
    row.firstMessageEnc = { enc: 1, ct: sealAckText(ack, row.firstMessage) };
  }
  row.firstMessage = null;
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
  return sessionIdFromFileName(base);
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
    out.push({ tmuxSession: name, cwd, sessionPath, ...(startCommand.includes("PI_REMOTE_PID_FILE=") ? { marked: true } : {}) });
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

function hiddenLogPath(sessionKey, home = os.homedir(), env = {}) {
  const safe = String(sessionKey || "pi").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "pi";
  const dir = env?.PI_CODING_AGENT_DIR ? agentDirectory(env, home) : path.join(home, ".pi");
  return path.join(dir, "remote-hidden", `${safe}.log`);
}

/** tmux retains the pane command and Terminal uses a temporary script.
 * File-based credentials stay in the selected .env. Environment-only
 * credentials use a private single-use file consumed by start-pi.sh. */
function shellLaunchEnv(entries, home, env) {
  const source = env?.PI_REMOTE_PI_ENV_FILE;
  let local = {};
  if (source) {
    try { local = parseEnv(fs.readFileSync(source, "utf8")); } catch {}
  }
  const privateEntries = [];
  const visible = [];
  // tmux preserves the complete pane command. A newly added environment
  // option must never become visible there by default.
  const publicKeys = new Set([
    "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR", "PI_REMOTE_RELAY", "PI_REMOTE_ACCOUNT",
    "PI_REMOTE_DEVICE_ID", "PI_REMOTE_DEVICE_NAME", "PI_REMOTE_LABEL", "PI_REMOTE_PROJECTS",
    "PI_REMOTE_SESSION_ACCESS", "PI_REMOTE_ATTACH_FILE", "PI_REMOTE_ALWAYS_ONLINE", "PI_REMOTE_LAUNCHER",
    "PI_REMOTE_PI_BIN", "PI_REMOTE_IDLE_TIMEOUT_MINUTES", "PI_REMOTE_PI_ENV_FILE", "PI_REMOTE_PROFILE_BOUND",
    "PI_REMOTE_DISABLE_SHELL", "PI_REMOTE_ALLOW_BASH", "PI_REMOTE_ALLOW_SHELL",
  ]);
  for (const [key, value] of entries) {
    if (value.includes("\0")) throw new Error("Invalid launcher setting");
    if (key === "PI_REMOTE_LAUNCH_ID" || key === "PI_REMOTE_DEVICE_KEY_FILE") {
      // These are selected by the current process, never inherited from
      // a previous tmux environment or reconstructed from a relative path.
      privateEntries.push(key + "\0" + value + "\0");
    } else if (key === "PI_REMOTE_TOKEN" || key === "PI_REMOTE_DEVICE_TOKEN" ||
        (key === "PI_REMOTE_RELAY" && /[?@#]/.test(value))) {
      if (local[key] !== value) privateEntries.push(key + "\0" + value + "\0");
    } else if (publicKeys.has(key)) {
      visible.push([key, value]);
    }
  }
  if (!privateEntries.length) return { visible };
  const name = "pi-remote-credentials-" + crypto.randomUUID() + ".tmp";
  const file = path.join(exitCodeDir(home || os.homedir(), env), name);
  visible.push(["PI_REMOTE_LAUNCH_VALUES", file]);
  return { visible, envFile: { path: file, text: privateEntries.join("") } };
}

const LAUNCH_FILE_AGE = 5 * 60_000;

// A launcher may have exited before the new shell read the private file.
// Clean only files with this naming scheme, never an arbitrary .env.
function cleanLaunchValues(dir, now = Date.now()) {
  let files;
  try { files = fs.readdirSync(dir); } catch { return; }
  for (const name of files) {
    if (!/^pi-remote-credentials-[a-f0-9-]{36}\.tmp$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && now - stat.mtimeMs >= LAUNCH_FILE_AGE &&
          (!process.getuid || stat.uid === process.getuid())) fs.unlinkSync(file);
    } catch {}
  }
}

/** tmux reuses the server's original environment. Pass the launching
 * shell's Pi overrides separately, even when that set is empty. The kit's
 * regular .env is still read on each supervised restart. */
function windowLaunchValues(context) {
  const records = [];
  const env = context.env;
  const allowed = [
    "RELAY", "TOKEN", "DEVICE_TOKEN", "DEVICE_ID", "DEVICE_NAME", "ACCOUNT",
    "PROJECTS", "SESSION_ACCESS", "BROWSE_ROOTS", "LABEL", "ALWAYS_ONLINE", "KEEP_AWAKE",
    "LAUNCHER", "TERMINAL_APP", "IDLE_TIMEOUT_MINUTES", "LAUNCH_WAIT_MS",
    "LIBRARY_RESCAN_MS", "VIEWER_PORT", "PI_BIN", "DEVICE_KEY_FILE", "ATTACH_FILE",
    "NPM_REGISTRY", "RELEASE_API", "ALLOW_BASH", "DISABLE_SHELL",
  ];
  for (const suffix of allowed) {
    const key = "PI_REMOTE_" + suffix;
    let value = String(env[key] || "").trim();
    if (!value) continue;
    if (["ATTACH_FILE", "DEVICE_KEY_FILE", "PI_BIN"].includes(suffix) && value !== "pi") {
      value = path.resolve(context.cwd, value);
    }
    if (["PROJECTS", "BROWSE_ROOTS"].includes(suffix) && !/^(off|false|0)$/i.test(value)) {
      value = require("./config-io.cjs").profileDirectories(value, context.platform, context.home, context.cwd).join(";");
      if (!value) throw new Error("No valid folders in " + key);
    }
    records.push(key + "\0" + value + "\0");
  }
  for (const key of ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"]) {
    if (env[key]) records.push(key + "\0" + piDirectory(env[key], context.home) + "\0");
  }
  if (!records.length) return {};
  const file = path.join(exitCodeDir(context.home, env), "pi-remote-credentials-" + crypto.randomUUID() + ".tmp");
  return { envFile: { path: file, text: records.join("") } };
}

function stageLaunchValues(spec) {
  if (!spec.envFile) return;
  const { path: file, text } = spec.envFile;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  cleanLaunchValues(path.dirname(file));
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
    if (fs.fstatSync(fd).size !== Buffer.byteLength(text)) throw new Error("Incomplete launcher configuration.");
  } catch (error) {
    try { fs.unlinkSync(file); } catch {}
    throw error;
  } finally { fs.closeSync(fd); }
  spec.envFile.text = "";
  const expire = setTimeout(() => { try { fs.unlinkSync(file); } catch {} }, LAUNCH_FILE_AGE);
  expire.unref();
}

function buildSpawnSpec({ cwd, sessionPath, emptySessionId, startPi, platform = HOST_PLATFORM, launcher, terminalApp, scriptDir, keepFailed = false, exitHome = "", exitFile = "", pidFile = "", logFile = "", hiddenRunner = "", childEnv = null }) {
  if (emptySessionId && (sessionPath || !/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,198}[A-Za-z0-9])?$/.test(emptySessionId))) {
    throw new Error("Invalid session ID");
  }
  const piArgs = sessionPath ? ["--session", sessionPath] : emptySessionId ? ["--session-id", emptySessionId] : [];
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
    const resolvedPidFile = pidFile || (exitHome ? pidFilePath(id, exitHome, childEnv) : "");
    const resolvedExitFile = exitFile || (exitHome ? exitCodePath(id, exitHome, childEnv) : "");
    const resolvedLogFile = logFile || (exitHome ? hiddenLogPath(id, exitHome, childEnv) : "");
    const runner = hiddenRunner || path.resolve(__dirname, "..", "run-pi-hidden.cjs");
    const mergedEnv = { ...Object.fromEntries(envEntries), PI_REMOTE_HIDDEN_SESSION: "1" };
    if (resolvedPidFile) mergedEnv.PI_REMOTE_PID_FILE = resolvedPidFile;
    if (resolvedExitFile) mergedEnv.PI_REMOTE_EXIT_FILE = resolvedExitFile;
    if (resolvedLogFile) mergedEnv.PI_REMOTE_HIDDEN_LOG_FILE = resolvedLogFile;
    const args = [runner, "--cwd", cwd, ...piArgs];
    // PI_REMOTE_PI_ENV_FILE is already in mergedEnv. A second --env-file
    // argument would also be parsed by Node before the runner starts.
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
    const resolvedPidFile = pidFile || (exitHome ? pidFilePath(`win-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`, exitHome, childEnv) : "");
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
  const { visible, envFile } = shellLaunchEnv(envEntries, exitHome, childEnv);
  if (mode === "tmux") {
    // Pass argv directly so tmux execs without `sh -c`; spaces, quotes, and `$` are not re-parsed (only trailing `;` needs escaping).
    const session = tmuxSessionName(cwd, platform);
    // tmux 3.4 drops #{pane_dead_status} ~40% of the time: pass PI_REMOTE_EXIT_FILE so readers can fall back to the file.
    // A tmux pane inherits the tmux server's env, not attach's: every
    // propagated value rides the /usr/bin/env wrapper, like the exit file.
    const codeFile = exitFile || (exitHome ? exitCodePath(session, exitHome, childEnv) : "");
    const workerFile = pidFile || (exitHome && childEnv?.PI_REMOTE_DEVICE_ID ? pidFilePath(session, exitHome, childEnv) : "");
    const assignments = visible.map(([k, v]) => `${k}=${v}`);
    if (codeFile) assignments.push(`PI_REMOTE_EXIT_FILE=${codeFile}`);
    if (workerFile) assignments.push("PI_REMOTE_PID_FILE=" + workerFile);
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
      ...(envFile ? { envFile } : {}),
      ...(workerFile ? { pidFile: workerFile } : {}),
      tmuxSession: session,
      exitFile: codeFile,
    };
  }
  // Terminal accepts script files only: one-shot .command that deletes itself on line 1; single-quote all paths.
  const resolvedPidFile = pidFile || (exitHome ? pidFilePath(`term-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`, exitHome, childEnv) : "");
  const file = path.join(scriptDir || os.tmpdir(), `pi-remote-${Date.now().toString(36)}-${crypto.randomBytes(4).toString("hex")}.command`);
  const lines = [
    "#!/bin/bash",
    'rm -f -- "$0"',
    `cd -- ${shellQuote(cwd)} || exit 1`,
  ];
  // A .command script runs under Terminal's env, not attach's: export the
  // propagated values explicitly before exec.
  for (const [k, v] of visible) lines.push(`export ${k}=${shellQuote(v)}`);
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
    ...(envFile ? { envFile } : {}),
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
function deviceRegisterFrame({ accountId, deviceId, deviceName, projects, sessionAccess = "all", windowExpiresAt, platform = HOST_PLATFORM, trash = false, browse = null, features = null, requiresSealedContent = false }) {
  const device = {
    id: deviceId,
    name: deviceName || defaultDeviceName(platform),
    platform: platformId(platform),
    projects: Array.isArray(projects) ? projects.slice() : [],
    sessionAccess,
    trash: !!trash,
    requiresSealedContent: !!requiresSealedContent,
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

function statusText({ connected, reconnecting, activeCount, viewer, authMode, keepAwake }) {
  const head = connected
    ? `Device connected · ${activeCount} active session${activeCount === 1 ? "" : "s"}${authMode === "shared" ? " · shared token (pairing recommended)" : ""}${keepAwake ? " · keep awake" : ""}`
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
  locateForRemoval,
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
  openAckJson,
  archiveWireBody,
  manifestWireRow,
  resolveLauncher,
  hiddenLogPath,
  shellQuote,
  displayPathOf,
  tmuxSessionName,
  sessionIdFromSessionPath,
  parseLivePiPanes,
  tmuxArg,
  probeTmux,
  windowLaunchValues,
  cleanLaunchValues,
  stageLaunchValues,
  buildSpawnSpec,
  deviceRegisterFrame,
  formatRemain,
  viewerUrlFromRelay,
  statusText,
  openBrowserDefault,
};
