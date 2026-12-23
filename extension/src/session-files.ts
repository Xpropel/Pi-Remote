import * as fs from "node:fs";
import * as path from "node:path";
import { settingsAgentDir, settingsFilePath, settingsReadFile } from "./config-bridge";
import { MAX_MANIFEST_BATCH, RemoteError } from "./constants";
import { canonicalCwd, caseInsensitivePaths, clipFirstMessage, realDir } from "./diag";

function toEpoch(v: any): number {
  if (typeof v === "number" && Number.isFinite(v)) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  // SessionManager.list returns Date objects for created/modified, not strings:
  // previously only number/string were handled, leaving updatedAt as 0 and breaking sorting / recent sessions.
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

/** Current cwd plus PI_REMOTE_PROJECTS, deduplicated. The manifest reflects SessionManager.list for these directories. */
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
      // Resolve symlinks: pi names session directories by real path, so an allowlisted symlink misses in SessionManager.list.
      resolved = realDir(p, platform);
    } catch {}
    const key = caseInsensitivePaths(platform) ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

// A single explicit directory replaces Pi's encoded project directories.
// Treat a project setting as local to that workspace, never as permission
// to index an arbitrary path from a checkout.
export function piSessionSources(bridge: any, env: any = process.env) {
  const platform = bridge.platform || process.platform;
  const root = path.join(settingsAgentDir(env), "sessions");
  const forced = String(env.PI_CODING_AGENT_SESSION_DIR || "").trim();
  const global = forced || settingsReadFile(settingsFilePath(env)).settings.sessionDir;
  if (global != null && typeof global !== "string") throw new Error("Invalid Pi session directory");
  const projects: { cwd: string; dir?: string }[] = [];
  const flat = new Map<string, Set<string> | null>();
  const excluded = new Set<string>();
  let incomplete = false;
  const dirs = manifestProjectDirs(bridge.cwd, env, platform);
  const canonical = (dir: string) => caseInsensitivePaths(platform) ? path.resolve(dir).toLowerCase() : path.resolve(dir);
  const inside = (dir: string, cwd: string) => {
    const relative = path.relative(canonical(cwd), canonical(dir));
    return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
  };
  for (const cwd of dirs) {
    try {
      const local = path.join(cwd, ".pi", "settings.json");
      const standard = path.join(root, "--" + cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
      let value = global;
      if (!forced && fs.existsSync(local)) {
        if (!inside(fs.realpathSync.native(local), cwd)) { incomplete = true; continue; }
        value = settingsReadFile(local).settings.sessionDir ?? global;
      }
      if (value != null && typeof value !== "string") throw new Error("Invalid Pi session directory");
      const absolute = value && (path.isAbsolute(value) || /^~(?:[\\/]|$)|^file:\/\//i.test(value));
      let dir = value ? absolute ? settingsAgentDir({ PI_CODING_AGENT_DIR: value }) : path.resolve(cwd, value) : undefined;
      const current = bridge.cwd && canonical(cwd) === canonical(bridge.cwd);
      const actual = current ? bridge.ctx?.sessionManager?.getSessionDir?.() : undefined;
      if (actual) dir = path.resolve(actual);
      if (dir && canonical(dir) !== canonical(standard)) {
        excluded.add(canonical(standard));
        const shared = absolute && value === global && canonical(dir) === canonical(settingsAgentDir({ PI_CODING_AGENT_DIR: value }));
        if (!shared && (!inside(dir, cwd) || (fs.existsSync(dir) && !inside(fs.realpathSync.native(dir), cwd)))) {
          // The selected live Pi can still list its own files on request.
          // Do not publish this external directory in the device library.
          incomplete = true;
          continue;
        }
        if (shared) flat.set(dir, null);
        else {
          if (!flat.has(dir)) flat.set(dir, new Set());
          flat.get(dir)?.add(canonical(cwd));
        }
      }
      projects.push({ cwd, dir });
    } catch { incomplete = true; }
  }
  return { projects, flat, excluded, tree: global ? null : root, incomplete };
}

/** Normalize parent session path: SessionInfo uses parentSessionPath while headers/manifest rows use parentSession. */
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
    // Match the canonical format used by room_register and attach (D:\x); switching to forward slashes creates duplicate D:/x entries in the roster.
    cwd: canonicalCwd(raw.cwd || cwd || "", platform),
    firstMessage: clipFirstMessage(raw.firstMessage),
    messageCount: Number.isFinite(messageCount) ? messageCount : 0,
    sizeBytes,
    createdAt: toEpoch(raw.createdAt ?? raw.created),
    updatedAt: toEpoch(raw.updatedAt ?? raw.modified ?? raw.updated),
    // Fork lineage (R3-3 item 3): parent session file path. Both pi's SessionHeader.parentSession
    // and SessionManager.list's SessionInfo.parentSessionPath carry the same parent path written on fork.
    parentSession: sessionParentPathOf(raw),
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  };
}

/** Full or incremental manifest frame. When exceeding maxBatch, keeps the newest entries by updatedAt and marks truncated. */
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
    // Preserve the active session row even when truncated: otherwise with >200 sessions the full frame could lack an active entry
    // and lose the "currently open" marker on mobile (replace the tail slot to keep updatedAt descending order).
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
  return base.replace(/^(?:\d+|\d{4}-\d{2}-\d{2}(?:T[\d:.-]+Z?)?)_/, "");
}

/** Read only the first header line of a session file to extract the session id. Falls back to the filename on failure. */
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

export async function defaultSessionLister(cwd: string, directory?: string) {
  const pkg: any = await import("@earendil-works/pi-coding-agent");
  const SM = pkg && (pkg.SessionManager || (pkg.default && pkg.default.SessionManager));
  if (!SM || typeof SM.list !== "function") return [];
  return (await SM.list(cwd, directory)) || [];
}

/** ================= File-level operations on unloaded sessions (no active room required) =================
 *  Rename, export, and cold fork touch only the target .jsonl: the path passes jailSessionPath first, then is parsed directly.
 *  Rename and cold fork are pure file implementations with no pi package dependency; large files are streamed in chunks
 *  so memory is bounded by a single line rather than the whole file. Corrupted lines, out-of-bounds paths, and permission errors still fail explicitly. */
export const SESSION_FILE_EXPORT_DEFAULT_BYTES = 512 * 1024;

export const SESSION_FILE_EXPORT_MAX_BYTES = 2 * 1024 * 1024;

export const SESSION_FILE_TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;

const SESSION_FILE_SCAN_CHUNK = 256 * 1024;

/** Single-line cap: a line may contain a base64 image, so allow well over 8 MB without being unbounded. */
const SESSION_FILE_LINE_MAX_BYTES = 64 * 1024 * 1024;

export const SESSION_INFO_NAME_MAX = 200;

export function formatBytes(n: number): string {
  const v = Number(n) || 0;
  if (v >= 1048576) return (v / 1048576).toFixed(1) + " MB";
  if (v >= 1024) return Math.round(v / 1024) + " KB";
  return v + " B";
}

/** Convert fs errors to RemoteError with the real cause. Permission errors must not masquerade as "file not found". */
export function sessionFileError(e: any, action: string): RemoteError {
  if (e instanceof RemoteError) return e;
  const code = e && typeof e.code === "string" ? e.code : "";
  const detail = String((e && e.message) || e || "Unknown error");
  if (code === "ENOENT") return new RemoteError("not_found", action + " failed: file not found (" + detail + ")");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("internal", action + " failed: permission denied (" + detail + ")");
  if (code === "EISDIR") return new RemoteError("bad_args", action + " failed: target is a directory");
  return new RemoteError("internal", action + " failed: " + detail);
}

/** Strictly read a session file: every non-empty line must be a JSON object, starting with a valid session header.
 *  Unlike pi's lenient loader, rename/cold fork must not copy corrupted lines into the new file, so fail explicitly here. */
export function readSessionFileStrict(p: string, action: string): { text: string; header: any; entries: any[] } {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + " failed: not a regular file");
  let text = "";
  try { text = fs.readFileSync(p, "utf8"); } catch (e: any) { throw sessionFileError(e, action); }
  const lines = text.split(/\r?\n/);
  const parsed: any[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let entry: any;
    try { entry = JSON.parse(lines[i]); } catch { throw new RemoteError("internal", action + " failed: line " + (i + 1) + " of the session file is not valid JSON (file may be corrupted)"); }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + " failed: line " + (i + 1) + " of the session file is not a pi session entry (file may be corrupted)");
    }
    parsed.push(entry);
  }
  // The first non-empty line of a pi session file must be the session header; later "session" entries are rejected as corruption.
  const header = parsed.length ? parsed[0] : null;
  if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
    throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
  }
  return { text, header, entries: parsed.slice(1) };
}

/** Entry metadata gathered by streaming scan. Keeps only offsets and chain links without caching bodies, so memory does not scale with message size. */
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
  stat: fs.Stats;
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

/** Strictly scan a session file as a stream: reads chunks and parses JSON line by line without loading the whole file.
 *  - Every non-empty line must be a JSON object; the first line must be a valid session header; later session headers are treated as corruption.
 *  - When entries=true, also builds the id -> metadata index and label map (for cold fork), still without retaining body text.
 *  - Corrupted/oversized lines and IO errors throw explicitly so callers never write partial output. */
export function scanSessionFile(p: string, action: string, opts: { entries?: boolean } = {}): SessionFileScan {
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, action); }
  if (!st.isFile()) throw new RemoteError("bad_args", action + " failed: not a regular file");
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
    action + " failed: line " + n + " of the session file exceeds the single-line limit of " + formatBytes(SESSION_FILE_LINE_MAX_BYTES) + " (file may be corrupted)",
  );
  const handleLine = (buf: Buffer, offset: number, length: number) => {
    lineNo += 1;
    if (length > SESSION_FILE_LINE_MAX_BYTES) throw lineTooLarge(lineNo);
    let text = buf.toString("utf8");
    if (lineNo === 1) text = text.replace(/^\uFEFF/, "");
    if (!text.trim()) return; // Blank lines do not affect line numbers or header validation.
    let entry: any;
    try { entry = JSON.parse(text); } catch {
      throw new RemoteError("internal", action + " failed: line " + lineNo + " of the session file is not valid JSON (file may be corrupted)");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new RemoteError("internal", action + " failed: line " + lineNo + " of the session file is not a pi session entry (file may be corrupted)");
    }
    if (!header) {
      if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) {
        throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
      }
      header = entry;
      return;
    }
    if (entry.type === "session") {
      throw new RemoteError("internal", action + " failed: duplicate session header on line " + lineNo + " of the session file (file may be corrupted)");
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
  if (!header) throw new RemoteError("internal", action + " failed: not a valid pi session file (missing session header)");
  return {
    header,
    stat: st,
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

function verifyAndTruncateAppended(handle: any, stat: fs.Stats, data: Buffer, written: number): boolean {
  const current = fs.fstatSync(handle);
  if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size + written) return false;
  const suffix = Buffer.alloc(written);
  if (fs.readSync(handle, suffix, 0, written, stat.size) !== written ||
      !suffix.equals(data.subarray(0, written)) || fs.fstatSync(handle).size !== stat.size + written) {
    return false;
  }
  fs.ftruncateSync(handle, stat.size);
  fs.fsyncSync(handle);
  return true;
}

// Append just one small rename entry. Opening without O_CREAT avoids
// recreating a file removed by Pi between validation and the write.
export function appendSessionInfo(file: string, stat: fs.Stats, line: string) {
  const data = Buffer.from(line, "utf8");
  let fd: number | null = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0));
  let written = 0;
  try {
    const live = fs.fstatSync(fd);
    if (live.dev !== stat.dev || live.ino !== stat.ino || live.size !== stat.size ||
        live.mtimeMs !== stat.mtimeMs || live.ctimeMs !== stat.ctimeMs) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    written = fs.writeSync(fd, data, 0, data.length);
    if (written !== data.length) throw new Error("Incomplete session name write");
    fs.fsyncSync(fd);
  } catch (error) {
    // On a short write or sync error undo only a verifiable suffix from
    // this operation. Never truncate through another writer's append.
    if (written > 0) {
      try {
        verifyAndTruncateAppended(fd, stat, data, written);
      } catch {
        // On Windows, ftruncateSync (or positioned read) on an O_APPEND handle can fail.
        // Close it and retry on a non-append read/write ("r+") handle after re-verifying identity and bytes.
        fs.closeSync(fd);
        fd = null;
        let truncFd: number | null = null;
        try {
          truncFd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          verifyAndTruncateAppended(truncFd, stat, data, written);
        } finally {
          if (truncFd !== null) { try { fs.closeSync(truncFd); } catch {} }
        }
      }
    }
    throw error;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Write helper for large files: Node's writeSync may perform short writes, so loop until complete using a UTF-8 Buffer to avoid re-encoding. */
export function writeAllSync(fd: any, text: string): void {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!n) throw new Error("Write returned 0 bytes");
    off += n;
  }
}

/** Read a full line by offset; returns null if the source file was truncated mid-read so the caller can report it as changed. */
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

/** Read only the first line (session header) to validate a newly written fork without reading the entire file. */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    if (!n) throw new RemoteError("internal", action + " failed: new session file is empty");
    const nl = buf.subarray(0, n).indexOf(0x0a);
    const line = buf.subarray(0, nl >= 0 ? nl : n).toString("utf8").replace(/^\uFEFF/, "");
    let header: any;
    try { header = JSON.parse(line); } catch {
      throw new RemoteError("internal", action + " failed: new session file header is not valid JSON");
    }
    if (!header || header.type !== "session" || typeof header.id !== "string" || !header.id) {
      throw new RemoteError("internal", action + " failed: new session file is missing session header");
    }
    return header;
  } catch (e: any) {
    throw sessionFileError(e, action);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

/** Path in the streaming index to the specified node (default: active leaf) from root -> target; broken parent chains keep only the reachable portion. */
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

/** Active leaf path in the streaming index (root -> leaf); broken parent chains keep only the reachable portion. */
export function activeSessionPathFromScan(scan: SessionFileScan): SessionEntryMeta[] {
  return pathFromScan(scan, scan.lastId);
}

/** Current active leaf path (root -> leaf); broken parent chains keep only the reachable portion. */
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

/** Fallback text export when the pi package is unavailable: approximates pi's serializeConversation for legacy environments/tests. */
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
