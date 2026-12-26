import * as fs from "node:fs";
import * as path from "node:path";
import { NAME_SCAN_FILES, PROTOCOL, RemoteError, relayUrlOf } from "./constants";
import { attachDiagState, deviceIdentity, log, readFdBytes } from "./diag";
import { setWindowControl, stopAttachWindow } from "./auto-online";
import { msgText, shrinkEntryDeep } from "./event-projection";
import { modelPreferences } from "./config-bridge";
import { canShareSession, previewTarget, readSessionHeaderLine, sessionIdFromPath, sessionProjects } from "./session-files";
import { sessionProjectKey } from "./config-io";
import { sessionFileStamp, sessionContentTag, sessionFileRevision } from "./read-file";

/** Overridable in tests: returns the pi package to use official SessionManager / branch summary, or null for explicit fallback paths. */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi package unavailable:", e?.message);
    return null;
  }
}

export function bridgeParseSessionFile(bridge: any, p: string, cur: string | null): any {
  let fd: any = null;
  try {
    const st = fs.statSync(p);
    const HEAD = Math.min(st.size, 256 * 1024);
    const TAIL = st.size > HEAD ? Math.min(65536, st.size - HEAD) : 0;
    fd = fs.openSync(p, "r");
    let text: string;
    if (st.size <= HEAD + TAIL) {
      // Head + tail covers the entire file (<= 320 KB): read once so concatenation can't split/drop a boundary line.
      text = readFdBytes(fd, st.size).toString("utf8");
    } else {
      const headBuf = Buffer.alloc(HEAD);
      fs.readSync(fd, headBuf, 0, HEAD, 0);
      text = headBuf.toString("utf8");
      const tailBuf = Buffer.alloc(TAIL);
      fs.readSync(fd, tailBuf, 0, TAIL, st.size - TAIL);
      const tailText = tailBuf.toString("utf8");
      // First segment of tail usually starts mid-line: discard the partial line before appending.
      const nl = tailText.indexOf("\n");
      text += "\n" + (nl >= 0 ? tailText.slice(nl + 1) : tailText);
    }
    let id: any = null;
    let created: any = null;
    let name: any = null;
    let firstUser: any = null;
    let parentSession: string | null = null;
    let msgCount = 0;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let e: any;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "session") {
        id = e.id;
        created = e.timestamp;
        // Header parentSession is the authoritative fork parent pointer written by pi and our cold fork.
        if (typeof e.parentSession === "string" && e.parentSession) parentSession = e.parentSession.replace(/\\/g, "/");
      }
      else if (e.type === "message") {
        msgCount++;
        if (!firstUser && e.message && e.message.role === "user") { const t = msgText(e.message).trim(); if (t) firstUser = t; }
      } else if (e.type === "session_info" && e.name) { name = String(e.name).trim(); }
    }
    if (typeof id !== "string" || !id) return null;
    const self = p.replace(/\\/g, "/");
    return {
      id,
      path: self,
      name: name || null,
      firstMessage: firstUser ? String(firstUser).slice(0, 80) : null,
      created: created || null,
      modified: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      messageCount: msgCount,
      // Only truncated when a middle slice was skipped (avoids marking 256-320 KB files as truncated).
      truncated: st.size > HEAD + TAIL,
      parentSession,
      current: !!cur && cur === self,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}

export function bridgeCmdGetForkMessages(bridge: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const entries = sm && typeof sm.getBranch === "function"
    ? sm.getBranch()
    : sm && typeof sm.getEntries === "function"
      ? sm.getEntries()
      : null;
  if (!Array.isArray(entries)) return { messages: [] };
  const out: any[] = [];
  for (const e of entries) {
    if (e && e.type === "message" && e.message && e.message.role === "user") {
      const t = msgText(e.message).trim();
      if (t) out.push({ entryId: e.id, text: t.slice(0, 120) });
    }
  }
  return { messages: out };
}

/** Session tree. Defaults to lightweight entry summaries (id/parentId/type/timestamp/role/preview/customType)
 *  so large sessions stay under the frame limit; args.full=true returns full entries (images degraded). */
export function bridgeCmdGetTree(bridge: any, args?: any) {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getTree !== "function") return { tree: [], leafId: null };
  let r: any = null;
  try { r = sm.getTree(); } catch (e: any) { return { tree: [], leafId: null, error: e?.message }; }
  const raw = Array.isArray(r) ? r : (r && r.tree) || [];
  const leafId = r && r.leafId !== undefined ? r.leafId : (typeof sm.getLeafId === "function" ? sm.getLeafId() : null);
  const full = !!(args && args.full);
  const lite = (e: any) => {
    if (!e || typeof e !== "object") return e;
    const o: any = { id: e.id, parentId: e.parentId ?? null, type: e.type, timestamp: e.timestamp };
    const m = e.type === "message" ? e.message : null;
    if (m && m.role) o.role = m.role;
    if (e.customType) o.customType = e.customType;
    const text = m ? msgText(m) : typeof e.summary === "string" ? e.summary : e.type === "custom_message" ? msgText(e) : "";
    if (text) o.preview = text.trim().slice(0, 120);
    return o;
  };
  // Rebuild nodes iteratively (avoid mutating pi's objects and avoid stack overflow on long branches)
  const tree: any[] = [];
  const byId = new Map<string, any>();
  const st: { list: any[]; i: number; dest: any[] }[] = [{ list: raw, i: 0, dest: tree }];
  while (st.length) {
    const top = st[st.length - 1];
    if (top.i >= top.list.length) { st.pop(); continue; }
    const nd = top.list[top.i++];
    if (!nd || typeof nd !== "object") continue;
    const node: any = { ...nd, entry: full ? shrinkEntryDeep(nd.entry) : lite(nd.entry), children: [] };
    top.dest.push(node);
    const id = nd.entry && nd.entry.id ? String(nd.entry.id) : null;
    if (id) byId.set(id, node);
    if (Array.isArray(nd.children) && nd.children.length) st.push({ list: nd.children, i: 0, dest: node.children });
  }
  // Active path (root -> leaf entry id chain), computed server-side since pi's get_tree omits it
  const path: string[] = [];
  const onPath = new Set<string>();
  let cur: any = leafId ? byId.get(String(leafId)) : null;
  let guard = 0;
  while (cur && guard++ < 1000000) {
    const id = String(cur.entry.id);
    path.push(id);
    onPath.add(id);
    const pid = cur.entry.parentId;
    cur = pid ? byId.get(String(pid)) : null;
  }
  path.reverse();
  for (const [id, node] of byId) node.onPath = onPath.has(id);
  return { tree, leafId: leafId ?? null, path };
}

/** pi session directory (base for path jail) */
export function bridgeSessionDir(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
    return dir && fs.existsSync(dir) ? path.resolve(dir) : null;
  } catch {
    return null;
  }
}

/** One Pi process belongs to one workspace. Flat custom folders can
 * contain unrelated projects, even when both are individually shared. */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "Could not determine the session directory");
  if (typeof p !== "string" || !p || /[\x00-\x1f\x7f]/.test(p) || !path.isAbsolute(p) || !/\.jsonl$/i.test(p)) {
    throw new RemoteError("bad_args", "An absolute JSONL session path is required");
  }
  const abs = path.resolve(p);
  const key = (dir: any) => sessionProjectKey(dir, bridge.platform);
  const bound = key(base);
  const denied = () => new RemoteError("not_found", "This session is not shared");
  if (!bound || key(path.dirname(abs)) !== bound) {
    throw new RemoteError("bad_args", "Session path is out of bounds");
  }
  const allowed = sessionProjects(bridge);
  const cwd = key(previewTarget(bridge, {}));
  if (!cwd || (allowed && !allowed.has(cwd))) throw denied();
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.nlink !== 1 || key(fs.realpathSync.native(abs)) !== key(abs)) throw denied();
    const header = readSessionHeaderLine(abs, "Switch");
    if (key(header.cwd) !== cwd) throw denied();
    if (!/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(header.id) ||
        (allowed && header.id !== sessionIdFromPath(abs))) {
      throw new RemoteError("session_switched", "The selected session file has changed");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    if (e?.code === "EACCES" || e?.code === "EPERM") throw new RemoteError("fs_denied", "Access to this session was denied");
    throw denied();
  }
  return abs;
}

/** Recheck both the identity and the source file after waiting for an
 * active reply to stop. Even a valid replacement in this project is not
 * the session the user selected. */
function switchRevision(bridge: any, file: string) {
  try {
    const stamp = sessionFileStamp(fs.lstatSync(file, { bigint: true }));
    const tag = sessionContentTag(bridge.accountAck(), !!bridge.deviceKey || bridge.relayAuth === "key");
    return sessionFileRevision(file, stamp, tag);
  } catch { throw new RemoteError("session_switched", "The selected session file has changed"); }
}

/** Lightweight session resolver (id or name -> path): match filenames first, then bounded content scan */
export function bridgeResolveSession(bridge: any, q: string): any {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  if (!dir || !fs.existsSync(dir)) return null;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith(".jsonl"))
      .map(entry => entry.name);
  } catch { return null; }
  const matches = names.filter(f => f.replace(/\.jsonl$/, "") === q || f === q || sessionIdFromPath(f) === q);
  if (matches.length > 1) {
    throw new RemoteError("session_switched", "More than one file has this session ID. Check the files on the device.");
  }
  if (matches.length === 1) {
    const file = bridge.jailSessionPath(path.join(dir, matches[0]));
    const header = readSessionHeaderLine(file, "Switch");
    if (sessionIdFromPath(matches[0]) === q && header.id !== q) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { path: file.replace(/\\/g, "/") };
  }
  // Name lookup: scan only the most recent NAME_SCAN_FILES sessions to avoid blocking the command channel.
  try {
    const ents = names
      .map((f: string) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a: any, b: any) => b.m - a.m)
      .slice(0, NAME_SCAN_FILES);
    for (const ent of ents) {
      let file;
      try { file = bridge.jailSessionPath(path.join(dir, ent.f)); } catch { continue; }
      const one = bridge.parseSessionFile(file, null);
      if (one && one.name === q) return one;
    }
  } catch {}
  return null;
}

function sessionNodeId(value: unknown): value is string {
  return typeof value === "string" && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(value);
}

function currentSessionNode(sm: any, id: string) {
  const entry = typeof sm.getEntry === "function" ? sm.getEntry(id) :
    sm.getEntries?.()?.find((e: any) => e?.id === id);
  if (!entry || entry.id !== id) throw new RemoteError("not_found");
  return entry;
}

/** Normalize session-op args: **remote commands and manual /pi-remote share one path** so defaults/validation never drift. */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: bridge.jailSessionPath(a.parentSession) } : {};
  if (kind === "switch_session") {
    if ((a.sessionPath !== undefined && a.path !== undefined && a.sessionPath !== a.path) ||
        (a.sessionId !== undefined && a.id !== undefined && a.sessionId !== a.id) ||
        [a.sessionId, a.id, a.sessionPath, a.path].some(x => x !== undefined && (typeof x !== "string" || !x.trim()))) {
      throw new RemoteError("bad_args", "Conflicting or invalid session selectors");
    }
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "Choose a session to switch to.");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "The session is unavailable.");
      p = hit.path;
    }
    const sessionPath = bridge.jailSessionPath(p);
    const requested = a.sessionId ?? a.id;
    if (requested && readSessionHeaderLine(sessionPath, "Switch").id !== requested) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { sessionPath };
  }
  if (kind === "fork") {
    if ((a.entryId !== undefined && !sessionNodeId(a.entryId)) ||
        (a.position !== undefined && a.position !== "at" && a.position !== "before")) throw new RemoteError("bad_args");
    let entryId = a.entryId ? String(a.entryId) : "";
    if (!entryId) {
      const ms = bridge.cmdGetForkMessages().messages;
      if (!ms.length) throw new RemoteError("not_found", "No user message in session to fork");
      entryId = ms[ms.length - 1].entryId; // Default to the last user message
    }
    const out: any = { entryId };
    if (a.position === "at" || a.position === "before") out.position = a.position;
    return out;
  }
  if (kind === "navigate_tree") {
    if ((a.targetId !== undefined && !sessionNodeId(a.targetId)) || (a.entryId !== undefined && !sessionNodeId(a.entryId)) ||
        (a.targetId && a.entryId && a.entryId !== a.targetId)) throw new RemoteError("bad_args");
    let targetId = a.targetId || a.entryId || "";
    if (!targetId) {
      // Default to current leaf when omitted
      const leaf = bridge.ctx?.sessionManager?.getLeafId?.();
      if (!sessionNodeId(leaf)) throw new RemoteError("bad_args", "navigate_tree requires targetId (use get_tree to get node ids)");
      targetId = leaf;
    }
    const out: any = { targetId };
    // Matches pi navigateTree(targetId, {summarize}); only generate a summary when explicitly true.
    if (a.summarize === true) out.summarize = true;
    return out;
  }
  if (kind === "clone") return {};
  throw new RemoteError("unsupported", "Unsupported operation: " + kind);
}

/** Stop any active reply before switching sessions or jumping tree. No-op when idle.
 *  Uses cmdAbort (up to 10s wait); throws busy if still streaming. Refuses to jump during compaction. */
export async function bridgeSettleBeforeSessionOp(bridge: any, kind: string): Promise<void> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi is compacting context; cannot navigate");
  }
  if (bridge.isIdleNow()) return;
  await bridge.cmdAbort();
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "Session is still streaming; did not switch");
}

/** ================= Session operations: execute directly without local confirmation ================= */
/** Remote commands match local terminal commands directly via SessionManager (newSession / setSessionFile /
 *  createBranchedSession / branch). Calling them from WebSocket callbacks does not deadlock and updates runtime state.
 *  Because these do NOT emit session_start, callers must rebind the room and push a fresh snapshot afterward. */
/** Locate pi's public navigateTree (prefer ExtensionCommandContext; event/WS contexts in pi 1.3 omit it, returning null for manual fallback). */
export function bridgeResolveNavigateTree(bridge: any, commandCtx?: any): ((targetId: string, options?: any) => Promise<any>) | null {
  let ctxSm: any = null;
  try { ctxSm = bridge.ctx && bridge.ctx.sessionManager; } catch {}
  const owners: any[] = [commandCtx, bridge.ctx, ctxSm, bridge.pi];
  for (const owner of owners) {
    if (!owner) continue;
    try {
      if (typeof owner.navigateTree === "function") {
        return (targetId: string, options?: any) => owner.navigateTree(targetId, options);
      }
      const session = owner.session || owner.agentSession;
      if (session && typeof session.navigateTree === "function") {
        return (targetId: string, options?: any) => session.navigateTree(targetId, options);
      }
    } catch {
      // Getter may throw when runtime is stale: try next candidate
    }
  }
  return null;
}

/** Map pi navigateTree errors to protocol codes without masking missing-model errors as internal. */
export function bridgeNavigateTreeError(bridge: any, e: any): RemoteError {
  if (e instanceof RemoteError) return e;
  const msg = String((e && e.message) || e || "Unknown error");
  if (/no model/i.test(msg)) return new RemoteError("no_model", "No model selected in pi, so a branch summary cannot be generated; use direct navigation instead");
  if (/not found/i.test(msg)) return new RemoteError("not_found", "Target node for navigation not found");
  if (/wait for the current|compaction|navigat.*finish|streaming/i.test(msg)) return new RemoteError("busy", msg);
  if (/abort|cancel/i.test(msg)) return new RemoteError("timeout", "Branch summary aborted; did not navigate");
  return new RemoteError("internal", "Jump failed: " + msg);
}

function branchLastModelMeta(branch: any[]): { lastModel: { provider?: string; modelId: string } | null; lastThinkingLevel: string | null } {
  let lastModel: { provider?: string; modelId: string } | null = null;
  let lastModelChange: { provider?: string; modelId: string } | null = null;
  let lastThinkingLevel: string | null = null;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "model_change") {
      const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
      const modelId = typeof entry.modelId === "string" ? entry.modelId.trim() : typeof entry.model === "string" ? entry.model.trim() : "";
      if (modelId) {
        const next = provider ? { provider, modelId } : { modelId };
        lastModelChange = next;
        lastModel = next;
      }
    } else if (entry.type === "thinking_level_change") {
      const lvl = typeof entry.thinkingLevel === "string" ? entry.thinkingLevel.trim() : typeof entry.level === "string" ? entry.level.trim() : "";
      if (lvl) lastThinkingLevel = lvl;
    } else if (entry.type === "message" && entry.message && entry.message.role === "assistant") {
      const msg = entry.message;
      const modelId = typeof msg.modelId === "string" ? msg.modelId.trim() : typeof msg.model === "string" ? msg.model.trim() : "";
      let provider = typeof msg.provider === "string" ? msg.provider.trim() : "";
      if (!provider && modelId && lastModelChange && lastModelChange.modelId === modelId && lastModelChange.provider) {
        provider = lastModelChange.provider;
      }
      if (modelId) lastModel = provider ? { provider, modelId } : { modelId };
      const msgThinking = typeof msg.thinkingLevel === "string" ? msg.thinkingLevel.trim() : "";
      if (msgThinking) lastThinkingLevel = msgThinking;
    }
  }
  return { lastModel, lastThinkingLevel };
}

function resolveRegistryModel(bridge: any, provider?: string, modelId?: string): any {
  if (!modelId) return null;
  const mr = bridge.ctx && bridge.ctx.modelRegistry;
  if (!mr) return null;
  if (provider && typeof mr.find === "function") {
    try {
      const hit = mr.find(provider, modelId);
      if (hit) return hit;
    } catch {}
  }
  const lists: any[][] = [];
  try { if (typeof mr.getAvailable === "function") lists.push(mr.getAvailable() || []); } catch {}
  try { if (typeof mr.getAll === "function") lists.push(mr.getAll() || []); } catch {}
  for (const list of lists) {
    for (const m of list) {
      if (!m) continue;
      const mId = String(m.modelId || m.id || "");
      const mProv = String(m.provider || "");
      if (provider ? (mProv === provider && mId === modelId) : mId === modelId) return m;
    }
  }
  return null;
}

async function applySessionModelAfterOp(bridge: any, kind: string, sm: any): Promise<void> {
  if (kind !== "new_session" && kind !== "switch_session") return;
  if (!bridge.pi || typeof bridge.pi.setModel !== "function") return;
  let desiredModel: { provider?: string; modelId: string } | null = null;
  let desiredThinking: string | null = null;
  const defaults = modelPreferences(bridge);
  const defaultDef = defaults.defaultModel
    ? { provider: defaults.defaultModel.provider, modelId: defaults.defaultModel.id }
    : null;
  const defaultThinking = defaults.defaultThinkingLevel ?? null;

  if (kind === "new_session") {
    desiredModel = defaultDef;
    desiredThinking = defaultThinking;
  } else if (kind === "switch_session") {
    const branch = sm && typeof sm.getBranch === "function" ? bridge.safeRead(() => sm.getBranch(), []) || [] : [];
    const meta = branchLastModelMeta(branch);
    desiredModel = meta.lastModel || defaultDef;
    desiredThinking = meta.lastThinkingLevel || (!meta.lastModel ? defaultThinking : null);
  }

  let target = desiredModel ? resolveRegistryModel(bridge, desiredModel.provider, desiredModel.modelId) : null;
  if (!target && kind === "switch_session" && desiredModel !== defaultDef && defaultDef) {
    target = resolveRegistryModel(bridge, defaultDef.provider, defaultDef.modelId);
  }
  if (target) {
    const cur = bridge.ctx ? bridge.ctx.model : null;
    const sameModel = cur && String(cur.provider || "") === String(target.provider || "") && String(cur.modelId || cur.id || "") === String(target.modelId || target.id || "");
    if (!sameModel) {
      try { await bridge.pi.setModel(target); } catch (e: any) { log("Failed to apply model after session switch (ignored):", e?.message); }
    }
  }
  if (desiredThinking && typeof bridge.pi.setThinkingLevel === "function") {
    try {
      const curLvl = typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
      if (curLvl !== desiredThinking) await bridge.pi.setThinkingLevel(desiredThinking);
    } catch (e: any) {
      log("Failed to apply thinking level after session switch (ignored):", e?.message);
    }
  }
}

export async function bridgeRunSessionOp(bridge: any, kind: string, args: any, commandCtx?: any): Promise<any> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi is compacting context; cannot navigate");
  }
  const opArgs = bridge.normalizeOpArgs(kind, args || {});
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "Current context is unavailable (runtime may be stale). Please try again.");
  const access = bridge.shareGeneration || 0;
  const socket = bridge.ws;
  const room = bridge.roomId;
  const generation = bridge.gen;
  const nodeId = kind === "fork" ? opArgs.entryId : kind === "navigate_tree" ? opArgs.targetId : null;
  // Validate before interrupting a live reply. A missing "before" target
  // must never turn into a new empty session.
  const selected = nodeId ? currentSessionNode(sm, nodeId) : null;
  const parentId = selected?.parentId, selectedType = selected?.type;
  const user = selectedType === "message" && selected?.message?.role === "user";
  const forkBefore = kind === "fork" && (opArgs.position ?? (user ? "before" : "at")) === "before";
  const forkText = forkBefore && user ? msgText(selected.message).trim() || null : null;
  if (forkText && !commandCtx) {
    // A successful fork must return the complete draft, or the user can
    // mistake an oversized result for a failed operation and retry it.
    const bytes = PROTOCOL.limits.roomCommandBytes - 64 * 1024;
    if (forkText.length > bytes || (forkText.length * 6 > bytes && Buffer.byteLength(JSON.stringify(forkText)) > bytes)) {
      throw new RemoteError("payload_too_large");
    }
  }
  const target = opArgs.sessionPath || opArgs.parentSession;
  const revision = target && switchRevision(bridge, target);
  if (kind === "switch_session" && args?.fileRevision !== undefined && args.fileRevision !== revision) {
    throw new RemoteError("revision_conflict", "The selected session changed. Refresh the list and try again.");
  }
  await bridge.settleBeforeSessionOp(kind);
  if (generation !== bridge.gen || sm !== bridge.ctx?.sessionManager || room !== bridge.roomId || (!commandCtx && (socket !== bridge.ws ||
      access !== (bridge.shareGeneration || 0) || !canShareSession(bridge)))) {
    throw new RemoteError("session_switched", "The target session is no longer shared.");
  }
  if (selected) {
    const current = currentSessionNode(sm, nodeId);
    if (current.parentId !== parentId || current.type !== selectedType) throw new RemoteError("session_switched");
  }
  const before = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  const norm = (p: any) => (p ? String(p).replace(/\\/g, "/") : null);
  const readSessionId = () => {
    const sid = bridge.safeRead(() => (typeof sm.getSessionId === "function" ? sm.getSessionId() : null), null);
    return sid ? String(sid) : null;
  };

  if (kind === "navigate_tree" && opArgs.summarize) {
    // Prefer pi's public navigateTree (fires session_before_tree / session_tree hooks like /tree); fall back when unavailable.
    const navigate = bridge.resolveNavigateTree(commandCtx);
    if (navigate) {
      bridge.snapshotPreSwitchContext(sm);
      let result: any;
      try {
        result = await navigate(opArgs.targetId, { summarize: true });
      } catch (e: any) {
        throw bridge.navigateTreeError(e);
      }
      if (result && result.cancelled) {
        // An aborted summary is not a user cancellation: preserve timeout semantics instead of claiming success.
        if (result.aborted) throw new RemoteError("timeout", "Branch summary aborted; did not navigate");
        return { ok: true, cancelled: true, kind, sessionFile: norm(before), summarize: true, summary: false };
      }
      bridge.markSessionContextDirty(commandCtx);
      // Successful branch switch bumps epoch via session_tree event in forward; don't bump twice.
      const entry = result && result.summaryEntry;
      const details = entry && entry.details;
      const out: any = {
        ok: true,
        cancelled: false,
        kind,
        sessionFile: norm(before),
        sessionId: readSessionId(),
        summarize: true,
        summary: !!(entry && typeof entry.summary === "string" && entry.summary),
      };
      if (entry && typeof entry.summary === "string") out.summaryChars = entry.summary.length;
      if (details && Array.isArray(details.readFiles)) out.readFiles = details.readFiles.length;
      if (details && Array.isArray(details.modifiedFiles)) out.modifiedFiles = details.modifiedFiles.length;
      return out;
    }
    // Fallback: public navigateTree unavailable; matches AgentSession summary logic atomically without hooks.
    const extra = await bridge.navigateTreeWithSummary(opArgs.targetId, commandCtx);
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: norm(before), sessionId: readSessionId(), summarize: true, ...extra };
  }

  if (target && (bridge.jailSessionPath(target) !== target || switchRevision(bridge, target) !== revision)) {
    throw new RemoteError("session_switched", "The selected session file has changed");
  }
  bridge.snapshotPreSwitchContext(sm);
  let newFile: string | null = null;
  if (kind === "new_session") {
    const r = sm.newSession(opArgs.parentSession ? { parentSession: opArgs.parentSession } : {});
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "switch_session") {
    sm.setSessionFile(opArgs.sessionPath);
    newFile = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "fork") {
    // Official fork semantics: position==="before" (or default for user messages) branches at parentId and prefills text;
    // position==="at" (or default for non-user entries) branches at the selected entry without prefilling text.
    if (forkBefore) {
      const r = parentId
        ? sm.createBranchedSession(parentId)
        : sm.newSession(before ? { parentSession: before } : {});
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    } else {
      const r = sm.createBranchedSession(opArgs.entryId);
      newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
    }
  } else if (kind === "clone") {
    // pi RPC clone: duplicate the active branch into a new session via createBranchedSession(leaf).
    const leaf = typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
    if (!leaf) throw new RemoteError("not_found", "Current session is empty; cannot clone");
    const r = sm.createBranchedSession(leaf);
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "navigate_tree") {
    sm.branch(opArgs.targetId); // Same session; move active leaf to target node
  } else {
    throw new RemoteError("unsupported", "Unsupported operation: " + kind);
  }

  bridge.markSessionContextDirty(commandCtx);
  const beforeN = norm(before);
  const afterN = norm(newFile);

  if (kind === "navigate_tree") {
    // Branch switch: same room id and file, completely new contents -> bump epoch so relay resets and re-seeds
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: beforeN, sessionId: readSessionId() };
  }

  // Session switch: align target model first (restore last model for existing session, default for new), then close old room and rebind
  try {
    await applySessionModelAfterOp(bridge, kind, sm);
  } catch (e: any) {
    log("Failed to align model after session switch (ignored):", e?.message);
  }
  if (beforeN && afterN && beforeN !== afterN) {
    bridge.flushPending();
    bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  }
  try {
    bridge.bindSession(bridge.ctx, { preserveContextDirty: true });
  } catch (e: any) {
    log("Failed to rebind after session switch:", e?.message);
  }
  const out: any = { ok: true, cancelled: false, kind, sessionFile: afterN || beforeN, sessionId: readSessionId() };
  if (kind === "fork" && forkText) out.text = forkText;
  return out;
}

/** Navigate tree and summarize the abandoned branch (fallback path when resolveNavigateTree() returns null).
 *  Uses collectEntriesForBranchSummary + generateBranchSummary + SessionManager.branchWithSummary directly.
 *  Known difference: does not fire session_before_tree / session_tree hooks, and keeps the leaf on the selected node. */
export async function bridgeNavigateTreeWithSummary(bridge: any, targetId: string, commandCtx?: any): Promise<any> {
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getLeafId !== "function" || typeof sm.branchWithSummary !== "function" || typeof sm.getEntry !== "function") {
    throw new RemoteError("not_ready", "Navigation with summary is not supported in the current context");
  }
  const target = bridge.safeRead(() => sm.getEntry(targetId), null);
  if (!target) throw new RemoteError("not_found", "Target node for navigation not found: " + targetId);
  const oldLeaf = bridge.safeRead(() => sm.getLeafId(), null);
  if (oldLeaf && String(oldLeaf) === String(targetId)) return { summary: false, noop: true };

  const pkg = await bridge.loadPiPackage();
  const collect = pkg && typeof pkg.collectEntriesForBranchSummary === "function" ? pkg.collectEntriesForBranchSummary : null;
  const generate = pkg && typeof pkg.generateBranchSummary === "function" ? pkg.generateBranchSummary : null;
  if (!collect || !generate) {
    throw new RemoteError("unsupported", "This pi version lacks branch summary APIs (requires collectEntriesForBranchSummary / generateBranchSummary); upgrade pi or use direct navigation instead");
  }
  let entries: any[] = [];
  try {
    const prep = collect(sm, oldLeaf, targetId);
    entries = prep && Array.isArray(prep.entries) ? prep.entries : [];
  } catch (e: any) {
    throw new RemoteError("internal", "Failed to collect branch entries for summary: " + String((e && e.message) || e));
  }
  if (!entries.length) {
    // Nothing to summarize: still jump, returning summary:false.
    bridge.snapshotPreSwitchContext(sm);
    try { sm.branch(targetId); } catch (e: any) {
      throw new RemoteError("internal", "Jump failed: " + String((e && e.message) || e));
    }
    bridge.markSessionContextDirty(commandCtx);
    return { summary: false, noop: false };
  }

  const model = bridge.ctx ? bridge.ctx.model : null;
  if (!model) throw new RemoteError("no_model", "No model selected in pi, so a branch summary cannot be generated; use direct navigation instead");

  // Resolve auth through modelRegistry like pi internals; fall back to provider env vars.
  let auth: any = {};
  try {
    const registry: any = bridge.ctx ? bridge.ctx.modelRegistry : null;
    if (registry && typeof registry.getApiKeyAndHeaders === "function") {
      const resolved = await registry.getApiKeyAndHeaders(model);
      if (resolved && resolved.ok) auth = resolved;
    }
  } catch (e: any) {
    log("Failed to fetch auth for branch summary (continuing with env vars):", e?.message);
  }

  // Relay summarize timeout is 120s; leave 10s margin and abort without writing a summary on timeout.
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 110000);
  if (timer.unref) timer.unref();
  let result: any = null;
  try {
    result = await generate(entries, {
      model,
      apiKey: auth.apiKey,
      headers: auth.headers,
      env: auth.env,
      signal: ac.signal,
    });
  } catch (e: any) {
    if (ac.signal.aborted) throw new RemoteError("timeout", "Branch summary timed out; did not navigate");
    throw new RemoteError("internal", "Failed to generate branch summary: " + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  if (ac.signal.aborted || (result && result.aborted)) throw new RemoteError("timeout", "Branch summary aborted; did not navigate");
  if (result && result.error) throw new RemoteError("internal", "Failed to generate branch summary: " + String(result.error));
  const summary = String((result && result.summary) || "").trim();
  if (!summary) throw new RemoteError("internal", "Branch summary is empty; did not navigate");

  bridge.snapshotPreSwitchContext(sm);
  try {
    sm.branchWithSummary(targetId, summary, {
      readFiles: Array.isArray(result.readFiles) ? result.readFiles : [],
      modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles : [],
    }, false, result.usage);
  } catch (e: any) {
    throw new RemoteError("internal", "Failed to write branch summary: " + String((e && e.message) || e));
  }
  bridge.markSessionContextDirty(commandCtx);
  return {
    summary: true,
    summaryChars: summary.length,
    readFiles: Array.isArray(result.readFiles) ? result.readFiles.length : 0,
    modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles.length : 0,
  };
}

/** Manual /pi-remote command: shares runSessionOp with remote commands for identical behavior */
export async function bridgeRunManualOp(bridge: any, manualArgs: string, cmdCtx: any): Promise<any> {
  const m = String(manualArgs || "").trim();
  if (!m) {
    bridge.notifySafe(cmdCtx, `Usage: /pi-remote [status | online | offline | new | switch <path> | fork [entryId] | goto <entryId>]`, "warning");
    return { ok: false, error: "Missing arguments" };
  }
  const sp = m.split(/\s+/);
  const kind = sp[0];
  const rest = sp.slice(1).join(" ").trim();
  try {
    if (kind === "status") {
      const idn = deviceIdentity(process.env, bridge.platform);
      const attach = attachDiagState(process.env, Date.now());
      const connState = bridge.authed ? "online" : bridge.connected ? "authenticating" : "offline";
      const attachState = attach.active ? "attach window open" : "attach window closed";
      const summary = `Pi-Remote ${connState} · device ${idn.deviceName}${idn.deviceId ? ` (${idn.deviceId.slice(0, 8)})` : ""} · ${attachState} · relay ${relayUrlOf(process.env)}`;
      bridge.notifySafe(cmdCtx, summary, bridge.authed ? "info" : "warning");
      return { ok: true, status: connState, attach, device: idn, relay: relayUrlOf(process.env) };
    }
    if (kind === "online") {
      if (bridge.autoProfile?.autoAttach && !setWindowControl(process.env, "open")) {
        throw new Error("Could not resume this profile. Check your attach window and device settings.");
      }
      bridge.autoStopped = false;
      bridge.autoAttachLastAt = 0;
      bridge.evaluateGate("manual-online");
      bridge.notifySafe(cmdCtx, "Pi-Remote: connecting...", "info");
      return { ok: true };
    }
    if (kind === "offline") {
      const stopped = stopAttachWindow(process.env);
      bridge.autoStopped = !stopped.stopped || process.env.PI_REMOTE_ALWAYS_ONLINE === "1";
      bridge.suspendConnection();
      bridge.notifySafe(
        cmdCtx,
        stopped.stopped ? "Pi-Remote paused. Use /pi-remote online to resume." : "This session is offline. Check the other attach window separately.",
        "info",
      );
      return { ok: true, stopped };
    }
    // Pass ExtensionCommandContext to runSessionOp so /pi-remote goto uses public navigateTree and fires hooks.
    if (kind === "new" || kind === "new_session") return await bridge.runSessionOp("new_session", {}, cmdCtx);
    if (kind === "switch" || kind === "switch_session" || kind === "resume") {
      if (!rest) throw new Error("Usage: /pi-remote switch <sessionPath or session id>");
      return await bridge.runSessionOp("switch_session", { sessionPath: rest }, cmdCtx);
    }
    if (kind === "fork") return await bridge.runSessionOp("fork", { entryId: rest || undefined }, cmdCtx);
    if (kind === "goto" || kind === "navigate_tree") {
      if (!rest) throw new Error("Usage: /pi-remote goto <entryId>");
      return await bridge.runSessionOp("navigate_tree", { targetId: rest }, cmdCtx);
    }
    throw new Error("Usage: /pi-remote [status | online | offline | new | switch <path> | fork [entryId] | goto <entryId>]");
  } catch (e: any) {
    bridge.notifySafe(cmdCtx, String((e && e.message) || e), "error");
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function bridgeNotifySafe(bridge: any, ctx: any, text: string, level?: string) {
  const ui = (ctx && ctx.ui) || (bridge.ctx && bridge.ctx.ui);
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const r = ui.notify(text, level || "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}

export function bridgeNotifyRemote(bridge: any, text: string) {
  const ui = bridge.ctx && bridge.ctx.ui;
  if (!ui || typeof ui.notify !== "function") return;
  try {
    const short = text.length > 60 ? `${text.slice(0, 60)}…` : text;
    const r = ui.notify(`📱 Remote message: ${short}`, "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}
