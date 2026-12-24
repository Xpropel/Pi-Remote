import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { NAME_SCAN_FILES, PROTOCOL, RemoteError, relayUrlOf } from "./constants";
import { attachDiagState, caseInsensitivePaths, deviceIdentity, log, readFdBytes, samePath } from "./diag";
import { setWindowControl, stopAttachWindow } from "./auto-online";
import { msgText, shrinkEntryDeep } from "./event-projection";
import { settingsFilePath, settingsReadFile } from "./config-bridge";
import { SESSION_FILE_EXPORT_DEFAULT_BYTES, SESSION_FILE_EXPORT_MAX_BYTES, SESSION_FILE_TEXT_READ_MAX_BYTES, SESSION_INFO_NAME_MAX, activeSessionPathFromScan, appendSessionInfo, fallbackConversationText, formatBytes, normalizeSessionEntry, pathFromScan, readAllSync, readSessionFileStrict, readSessionHeaderLine, scanSessionFile, sessionIdFromPath, sessionFileError, sessionParentPathOf, writeAllSync } from "./session-files";
import type { SessionEntryMeta, SessionFileScan } from "./session-files";

/** Rename an unloaded session: append a pi-semantic session_info entry to the target .jsonl file.
 *  Does not switch sessions or rename the file/id; active sessions must use set_session_name (to keep the in-memory leaf in sync). */
export async function bridgeCmdRenameSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const name = String(args.name == null ? "" : args.name).replace(/[\r\n]+/g, " ").trim();
  if (!name) throw new RemoteError("bad_args", "rename_session_file requires name");
  if (name.length > SESSION_INFO_NAME_MAX) throw new RemoteError("bad_args", "Session name is too long (limit: " + SESSION_INFO_NAME_MAX + " chars)");
  const cur = bridge.currentSessionFile();
  if (cur && samePath(p, cur, bridge.platform)) {
    throw new RemoteError("bad_args", "Use set_session_name to rename the active session (cannot rename a file currently in use)");
  }

  // Pure file implementation: streaming scan extracts only header/leaf/previous name/message count without loading the whole file or pi package.
  const scan = scanSessionFile(p, "Rename");
  if (args.sessionId && args.sessionId !== scan.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  const headerId = String(scan.header.id);
  const cwd = String(scan.header.cwd || "");
  const previousName = scan.latestSessionName;
  const knownMessageCount = scan.messageCount;
  const entryId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const entry = {
    type: "session_info",
    id: entryId,
    parentId: scan.lastId,
    timestamp: new Date().toISOString(),
    name,
  };
  // Append a newline first if the file doesn't end with one, avoiding concatenating onto the previous JSON line.
  const prefix = scan.endsWithNewline ? "" : "\n";
  try {
    appendSessionInfo(p, scan.stat, prefix + JSON.stringify(entry) + "\n");
  } catch (e: any) {
    throw sessionFileError(e, "Rename");
  }

  // Immediate manifest update without waiting for SessionManager.list to rescan this directory.
  const one = bridge.parseSessionFile(p, null) || {};
  const row = normalizeSessionEntry({
    ...one,
    id: headerId,
    path: p,
    cwd,
    name,
    messageCount: knownMessageCount != null ? knownMessageCount : one.messageCount,
    updatedAt: Date.now(),
  }, cwd || bridge.cwd || "", bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  return {
    ok: true,
    id: headerId,
    sessionPath: p.replace(/\\/g, "/"),
    name,
    previousName: previousName || null,
    entryId,
    session: row || null,
  };
}

/** Export an unloaded session directly from disk. JSONL verbatim; text converts from that file's active leaf.
 *  Fails explicitly over size caps instead of returning a truncated export. */
export async function bridgeCmdExportSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const format = args.format === "jsonl" ? "jsonl" : args.format === "text" || args.format == null ? "text" : "";
  if (!format) throw new RemoteError("bad_args", "export_session_file format must be text or jsonl");
  const requested = Number(args.maxBytes);
  const maxBytes = Math.max(16 * 1024, Math.min(
    SESSION_FILE_EXPORT_MAX_BYTES,
    Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : SESSION_FILE_EXPORT_DEFAULT_BYTES,
  ));
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, "Export"); }
  if (format === "jsonl" && st.size > maxBytes) {
    throw new RemoteError("payload_too_large", "Session file is " + formatBytes(st.size) + ", exceeding the JSONL export limit of " + formatBytes(maxBytes) + ". Open " + p + " on the host or raise the export limit (up to " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + ").");
  }
  if (format === "text" && st.size > SESSION_FILE_TEXT_READ_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "Session file is " + formatBytes(st.size) + ", exceeding the text export read limit of " + formatBytes(SESSION_FILE_TEXT_READ_MAX_BYTES) + ". Open " + p + " on the host or use JSONL instead (limit: " + formatBytes(maxBytes) + ").");
  }

  const info = readSessionFileStrict(p, "Export");
  if (args.sessionId && args.sessionId !== info.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  let text = "";
  if (format === "jsonl") {
    text = info.text;
  } else {
    const pkg = await bridge.loadPiPackage();
    if (pkg && typeof pkg.buildSessionContext === "function" && typeof pkg.convertToLlm === "function" && typeof pkg.serializeConversation === "function") {
      try {
        const ctx = pkg.buildSessionContext(info.entries, info.entries.length ? info.entries[info.entries.length - 1].id : null);
        text = String(pkg.serializeConversation(pkg.convertToLlm(ctx.messages || [])) || "");
      } catch (e: any) {
        log("pi session text conversion failed; falling back to built-in converter:", e?.message);
        text = fallbackConversationText(info.entries);
      }
    } else {
      text = fallbackConversationText(info.entries);
    }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new RemoteError("payload_too_large", "Export result is " + formatBytes(bytes) + ", exceeding the limit of " + formatBytes(maxBytes) + ". Raise maxBytes (up to " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + ") or export on the host.");
  }
  return {
    format,
    sessionId: String(info.header.id),
    sessionPath: p.replace(/\\/g, "/"),
    text,
    chars: text.length,
    bytes,
    totalBytes: st.size,
    truncated: false,
  };
}

/** Cold fork: pure file implementation copying the root->leaf active branch into a new session file.
 *  Does not launch pi, alter the active session, or depend on the pi package; streams the source file without buffering full bodies. */
export async function bridgeCmdForkSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const targetDir = path.dirname(p);
  const entryId = typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (args.position != null && args.position !== "at" && args.position !== "before") {
    throw new RemoteError("bad_args", "fork_session_file position must be at or before");
  }
  const position: "at" | "before" | undefined = args.position === "before" ? "before" : args.position === "at" ? "at" : undefined;

  // Strictly scan source first so corrupt lines, missing headers, escapes, or permission errors fail cleanly before creating any file.
  const scan = scanSessionFile(p, "Fork", { entries: true });
  if (args.sessionId && args.sessionId !== scan.header.id) {
    throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  let pathEntries: SessionEntryMeta[];
  let allowEmptyBefore = false;
  if (entryId) {
    const entry = scan.byId ? scan.byId.get(entryId) : null;
    if (!entry) throw new RemoteError("not_found", "Fork node not found: " + entryId);
    if (position === "before") {
      allowEmptyBefore = true;
      pathEntries = entry.parentId ? pathFromScan(scan, entry.parentId) : [];
    } else {
      pathEntries = pathFromScan(scan, entry.id);
    }
  } else {
    pathEntries = activeSessionPathFromScan(scan);
  }

  if (!allowEmptyBefore) {
    if (!pathEntries.length) {
      const anyMessage = scan.byId
        ? [...scan.byId.values()].some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"))
        : false;
      if (!anyMessage) throw new RemoteError("bad_args", "This session has no user or assistant messages to fork");
      throw new RemoteError("bad_args", "This session has no active branch");
    }
    const canFork = pathEntries.some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"));
    if (!canFork) throw new RemoteError("bad_args", "This session has no user or assistant messages to fork");
  }

  const newFile = bridge.forkSessionFileReadOnly(p, targetDir, scan, pathEntries, { allowEmpty: allowEmptyBefore });
  // Re-verify the generated path stays within the allowed session jail.
  const safe = bridge.jailInactiveSessionPath(newFile);
  const created = readSessionHeaderLine(safe, "Read fork result");
  const one = bridge.parseSessionFile(safe, null) || {};
  const cwd = String(created.cwd || scan.header.cwd || bridge.cwd || "");
  const messageCount = pathEntries.filter((e) => e.type === "message").length;
  const row = normalizeSessionEntry({
    ...one,
    id: String(created.id),
    path: safe,
    cwd,
    messageCount,
    updatedAt: Date.now(),
  }, cwd, bridge.platform);
  if (row) {
    bridge.indexCache.set(row.id, row);
    bridge.enqueueManifest({ ids: [row.id], rows: [row] });
  }
  log("Cold fork completed:", p, "->", safe);
  return {
    ok: true,
    id: String(created.id),
    sessionPath: safe.replace(/\\/g, "/"),
    parentSession: p.replace(/\\/g, "/"),
    cwd,
    name: (row && row.name) || null,
    firstMessage: (row && row.firstMessage) || null,
    session: row || null,
  };
}

/** Pure-file cold fork: copies root->target following pi's createBranchedSession rules, stripping labels and relinking.
 *  First streaming pass built the id->{parentId,offset,length} index; copy line by line so peak memory is one entry.
 *  Fails explicitly if the source file is mutated or truncated mid-copy. */
export function bridgeForkSessionFileReadOnly(bridge: any, sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string {
  const byId = scan.byId;
  if (!byId) throw new RemoteError("internal", "Cold fork is missing streaming index");
  const pathEntries = customPath !== undefined ? customPath : activeSessionPathFromScan(scan);
  if (!pathEntries.length && !opts?.allowEmpty) throw new RemoteError("bad_args", "This session has no active branch");

  // Match pi: label entries on the branch aren't part of model context; record all labels and re-append
  // labels whose target remains on the active chain at the tail.
  const labels = scan.labels || new Map<string, { label: string; timestamp?: string }>();
  const kept: SessionEntryMeta[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let parentId: string | null = null;
  for (const entry of pathEntries) {
    if (entry.type === "label") {
      pendingLabelIds.push(entry.id);
      continue;
    }
    for (const lid of pendingLabelIds) replacementByLabelId.set(lid, entry.id);
    pendingLabelIds.length = 0;
    kept.push(entry);
    parentId = entry.id;
  }
  const pathIds = new Set(kept.map((e) => e.id));
  const extraLabels: any[] = [];
  for (const [targetId, label] of labels) {
    if (!pathIds.has(targetId)) continue;
    let lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    while (pathIds.has(lid)) lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    pathIds.add(lid);
    extraLabels.push({
      type: "label",
      id: lid,
      parentId,
      timestamp: label.timestamp || new Date().toISOString(),
      targetId,
      label: label.label,
    });
    parentId = lid;
  }

  const newId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const name = timestamp.replace(/[:.]/g, "-") + "_" + newId + ".jsonl";
  const newFile = path.join(dir, name);
  const header = {
    type: "session",
    version: Number(scan.header.version) || 3,
    id: newId,
    timestamp,
    cwd: scan.header.cwd || bridge.cwd || process.cwd(),
    parentSession: sourcePath,
  };
  let srcFd: any = null;
  let outFd: any = null;
  let created = false;
  try {
    srcFd = fs.openSync(sourcePath, "r");
    outFd = fs.openSync(newFile, "wx", 0o600);
    created = true;
    writeAllSync(outFd, JSON.stringify(header) + "\n");
    let nextParent: string | null = null;
    for (const meta of kept) {
      const buf = readAllSync(srcFd, meta.length, meta.offset);
      if (!buf) throw new RemoteError("internal", "Fork failed: source session was truncated during the operation (entry " + meta.id + ")");
      let entry: any;
      try { entry = JSON.parse(buf.toString("utf8")); } catch {
        throw new RemoteError("internal", "Fork failed: source session was modified or corrupted during the operation (near byte " + (meta.offset + 1) + ")");
      }
      if (!entry || entry.id !== meta.id) {
        throw new RemoteError("internal", "Fork failed: source session was modified during the operation (entry " + meta.id + " changed)");
      }
      const copy: any = { ...entry, parentId: nextParent };
      if (entry.type === "compaction") {
        if (entry.firstKeptEntryId === entry.id) copy.firstKeptEntryId = entry.id;
        else copy.firstKeptEntryId = replacementByLabelId.get(String(entry.firstKeptEntryId)) || entry.firstKeptEntryId;
      }
      writeAllSync(outFd, JSON.stringify(copy) + "\n");
      nextParent = meta.id;
    }
    for (const label of extraLabels) writeAllSync(outFd, JSON.stringify(label) + "\n");
    fs.fsyncSync(outFd);
  } catch (e: any) {
    // Close handle before deleting partial file (open files cannot be unlinked on Windows).
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    if (created) {
      try { fs.unlinkSync(newFile); } catch {}
    }
    throw sessionFileError(e, "Write new session");
  } finally {
    if (srcFd !== null) { try { fs.closeSync(srcFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
  return newFile;
}

/** Overridable in tests: returns the pi package to use official SessionManager / branch summary, or null for explicit fallback paths. */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi package unavailable:", e?.message);
    return null;
  }
}

export function bridgeCurrentSessionFile(bridge: any): string | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  return bridge.safeRead(() => (sm && typeof sm.getSessionFile === "function" && sm.getSessionFile() ? String(sm.getSessionFile()) : null), null);
}

/** Parse a single session file: head 256 KB + tail 64 KB.
 *  Tail scan is required because session_info (rename) entries usually land near the end of the file. */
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

/** ================= Read-only: session list / fork points / tree / stats (callable with event ctx) ================= */
export async function bridgeCmdListSessions(bridge: any, args: any) {
  // Prefer official API: SessionManager.list(cwd) (probe11: returns 10 accurate fields per item); fall back to fs scan.
  const sm0 = bridge.ctx && bridge.ctx.sessionManager;
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (pkg && pkg.SessionManager && typeof pkg.SessionManager.list === "function") {
      const dir = bridge.sessionDir();
      // Pi takes the project first, then the actual storage directory.
      // Omitting the latter can list another profile's default history.
      const list = dir ? (await pkg.SessionManager.list(bridge.cwd || process.cwd(), dir)) || [] : [];
      const cur0 = bridge.safeRead(() => {
        const file = sm0?.getSessionFile?.();
        return file ? path.resolve(file) : null;
      }, null);
      const limit2 = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
      let out2: any[] = list.map((x: any) => ({
        id: x.id,
        path: String(x.path).replace(/\\/g, "/"),
        name: x.name ?? null,
        firstMessage: x.firstMessage ? String(x.firstMessage).slice(0, 80) : null,
        created: x.created ?? null,
        modified: x.modified ?? null,
        size: null,
        messageCount: Number(x.messageCount) || 0,
        truncated: false,
        parentSession: sessionParentPathOf(x),
        current: samePath(x.path, cur0, bridge.platform),
      }));
      const q2 = args && args.query ? String(args.query).trim().toLowerCase() : "";
      if (args && args.namedOnly) out2 = out2.filter((x: any) => !!x.name);
      if (q2) out2 = out2.filter((x: any) => String(x.name || "").toLowerCase().includes(q2) || String(x.firstMessage || "").toLowerCase().includes(q2) || String(x.id || "").toLowerCase().includes(q2));
      return { sessions: out2.slice(0, limit2), total: list.length, matched: out2.length, sessionDir: dir, source: "SessionManager.list" };
    }
  } catch (e: any) {
    log("SessionManager.list unavailable; falling back to fs scan:", e?.message);
  }
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  // Single-file mode: used by resolveSession name lookup to avoid full readdir + stat
  if (args && typeof args.only === "string" && dir) {
    // Jail `only` as well so `../` cannot escape the session directory
    let p = "";
    try {
      p = bridge.jailSessionPath(path.join(dir, args.only));
    } catch {
      return { sessions: [], total: 0, sessionDir: dir };
    }
    const cur0 = sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null;
    const one = bridge.parseSessionFile(p, cur0);
    return { sessions: one ? [one] : [], total: one ? 1 : 0, sessionDir: dir };
  }
  // Default 30, hard cap 200 (previous 100/500 could synchronously read 500 * 256 KB = 128 MB)
  const limit = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
  // Stale runtime sessionManager getters can throw; read safely so directory listing can still succeed.
  const cur = bridge.safeRead(() => (sm && sm.sessionFile ? String(sm.sessionFile).replace(/\\/g, "/") : null), null);
  let out: any[] = [];
  let total = 0;
  if (dir && fs.existsSync(dir)) {
    let ents: any[] = [];
    try {
      ents = fs
        .readdirSync(dir, { withFileTypes: true })
        .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
        .map((e: any) => {
          try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
        })
        .filter(Boolean)
        .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
    } catch { ents = []; }
    total = ents.length;
    for (const ent of ents.slice(0, limit)) {
      const one = bridge.parseSessionFile(path.join(dir, ent.name), cur);
      if (one) out.push({ ...one, modified: new Date(ent.mtimeMs).toISOString() });
    }
  }
  // query / namedOnly filters (extension enhancement for UI picker search)
  const q = args && args.query ? String(args.query).trim().toLowerCase() : "";
  const namedOnly = !!(args && args.namedOnly);
  let filtered = out;
  if (namedOnly) filtered = filtered.filter((x: any) => !!x.name);
  if (q) filtered = filtered.filter((x: any) => String(x.name || "").toLowerCase().includes(q) || String(x.firstMessage || "").toLowerCase().includes(q) || String(x.id || "").toLowerCase().includes(q));
  return { sessions: filtered, total, matched: filtered.length, sessionDir: dir };
}

/** Read-only: session body search (R4-2). Scans .jsonl files strictly within sessionDir on the host — results go
 *  only in the command reply to the requesting viewer; relay never persists or indexes bodies. Budgets come from
 *  PROTOCOL.limits (files / bytes / deadline / line cap / per-session caps / total cap); hitting any stops with truncated:true. */
export async function bridgeCmdSearchSessionBodies(bridge: any, args: any) {
  const L: any = PROTOCOL.limits as any;
  const query = typeof (args && args.query) === "string" ? args.query.trim() : "";
  if (query.length < L.bodySearchQueryMin) throw new RemoteError("bad_args", "Search query must be at least " + L.bodySearchQueryMin + " characters");
  if (query.length > L.bodySearchQueryMax) throw new RemoteError("bad_args", "Search query is too long (limit: " + L.bodySearchQueryMax + " chars)");
  const needle = query.toLowerCase();
  const resultsMax = Math.max(1, Math.min(L.bodySearchResultsMax, Number(args && args.limit) || L.bodySearchResultsMax));
  const dir = bridge.sessionDir();
  if (!dir) return { query, results: [], truncated: false, scannedFiles: 0, totalFiles: 0 };
  let ents: { name: string; mtimeMs: number }[] = [];
  try {
    ents = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e: any) => e.isFile() && e.name.endsWith(".jsonl"))
      .map((e: any) => {
        try { return { name: e.name, mtimeMs: fs.statSync(path.join(dir, e.name)).mtimeMs }; } catch { return null; }
      })
      .filter((entry): entry is { name: string; mtimeMs: number } => entry !== null)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch { ents = []; }
  const totalFiles = ents.length;
  const deadline = Date.now() + L.bodySearchDeadlineMs;
  const results: any[] = [];
  let scannedFiles = 0;
  let scannedBytes = 0;
  let truncated = false;
  const budgetHit = () => scannedBytes >= L.bodySearchBytesMax || Date.now() >= deadline;
  for (const ent of ents) {
    if (results.length >= resultsMax || scannedFiles >= L.bodySearchFilesMax || budgetHit()) { truncated = true; break; }
    const p = path.join(dir, ent.name);
    const hit = await bridge.scanSessionBody(p, needle, budgetHit, (n: number) => { scannedBytes += n; });
    if (hit.stopped) truncated = true;
    // Count only fully scanned files (partially scanned files due to budget/deadline/error are excluded so scannedFiles matches truncated honestly)
    else scannedFiles++;
    if (hit.id && hit.matchCount > 0) {
      results.push({
        session: p.replace(/\\/g, "/"),
        id: hit.id,
        title: hit.name || hit.firstMessage || hit.id || path.basename(ent.name, ".jsonl"),
        cwd: hit.cwd || "",
        mtime: ent.mtimeMs,
        matchCount: hit.matchCount,
        snippets: hit.snippets,
      });
    }
  }
  if (scannedFiles < totalFiles) truncated = true;
  return { query, results, truncated, scannedFiles, totalFiles };
}

/** Scan a single session file: stream raw byte chunks and split lines with StringDecoder, extracting message text via msgText
 *  (capped at bodySearchEntryTextMax per entry). Records single-line snippets up to bodySearchSnippetChars (~60 chars before hit).
 *  Hitting byte/deadline budget or read error sets stopped=true so caller marks truncated. Lines exceeding bodySearchLineMaxBytes
 *  are discarded up to the next newline and set lineSkipped (folded into stopped) so skipped lines are never falsely reported as searched. */
export async function bridgeScanSessionBody(bridge: any, p: string, needle: string, budgetHit: () => boolean, addBytes: (n: number) => void): Promise<any> {
  const L: any = PROTOCOL.limits as any;
  const lineMax = typeof L.bodySearchLineMaxBytes === "number" && L.bodySearchLineMaxBytes > 0 ? L.bodySearchLineMaxBytes : 4194304;
  let id: string | null = null;
  let cwd = "";
  let name: string | null = null;
  let firstMessage: string | null = null;
  let matchCount = 0;
  const snippets: { text: string; entryId?: string }[] = [];
  let stopped = false;
  let lineSkipped = false;
  let finished = false; // Early exit after saturating results (not a truncated stop)

  // Process one line: return false when results are already complete.
  const handleLine = (line: string): boolean => {
    if (!line.trim()) return true;
    let e: any;
    try { e = JSON.parse(line); } catch { return !!id; }
    if (!id) {
      // A custom directory may also contain unrelated JSONL logs. Never
      // include their message-shaped entries or infer a session from a name.
      if (e?.type !== "session" || typeof e.id !== "string" || !e.id) return false;
      id = e.id;
      if (typeof e.cwd === "string") cwd = e.cwd;
      return true;
    }
    if (!e || typeof e !== "object") return true;
    if (e.type === "session") { stopped = true; return false; }
    if (e.type === "session_info") {
      if (e.name) name = String(e.name).trim() || name;
      return true;
    }
    if (e.type !== "message" && e.type !== "custom_message") return true;
    const raw = e.type === "message" ? msgText(e.message) : msgText(e);
    if (!raw) return true;
    if (!firstMessage && e.type === "message" && e.message && e.message.role === "user") {
      const t = raw.trim();
      if (t) firstMessage = t.slice(0, 80);
    }
    const text = raw.length > L.bodySearchEntryTextMax ? raw.slice(0, L.bodySearchEntryTextMax) : raw;
    const at = text.toLowerCase().indexOf(needle);
    if (at < 0) return true;
    if (matchCount < L.bodySearchMatchesPerSession) matchCount++;
    if (snippets.length < L.bodySearchSnippetsPerSession) {
      let start = Math.max(0, at - 60);
      if (at - start + needle.length > L.bodySearchSnippetChars) start = Math.max(0, at + needle.length - L.bodySearchSnippetChars);
      const snippet = text.slice(start, start + L.bodySearchSnippetChars).replace(/\s+/g, " ").trim();
      if (snippet) snippets.push(typeof e.id === "string" && e.id ? { text: snippet, entryId: e.id } : { text: snippet });
    }
    // Stop early once match count, snippets, and session name are all filled (continue if name is missing since session_info is often near the tail).
    if (name && matchCount >= L.bodySearchMatchesPerSession && snippets.length >= L.bodySearchSnippetsPerSession) return false;
    return true;
  };

  const stream = fs.createReadStream(p);
  const decoder = new StringDecoder("utf8");
  let pending = "";        // Decoded bytes accumulated for the current line
  let pendingBytes = 0;    // Byte length of pending (compared against lineMax)
  let discarding = false;  // Current line exceeded lineMax; drop bytes until next newline
  try {
    for await (const chunk of stream) {
      addBytes((chunk as Buffer).length);
      if (budgetHit()) { stopped = true; break; }
      let rest: string = decoder.write(chunk as Buffer);
      for (;;) {
        const nl = rest.indexOf("\n");
        if (discarding) {
          if (nl < 0) { rest = ""; break; }
          discarding = false;
          rest = rest.slice(nl + 1);
          continue;
        }
        if (nl < 0) {
          if (rest) {
            const n = Buffer.byteLength(rest, "utf8");
            if (pendingBytes + n > lineMax) {
              lineSkipped = true;
              discarding = true;
              pending = "";
              pendingBytes = 0;
            } else {
              pending += rest;
              pendingBytes += n;
            }
          }
          break;
        }
        const seg = rest.slice(0, nl);
        rest = rest.slice(nl + 1);
        if (pendingBytes + Buffer.byteLength(seg, "utf8") > lineMax) {
          lineSkipped = true;
          pending = "";
          pendingBytes = 0;
          continue;
        }
        let line = pending + seg;
        pending = "";
        pendingBytes = 0;
        if (line.endsWith("\r")) line = line.slice(0, -1); // Match readline(crlfDelay) handling of \r\n
        if (!handleLine(line)) { finished = true; break; }
      }
      if (finished) break;
    }
    if (!stopped && !finished) {
      // EOF: flush decoder remainder and trailing line without newline
      const tail = decoder.end();
      if (!discarding) {
        if (tail) {
          const n = Buffer.byteLength(tail, "utf8");
          if (pendingBytes + n > lineMax) { lineSkipped = true; pending = ""; pendingBytes = 0; }
          else { pending += tail; pendingBytes += n; }
        }
        if (pending) handleLine(pending);
      }
    }
  } catch {
    // File removed/replaced mid-read: return matches found so far, but mark stopped so caller sets truncated.
    stopped = true;
  } finally {
    try { stream.destroy(); } catch {}
  }
  if (lineSkipped) stopped = true;
  return { id, cwd, name, firstMessage, matchCount, snippets, stopped };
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

export function bridgeResolveSessionJailPath(bridge: any, p: string, allowSiblingProjects: boolean): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "Could not determine session directory; refusing to switch session");
  const abs = path.resolve(p);
  const b = path.resolve(base);
  // Windows and macOS paths are case-insensitive; normalize case before comparing so valid paths aren't rejected.
  const ci = caseInsensitivePaths(bridge.platform);
  const eqOrInside = (candidate: string, dir: string) => {
    const c = ci ? candidate.toLowerCase() : candidate;
    const d = ci ? dir.toLowerCase() : dir;
    return c === d || c.startsWith(d + path.sep.toLowerCase());
  };
  const isProjectFolder = (dirPath: string) => {
    const name = path.basename(dirPath);
    const parent = path.basename(path.dirname(dirPath));
    return name.startsWith("--") && (ci ? parent.toLowerCase() === "sessions" : parent === "sessions");
  };
  const inSiblingProject = (candidate: string, baseDir: string, useRealRoot: boolean) => {
    if (!allowSiblingProjects || !isProjectFolder(baseDir)) return false;
    const rootRaw = path.dirname(baseDir);
    const sessionsRoot = useRealRoot ? fs.realpathSync(rootRaw) : rootRaw;
    const parent = path.dirname(candidate);
    const folder = path.basename(parent);
    const grandParent = path.dirname(parent);
    if (!folder.startsWith("--") || !folder.endsWith("--") || folder.length <= 4) return false;
    return ci
      ? grandParent.toLowerCase() === sessionsRoot.toLowerCase()
      : grandParent === sessionsRoot;
  };

  if (!eqOrInside(abs, b) && !inSiblingProject(abs, b, false)) {
    throw new RemoteError("bad_args", "Session path is out of bounds (must be inside " + base + ")");
  }
  if (!abs.toLowerCase().endsWith(".jsonl")) throw new RemoteError("bad_args", "Only .jsonl session files are supported");
  // existsSync masks EACCES as ENOENT: stat first so permission errors propagate accurately.
  let st: any;
  try { st = fs.statSync(abs); } catch (e: any) {
    if (e && e.code === "ENOENT") throw new RemoteError("not_found", "Session file not found: " + abs);
    throw sessionFileError(e, "Read session file");
  }
  if (!st.isFile()) throw new RemoteError("bad_args", "Not a regular session file: " + abs);
  // Check realpath as well so symlinks inside sessionDir cannot escape the jail.
  try {
    const realAbs = fs.realpathSync(abs);
    const realBase = fs.realpathSync(b);
    if (!eqOrInside(realAbs, realBase) && !inSiblingProject(realAbs, b, true)) {
      throw new RemoteError("bad_args", "Session path is out of bounds (symlink points to " + realAbs + ")");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    throw sessionFileError(e, "Check session path");
  }
  return abs;
}

/** Path jail: resolve any input to an absolute .jsonl path inside sessionDir, or throw */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, false);
}

/** Path jail for unloaded session file operations: allows current sessionDir, or sibling --*-- project dirs when under sessions/--cwd-- */
export function bridgeJailInactiveSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, true);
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
      const one = bridge.parseSessionFile(path.join(dir, ent.f), null);
      if (one && one.name === q) return one;
    }
  } catch {}
  return null;
}

/** Normalize session-op args: **remote commands and manual /pi-remote share one path** so defaults/validation never drift. */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: String(a.parentSession) } : {};
  if (kind === "switch_session") {
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "switch_session requires sessionPath (use list_sessions first to get paths)");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "Session not found: " + p + " (use list_sessions for available sessions)");
      p = hit.path;
    }
    const sessionPath = bridge.jailSessionPath(p);
    if (a.sessionId && (a.sessionPath || a.path) && readSessionHeaderLine(sessionPath, "Switch").id !== a.sessionId) {
      throw new RemoteError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    return { sessionPath };
  }
  if (kind === "fork") {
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
    let targetId = String(a.targetId || a.entryId || "").trim();
    if (!targetId) {
      // Default to current leaf when omitted
      const tree = bridge.cmdGetTree();
      if (!tree || !tree.leafId) throw new RemoteError("bad_args", "navigate_tree requires targetId (use get_tree to get node ids)");
      targetId = String(tree.leafId);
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
  const defaultDef = (() => {
    const fromBridge = typeof bridge._defaultModelSetting === "function" ? bridge._defaultModelSetting() : null;
    if (fromBridge && fromBridge.provider && fromBridge.id) {
      return { provider: String(fromBridge.provider), modelId: String(fromBridge.id) };
    }
    return null;
  })();
  const defaultThinking = (() => {
    try {
      const fp = settingsFilePath();
      if (fp && fs.existsSync(fp)) {
        const st = fs.statSync(fp);
        const startedAt = typeof bridge._startedAt === "number" ? bridge._startedAt : Infinity;
        if (st.mtimeMs > startedAt) {
          const disk = settingsReadFile(fp).settings || {};
          if (typeof disk.defaultThinkingLevel === "string" && disk.defaultThinkingLevel.trim()) {
            return disk.defaultThinkingLevel.trim();
          }
        }
      }
    } catch {}
    const lvl = typeof bridge._settingOr === "function" ? bridge._settingOr("defaultThinkingLevel", null) : null;
    return typeof lvl === "string" && lvl.trim() ? lvl.trim() : null;
  })();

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
  await bridge.settleBeforeSessionOp(kind);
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

  bridge.snapshotPreSwitchContext(sm);
  let newFile: string | null = null;
  let forkText: string | null = null;
  if (kind === "new_session") {
    const r = sm.newSession(opArgs.parentSession ? { parentSession: opArgs.parentSession } : {});
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "switch_session") {
    sm.setSessionFile(opArgs.sessionPath);
    newFile = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "fork") {
    // Official fork semantics: position==="before" (or default for user messages) branches at parentId and prefills text;
    // position==="at" (or default for non-user entries) branches at the selected entry without prefilling text.
    const entries = typeof sm.getEntries === "function" ? (bridge.safeRead(() => sm.getEntries(), []) || []) : [];
    const selectedEntry = entries.find((e: any) => e && String(e.id) === String(opArgs.entryId))
      || (typeof sm.getEntry === "function" ? bridge.safeRead(() => sm.getEntry(opArgs.entryId), null) : null);
    const isUser = !!(selectedEntry?.type === "message" && selectedEntry?.message?.role === "user");
    const pos = opArgs.position || (isUser ? "before" : "at");
    if (pos === "before") {
      forkText = isUser ? (msgText(selectedEntry.message).trim() || null) : null;
      const r = selectedEntry?.parentId
        ? sm.createBranchedSession(selectedEntry.parentId)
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
