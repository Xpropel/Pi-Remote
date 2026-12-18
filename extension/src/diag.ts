import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { FIRST_MESSAGE_MAX, PROTOCOL, RemoteError, platformId } from "./constants";

/** 日志写文件，不写 stdout：TUI 模式下 console.log 会打花界面，rpc/json 模式下 stdout 是协议通道，
 *  混进一行日志客户端就解析失败。PI_REMOTE_DEBUG=1 时另抄一份到 stderr。 */
export const LOG_FILE = process.env.PI_REMOTE_LOG || path.join(os.homedir(), ".pi", "agent", "pi-remote-sync.log");

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

export const LOG_CHECK_EVERY = 200;

let logCalls = 0;

/* ---------------- 诊断（get_host_diag）：最近错误环 + 日志尾部脱敏 ---------------- */
/** get_host_diag 最多回多少条最近错误；只留内存，不落盘 */
export const DIAG_ERROR_MAX = 20;

/** get_host_diag.logTail 最多回多少行；只读扩展自己的日志（含轮转出的 .old） */
export const LOG_TAIL_LINES = 100;

/** 从日志尾部最多读这么多字节再按行切，避免大日志整文件读进内存 */
const LOG_TAIL_MAX_BYTES = 256 * 1024;

/** 最近错误环形缓冲（进程内）。日志出错点与命令失败回包都会写这里。 */
export const diagRecentErrors: Array<{ at: number; message: string; code?: string }> = [];

/**
 * 日志文本脱敏：只给 get_host_diag 用。绝不把 relay token / 设备令牌 / Admin token
 * 原样带回网页；JSON/命令行里的 key=value 与 Bearer/JWT/sk- 形态也一并打码。
 * 宁可多打码，不可漏 token。
 */
export function redactDiagText(input: any): string {
  let s = String(input == null ? "" : input);
  // 当前进程拿到的真实密钥值先整段替换（最长优先，避免短 token 是长 token 的前缀时漏尾巴）
  const secrets = [process.env.PI_REMOTE_TOKEN, process.env.PI_REMOTE_DEVICE_TOKEN, process.env.PI_REMOTE_ADMIN_TOKEN]
    .map((v) => String(v || ""))
    .filter((v) => v.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) s = s.split(secret).join("***");
  // key=value / key: value / JSON 字段：token/secret/password/apiKey/authorization 等
  s = s.replace(
    /\b(token|secret|password|passwd|api[_-]?key|api[_-]?secret|authorization|auth[_-]?token|device[_-]?token|local[_-]?token|admin[_-]?token|relay[_-]?token|viewer[_-]?token|refresh[_-]?token|access[_-]?token)\b(\s*["']?\s*[:=]\s*["']?)([^\s"',;&]+)/gi,
    "$1$2***",
  );
  // URL 查询串里的 token
  s = s.replace(/([?&](?:token|access[_-]?token|device[_-]?token)=)[^&\s#]+/gi, "$1***");
  // HTTP Authorization / 常见供应商密钥
  s = s.replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1***");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "***");
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "***");
  return s;
}

/** 记一条诊断错误。message 先脱敏再截断；code 可选（命令失败时带协议码）。 */
export function recordDiagError(message: any, code?: string): void {
  try {
    const text = redactDiagText(message).slice(0, 500);
    if (!text) return;
    const entry: { at: number; message: string; code?: string } = { at: Date.now(), message: text };
    if (code) entry.code = String(code);
    diagRecentErrors.push(entry);
    if (diagRecentErrors.length > DIAG_ERROR_MAX) diagRecentErrors.splice(0, diagRecentErrors.length - DIAG_ERROR_MAX);
  } catch {}
}

/** 既有日志点接入：含失败/异常/超时的日志自动进最近错误环。
 *  只做分类，不改变日志格式；真正的命令失败由 sendResult 带 code 单独记一条。 */
const DIAG_ERROR_RE = /(?:失败|异常|错误|超时|拒绝|越权|越界|崩溃|不可用|error|fail(?:ed|ure)?|exception|denied|refused)/i;

export function log(...args: any[]) {
  try {
    const text = args.map((a) => (typeof a === "string" ? a : a instanceof Error ? a.message : JSON.stringify(a))).join(" ");
    // 诊断环必须写在 append 之前：日志文件写失败（磁盘满/权限）也要能被告知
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
    // 每 200 行查一次体积（不是每个进程只查一次）：超过 5MB 轮转成 .old，避免无限增长
    if (++logCalls % LOG_CHECK_EVERY === 0) {
      try {
        if (fs.statSync(LOG_FILE).size > LOG_ROTATE_BYTES) fs.renameSync(LOG_FILE, LOG_FILE + ".old");
      } catch {}
    }
    fs.appendFileSync(LOG_FILE, line);
  } catch {}
}

/** 只读扩展自己的日志：默认 LOG_FILE，调用方可传 .old；任何异常都回空数组。 */
function tailLogFile(file: string, limit: number): string[] {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return [];
    const len = Math.min(st.size, LOG_TAIL_MAX_BYTES);
    const start = st.size - len;
    const fd = fs.openSync(file, "r");
    let buf: Buffer;
    try {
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
    // 从文件中段开始时第一行可能被截断：丢掉这半行，只回完整行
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

/** 日志尾部：当前日志不足 limit 行时，从 .old 尾部补足；合计最多 limit 行。 */
export function readLogTail(file: string = LOG_FILE, limit: number = LOG_TAIL_LINES): string[] {
  const cap = Math.max(0, Math.min(1000, Number(limit) || 0));
  if (!cap) return [];
  const current = tailLogFile(file, cap);
  if (current.length >= cap) return current;
  const older = tailLogFile(file + ".old", cap - current.length);
  return older.concat(current).slice(-cap);
}

/** Windows 与 macOS（APFS 默认）路径不分大小写：pi 给 D:\Users\...，调用方可能传 d:\users\...；Linux 区分 */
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

/** 绝对路径；本机 POSIX 上再解开符号链接（pi 的 cwd 来自 getcwd()，macOS 的 /tmp 是 /private/tmp） */
export function realDir(p: any, platform: string = process.platform): string {
  let resolved = pathApiFor(platform).resolve(String(p));
  if (platform === process.platform && platform !== "win32") {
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
 * 上报给 relay 的 cwd 写法（房间注册与会话清单行；与 relay/devices.js 的 canonicalCwd 同一规则）：
 * Windows 上盘符 / UNC 开头的路径统一反斜杠、盘符大写、去尾分隔符（盘根留 "D:\"）；macOS / Linux 只去尾部 "/"。
 * 只改写法、不解析目录。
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

/** PATH 里第一个可执行的 trash 的完整路径（Windows 也找 trash.exe / trash.cmd / trash.bat）；没有返回 ""。 */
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

/** 与 deploy/attach.cjs 同逻辑：Windows 的 trash.cmd 批处理 shim 必须经 cmd.exe，目标走环境变量避免 % 展开。 */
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
 * 和 pi 删除会话文件一样的动作（P9 §4.2；deploy/attach.cjs 里有一份同逻辑的）：
 * 有 trash 就先移进废纸篓（文件名以 - 开头时按 pi 的写法补 --），失败或已经不在了再 unlink。
 */
export function deleteLikePi(
  file: string,
  platform: string = process.platform,
  environ: any = process.env,
): { ok: boolean; method?: "trash" | "unlink"; error?: string } {
  const target = String(file || "");
  const trash = findTrashCommand(platform, environ);
  if (trash) {
    let r: any = null;
    try {
      r = runTrash(trash, target, platform, environ);
    } catch (e: any) {
      r = { error: e };
    }
    if (r && !r.error && (r.status === 0 || !fs.existsSync(target))) return { ok: true, method: "trash" };
  }
  try {
    fs.unlinkSync(target);
    return { ok: true, method: "unlink" };
  } catch (e: any) {
    const code = e && e.code;
    return {
      ok: false,
      error: code === "EACCES" || code === "EPERM" ? "没有权限删除这个文件" : "删除失败：" + (e && e.message ? e.message : e),
    };
  }
}

/** 设备身份。account 缺省 admin；deviceId 为空时 room_register 不带该字段（服务端归未登记）。 */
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
  return path.join(os.homedir(), ".pi", "agent", "remote-attach.json");
}

/**
 * 窗口是否允许连接。raw 为状态文件正文；null/空 = 文件不存在。
 * PI_REMOTE_ALWAYS_ONLINE=1 时直接放行。无 expiresAt 时视为长期有效；若显式写了 expiresAt 且已过期，或 JSON 损坏、deviceId 与 .env 不一致都关闭。
 */
/** 进程是否还活着：signal 0 只探测不发信号。EPERM = 存在但无权限，也算活着。 */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return !!(e && e.code === "EPERM");
  }
}

export function evaluateAttachWindow(raw: any, env: any, now: number, alive: (pid: number) => boolean = pidAlive) {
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
  // 窗口进程被强杀（任务管理器结束、断电）时来不及删状态文件：pid 已不存在就按窗口已关处理，
  // 不能一直放行到 expiresAt。没有 pid 字段的旧状态文件保持原行为。
  if (state.pid != null && state.pid !== "" && !alive(Number(state.pid))) return { ok: false, reason: "dead" };
  return { ok: true, reason: "open", state };
}

export function clipFirstMessage(value: any) {
  if (value == null || value === "") return null;
  const text = String(value);
  if (!text) return null;
  return text.length > FIRST_MESSAGE_MAX ? text.slice(0, FIRST_MESSAGE_MAX) : text;
}

export function readAttachWindow(file: string, env: any, now: number) {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    raw = null;
  }
  return evaluateAttachWindow(raw, env, now);
}

export function attachWindowOpen(file: string, env: any, now: number) {
  return readAttachWindow(file, env, now).ok;
}

/**
 * get_host_diag 的 attach 段：沿用 evaluateAttachWindow 的同一套窗口判定，
 * 但即使窗口已过期/设备不符也把文件里可读的 expiresAt / deviceId 带上，方便诊断。
 * 只读连接窗口自己的状态文件，不碰 cwd 之外的其它文件。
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

/* ---------------- get_file：当前会话 cwd 内的只读文件 ---------------- */
/** 单个文件上限 5MB：文本可截断，图片不截断（截断的 base64 不是有效图片）。 */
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

/** 按扩展名分类：png/jpeg/gif/webp 走 base64，其余按 UTF-8 文本读（未知扩展再按内容嗅探二进制）。 */
export function mimeForFile(name: any): { kind: "image" | "text"; mimeType: string } {
  const base = String(name || "");
  const dot = base.lastIndexOf(".");
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : "";
  if (Object.prototype.hasOwnProperty.call(FILE_IMAGE_MIME, ext)) return { kind: "image", mimeType: FILE_IMAGE_MIME[ext] };
  if (Object.prototype.hasOwnProperty.call(FILE_TEXT_MIME, ext)) return { kind: "text", mimeType: FILE_TEXT_MIME[ext] };
  return { kind: "text", mimeType: "text/plain" };
}

/** target 是否在 root 之内（含 root 本身）；path.relative 同时处理 `..` 与绝对路径越界。 */
function cleanWinPath(value: string, platform: string): string {
  return platform === "win32" ? String(value).replace(/^\\\\\?\\/, "") : String(value);
}

function pathWithin(root: string, target: string, platform: string = process.platform): boolean {
  const pa = pathApiFor(platform);
  // Windows 长路径 realpath 可能带 \\?\ 前缀：两侧去掉再比，避免同一个目录因前缀不同被判越界
  const rel = pa.relative(cleanWinPath(root, platform), cleanWinPath(target, platform));
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(".." + pa.sep) && !pa.isAbsolute(rel);
}

/**
 * 相对路径直接查找 ENOENT 时，在 rootReal 内做有界 BFS 按路径后缀反查（支持模型只写短文件名如 `bridge.ts` 或 `src/bridge.ts`）。
 * 严格拒绝 `..` 与任何逃出 rootReal 的符号链接；跳过 node_modules/.git 等大目录，限定深度/条目/耗时。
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
  if (c === "ENOENT" || c === "ENOTDIR") return new RemoteError("not_found", "找不到这个文件");
  if (c === "EACCES" || c === "EPERM") return new RemoteError("unsupported", "没有权限读取这个文件");
  if (c === "ELOOP") return new RemoteError("unsupported", "符号链接循环，无法读取这个文件");
  return new RemoteError("internal", "读取文件失败：" + String((e && e.message) || e));
}

/**
 * 路径监狱：相对路径按 root（当前会话 cwd）解析，绝对路径也必须落在 root 内。
 * 先用字面路径挡 `..`，再 realpath 挡符号链接逃逸；相对路径 ENOENT 时在 root 内做有界后缀反查。
 */
export function resolveFileInRoot(root: any, requested: any, platform: string = process.platform): string {
  if (typeof requested !== "string" || !requested.trim()) throw new RemoteError("bad_args", "get_file 需要 path");
  if (requested.indexOf("\0") >= 0) throw new RemoteError("bad_args", "path 含非法字符");
  if (requested.length > 4096) throw new RemoteError("bad_args", "path 过长");
  const wantRoot = String(root || "");
  if (!wantRoot.trim()) throw new RemoteError("not_ready", "当前会话没有 cwd，无法限定文件范围");
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(wantRoot);
  } catch {
    rootReal = realDir(wantRoot, platform);
  }
  const pa = pathApiFor(platform);
  const candidate = pa.isAbsolute(requested) ? pa.resolve(requested) : pa.resolve(rootReal, requested);
  // 字面包含只在 realpath 失败时用于区分「越界」与「不存在」：
  // macOS 的 /tmp、/var 本身是符号链接，绝对路径按字面比会被误判成越界。
  const lexicalInside = pathWithin(rootReal, candidate, platform);
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch (e: any) {
    if (!lexicalInside) throw new RemoteError("cwd_not_allowed", "路径越界：只能读取当前会话目录内的文件");
    if (e && e.code === "ENOENT" && !pa.isAbsolute(requested)) {
      const found = findFileBySuffixInRoot(rootReal, requested, platform);
      if (found) return found;
    }
    throw fileAccessError(e);
  }
  if (!pathWithin(rootReal, real, platform)) throw new RemoteError("cwd_not_allowed", "路径越界：符号链接指向当前会话目录之外");
  return real;
}

/** 从 fd 读最多 max 字节（不把整个大文件读进内存）。 */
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

/** 严格 UTF-8 解码；截断读只允许裁掉末尾不完整的最多 3 个字节。 */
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
 * 读取 root 内一个普通文件，返回 get_file 契约：
 *   { name, mimeType, size, encoding:"utf8"|"base64", data, truncated }
 * 安全边界：只读普通文件（目录/管道/设备拒绝）、路径与符号链接都不能逃出 root。
 * 文本超过 5MB 返回前 5MB 并 truncated:true；图片超过 5MB 明确拒绝（半张 base64 无法渲染）。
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
    if (!st.isFile()) throw new RemoteError("unsupported", "只能读取普通文件（目录、管道、设备文件不支持）");
    const size = Number(st.size);
    if (!Number.isFinite(size) || size < 0) throw new RemoteError("internal", "文件大小读不出来");
    const name = path.basename(real);
    const info = mimeForFile(name);
    if (info.kind === "image") {
      if (size > FILE_MAX_BYTES) {
        throw new RemoteError("payload_too_large", `图片过大（${size} 字节，上限 ${FILE_MAX_BYTES} 字节），不返回截断的图片`);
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
    // 二进制嗅探：NUL 或非法 UTF-8 都明确报不支持，不把乱码当文本回给网页
    if (buf.includes(0)) throw new RemoteError("unsupported", "二进制文件不支持预览（只支持 UTF-8 文本与 png/jpeg/gif/webp 图片）");
    const truncated = size > buf.length;
    const data = decodeUtf8Prefix(buf, truncated);
    if (data == null) throw new RemoteError("unsupported", "不是 UTF-8 文本文件，二进制不支持预览");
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

/* ---------------- get_host_diag：pi 版本只读 ---------------- */
const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";

/**
 * 从 pi 包自己的 package.json 读版本（不执行外部命令、不依赖 PATH）。
 * 查找起点：显式参数 → process.argv[1]（pi 的 cli.js）→ 可执行文件所在目录 → require.main；
 * 逐级向上找 name === "@earendil-works/pi-coding-agent" 的 package.json。找不到回 null。
 * 编译成单文件的 pi（Windows 的 pi.exe）argv[1] 是内嵌虚拟路径，package.json 只在 exe 旁边。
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

/** 本进程的 pi 版本（注册帧与 get_host_diag 共用）：只扫一次盘。 */
export function currentPiVersion(): string | null {
  if (!piVersionMemo) piVersionMemo = { value: readPiVersion(process.argv[1]) };
  return piVersionMemo.value;
}

/** 连接窗口关闭时给老式配置的醒目提示。老配置只有 PI_REMOTE_RELAY/PI_REMOTE_TOKEN，
 *  没有 PI_REMOTE_DEVICE_ID 时窗口文件永远匹配不上——以前这里静默不连接，用户只会以为扩展坏了。
 *  只返回文案，不改启用逻辑（PI_REMOTE_ALWAYS_ONLINE=1 仍然直接放行）。 */
export function attachGateHint(verdict: any, env: any, file: string) {
  const reason = verdict && verdict.reason;
  const windowFile = String(file || "");
  const deviceId = String((env && env.PI_REMOTE_DEVICE_ID) || "").trim();
  if (reason === "missing") {
    return "警告：连接窗口文件不存在（" + windowFile + "），relay 未连接。"
      + (deviceId ? "" : "当前没有 PI_REMOTE_DEVICE_ID，老式 PI_REMOTE_RELAY/PI_REMOTE_TOKEN 配置不会连接；")
      + "请在网页上打开 attach 窗口（并确保 PI_REMOTE_DEVICE_ID 已配置），或临时设 PI_REMOTE_ALWAYS_ONLINE=1。";
  }
  if (reason === "device") {
    return deviceId
      ? "警告：attach 窗口的 deviceId 与本机 PI_REMOTE_DEVICE_ID（" + deviceId + "）不一致（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。"
      : "警告：缺少 PI_REMOTE_DEVICE_ID，attach 窗口（" + windowFile + "）无法匹配，relay 不会连接；请配置设备编号后重新打开 attach 窗口，或临时设 PI_REMOTE_ALWAYS_ONLINE=1。";
  }
  if (reason === "parse") return "警告：连接窗口文件损坏（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。";
  if (reason === "dead") return "警告：连接窗口所属进程已退出（" + windowFile + "），relay 未连接；请重新打开 attach 窗口。";
  return null; // expired 是正常轮换，不刷日志
}

/** 公网 ws:// 的醒目提示：不拒绝连接（避免当前部署直接失联），只把明文传输风险写进日志。 */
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
  return "警告：relay 地址 " + relayUrl + " 使用明文 ws:// 且不是本机回环地址，token 与消息会在网络上明文传输；建议改用 wss:// 或 SSH 隧道。";
}
