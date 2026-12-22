import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { LOCAL_LOG_FLAGS, appendPrivateLog, regularPrivateLog } from "./diagnostic-log";
import { redactDiagnosticText } from "./diagnostic-text";
import { settingsAgentDir } from "./config-bridge";
import { FIRST_MESSAGE_MAX, PROTOCOL, RemoteError, platformId } from "./constants";

/** Write logs to a file instead of stdout: console.log corrupts the TUI, and stdout is the protocol channel in rpc/json mode
 *  where a stray log line breaks client parsing. Also mirrors to stderr when PI_REMOTE_DEBUG=1. */
export const LOG_FILE = process.env.PI_REMOTE_LOG || path.join(settingsAgentDir(), "pi-remote-sync.log");

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export const LOG_CHECK_EVERY = 200;

const LOG_TAIL_JSON_BYTES = 48 * 1024;
const LOG_LINE_BYTES = 8 * 1024;

/* ---------------- Diagnostics (get_host_diag): recent error ring + redacted log tail ---------------- */
/** Maximum recent errors returned by get_host_diag; kept in memory only, never written to disk. */
export const DIAG_ERROR_MAX = 20;

/** Maximum lines returned by get_host_diag.logTail; reads only this extension's log (including rotated .old). */
export const LOG_TAIL_LINES = 100;

/** Read at most this many bytes from the end of the log before splitting lines, avoiding loading large logs into memory. */
const LOG_TAIL_MAX_BYTES = 256 * 1024;

/** In-process ring buffer of recent errors, fed by error log entries and failed command results. */
export const diagRecentErrors: Array<{ at: number; message: string; code?: string }> = [];

/**
 * Redact log text for get_host_diag. Never expose relay/device/admin tokens to the web UI;
 * also masks key=value pairs and Bearer/JWT/sk- patterns. Prefer over-redacting over leaking secrets.
 */
export function redactDiagText(input: any): string {
  const values = [
    process.env.PI_REMOTE_TOKEN, process.env.PI_REMOTE_DEVICE_TOKEN, process.env.PI_REMOTE_ADMIN_TOKEN,
    process.env.PI_REMOTE_VIEWER_TOKEN, process.env.PI_REMOTE_LOCAL_TOKEN,
  ].map(v => String(v || "")).filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
  return redactDiagnosticText(String(input ?? ""), "***", values);
}

/** Record a diagnostic error (redacted, then truncated); code is optional (protocol code for command failures). */
export function recordDiagError(message: any, code?: string): void {
  try {
    const text = redactDiagText(message).slice(0, 500);
    if (!text) return;
    const entry: { at: number; message: string; code?: string } = { at: Date.now(), message: text };
    if (code && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, code)) entry.code = String(code);
    diagRecentErrors.push(entry);
    if (diagRecentErrors.length > DIAG_ERROR_MAX) diagRecentErrors.splice(0, diagRecentErrors.length - DIAG_ERROR_MAX);
  } catch {}
}

/** Automatically capture logs indicating failures/errors/timeouts into the recent error ring.
 *  Classification only; command failures record their protocol code via sendResult separately. */
const DIAG_ERROR_RE = /(?:error|fail(?:ed|ure)?|exception|timeout|timed?\s*out|denied|refused|forbidden|unauthorized|out\s+of\s+bounds|crash(?:ed)?|unavailable)/i;

export function log(...args: any[]) {
  try {
    const raw = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" ");
    const safe = redactDiagText(raw);
    const text = Buffer.byteLength(safe) > LOG_LINE_BYTES ? "[oversized diagnostic entry omitted]" : safe;
    // Record into the diagnostic ring before appending so disk/permission write errors are still observable.
    if (DIAG_ERROR_RE.test(text)) {
      let code: string | undefined;
      for (const a of args) {
        if (a && typeof a === "object" && typeof (a as any).code === "string" && Object.prototype.hasOwnProperty.call(PROTOCOL.errors, (a as any).code)) {
          code = (a as any).code;
          break;
        }
      }
      recordDiagError(text, code);
    }
    const line = `${new Date().toISOString()} [pi-remote] ${text}\n`;
    if (process.env.PI_REMOTE_DEBUG === "1") process.stderr.write(line);
    appendPrivateLog(LOG_FILE, line, LOG_ROTATE_BYTES);
  } catch {}
}

/** Read only this extension's own log (defaults to LOG_FILE; callers may pass .old). Returns [] on any error. */
function tailLogFile(file: string, limit: number): string[] {
  try {
    if (!regularPrivateLog(file)) return [];
    const fd = fs.openSync(file, fs.constants.O_RDONLY | LOCAL_LOG_FLAGS);
    let buf: Buffer;
    let start = 0;
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size <= 0) return [];
      const len = Math.min(st.size, LOG_TAIL_MAX_BYTES);
      start = st.size - len;
      let off = 0;
      const raw = Buffer.alloc(len);
      while (off < len) {
        const n = fs.readSync(fd, raw, off, len - off, start + off);
        if (!n) break;
        off += n;
      }
      buf = off === len ? raw : raw.subarray(0, off);
    } finally {
      try { fs.closeSync(fd); } catch {}
    }
    let text = buf.toString("utf8");
    // When reading from mid-file, drop the potentially truncated first partial line.
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-Math.max(0, limit)).map((line) => redactDiagText(line).slice(0, 2000));
  } catch {
    return [];
  }
}

/** Log tail: fills remaining lines from .old if the current log has fewer than limit lines. */
export function readLogTail(file: string = LOG_FILE, limit: number = LOG_TAIL_LINES): string[] {
  const cap = Math.max(0, Math.min(1000, Number(limit) || 0));
  if (!cap) return [];
  const current = tailLogFile(file, cap);
  const lines = current.length >= cap ? current : tailLogFile(file + ".old", cap - current.length).concat(current);
  // Budget serialized bytes, including escapes and multibyte characters.
  let used = 2;
  let index = lines.length;
  while (index > 0) {
    const bytes = Buffer.byteLength(JSON.stringify(lines[index - 1])) + 1;
    if (used + bytes > LOG_TAIL_JSON_BYTES) break;
    used += bytes;
    index--;
  }
  return lines.slice(index);
}

/** Windows and macOS (default APFS) paths are case-insensitive; Linux is case-sensitive. */
export function caseInsensitivePaths(platform: string = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

export function defaultDeviceName(platform: string = process.platform): string {
  if (platform === "win32") return "Windows";
  if (platform === "darwin") return "Mac";
  if (platform === "linux") return "Linux";
  return platformId(platform);
}

function pathApiFor(platform: string = process.platform): any {
  return platform === "win32" ? path.win32 : path.posix;
}

/** Resolve absolute path; on local POSIX also resolve symlinks (pi gets cwd from getcwd(), and /tmp on macOS is /private/tmp). */
export function realDir(p: any, platform: string = process.platform): string {
  let resolved = pathApiFor(platform).resolve(String(p));
  if (platform === process.platform) {
    try { resolved = fs.realpathSync.native(resolved); } catch {}
  }
  return resolved;
}

export function samePath(a: any, b: any, platform: string = process.platform): boolean {
  const x = String(a == null ? "" : a).replace(/\\/g, "/");
  const y = String(b == null ? "" : b).replace(/\\/g, "/");
  if (!x || !y) return false;
  return caseInsensitivePaths(platform) ? x.toLowerCase() === y.toLowerCase() : x === y;
}

/**
 * Canonical cwd format reported to the relay (room registration and manifest rows; matches relay/devices.js canonicalCwd):
 * Windows drive/UNC paths use backslashes, uppercase drive letters, and no trailing separators (drive root keeps "D:\");
 * macOS/Linux only trim trailing "/". Formatting only, no filesystem resolution.
 */
export function canonicalCwd(p: any, platform: string = process.platform): string {
  const text = p == null ? "" : String(p);
  if (!text) return "";
  if (platform === "win32" && /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(text)) {
    const windows = text.replace(/\//g, "\\").replace(/^[a-z]:/, (drive) => drive.toUpperCase()).replace(/\\+$/, "");
    return /^[A-Z]:$/.test(windows) ? windows + "\\" : windows;
  }
  return text.replace(/\/+$/, "") || "/";
}

/** Full path to the first executable `trash` in PATH (also checks trash.exe / trash.cmd / trash.bat on Windows); returns "" if missing. */
function findTrashCommand(platform: string = process.platform, environ: any = process.env): string {
  const raw = String((environ && (environ.PATH || environ.Path || environ.path)) || "");
  if (!raw) return "";
  const dirs = raw.split(platform === "win32" ? ";" : path.delimiter);
  const names = platform === "win32" ? ["trash.exe", "trash.cmd", "trash.bat", "trash"] : ["trash"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = pathApiFor(platform).join(dir, name);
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

/** Same logic as deploy/attach.cjs: Windows trash.cmd shims must run through cmd.exe with the target in an env var to avoid % expansion. */
export function hasTrashCommand(platform: string = process.platform, environ: any = process.env): boolean {
  return findTrashCommand(platform, environ) !== "";
}

function runTrash(trash: string, target: string, platform: string, environ: any): any {
  const args = target.startsWith("-") ? ["--", target] : [target];
  const opts: any = { encoding: "utf8", timeout: 10000, env: environ, windowsHide: true };
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(trash)) return spawnSync(trash, args, opts);
  const env = { ...(environ || process.env), PI_REMOTE_TRASH_TARGET: target };
  const comspec = String((environ && environ.ComSpec) || process.env.ComSpec || "cmd.exe");
  const quote = (s: any) => '"' + String(s).replace(/"/g, '""') + '"';
  const line = quote(trash) + (target.startsWith("-") ? " --" : "") + ' "%PI_REMOTE_TRASH_TARGET%"';
  return spawnSync(comspec, ["/d", "/s", "/c", `"${line}"`], { ...opts, env, windowsVerbatimArguments: true });
}

/**
 * Delete a session file the same way pi does (P9 §4.2; mirrored in deploy/attach.cjs):
 * Do not fall back to a permanent deletion after a failed Trash move.
 */
export function deleteLikePi(
  file: string,
  platform: string = process.platform,
  environ: any = process.env,
  requireTrash = false,
): { ok: boolean; method?: "trash" | "unlink"; error?: string } {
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
    catch (error: any) {
      if (error.code === "ENOENT" && moved) return { ok: true, method: "trash" };
    }
  }
  if (trash || requireTrash) return {
    ok: false, error: "Could not confirm the move to Trash. Check the file on the device.",
  };
  try {
    fs.unlinkSync(target);
    return { ok: true, method: "unlink" };
  } catch (e: any) {
    const code = e && e.code;
    return {
      ok: false,
      error: code === "EACCES" || code === "EPERM" ? "You don't have permission to delete this file" : "Delete failed: " + (e && e.message ? e.message : e),
    };
  }
}

/** Device identity. account defaults to "admin"; when deviceId is empty, room_register omits it (server treats as unregistered). */
export function deviceIdentity(env: any = process.env, platform: string = process.platform) {
  const accountId = String((env && env.PI_REMOTE_ACCOUNT) || "admin").trim() || "admin";
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  const fallbackName = defaultDeviceName(platform);
  const deviceName = String((env && env.PI_REMOTE_DEVICE_NAME) || fallbackName).trim() || fallbackName;
  return { accountId, deviceId, deviceName, platform: platformId(platform) };
}

export function attachStatePath(env: any = process.env) {
  const override = env && env.PI_REMOTE_ATTACH_FILE;
  if (override && String(override).trim()) return path.resolve(String(override).trim());
  return path.join(settingsAgentDir(env), "remote-attach.json");
}

/**
 * Whether the attach window allows connecting. raw is the state file contents; null/empty means missing.
 * Always allowed when PI_REMOTE_ALWAYS_ONLINE=1. Valid indefinitely if expiresAt is absent;
 * denied if expiresAt is expired, JSON is invalid, or deviceId does not match .env.
 */
/** Linux process start ticks distinguish a reused PID and a zombie. */
export function piProcessIdentity(pid: number) {
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 1).trim().split(/\s+/);
    return { stopped: /^[ZX]$/.test(fields[0]), birth: /^\d+$/.test(fields[19]) ? fields[19] : "" };
  } catch { return null; }
}

export function pidAlive(pid: number, birth?: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false;
  try { process.kill(pid, 0); }
  catch (e: any) { if (e?.code !== "EPERM") return false; }
  const info = piProcessIdentity(pid);
  return !info?.stopped && !(birth && info?.birth && info.birth !== birth);
}

export function evaluateAttachWindow(raw: any, env: any, now: number, alive: (pid: number, birth?: string) => boolean = pidAlive) {
  const environ = env || process.env;
  if (String(environ.PI_REMOTE_ALWAYS_ONLINE || "") === "1") return { ok: true, reason: "always" };
  if (raw == null || raw === "") return { ok: false, reason: "missing" };
  let state: any;
  try {
    state = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch {
    return { ok: false, reason: "parse" };
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) return { ok: false, reason: "parse" };
  const hasExp = state.expiresAt != null && state.expiresAt !== "";
  if (hasExp) {
    const exp = Number(state.expiresAt);
    if (!Number.isFinite(exp) || exp < now) return { ok: false, reason: "expired" };
  }
  const want = String(environ.PI_REMOTE_DEVICE_ID || "").trim();
  const got = String(state.deviceId || "").trim();
  if (!want || got !== want) return { ok: false, reason: "device" };
  if (state.windowId && (environ.PI_REMOTE_RELAY && environ.PI_REMOTE_RELAY !== state.relay ||
      environ.PI_REMOTE_ACCOUNT && environ.PI_REMOTE_ACCOUNT !== state.accountId)) return { ok: false, reason: "profile" };
  // If the attach window process was force-killed (Task Manager / power loss) without deleting the state file,
  // treat the window as closed once pid is gone instead of staying open until expiresAt. Legacy files without pid keep old behavior.
  if (state.pid != null && state.pid !== "" && !alive(Number(state.pid), state.birth)) return { ok: false, reason: "dead" };
  return { ok: true, reason: "open", state };
}

export function clipFirstMessage(value: any) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!text) return null;
  if (text.length <= FIRST_MESSAGE_MAX) return text;
  // A substring can retain the original prompt in the local index for
  // the lifetime of the Pi process. Copy only a complete Unicode prefix.
  let end = FIRST_MESSAGE_MAX;
  if (/[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end])) end--;
  return Buffer.from(text.slice(0, end), "utf8").toString("utf8");
}

// Same record as deploy/lib/window-control.cjs, available in the standalone
// extension without importing code from a user-configured checkout.
export function readWindowControl(file: string, env: any, fsImpl: any = fs) {
  try {
    const record = JSON.parse(fsImpl.readFileSync(file + ".control.json", "utf8"));
    if (record?.v !== 1 || !["closed", "paused", "open"].includes(record.mode) || !Number.isSafeInteger(record.at)) {
      return { mode: "invalid" };
    }
    if (record.deviceId && record.deviceId !== env.PI_REMOTE_DEVICE_ID) return null;
    return record;
  } catch (error: any) {
    return error?.code === "ENOENT" ? null : { mode: "invalid" };
  }
}

export function readAttachWindow(file: string, env: any, now: number) {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    raw = null;
  }
  const verdict = evaluateAttachWindow(raw, env, now);
  if (!verdict.ok || !verdict.state?.windowId) return verdict;
  const intent = readWindowControl(file, env || process.env);
  if (intent && intent.mode !== "open") {
    return { ok: false, reason: "paused", state: verdict.state };
  }
  return verdict;
}

export function attachWindowOpen(file: string, env: any, now: number) {
  return readAttachWindow(file, env, now).ok;
}

/**
 * attach section for get_host_diag: uses the same evaluateAttachWindow logic,
 * but includes readable expiresAt / deviceId even when expired or mismatched to aid diagnostics.
 * Reads only the attach state file itself.
 */
export function attachDiagState(env: any = process.env, now: number = Date.now()) {
  const file = attachStatePath(env);
  let state: any = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) state = parsed;
  } catch {}
  let active = false;
  try { active = readAttachWindow(file, env, now).ok; } catch {}
  const out: any = { active };
  if (state) {
    const hasExp = state.expiresAt != null && state.expiresAt !== "";
    const exp = hasExp ? Number(state.expiresAt) : NaN;
    if (Number.isFinite(exp) && exp > 0) out.expiresAt = exp;
    const deviceId = String(state.deviceId || "").trim();
    if (deviceId) out.deviceId = deviceId;
  }
  return out;
}

/* ---------------- get_file: read-only files inside the current session cwd ---------------- */
/** Per-file cap 5 MB: text may be truncated, images are not (truncated base64 is invalid). */
export const FILE_MAX_BYTES = 5 * 1024 * 1024;

const FILE_IMAGE_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};

const FILE_TEXT_MIME: Record<string, string> = {
  txt: "text/plain", text: "text/plain", log: "text/plain", ini: "text/plain", conf: "text/plain", cfg: "text/plain", toml: "text/plain",
  md: "text/markdown", markdown: "text/markdown", mdx: "text/markdown",
  json: "application/json", jsonc: "application/json", json5: "application/json", jsonl: "application/x-ndjson", ndjson: "application/x-ndjson",
  js: "text/javascript", mjs: "text/javascript", cjs: "text/javascript", jsx: "text/plain",
  ts: "text/plain", tsx: "text/plain", mts: "text/plain", cts: "text/plain",
  css: "text/css", scss: "text/plain", less: "text/plain", html: "text/html", htm: "text/html",
  vue: "text/plain", svelte: "text/plain", xml: "application/xml", svg: "image/svg+xml",
  yml: "application/yaml", yaml: "application/yaml", csv: "text/csv", tsv: "text/tab-separated-values",
  sh: "text/x-shellscript", bash: "text/x-shellscript", zsh: "text/x-shellscript", ps1: "text/plain", bat: "text/plain", cmd: "text/plain",
  py: "text/x-python", rb: "text/plain", php: "text/plain", go: "text/plain", rs: "text/plain",
  java: "text/plain", kt: "text/plain", swift: "text/plain", dart: "text/plain", lua: "text/plain",
  c: "text/plain", h: "text/plain", cpp: "text/plain", hpp: "text/plain", cs: "text/plain",
  sql: "text/plain", env: "text/plain", diff: "text/x-diff", patch: "text/x-diff",
};

const FILE_SUFFIX_SKIP_DIRS = new Set([
  "node_modules", ".git", ".hg", ".svn", "dist", "build", "out", "target",
  "vendor", "__pycache__", ".next", ".nuxt", ".venv", "venv", ".cache",
  ".turbo", ".gradle", ".idea", "Pods",
]);
const FILE_SUFFIX_MAX_DEPTH = 6;
const FILE_SUFFIX_MAX_ENTRIES = 2500;
const FILE_SUFFIX_MAX_MS = 60;

/** Classify by extension: png/jpeg/gif/webp as base64, others as UTF-8 text (unknown extensions are sniffed for binary). */
export function mimeForFile(name: any): { kind: "image" | "text"; mimeType: string } {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

/** Whether target is within root (including root itself); path.relative handles both `..` and absolute path escapes. */
function cleanWinPath(value: string, platform: string): string {
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root: string, target: string, platform: string = process.platform): boolean {
  const pa = pathApiFor(platform);
  // Windows long-path realpath may include a \\?\ prefix; strip on both sides so identical directories match.
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

/**
 * When a direct relative path lookup returns ENOENT, run a bounded BFS suffix search inside rootReal
 * (so short names like `bridge.ts` or `src/bridge.ts` resolve). Rejects `..` and symlinks escaping rootReal;
 * skips heavy directories like node_modules/.git and enforces depth/entry/time caps.
 */
function findFileBySuffixInRoot(rootReal: string, requested: string, platform: string): string | null {
  const norm = String(requested || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (!norm || norm.startsWith("/")) return null;
  const parts = norm.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "..")) return null;
  const needle = parts.join("/");
  const needleLower = needle.toLowerCase();
  const pa = pathApiFor(platform);
  const deadline = Date.now() + FILE_SUFFIX_MAX_MS;
  let visited = 0;
  let ciHit: string | null = null;
  const queue: Array<{ dir: string; relPrefix: string; depth: number }> = [{ dir: rootReal, relPrefix: "", depth: 0 }];

  const verifyFile = (full: string): string | null => {
    try {
      const real = fs.realpathSync(full);
      if (!pathWithin(rootReal, real, platform)) return null;
      if (!fs.statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  };

  while (queue.length > 0 && visited < FILE_SUFFIX_MAX_ENTRIES && Date.now() <= deadline) {
    const cur = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (visited > FILE_SUFFIX_MAX_ENTRIES || Date.now() > deadline) break;
      const name = String(entry.name || "");
      if (!name) continue;
      const rel = cur.relPrefix ? `${cur.relPrefix}/${name}` : name;
      const full = pa.join(cur.dir, name);
      if (entry.isFile() || entry.isSymbolicLink()) {
        if (rel === needle || rel.endsWith("/" + needle)) {
          const verified = verifyFile(full);
          if (verified) return verified;
        } else if (!ciHit) {
          const relLower = rel.toLowerCase();
          if (relLower === needleLower || relLower.endsWith("/" + needleLower)) {
            const verified = verifyFile(full);
            if (verified) ciHit = verified;
          }
        }
      }
      if (entry.isDirectory() && cur.depth < FILE_SUFFIX_MAX_DEPTH && !FILE_SUFFIX_SKIP_DIRS.has(name)) {
        queue.push({ dir: full, relPrefix: rel, depth: cur.depth + 1 });
      }
    }
  }
  return ciHit;
}

function fileAccessError(e: any): RemoteError {
  const c = e && e.code;
  if (c === "ENOENT" || c === "ENOTDIR") return new RemoteError("not_found", "File not found");
  if (c === "EACCES" || c === "EPERM") return new RemoteError("unsupported", "Permission denied when reading this file");
  if (c === "ELOOP") return new RemoteError("unsupported", "Symlink loop; unable to read this file");
  return new RemoteError("internal", "Failed to read file: " + String((e && e.message) || e));
}

/**
 * Path jail: relative paths resolve against root (current session cwd), and absolute paths must also stay within root.
 * Checks lexical containment first on failure, then realpath to block symlink escapes; falls back to bounded suffix lookup on ENOENT.
 */
export function resolveFileInRoot(root: any, requested: any, platform: string = process.platform): string {
  if (typeof requested !== "string" || !requested.trim()) throw new RemoteError("bad_args", "get_file requires path");
  if (requested.indexOf("\0") >= 0) throw new RemoteError("bad_args", "path contains invalid characters");
  if (requested.length > 4096) throw new RemoteError("bad_args", "path is too long");
  const wantRoot = String(root || "");
  if (!wantRoot.trim()) throw new RemoteError("not_ready", "Current session has no cwd; cannot restrict file scope");
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(wantRoot);
  } catch {
    rootReal = realDir(wantRoot, platform);
  }
  const pa = pathApiFor(platform);
  const candidate = pa.isAbsolute(requested) ? pa.resolve(requested) : pa.resolve(rootReal, requested);
  // Lexical containment is only used when realpath fails to distinguish out-of-bounds vs missing
  // (on macOS /tmp and /var are symlinks, so comparing raw paths would falsely flag them out-of-bounds).
  const lexicalInside = pathWithin(rootReal, candidate, platform);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (e: any) {
    if (!lexicalInside) throw new RemoteError("cwd_not_allowed", "Path out of bounds: only files inside the current session directory can be read");
    if (e && e.code === "ENOENT" && !pa.isAbsolute(requested)) {
      const found = findFileBySuffixInRoot(rootReal, requested, platform);
      if (found) return found;
    }
    throw fileAccessError(e);
  }
  if (!pathWithin(rootReal, real, platform)) throw new RemoteError("cwd_not_allowed", "Path out of bounds: symlink points outside the current session directory");
  return real;
}

/** Read at most max bytes from fd without loading huge files into memory. */
export function readFdBytes(fd: number, max: number): Buffer {
  const len = Math.max(0, Math.min(Number(max) || 0, FILE_MAX_BYTES));
  const buf = Buffer.alloc(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, off);
    if (!n) break;
    off += n;
  }
  return off === len ? buf : buf.subarray(0, off);
}

/** Strict UTF-8 decoding; when truncated, allows trimming up to 3 trailing incomplete bytes. */
function decodeUtf8Prefix(buf: Buffer, cutTail: boolean): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    if (!cutTail) return null;
    for (let cut = 1; cut <= 3 && cut < buf.length; cut++) {
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, buf.length - cut));
      } catch {}
    }
    return null;
  }
}

/**
 * Read a regular file inside root and return the get_file contract:
 *   { name, mimeType, size, encoding:"utf8"|"base64", data, truncated }
 * Security boundary: regular files only (no directories/pipes/devices); paths and symlinks cannot escape root.
 * Text over 5 MB returns the first 5 MB with truncated:true; images over 5 MB are rejected (partial base64 cannot render).
 */
export function readFileInRoot(root: any, requested: any, platform: string = process.platform) {
  const real = resolveFileInRoot(root, requested, platform);
  let resolvedPath: string | undefined;
  const pa = pathApiFor(platform);
  if (typeof requested === "string" && !pa.isAbsolute(requested)) {
    let rootReal: string;
    try {
      rootReal = fs.realpathSync(String(root || ""));
    } catch {
      rootReal = realDir(String(root || ""), platform);
    }
    const relPosix = pa.relative(cleanWinPath(rootReal, platform), cleanWinPath(real, platform)).replace(/\\/g, "/");
    const reqNorm = requested.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (relPosix && relPosix !== reqNorm && (platform !== "win32" || relPosix.toLowerCase() !== reqNorm.toLowerCase())) {
      resolvedPath = relPosix;
    }
  }
  let fd: number;
  try {
    fd = fs.openSync(real, "r");
  } catch (e: any) {
    throw fileAccessError(e);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new RemoteError("unsupported", "Only regular files can be read (directories, pipes, and device files are not supported)");
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0) throw new RemoteError("internal", "Unable to determine file size");
    const name = path.basename(real);
    const info = mimeForFile(name);
    if (info.kind === "image") {
      if (size > FILE_MAX_BYTES) {
        throw new RemoteError("payload_too_large", `Image is too large (${size} bytes, limit ${FILE_MAX_BYTES} bytes); refusing to return a truncated image`);
      }
      const buf = readFdBytes(fd, size);
      return {
        name,
        mimeType: info.mimeType,
        size: buf.length,
        encoding: "base64",
        data: buf.toString("base64"),
        truncated: false,
        ...(resolvedPath ? { resolvedPath } : {}),
      };
    }
    const buf = readFdBytes(fd, Math.min(size, FILE_MAX_BYTES));
    // Binary sniff: reject NUL bytes or invalid UTF-8 rather than returning garbled text.
    if (buf.includes(0)) throw new RemoteError("unsupported", "Binary files cannot be previewed (only UTF-8 text and png/jpeg/gif/webp images are supported)");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new RemoteError("unsupported", "Not a UTF-8 text file; binary preview is not supported");
    return {
      name,
      mimeType: info.mimeType,
      size,
      encoding: "utf8",
      data,
      truncated,
      ...(resolvedPath ? { resolvedPath } : {}),
    };
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

/* ---------------- get_host_diag: read-only pi version ---------------- */
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/**
 * Read pi's version from its own package.json (no external commands, no PATH dependency).
 * Search starts: explicit arg -> process.argv[1] (pi cli.js) -> executable directory -> require.main;
 * walks upward looking for package.json with name === "@earendil-works/pi-coding-agent". Returns null if not found.
 * For single-file compiled pi (Windows pi.exe), argv[1] is a virtual path and package.json sits beside the exe.
 */
export function readPiVersion(start?: any, execPath: any = process.execPath): string | null {
  const starts: string[] = [];
  const seen = new Set<string>();
  const push = (value: any) => {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) return;
    let real = raw;
    try { real = fs.realpathSync(raw); } catch {}
    if (seen.has(real)) return;
    seen.add(real);
    starts.push(real);
  };
  push(start);
  push(process.argv[1]);
  push(execPath);
  try { push(require.main && require.main.filename); } catch {}
  try { push(require.resolve(PI_PACKAGE_NAME)); } catch {}
  for (const startPath of starts) {
    let dir = startPath;
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
    } catch {
      dir = path.dirname(dir);
    }
    for (let depth = 0; depth < 12 && dir; depth++) {
      const pkgFile = path.join(dir, "package.json");
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
        if (pkg && pkg.name === PI_PACKAGE_NAME && typeof pkg.version === "string" && pkg.version.trim()) {
          return pkg.version.trim();
        }
      } catch {}
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

let piVersionMemo: { value: string | null } | null = null;

/** pi version for this process (shared by registration frame and get_host_diag): scans disk only once. */
export function currentPiVersion(): string | null {
  if (!piVersionMemo) piVersionMemo = { value: readPiVersion(process.argv[1]) };
  return piVersionMemo.value;
}

/** Prominent warning when the attach window is closed, especially for legacy configs that only set
 *  PI_REMOTE_RELAY/PI_REMOTE_TOKEN without PI_REMOTE_DEVICE_ID (so the window file can never match).
 *  Returns warning text only without changing gate behavior (PI_REMOTE_ALWAYS_ONLINE=1 still bypasses). */
export function attachGateHint(verdict: any, env: any, file: string) {
  const reason = verdict && verdict.reason;
  const windowFile = String(file || "");
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (reason === "missing") {
    return "Warning: attach window file not found (" + windowFile + "); relay is disconnected. "
      + (deviceId ? "" : "PI_REMOTE_DEVICE_ID is not set, so legacy PI_REMOTE_RELAY/PI_REMOTE_TOKEN config will not connect. ")
      + "Open the attach window in the web UI (and ensure PI_REMOTE_DEVICE_ID is configured), or temporarily set PI_REMOTE_ALWAYS_ONLINE=1.";
  }
  if (reason === "device") {
    return deviceId
      ? "Warning: attach window deviceId does not match local PI_REMOTE_DEVICE_ID (" + deviceId + ") (" + windowFile + "); relay is disconnected. Reopen the attach window."
      : "Warning: missing PI_REMOTE_DEVICE_ID, so attach window (" + windowFile + ") cannot match and relay will not connect. Configure a device ID and reopen the attach window, or temporarily set PI_REMOTE_ALWAYS_ONLINE=1.";
  }
  if (reason === "parse") return "Warning: attach window file is corrupted (" + windowFile + "); relay is disconnected. Reopen the attach window.";
  if (reason === "dead") return "Warning: attach window process has exited (" + windowFile + "); relay is disconnected. Reopen the attach window.";
  return null; // expired is normal rotation; do not spam logs.
}

/** Warning for public ws:// relay URLs: still connects (avoids breaking existing setups), while logging plaintext risk. */
export function insecureRelayWarning(relayUrl: any) {
  let u: URL;
  try {
    u = new URL(String(relayUrl || ""));
  } catch {
    return null;
  }
  if (u.protocol !== "ws:") return null;
  let host = u.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  const loopback = host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./.test(host);
  if (loopback) return null;
  return "Warning: relay URL " + relayUrl + " uses plaintext ws:// on a non-loopback host; tokens and messages travel unencrypted. Consider switching to wss:// or an SSH tunnel.";
}
