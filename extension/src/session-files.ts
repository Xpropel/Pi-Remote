import * as fs from "node:fs";
import * as path from "node:path";
import { MAX_MANIFEST_BATCH, RemoteError } from "./constants";
import { canonicalCwd, caseInsensitivePaths, clipFirstMessage, realDir } from "./diag";

function toEpoch(v: any): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  // SessionManager.list 的 created/modified 是 Date 对象，不是字符串：
  // 以前只认 number/string，清单里所有会话的 updatedAt 都变成 0，排序和“最近会话”全失效。
  if (v instanceof Date) {
    const t = v.getTime();
    return Number.isFinite(t) ? t : 0;
  }
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    if (Number.isFinite(n)) return n;
    const asNum = Number(v);
    if (Number.isFinite(asNum)) return asNum < 1e12 ? Math.round(asNum * 1000) : Math.round(asNum);
  }
  return 0;
}

/** 当前 cwd 加上 PI_REMOTE_PROJECTS，去重。清单以这些目录的 SessionManager.list 为准。 */
export function manifestProjectDirs(cwd: any, env: any = process.env, platform: string = process.platform) {
  const parts = String((env && env.PI_REMOTE_PROJECTS) || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  if (cwd) parts.push(String(cwd));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    let resolved = p;
    try {
      // 符号链接要解开：pi 按真实路径给会话目录起名，白名单写链接时 SessionManager.list 会扑空
      resolved = realDir(p, platform);
    } catch {}
    const key = caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/** 父会话路径归一：SessionInfo 叫 parentSessionPath、文件头/清单行叫 parentSession，两口径同值。 */
export function sessionParentPathOf(raw: any): string | null {
  const value = raw && (raw.parentSession ?? raw.parentSessionPath);
  return typeof value === "string" && value ? value.replace(/\\/g, "/") : null;
}

function cleanLastModel(raw: any): { provider?: string; modelId: string; name?: string } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : typeof raw.id === "string" ? raw.id.trim() : "";
  if (!modelId) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim() : "";
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  };
}

export function normalizeSessionEntry(raw: any, cwd: any, platform: string = process.platform) {
  if (!raw || typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const filePath = raw.path ? String(raw.path) : "";
  let sizeBytes = Number(raw.sizeBytes ?? raw.size);
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    sizeBytes = 0;
    if (filePath) {
      try {
        sizeBytes = fs.statSync(filePath).size;
      } catch {}
    }
  }
  const messageCount = Number(raw.messageCount);
  const lastModel = cleanLastModel(raw.lastModel);
  const lastThinkingLevel = typeof raw.lastThinkingLevel === "string" && raw.lastThinkingLevel.trim() ? raw.lastThinkingLevel.trim() : "";
  return {
    id,
    path: filePath.replace(/\\/g, "/"),
    name: raw.name ? String(raw.name) : null,
    // 与房间注册、attach 上报同一写法（D:\x）；不能改成正斜杠，名册会多出 D:/x 一种写法
    cwd: canonicalCwd(raw.cwd || cwd || "", platform),
    firstMessage: clipFirstMessage(raw.firstMessage),
    messageCount: Number.isFinite(messageCount) ? messageCount : 0,
    sizeBytes,
    createdAt: toEpoch(raw.createdAt ?? raw.created),
    updatedAt: toEpoch(raw.updatedAt ?? raw.modified ?? raw.updated),
    // fork 谱系（R3-3 第 3 项）：父会话文件路径。数据源已核实——pi 的 SessionHeader.parentSession
    // 与 SessionManager.list 的 SessionInfo.parentSessionPath 同值同义，都是 fork 时写下的父路径。
    parentSession: sessionParentPathOf(raw),
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  };
}

/** 全量或增量清单帧。超过 maxBatch 时只留 updatedAt 最新的一批，并标 truncated。 */
export function buildSessionManifest(opts: any) {
  const now = Number(opts && opts.now) || Date.now();
  const activeId = opts && opts.activeId != null ? String(opts.activeId) : "";
  const maxBatch = Number(opts && opts.maxBatch) > 0 ? Number(opts.maxBatch) : MAX_MANIFEST_BATCH;
  const rows = (opts && Array.isArray(opts.sessions) ? opts.sessions : []).map((s: any) => {
    const lastModel = cleanLastModel(s.lastModel);
    const lastThinkingLevel = typeof s.lastThinkingLevel === "string" && s.lastThinkingLevel.trim() ? s.lastThinkingLevel.trim() : "";
    return {
      id: String(s.id),
      path: s.path ? String(s.path) : "",
      name: s.name ? String(s.name) : null,
      cwd: s.cwd ? String(s.cwd) : "",
      firstMessage: clipFirstMessage(s.firstMessage),
      messageCount: Number(s.messageCount) || 0,
      sizeBytes: Number(s.sizeBytes) || 0,
      createdAt: Number(s.createdAt) || 0,
      updatedAt: Number(s.updatedAt) || 0,
      parentSession: sessionParentPathOf(s),
      ...(lastModel ? { lastModel } : {}),
      ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
      active: !!activeId && String(s.id) === activeId,
    };
  });
  rows.sort((a: any, b: any) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id)));
  let sessions = rows;
  let truncated = false;
  if (rows.length > maxBatch) {
    sessions = rows.slice(0, maxBatch);
    truncated = true;
    // 截断也要保住活动会话那一行：否则 >200 会话时全量帧里可能一个 active 都没有，
    // 手机端「现在开着哪个」直接丢（用末尾位置换，不要打乱 updatedAt 倒序）
    const active = activeId ? rows.find((r: any) => r.id === activeId) : null;
    if (active && !sessions.some((r: any) => r.id === active.id)) {
      sessions = [...sessions.slice(0, Math.max(0, maxBatch - 1)), active];
    }
  }
  const frame: any = {
    type: "session_manifest",
    accountId: (opts && opts.accountId) || "admin",
    deviceId: (opts && opts.deviceId) || "",
    full: !!(opts && opts.full),
    updatedAt: now,
    sessions,
    removed: opts && Array.isArray(opts.removed) ? opts.removed.map((id: any) => String(id)).filter(Boolean) : [],
  };
  if (!frame.deviceId) delete frame.deviceId;
  if (truncated) frame.truncated = true;
  return frame;
}

export function sessionIdFromPath(p: any) {
  const base = path.basename(String(p || "")).replace(/\.jsonl$/i, "");
  const i = base.lastIndexOf("_");
  if (i >= 0 && i < base.length - 1) return base.slice(i + 1);
  return base;
}

/** 只读会话文件第一行头，取出 session id。读失败则退回文件名。 */
export function sessionIdFromFile(p: string) {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(1024);
    const n = fs.readSync(fd, buf, 0, 1024, 0);
    const line = buf.slice(0, n).toString("utf8").split(/\r?\n/, 1)[0];
    const header = JSON.parse(line);
    if (header && header.type === "session" && header.id) return String(header.id);
  } catch {
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
  return sessionIdFromPath(p);
}

export async function defaultSessionLister(cwd: string) {
  const pkg: any = await import("@earendil-works/pi-coding-agent");
  const SM = pkg && (pkg.SessionManager || (pkg.default && pkg.default.SessionManager));
  if (!SM || typeof SM.list !== "function") return [];
  return (await SM.list(cwd)) || [];
}

/** ================= 未载入会话的文件级操作（不需要活动房间） =================
 *  改名/导出/冷 fork 都只碰目标 .jsonl：路径先过 jailSessionPath，再按文件自身解析。
 *  改名与冷 fork 是**纯文件实现**，不依赖 pi 包；大文件逐块流式扫描/写出，内存上限是
 *  “单行字节数”，不会把整份会话读进内存。损坏行、越界路径、权限错误仍然明确报错。 */
export const SESSION_FILE_EXPORT_DEFAULT_BYTES = 512 * 1024;

export const SESSION_FILE_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export const SESSION_FILE_TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;

const SESSION_FILE_SCAN_CHUNK = 256 * 1024;

/** 单行上限：一行可能含 base64 图片，允许远大于 8MB，但不能无界。 */
const SESSION_FILE_LINE_MAX_BYTES = 64 * 1024 * 1024;

export const SESSION_INFO_NAME_MAX = 200;

export function formatBytes(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return Math.round(v / 1024) + " KB";
  return v + " B";
}

/** fs 错误 → 带真实原因的 RemoteError。没有权限不能伪装成“文件不存在”。 */
export function sessionFileError(e: any, action: string): RemoteError {
  if (e instanceof RemoteError) return e;
  const code = e && typeof e.code === "string" ? e.code : "";
  const detail = String((e && e.message) || e || "未知错误");
  if (code === "ENOENT") return new RemoteError("not_found", action + "失败：文件不存在（" + detail + "）");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("internal", action + "失败：没有权限（" + detail + "）");
  if (code === "EISDIR") return new RemoteError("bad_args", action + "失败：目标是目录");
  return new RemoteError("internal", action + "失败：" + detail);
}

/** 严格读取会话文件：每条非空行都必须是 JSON 对象，且要有合法 session 头。
 *  与 pi 的宽容加载不同：改名/冷 fork 写回时不能把损坏行留在新文件里，所以这里先明确报错。 */
export function readSessionFileStrict(p: string, action: string): { text: string; header: any; entries: any[] } {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + "失败：不是普通文件");
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch (e: any) { throw sessionFileError(e, action); }
  const lines = text.split(/\r?\n/);
  const parsed: any[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let entry: any;
    try { entry = JSON.parse(lines[i]); } catch { throw new RemoteError("internal", action + "失败：会话文件第 " + (i + 1) + " 行不是合法 JSON（文件可能损坏）"); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + "失败：会话文件第 " + (i + 1) + " 行不是 pi 会话条目（文件可能损坏）");
    }
    parsed.push(entry);
  }
  // pi 会话文件的第一条非空行必须是 session 头；后面再出现“session”条目按普通损坏数据拒绝。
  const header = parsed.length ? parsed[0] : null;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
  }
  return { text, header, entries: parsed.slice(1) };
}

/** 流式扫描得到的条目元数据。只保留定位/链信息，不缓存正文；大文件的内存与正文大小无关。 */
export type SessionEntryMeta = {
  id: string;
  parentId: string | null;
  type: string;
  role: string;
  offset: number;
  length: number;
  firstKeptEntryId?: string;
};

export type SessionFileScan = {
  header: any;
  size: number;
  entryCount: number;
  messageCount: number;
  lastId: string | null;
  latestSessionName: string;
  endsWithNewline: boolean;
  byId: Map<string, SessionEntryMeta> | null;
  labels: Map<string, { label: string; timestamp?: string }> | null;
};

/** 严格流式扫描会话文件：逐块读、逐行 JSON 解析，不把整份文件读进内存。
 *  - 每条非空行必须是 JSON 对象；第一行必须是合法 session 头；后面的 session 头视为损坏。
 *  - entries=true 时额外建 id→元数据 索引与 label 表（冷 fork 用），正文仍不驻留。
 *  - 损坏/超长行/IO 错误都明确报 error；调用方不会拿到半份结果去写文件。 */
export function scanSessionFile(p: string, action: string, opts: { entries?: boolean } = {}): SessionFileScan {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + "失败：不是普通文件");
  const byId = opts.entries ? new Map<string, SessionEntryMeta>() : null;
  const labels = opts.entries ? new Map<string, { label: string; timestamp?: string }>() : null;
  let header: any = null;
  let entryCount = 0;
  let messageCount = 0;
  let lastId: string | null = null;
  let latestSessionName = "";
  let lineNo = 0;

  const lineTooLarge = (n: number) => new RemoteError(
    "internal",
    action + "失败：会话文件第 " + n + " 行超过单行上限 " + formatBytes(SESSION_FILE_LINE_MAX_BYTES) + "（文件可能损坏）",
  );
  const handleLine = (buf: Buffer, offset: number, length: number) => {
    lineNo += 1;
    if (length > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo);
    let text = buf.toString("utf8");
    if (lineNo === 1) text = text.replace(/^\uFEFF/, "");
    if (!text.trim()) return; // 空行不影响行号/头校验
    let entry: any;
    try { entry = JSON.parse(text); } catch {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行不是合法 JSON（文件可能损坏）");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行不是 pi 会话条目（文件可能损坏）");
    }
    if (!header) {
      if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) {
        throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
      }
      header = entry;
      return;
    }
    if (entry.type === "session") {
      throw new RemoteError("internal", action + "失败：会话文件第 " + lineNo + " 行重复出现 session 头（文件可能损坏）");
    }
    entryCount += 1;
    if (entry.type === "message") messageCount += 1;
    else if (entry.type === "session_info") latestSessionName = entry.name == null ? "" : String(entry.name).trim();
    else if (entry.type === "label" && labels && typeof entry.targetId === "string") {
      if (entry.label == null || entry.label === "") labels.delete(entry.targetId);
      else labels.set(entry.targetId, {
        label: String(entry.label),
        timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined,
      });
    }
    const id = typeof entry.id === "string" ? entry.id : "";
    if (id) lastId = id;
    else lastId = null;
    if (byId) {
      if (id) {
        const meta: SessionEntryMeta = {
          id,
          parentId: typeof entry.parentId === "string" ? entry.parentId : null,
          type: typeof entry.type === "string" ? entry.type : "",
          role: entry.type === "message" && entry.message ? String(entry.message.role || "") : "",
          offset,
          length,
        };
        if (entry.type === "compaction" && typeof entry.firstKeptEntryId === "string") meta.firstKeptEntryId = entry.firstKeptEntryId;
        byId.set(id, meta);
      }
    }
  };

  let fd: any = null;
  let lastByte = -1;
  try {
    try { fd = fs.openSync(p, "r"); } catch (e: any) { throw sessionFileError(e, action); }
    const chunk = Buffer.allocUnsafe(SESSION_FILE_SCAN_CHUNK);
    let readPos = 0;
    let carry: Buffer[] = [];
    let carryLen = 0;
    let carryOffset = 0;
    for (;;) {
      let n = 0;
      try { n = fs.readSync(fd, chunk, 0, chunk.length, null); } catch (e: any) { throw sessionFileError(e, action); }
      if (!n) break;
      lastByte = chunk[n - 1];
      let start = 0;
      for (let i = 0; i < n; i += 1) {
        if (chunk[i] !== 0x0a) continue;
        const part = chunk.subarray(start, i);
        const lineOffset = carry.length ? carryOffset : readPos + start;
        let lineBuf: Buffer;
        let lineLength = part.length;
        if (carry.length) {
          carry.push(part);
          lineLength += carryLen;
          lineBuf = Buffer.concat(carry, lineLength);
          carry = [];
          carryLen = 0;
        } else {
          lineBuf = part;
        }
        handleLine(lineBuf, lineOffset, lineLength);
        start = i + 1;
      }
      if (start < n) {
        const rest = Buffer.from(chunk.subarray(start, n));
        if (!carry.length) carryOffset = readPos + start;
        carry.push(rest);
        carryLen += rest.length;
        if (carryLen > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo + 1);
      }
      readPos += n;
    }
    if (carry.length) {
      const lineBuf = Buffer.concat(carry, carryLen);
      handleLine(lineBuf, carryOffset, carryLen);
    }
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
  if (!header) throw new RemoteError("internal", action + "失败：不是有效的 pi 会话文件（缺少 session 头）");
  return {
    header,
    size: st.size,
    entryCount,
    messageCount,
    lastId,
    latestSessionName,
    endsWithNewline: st.size > 0 && lastByte === 0x0a,
    byId,
    labels,
  };
}

/** 大文件写入：Node 的 writeSync 可能短写，必须循环到写满；按 UTF-8 Buffer 写，避免重复编码。 */
export function writeAllSync(fd: any, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!n) throw new Error("写入返回 0 字节");
    off += n;
  }
}

/** 按偏移读满一行；源文件在读的过程中被截断时返回 false（调用方按“已变化”报错）。 */
export function readAllSync(fd: any, length: number, position: number): Buffer | null {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const n = fs.readSync(fd, buf, off, length - off, position + off);
    if (!n) return null;
    off += n;
  }
  return buf;
}

/** 只读会话文件第一行（session 头），用于校验刚写出的 fork 结果；不读整份文件。 */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (!n) throw new RemoteError("internal", action + "失败：新会话文件为空");
    const nl = buf.subarray(0, n).indexOf(0x0a);
    const line = buf.subarray(0, nl >= 0 ? nl : n).toString("utf8").replace(/^\uFEFF/, "");
    let header: any;
    try { header = JSON.parse(line); } catch {
      throw new RemoteError("internal", action + "失败：新会话文件头不是合法 JSON");
    }
    if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
      throw new RemoteError("internal", action + "失败：新会话文件缺少 session 头");
    }
    return header;
  } catch (e: any) {
    throw sessionFileError(e, action);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** 流式索引里到指定节点（缺省为活动叶）的路径（root → target）；坏 parent 链只保留能走到的部分。 */
export function pathFromScan(scan: SessionFileScan, leafId?: string | null): SessionEntryMeta[] {
  const byId = scan.byId;
  const startId = leafId !== undefined ? leafId : scan.lastId;
  if (!byId || !startId) return [];
  let cur: string | null = startId;
  const out: SessionEntryMeta[] = [];
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const meta = byId.get(cur);
    if (!meta) break;
    out.push(meta);
    cur = meta.parentId;
  }
  return out.reverse();
}

/** 流式索引里的活动叶路径（root → leaf）；坏 parent 链只保留能走到的部分。 */
export function activeSessionPathFromScan(scan: SessionFileScan): SessionEntryMeta[] {
  return pathFromScan(scan, scan.lastId);
}

/** 当前活动叶路径（root → leaf）；坏 parent 链只保留能走到的部分。 */
function activeSessionPath(entries: any[]): any[] {
  const byId = new Map<string, any>();
  for (const e of entries) if (e && typeof e.id === "string") byId.set(e.id, e);
  let cur: any = entries.length ? entries[entries.length - 1] : null;
  const out: any[] = [];
  const seen = new Set<string>();
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(String(cur.parentId)) : null;
  }
  return out.reverse();
}

function contentTextOf(message: any): string {
  const c = message && message.content;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.filter((b: any) => b && b.type === "text").map((b: any) => String(b.text || "")).join("\n");
}

/** 没有 pi 包时的文本导出兜底：格式与 pi 的 serializeConversation 接近，只用于旧环境/测试。 */
export function fallbackConversationText(entries: any[]): string {
  const parts: string[] = [];
  for (const entry of activeSessionPath(entries)) {
    if (entry.type === "message" && entry.message) {
      const message = entry.message;
      const role = message.role;
      if (role === "user") {
        const text = contentTextOf(message);
        if (text) parts.push("[User]: " + text);
      } else if (role === "assistant") {
        const text = contentTextOf(message);
        if (text) parts.push("[Assistant]: " + text);
        const calls = Array.isArray(message.content)
          ? message.content.filter((b: any) => b && b.type === "toolCall").map((b: any) => {
            const args = b.arguments && typeof b.arguments === "object"
              ? Object.entries(b.arguments).map(([k, v]) => k + "=" + JSON.stringify(v)).join(", ")
              : "";
            return String(b.name || "tool") + "(" + args + ")";
          })
          : [];
        if (calls.length) parts.push("[Assistant tool calls]: " + calls.join("; "));
      } else if (role === "toolResult") {
        const text = contentTextOf(message);
        if (text) parts.push("[Tool result]: " + text);
      }
    } else if (entry.type === "branch_summary" && entry.summary) {
      parts.push("[Branch summary]: " + String(entry.summary));
    } else if (entry.type === "compaction" && entry.summary) {
      parts.push("[Compaction summary]: " + String(entry.summary));
    }
  }
  return parts.join("\n\n");
}
