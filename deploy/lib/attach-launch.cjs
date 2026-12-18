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
 * pi 会话目录名：去掉首部斜杠，把 / \ : 换成 -，再包一层 --。
 * D:\pi-myself → --D--pi-myself--；/Users/user/CLI/Pi-Remote → --Users-user-CLI-Pi-Remote--（按真实路径，/tmp 记作 --private-tmp--）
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
  if (hasCwd === hasSid) return { ok: false, error: "参数错误：cwd 与 sessionId 必须二选一" };
  if (hasCwd) return { ok: true, cwd };
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return { ok: false, code: "session_not_found", error: "这台设备上没有这个会话" };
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

/** 优先 SessionManager.list；当前 node 解析不到 pi 包时，退回会话目录文件名。 */
const SESSION_LOOKUP_TTL_MS = 30 * 1000;
const sessionListCache = new Map();

/** SessionManager.list 同步 stat 全目录：项目多时每次都跑一遍，10s 的 harness 超时很容易被吃光。按目录缓存 30s。 */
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
    // 先查缓存；没命中再强制刷新一遍（刚新建不到 30s 的会话不在缓存里）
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
 * 在白名单项目对应的会话目录里按文件名找 `<timestamp>_<sessionId>.jsonl`。
 * 只匹配文件名，不读对话正文。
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
 * P9 B：在整个会话根目录里按 sessionId 找会话文件（不再只查白名单项目）。
 * 只认 root/* 下一层目录里的 `<时间戳>_<id>.jsonl` / `<id>.jsonl`；文件名匹配，不读正文；
 * 文件本身必须 lstat 是普通文件（符号链接文件不收，防止拿链接指到根目录外面）。
 * 目录项若本身是符号链接会跟进去看一眼：真正的 jail 在调用方用 realpath 判（insideDir）。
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

/** 从 `<时间戳>_<sessionId>.jsonl` 文件名取出 id（只认文件名，不读正文）。 */
function sessionIdFromFileName(file) {
  const base = path.basename(String(file || "")).replace(/\.jsonl$/i, "");
  if (!base) return "";
  const i = base.lastIndexOf("_");
  const id = i >= 0 ? base.slice(i + 1) : base;
  return /^[A-Za-z0-9_-]{1,200}$/.test(id) ? id : "";
}

/** 只读会话文件第一行（pi 的 session 头），拿不到/坏行返回 null。 */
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

/** P9 C：按 sessionId 在全根里找会话文件，并从会话头读出 cwd（拉起时用）。 */
function defaultSessionFindAnywhere(sessionId, platform = HOST_PLATFORM) {
  const file = findSessionFileAnywhere(sessionRootFromEnv(), sessionId, platform);
  if (!file) return null;
  const header = readSessionHeader(file);
  const cwd = header && header.cwd ? String(header.cwd) : "";
  if (!cwd) return null;
  return { id: String(sessionId), path: file, cwd, deleted: false };
}

/**
 * realpath 之后的包含判定（P9 B 的路径监狱）：target 必须在 root 里（含相等）。
 * 两个参数都应是 fs.realpathSync.native 的结果；大小写按平台，Windows 分隔符也认 /。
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

/** PATH 里第一个可执行的 trash 的完整路径（Windows 也找 trash.exe / trash.cmd / trash.bat）；没有返回 ""。 */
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
 * 执行 trash。Windows 的 npm 全局 trash 是 trash.cmd 批处理 shim，CreateProcess 不能直接起
 * （Node 会报 EINVAL），必须经 cmd.exe；目标路径走环境变量传入，避免路径里的 % 被 cmd 再展开。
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
 * 和 pi 删除会话文件一样的动作（P9 B/C，扩展里有一份同逻辑的）：
 * 有 trash 就先 trash（参数按 pi 的写法处理 - 开头的文件名），失败或不在了再 unlink。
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
      error: code === "EACCES" || code === "EPERM" ? "没有权限删除这个文件" : "删除失败：" + (e && e.message ? e.message : e),
    };
  }
}

/** session_archive 帧里只放正文摘要：路径与本机文件元数据不过线。 */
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
function archiveWireBody(archive, ack) {
  const body = archiveBody(archive);
  if (!ack) return body;
  const sealed = { ...body, messages: [], enc: 1, ct: sealAckText(ack, JSON.stringify({ messages: body.messages })) };
  if (typeof body.firstMessage === "string" && body.firstMessage) {
    sealed.firstMessage = { enc: 1, ct: sealAckText(ack, body.firstMessage) };
  }
  return sealed;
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
 * P1-4：正文读不出来的会话文件也要出现在带 scope:"device" 的全量清单里，
 * 否则 relay 对账会当成「设备上已经删掉了」，打墓碑并清副本，可文件还在磁盘上。
 * P9 第 2 轮审查 BUG-2：兜底行**只带 id / path / updatedAt**，其余字段一律不写（undefined，不是 null/""/0）。
 * relay 的 `_sessionFrom` 对缺省字段沿用旧行；写了空值会把索引里的名字、cwd、消息数、
 * 大小、创建时间全清掉（网页上会话丢标题、跑进 cwd 为空的组）。
 *
 * P9 第 3 轮审查 R3-1：`updatedAt` 必须带**文件真实 mtime**。不带的话 relay 会用帧时间代替，
 * 读不出的会话每次 attach 重发清单时都会在列表里显示「刚刚」并排到最前面；带了 mtime 后
 * `take()` 会把它和旧行比较（更旧则整行跳过），时间不再跳。stat 拿不到 mtime 时就不写该字段。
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
 * 拉起方式（PI_REMOTE_LAUNCHER）：Windows 固定 console（新控制台）；
 * macOS 默认 terminal（Terminal 新窗口），可设 tmux；Linux 只有 tmux。
 * 不认识或本平台不支持的值回到缺省，并给出 warning。
 */
function resolveLauncher(value, platform = HOST_PLATFORM) {
  const want = String(value || "").trim().toLowerCase();
  if (platform === "win32") {
    return { launcher: "console", warning: want && want !== "console" ? `Windows 只支持新控制台，忽略 PI_REMOTE_LAUNCHER=${want}` : "" };
  }
  const fallback = platform === "darwin" ? "terminal" : "tmux";
  if (!want) return { launcher: fallback, warning: "" };
  if (want === "tmux") return { launcher: "tmux", warning: "" };
  if (want === "terminal" && platform === "darwin") return { launcher: "terminal", warning: "" };
  return { launcher: fallback, warning: `本机不支持 PI_REMOTE_LAUNCHER=${want}，改用 ${fallback}` };
}

/** POSIX 单引号转义：'a'\''b' */
function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}

/**
 * 显示用路径：还原外层（shell / tmux 格式）留下的 `\$`，只用于打印。
 * P13 deploy 低-3：设备列表/窗口输出里照着复制的路径不能带转义反斜杠；
 * 命令执行、白名单比较、状态文件一律用原值。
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

/** tmux 把以 ; 结尾的参数当命令分隔符：末尾的 ; 要写成 \; 才是字面量 */
function tmuxArg(a) {
  const s = String(a);
  return s.endsWith(";") ? s.slice(0, -1) + "\\;" : s;
}

/** 找不到 tmux 返回 null。remain-on-exit failed 从 3.2 起才有；认不出版本号（master 之类）按新版处理 */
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

function buildSpawnSpec({ cwd, sessionPath, startPi, platform = HOST_PLATFORM, launcher, terminalApp, scriptDir, keepFailed = false, exitHome = "", exitFile = "", pidFile = "", childEnv = null }) {
  const piArgs = sessionPath ? ["--session", sessionPath] : [];
  // childEnv carries attach's resolved PI_REMOTE_* config into the pi process
  // (piChildEnv). Only well-formed keys with non-empty string values pass;
  // anything else is dropped instead of breaking the spawn.
  const envEntries =
    childEnv && typeof childEnv === "object"
      ? Object.entries(childEnv).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && typeof v === "string" && v !== "")
      : [];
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
  const mode = resolveLauncher(launcher, platform).launcher;
  if (mode === "tmux") {
    // 命令拆成多个参数：tmux 直接 exec，不经 sh -c，路径里的空格、引号、$ 都不会被再解析（只有末尾的 ; 要转义）
    const session = tmuxSessionName(cwd, platform);
    // tmux 3.4 约四成概率丢 #{pane_dead_status}：拉起时把退出码落盘文件注入 start-pi.sh，读侧再按"窗格优先、落盘回落"
    // A tmux pane inherits the tmux server's env, not attach's: every
    // propagated value rides the /usr/bin/env wrapper, like the exit file.
    const codeFile = exitFile || (exitHome ? exitCodePath(session, exitHome) : "");
    const assignments = envEntries.map(([k, v]) => `${k}=${v}`);
    if (codeFile) assignments.push(`PI_REMOTE_EXIT_FILE=${codeFile}`);
    const command = assignments.length
      ? ["/usr/bin/env", ...assignments, "/bin/bash", startPi, ...piArgs]
      : ["/bin/bash", startPi, ...piArgs];
    const args = ["new-session", "-d", "-s", session, "-c", cwd, ...command].map(tmuxArg);
    // 同一条命令里设，pi 再快退出也赶得上：失败退出的窗格留着（tmux attach 看得到原因），正常退出照常收掉
    if (keepFailed) args.push(";", "set-option", "-w", "-t", `=${session}:`, "remain-on-exit", "failed");
    return {
      file: "tmux",
      args,
      options: { detached: true, stdio: "ignore", cwd },
      tmuxSession: session,
      exitFile: codeFile,
    };
  }
  // Terminal 只接受脚本文件：一次性 .command，第一行就删掉自己；路径一律单引号转义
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
 * 设备登记帧。trash / browse / features 是 P9 的新字段：
 *   trash    PATH 里有没有 trash（网页据此写删除确认文案）
 *   browse   { roots } 浏览根目录；空数组 = 关闭浏览
 *   features 声明能力里 session.files / fs.browse 的交集（relay 也会按 auth caps 自己算一遍，带上方便排查）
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
    // 端口可配（PI_REMOTE_VIEWER_PORT / --viewer-port）：原来写死 7002，自定义端口下提示的地址是错的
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
    ? ` · 剩余 ${formatRemain(Number(expiresAt) - now)}`
    : "";
  const head = connected
    ? `设备已连接${remainPart} · 活动会话 ${activeCount} 个${authMode === "legacy" ? " · 共享令牌（建议配对）" : ""}${keepAwake ? " · 防休眠" : ""}`
    : reconnecting
      ? "重连中…"
      : "正在连接…";
  return `${head}\nviewer 地址 ${viewer}`;
}

/** 用系统默认浏览器打开本地窗口页；失败不致命（调用方打印 URL 兜底） */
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
