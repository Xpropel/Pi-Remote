import * as fs from "node:fs";
import * as path from "node:path";
import { RemoteError } from "./constants";
import { attachStatePath, canonicalCwd, caseInsensitivePaths, clipFirstMessage, readAttachWindow, realDir } from "./diag";
import { pinnedSessionProjects, sessionProjectKey } from "./config-io";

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

/** Current cwd plus PI_REMOTE_PROJECTS, deduplicated. Used for scoped tools and file access. */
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

/** Human-readable file size for attachment diagnostics. */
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
  if (code === "ENOENT") return new RemoteError("not_found", action + " failed: file not found");
  if (code === "EACCES" || code === "EPERM") return new RemoteError("fs_denied", action + " failed: permission denied");
  if (code === "EISDIR") return new RemoteError("bad_args", action + " failed: target is a directory");
  return new RemoteError("internal", action + " failed: cannot open session");
}

/** Read only the first line (session header) to validate a live Pi session switch. */
export function readSessionHeaderLine(p: string, action: string): any {
  let fd: any = null;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new RemoteError("bad_args", "Session must be a regular file");
    const buf = Buffer.alloc(Math.min(stat.size, 64 * 1024));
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

/** The attach window can narrow previously running terminals. Even an
 * always-online terminal must not bypass a valid device scope. Keep a
 * restrictive policy through a window restart until its replacement is
 * present. Never inherit a different account's or device's window. */
export function sessionProjects(bridge: any, verdict?: any): Map<string, string> | null {
  const env = process.env;
  const window = verdict && verdict.reason !== "always" ? verdict :
    readAttachWindow(attachStatePath(), { ...env, PI_REMOTE_ALWAYS_ONLINE: "0" }, Date.now());
  if (window.reason === "parse" || window.reason === "profile") return new Map();
  const state = window.ok && window.state;
  const profile = JSON.stringify([env.PI_REMOTE_DEVICE_ID, env.PI_REMOTE_RELAY, env.PI_REMOTE_ACCOUNT || "admin"]);
  if (bridge.shareWindow?.profile !== profile) bridge.shareWindow = null;
  if (state && (!env.PI_REMOTE_RELAY || !state.relay || state.relay === env.PI_REMOTE_RELAY) &&
      (!state.accountId || state.accountId === (env.PI_REMOTE_ACCOUNT || "admin"))) {
    const projects = state.sessionAccess === "all" ? null :
      state.sessionAccess === "projects" && Array.isArray(state.projects) ? state.projects : [];
    bridge.shareWindow = { profile, projects };
  }
  const mode = env.PI_REMOTE_SESSION_ACCESS;
  const configured = mode === undefined || mode === "all" ? null :
    mode === "projects" ? String(env.PI_REMOTE_PROJECTS || "").split(";").filter(Boolean) : [];
  const pinned = bridge.shareWindow?.projects ?? null;
  if (!configured && !pinned) return null;
  const projects = pinnedSessionProjects(pinned || configured, bridge.platform, fs);
  if (configured && pinned) {
    const requested = new Set(configured.map(value => sessionProjectKey(value, bridge.platform)));
    for (const key of projects.keys()) if (!requested.has(key)) projects.delete(key);
  }
  return projects;
}

/** Pi can switch its session manager before the new room is bound, for
 * example while awaiting model selection. Never read or act on the new
 * session for the old room. An observed mismatch also retires work queued
 * before a switch that returns to the original room. */
export function checkSessionBinding(bridge: any): boolean {
  const room = bridge.roomId;
  if (!room) return true;
  try {
    const sm = bridge.ctx?.sessionManager;
    const direct = sm?.sessionId;
    const current = sm?.getSessionId?.();
    const header = sm?.getHeader?.()?.id;
    if (direct || current || header) {
      if ((!direct || direct === room) && (!current || current === room) && (!header || header === room)) return true;
    } else {
      // Once Pi has identified a room, losing that identity cannot
      // authorize a different manager. Legacy bindings can use the file.
      if (sm?.sessionFile === room || (!bridge.sessionRevision && typeof sm?.getSessionId !== "function")) return true;
    }
  } catch { /* A retired context can throw from any session getter. */ }
  bridge.sessionRevision = (bridge.sessionRevision || 0) + 1;
  return false;
}

/** Stop before room registration or a remote side effect, including work
 * previously queued on this same Pi process. The local terminal continues. */
export function canShareSession(bridge: any, verdict?: any): boolean {
  const allowed = sessionProjects(bridge, verdict);
  let ok = true;
  if (allowed) {
    try {
      const ctx = bridge.ctx;
      const sm = ctx?.sessionManager;
      const header = sm?.getHeader?.();
      const dirs = [bridge.cwd, ctx?.cwd, sm?.cwd, sm?.getCwd?.(), header?.cwd].filter(Boolean);
      if (!dirs.length && !bridge.roomId) dirs.push(process.cwd());
      ok = dirs.length > 0 && dirs.every(dir => allowed.has(sessionProjectKey(dir, bridge.platform)));
    } catch { ok = false; }
  }
  if (ok) {
    bridge.shareBlocked = false;
    return true;
  }
  if (!bridge.shareBlocked) {
    bridge.shareBlocked = true;
    bridge.shareGeneration = (bridge.shareGeneration || 0) + 1;
    bridge.suspendConnection();
    bridge.closeActiveShell("session_switched");
    bridge.abandonDeliveries("The session is no longer shared.");
    bridge.resetRemoteQueueForSession("The session is no longer shared.", "session_switched", bridge.roomId);
    bridge.pendingMessageReceipts.clear();
    bridge.pendingRemoteEchoes = [];
  }
  return false;
}

/** Validate the requested target, bound room, and current Pi context
 * together. An exact room command can omit its redundant selectors.
 * A mismatch must never pick a different room or the process directory. */
export function previewTarget(bridge: any, args: any): string | null {
  if (!canShareSession(bridge)) throw new RemoteError("cwd_not_allowed", "The workspace is no longer shared");
  const switched = () => new RemoteError("session_switched", "The selected session changed");
  const outside = () => new RemoteError("cwd_not_allowed", "The selected workspace changed");
  try {
    const sm = bridge.ctx?.sessionManager;
    const header = sm?.getHeader?.();
    const expected = bridge.roomId;
    if (args?.sessionId !== undefined && (typeof args.sessionId !== "string" || !args.sessionId || args.sessionId !== expected)) {
      throw switched();
    }
    const ids = [sm?.sessionId, sm?.getSessionId?.(), header?.id].filter(Boolean);
    if (expected && ids.some(id => id !== expected)) throw switched();
    const cwd = sm?.getCwd?.() || sm?.cwd || bridge.cwd || bridge.ctx?.cwd || header?.cwd || null;
    const key = (dir: any) => sessionProjectKey(dir, bridge.platform);
    const actual = key(cwd);
    if (args?.cwd !== undefined && (!actual || actual !== key(args.cwd))) throw outside();
    for (const dir of [bridge.cwd, bridge.ctx?.cwd, sm?.cwd, header?.cwd]) {
      if (dir && dir !== cwd && (!actual || key(dir) !== actual)) throw outside();
    }
    return cwd;
  } catch (error) {
    if (error instanceof RemoteError) throw error;
    throw switched();
  }
}
