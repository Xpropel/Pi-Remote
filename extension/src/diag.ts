import * as fs from "node:fs";
import * as path from "node:path";
import { LOCAL_LOG_FLAGS, appendPrivateLog, regularPrivateLog } from "./diagnostic-log";
import { redactDiagnosticText } from "./diagnostic-text";
import { settingsAgentDir } from "./config-bridge";
import { FIRST_MESSAGE_MAX, PROTOCOL, platformId } from "./constants";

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

export { FILE_MAX_BYTES, mimeForFile, resolveFileInRoot, readFdBytes, readFileInRoot } from "./read-file";

export function fileReadContext(bridge: any) {
  return {
    deployRoot: bridge.autoProfile?.rootDir,
    envFile: bridge.autoProfile?.envFile,
    agentDir: settingsAgentDir(),
    keyFilePath: bridge.deviceKey?.filePath,
    attachFile: attachStatePath(),
    logFile: LOG_FILE,
  };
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
