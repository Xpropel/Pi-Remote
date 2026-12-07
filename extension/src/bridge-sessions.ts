import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { NAME_SCAN_FILES, PROTOCOL, RemoteError, relayUrlOf } from "./constants";
import { attachDiagState, caseInsensitivePaths, deviceIdentity, log, readFdBytes, samePath } from "./diag";
import { stopAttachWindow } from "./auto-online";
import { msgText, shrinkEntryDeep } from "./event-projection";
import { settingsFilePath, settingsReadFile } from "./config-bridge";
import { SESSION_FILE_EXPORT_DEFAULT_BYTES, SESSION_FILE_EXPORT_MAX_BYTES, SESSION_FILE_TEXT_READ_MAX_BYTES, SESSION_INFO_NAME_MAX, activeSessionPathFromScan, fallbackConversationText, formatBytes, normalizeSessionEntry, pathFromScan, readAllSync, readSessionFileStrict, readSessionHeaderLine, scanSessionFile, sessionFileError, sessionParentPathOf, writeAllSync } from "./session-files";
import type { SessionEntryMeta, SessionFileScan } from "./session-files";

/** 未载入会话改名：向目标 .jsonl 追加一条 pi 语义的 session_info。
 *  不切会话、不改文件名/id；当前会话必须走 set_session_name（否则内存里的 leaf 会与文件脱节）。 */
export async function bridgeCmdRenameSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const name = String(args.name == null ? "" : args.name).replace(/[\r\n]+/g, " ").trim();
  if (!name) throw new RemoteError("bad_args", "rename_session_file 需要 name");
  if (name.length > SESSION_INFO_NAME_MAX) throw new RemoteError("bad_args", "会话名过长（上限 " + SESSION_INFO_NAME_MAX + " 字符）");
  const cur = bridge.currentSessionFile();
  if (cur && samePath(p, cur, bridge.platform)) {
    throw new RemoteError("bad_args", "当前活动会话改名请用 set_session_name（不能直接改正在使用的文件）");
  }

  // 纯文件实现：流式扫描只取头/叶/上一名字/消息数，不依赖 pi 包，也不整份读进内存。
  const scan = scanSessionFile(p, "改名");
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
  // 文件末尾没有换行时先补一个，避免把新条目拼到上一行 JSON 里。
  const prefix = scan.endsWithNewline ? "" : "\n";
  let fd: any = null;
  try {
    fd = fs.openSync(p, "a");
    writeAllSync(fd, prefix + JSON.stringify(entry) + "\n");
    try { fs.fsyncSync(fd); } catch {}
  } catch (e: any) {
    throw sessionFileError(e, "改名");
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }

  // 清单即时更新：不依赖 SessionManager.list 是否扫到这个会话目录。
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

/** 未载入会话导出：直接读目标文件。JSONL 原样；文本按该文件自己的活动叶转换。
 *  超限明确报错，不返回截断的半份导出。 */
export async function bridgeCmdExportSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const format = args.format === "jsonl" ? "jsonl" : args.format === "text" || args.format == null ? "text" : "";
  if (!format) throw new RemoteError("bad_args", "export_session_file 的 format 只能是 text 或 jsonl");
  const requested = Number(args.maxBytes);
  const maxBytes = Math.max(16 * 1024, Math.min(
    SESSION_FILE_EXPORT_MAX_BYTES,
    Number.isFinite(requested) && requested > 0 ? Math.floor(requested) : SESSION_FILE_EXPORT_DEFAULT_BYTES,
  ));
  let st: any;
  try { st = fs.statSync(p); } catch (e: any) { throw sessionFileError(e, "导出"); }
  if (format === "jsonl" && st.size > maxBytes) {
    throw new RemoteError("payload_too_large", "会话文件 " + formatBytes(st.size) + "，超过 JSONL 导出上限 " + formatBytes(maxBytes) + "；请在本机打开 " + p + " 或在导出时调大上限（最多 " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + "）");
  }
  if (format === "text" && st.size > SESSION_FILE_TEXT_READ_MAX_BYTES) {
    throw new RemoteError("payload_too_large", "会话文件 " + formatBytes(st.size) + "，超过文本导出读取上限 " + formatBytes(SESSION_FILE_TEXT_READ_MAX_BYTES) + "；请在本机打开 " + p + " 或改用 JSONL（上限 " + formatBytes(maxBytes) + "）");
  }

  const info = readSessionFileStrict(p, "导出");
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
        log("pi 会话文本转换失败，回退内置转换:", e?.message);
        text = fallbackConversationText(info.entries);
      }
    } else {
      text = fallbackConversationText(info.entries);
    }
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > maxBytes) {
    throw new RemoteError("payload_too_large", "导出结果 " + formatBytes(bytes) + "，超过上限 " + formatBytes(maxBytes) + "；请调大 maxBytes（最多 " + formatBytes(SESSION_FILE_EXPORT_MAX_BYTES) + "）或在本机导出");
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

/** 冷 fork：纯文件实现，复制目标文件 root→leaf 的活动分支并落一个新会话文件。
 *  不启动 pi 进程、不改当前活动会话、不依赖 pi 包；源文件流式扫描，正文不整份驻留。 */
export async function bridgeCmdForkSessionFile(bridge: any, args: any) {
  const p = bridge.jailInactiveSessionPath(String(args.sessionPath || ""));
  const targetDir = path.dirname(p);
  const entryId = typeof args.entryId === "string" ? args.entryId.trim() : "";
  if (args.position != null && args.position !== "at" && args.position !== "before") {
    throw new RemoteError("bad_args", "fork_session_file 的 position 只能是 at 或 before");
  }
  const position: "at" | "before" | undefined = args.position === "before" ? "before" : args.position === "at" ? "at" : undefined;

  // 严格扫描源文件：损坏行/缺头/越界/权限都在写新文件之前报清楚（不拿半份解析结果去 fork）。
  const scan = scanSessionFile(p, "分叉", { entries: true });
  let pathEntries: SessionEntryMeta[];
  let allowEmptyBefore = false;
  if (entryId) {
    const entry = scan.byId ? scan.byId.get(entryId) : null;
    if (!entry) throw new RemoteError("not_found", "找不到分叉节点：" + entryId);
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
      if (!anyMessage) throw new RemoteError("bad_args", "这个会话还没有用户/助手消息，没有可分叉的分支");
      throw new RemoteError("bad_args", "这个会话没有活动分支");
    }
    const canFork = pathEntries.some((e) => e.type === "message" && (e.role === "user" || e.role === "assistant"));
    if (!canFork) throw new RemoteError("bad_args", "这个会话还没有用户/助手消息，没有可分叉的分支");
  }

  const newFile = bridge.forkSessionFileReadOnly(p, targetDir, scan, pathEntries, { allowEmpty: allowEmptyBefore });
  // 新文件也必须落在允许的会话目录监狱内；写文件名由我们生成，这里再校一次防止未来改动越界。
  const safe = bridge.jailInactiveSessionPath(newFile);
  const created = readSessionHeaderLine(safe, "读取分叉结果");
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
  log("冷 fork 完成:", p, "→", safe);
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

/** 纯文件冷 fork：按 pi createBranchedSession 的规则复制 root→target，滤掉 label 后重新挂链。
 *  第一遍流式扫描已建好 id→{parentId,offset,length} 索引；这里只按偏移逐行读取目标分支，
 *  边读边写新文件，内存上限是一条条目的字节数。源文件在读的过程中被改写/截断会明确失败。 */
export function bridgeForkSessionFileReadOnly(bridge: any, sourcePath: string, dir: string, scan: SessionFileScan, customPath?: SessionEntryMeta[], opts?: { allowEmpty?: boolean }): string {
  const byId = scan.byId;
  if (!byId) throw new RemoteError("internal", "冷 fork 缺少流式索引");
  const pathEntries = customPath !== undefined ? customPath : activeSessionPathFromScan(scan);
  if (!pathEntries.length && !opts?.allowEmpty) throw new RemoteError("bad_args", "这个会话没有活动分支");

  // 和 pi 一样：路径里的 label 条目不是模型上下文的一部分；先记下全部 label，
  // 重建活动链后再把“目标仍在路径里”的书签挂到末尾。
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
    outFd = fs.openSync(newFile, "wx");
    created = true;
    writeAllSync(outFd, JSON.stringify(header) + "\n");
    let nextParent: string | null = null;
    for (const meta of kept) {
      const buf = readAllSync(srcFd, meta.length, meta.offset);
      if (!buf) throw new RemoteError("internal", "分叉失败：源会话在操作期间被截断（条目 " + meta.id + "）");
      let entry: any;
      try { entry = JSON.parse(buf.toString("utf8")); } catch {
        throw new RemoteError("internal", "分叉失败：源会话在操作期间被修改或损坏（第 " + (meta.offset + 1) + " 字节附近）");
      }
      if (!entry || entry.id !== meta.id) {
        throw new RemoteError("internal", "分叉失败：源会话在操作期间被修改（条目 " + meta.id + " 已变化）");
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
    try { fs.fsyncSync(outFd); } catch {}
  } catch (e: any) {
    // 先关句柄再删半成品（Windows 上打开的文件不能 unlink）。
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    if (created) {
      try { fs.unlinkSync(newFile); } catch {}
    }
    throw sessionFileError(e, "写入新会话");
  } finally {
    if (srcFd !== null) { try { fs.closeSync(srcFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }
  return newFile;
}

/** 测试可替换：返回 pi 包时用官方 SessionManager / 分支摘要；返回 null 时走明确降级路径。 */
export async function bridgeLoadPiPackage(bridge: any): Promise<any> {
  try {
    return await import("@earendil-works/pi-coding-agent");
  } catch (e: any) {
    log("pi 包不可用:", e?.message);
    return null;
  }
}

export function bridgeCurrentSessionFile(bridge: any): string | null {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  return bridge.safeRead(() => (sm && typeof sm.getSessionFile === "function" && sm.getSessionFile() ? String(sm.getSessionFile()) : null), null);
}

/** 解析单个会话文件：头 256KB + 尾 64KB。
 *  尾扫描是必须的——`session_info`（改名）条目通常落在文件后段，只读头部会丢名字。 */
export function bridgeParseSessionFile(bridge: any, p: string, cur: string | null): any {
  let fd: any = null;
  try {
    const st = fs.statSync(p);
    const HEAD = Math.min(st.size, 256 * 1024);
    const TAIL = st.size > HEAD ? Math.min(65536, st.size - HEAD) : 0;
    fd = fs.openSync(p, "r");
    let text: string;
    if (st.size <= HEAD + TAIL) {
      // 头+尾已经覆盖整份文件（≤ 320KB）：一次读完，避免“头尾拼接”把边界行拆断/丢弃。
      text = readFdBytes(fd, st.size).toString("utf8");
    } else {
      const headBuf = Buffer.alloc(HEAD);
      fs.readSync(fd, headBuf, 0, HEAD, 0);
      text = headBuf.toString("utf8");
      const tailBuf = Buffer.alloc(TAIL);
      fs.readSync(fd, tailBuf, 0, TAIL, st.size - TAIL);
      const tailText = tailBuf.toString("utf8");
      // 尾部第一段通常从行中间开始：丢掉半行，接在头部之后的完整行才是连续的。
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
        // 文件头 parentSession 是 fork 的权威父指针（pi 与本扩展冷 fork 都写），不靠标题/时间猜。
        if (typeof e.parentSession === "string" && e.parentSession) parentSession = e.parentSession.replace(/\\/g, "/");
      }
      else if (e.type === "message") {
        msgCount++;
        if (!firstUser && e.message && e.message.role === "user") { const t = msgText(e.message).trim(); if (t) firstUser = t; }
      } else if (e.type === "session_info" && e.name) { name = String(e.name).trim(); }
    }
    const self = p.replace(/\\/g, "/");
    return {
      id: id || path.basename(p).replace(/\.jsonl$/, ""),
      path: self,
      name: name || null,
      firstMessage: firstUser ? String(firstUser).slice(0, 80) : null,
      created: created || null,
      modified: new Date(st.mtimeMs).toISOString(),
      size: st.size,
      messageCount: msgCount,
      // 头 256KB + 尾 64KB 都读了；只有中间真被跳过才算截断。
      // 旧写法 `st.size > HEAD` 会把 256KB~320KB 的小会话文件误标成 truncated（整份其实已读完）。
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

/** ================= 只读：会话列表 / Fork 点 / 树 / 统计（event ctx 即可执行） ================= */
export async function bridgeCmdListSessions(bridge: any, args: any) {
  // 官方 API 优先：SessionManager.list(cwd)（[探针 probe11]：每项 10 字段，
  // messageCount/firstMessage/name/created/modified 均为准确值）。失败回退 fs 扫描。
  const sm0 = bridge.ctx && bridge.ctx.sessionManager;
  try {
    const pkg: any = await import("@earendil-works/pi-coding-agent");
    if (pkg && pkg.SessionManager && typeof pkg.SessionManager.list === "function") {
      const dir = bridge.sessionDir();
      // list() 要的是**项目 cwd**（不是会话目录）——[探针 probe11] 口径；传会话目录会返回空
      const list = (await pkg.SessionManager.list(bridge.cwd || process.cwd())) || [];
      const cur0 = bridge.safeRead(() => (sm0 && sm0.getSessionFile ? String(sm0.getSessionFile()).replace(/\\/g, "/") : null), null);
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
    log("SessionManager.list 不可用，回退 fs 扫描:", e?.message);
  }
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  // 单文件模式：resolveSession 按名字匹配用，避免每次全目录 readdir + 逐文件 stat
  if (args && typeof args.only === "string" && dir) {
    // only 也走路径监狱：不监狱的话 ../ 能读出会话目录以外的文件内容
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
  // 默认 30、硬顶 200：原来的 100/500 会让最坏 500×256KB=128MB 同步读堵住命令通道
  const limit = Math.max(1, Math.min(200, Number(args && args.limit) || 30));
  // runtime 失效时 sessionManager 的 getter 会直接抛（同文件 bindSession 的注释已说明）：
  // 裸访问会让整条只读命令失败，而目录列举本可以成功。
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
  // query / namedOnly 过滤（rpc-commands.md 无此参数，前端选择器要按名字/首条消息搜索）
  const q = args && args.query ? String(args.query).trim().toLowerCase() : "";
  const namedOnly = !!(args && args.namedOnly);
  let filtered = out;
  if (namedOnly) filtered = filtered.filter((x: any) => !!x.name);
  if (q) filtered = filtered.filter((x: any) => String(x.name || "").toLowerCase().includes(q) || String(x.firstMessage || "").toLowerCase().includes(q) || String(x.id || "").toLowerCase().includes(q));
  return { sessions: filtered, total, matched: filtered.length, sessionDir: dir };
}

/** 只读：会话正文搜索（R4-2）。只在宿主侧扫 sessionDir 内的 .jsonl——正文只经命令回包
 *  透传给发起的 viewer，relay 不落盘、不建索引（红线）。预算全部取 PROTOCOL.limits：
 *  文件数 / 总字节 / 自设 deadline / 单行字节上限 / 每会话命中与 snippet 上限 / 全局结果上限，任一到限
 *  即停并回 truncated:true + 已扫计数，绝不假装搜全。文件只从 sessionDir 枚举
 *  （readdir 的文件名拼路径），没有外部路径入口，监狱外文件天然搜不到。 */
export async function bridgeCmdSearchSessionBodies(bridge: any, args: any) {
  const L: any = PROTOCOL.limits as any;
  const query = typeof (args && args.query) === "string" ? args.query.trim() : "";
  if (query.length < L.bodySearchQueryMin) throw new RemoteError("bad_args", "搜索词至少 " + L.bodySearchQueryMin + " 个字");
  if (query.length > L.bodySearchQueryMax) throw new RemoteError("bad_args", "搜索词太长（上限 " + L.bodySearchQueryMax + " 字）");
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
      .filter(Boolean)
      .sort((a: any, b: any) => b.mtimeMs - a.mtimeMs);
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
    // 完整扫完才计入已扫：中途停（预算/deadline/读异常）的文件不算已扫，
    // 「已扫 X/Y」文案与 truncated 诚实态同口径（B-1/B-3）。
    else scannedFiles++;
    if (hit.matchCount > 0) {
      results.push({
        session: p.replace(/\\/g, "/"),
        id: hit.id || path.basename(ent.name, ".jsonl"),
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

/** 扫单个会话文件：按字节块流式切行，只抽消息类条目文本（msgText 既有口径，单条先截到
 *  bodySearchEntryTextMax 再匹配——工具大块输出按条截断计入）。命中记 snippet：
 *  命中点前约 60 字上下文、整段压到 bodySearchSnippetChars，空白折叠成单行呈现文本。
 *  预算到限（字节/deadline）立刻停、读异常中断同理：stopped=true 让上层标 truncated，
 *  且上层只把 stopped=false（扫完或命中早停收尾）的文件计入已扫计数。
 *  B-2 加固（R5-1）：读法是裸字节块 + StringDecoder 切行——字节/deadline 检查点在
 *  每一块之后、任何单行物化之前；单行超 bodySearchLineMaxBytes 的巨行整行丢弃
 *  （丢弃其剩余字节直至下一个换行、不解析、超限行内的命中不计），置 lineSkipped
 *  并入 stopped——跳过的行没搜过，不假装搜全。跨块多字节字符由 StringDecoder
 *  兜住（半截字符先扣住、拼齐再吐），不会切出乱码。 */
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
  let finished = false; // 命中早停收尾：结果已完整，不算 stopped（与旧逐行版 break 同义）

  // 单行处理：返回 false = 结果已完整、提前收尾。逐行语义与旧 readline 版逐字一致。
  const handleLine = (line: string): boolean => {
    if (!line.trim()) return true;
    let e: any;
    try { e = JSON.parse(line); } catch { return true; }
    if (!e || typeof e !== "object") return true;
    if (e.type === "session") {
      if (typeof e.id === "string" && e.id) id = e.id;
      if (typeof e.cwd === "string") cwd = e.cwd;
      return true;
    }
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
    // 命中计数与 snippet 都到顶、且名字已捡到：这个文件剩下的行不可能再改变结果，
    // 提前收尾（不算 stopped——按协议上限，结果已经完整）。名字没捡到时继续走，
    // session_info 常在尾段；字节照样计入预算，预算到限仍会停。
    if (name && matchCount >= L.bodySearchMatchesPerSession && snippets.length >= L.bodySearchSnippetsPerSession) return false;
    return true;
  };

  const stream = fs.createReadStream(p);
  const decoder = new StringDecoder("utf8");
  let pending = "";        // 当前行已解码、尚未成行的部分
  let pendingBytes = 0;    // pending 的字节数（与 lineMax 同口径计账）
  let discarding = false;  // 当前行已超限：丢弃其剩余字节直到下一个换行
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
        if (line.endsWith("\r")) line = line.slice(0, -1); // \r\n 与旧 readline(crlfDelay) 同口径
        if (!handleLine(line)) { finished = true; break; }
      }
      if (finished) break;
    }
    if (!stopped && !finished) {
      // 文件末尾：解码器残余 + 没有换行收尾的最后一行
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
    // 读到一半文件被删/换：已命中的照常回、不整单失败，但这文件没扫完——置 stopped
    // 让上层标 truncated。哪怕它是最后一个文件（已扫计数兜底判断不到）也不假装搜全。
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

/** 会话树。默认节点里的 entry 只给轻量字段（id/parentId/type/timestamp/role/preview/customType）：
 *  完整条目让结果随会话线性增长（长会话轻松超过单帧上限），树导航也用不到正文。
 *  args.full=true 时给完整条目（图片照例降级）。 */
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
  // 重建节点（不改 pi 返回的对象）。显式栈先序遍历：树深度 = 分支长度，长会话递归会爆栈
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
  // 活动路径（root → leaf 的 entry id 链）：pi 的 get_tree 不给 isOnActivePath，这里服务端算好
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

/** pi 的会话目录（路径监狱的基准） */
export function bridgeSessionDir(bridge: any): string | null {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
    return dir && fs.existsSync(dir) ? String(dir) : null;
  } catch {
    return null;
  }
}

export function bridgeResolveSessionJailPath(bridge: any, p: string, allowSiblingProjects: boolean): string {
  const base = bridge.sessionDir();
  if (!base) throw new RemoteError("not_ready", "拿不到会话目录，拒绝切换会话");
  const abs = path.resolve(p);
  const b = path.resolve(base);
  // Windows 盘符/目录大小写可能不同（pi 给的 D:\Users\...，调用方传 d:\users\...），macOS 同样不分大小写：统一小写后再比，别把合法路径判越界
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
    throw new RemoteError("bad_args", "会话路径越界（必须在 " + base + " 内）");
  }
  if (!abs.toLowerCase().endsWith(".jsonl")) throw new RemoteError("bad_args", "只支持 .jsonl 会话文件");
  // existsSync 会把 EACCES 也当成“不存在”：先 stat，权限错误要原样报出来。
  let st: any;
  try { st = fs.statSync(abs); } catch (e: any) {
    if (e && e.code === "ENOENT") throw new RemoteError("not_found", "会话文件不存在：" + abs);
    throw sessionFileError(e, "读取会话文件");
  }
  if (!st.isFile()) throw new RemoteError("bad_args", "不是普通会话文件：" + abs);
  // 符号链接可能在 sessionDir 内指向外面：真实路径也必须在允许的监狱范围内。
  try {
    const realAbs = fs.realpathSync(abs);
    const realBase = fs.realpathSync(b);
    if (!eqOrInside(realAbs, realBase) && !inSiblingProject(realAbs, b, true)) {
      throw new RemoteError("bad_args", "会话路径越界（符号链接指向 " + realAbs + "）");
    }
  } catch (e: any) {
    if (e instanceof RemoteError) throw e;
    throw sessionFileError(e, "检查会话路径");
  }
  return abs;
}

/** 路径监狱：把任意输入收敛成 sessionDir 内的绝对 .jsonl 路径，越界即抛错 */
export function bridgeJailSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, false);
}

/** 未载入会话文件操作的路径监狱：允许当前 sessionDir，或当当前处于 sessions/--cwd-- 下时允许同级 --*-- 项目目录 */
export function bridgeJailInactiveSessionPath(bridge: any, p: string): string {
  return bridge.resolveSessionJailPath(p, true);
}

/** 轻量解析会话标识（id 或名字 → path）：先按文件名匹配（文件名含 sessionId），命中不了再限量扫内容 */
export function bridgeResolveSession(bridge: any, q: string): any {
  const sm = bridge.ctx && bridge.ctx.sessionManager;
  const dir = sm && typeof sm.getSessionDir === "function" ? sm.getSessionDir() : null;
  if (!dir || !fs.existsSync(dir)) return null;
  let names: string[] = [];
  try { names = fs.readdirSync(dir).filter((f: string) => f.endsWith(".jsonl")); } catch { return null; }
  const byName = names.find((f) => f.replace(/\.jsonl$/, "") === q || f === q || f.replace(/\.jsonl$/, "").endsWith("_" + q));
  if (byName) return { path: path.join(dir, byName).replace(/\\/g, "/") };
  // 名字匹配：只扫最近 NAME_SCAN_FILES 个会话（原实现循环体不用 ent 且首轮 break = 死循环，
  // 且每次调用都读最多 500 个文件，聚合可达 ~128MB 同步读，堵住命令通道）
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

/** 会话操作参数归一化：**远端命令与手动 /pi-remote 必须走同一条路**，
 *  否则两条路径的默认值/校验会漂移（手动 fork 不带参曾传 null，与远端行为不一致）。 */
export function bridgeNormalizeOpArgs(bridge: any, kind: string, raw: any): any {
  const a = raw || {};
  if (kind === "new_session") return a.parentSession ? { parentSession: String(a.parentSession) } : {};
  if (kind === "switch_session") {
    let p = String(a.sessionPath || a.path || a.sessionId || a.id || "").trim();
    if (!p) throw new RemoteError("bad_args", "switch_session 需要 sessionPath（先用 list_sessions 拿路径）");
    if (!/\.jsonl$/i.test(p)) {
      const hit = bridge.resolveSession(p);
      if (!hit) throw new RemoteError("not_found", "找不到会话：" + p + "（用 list_sessions 拿可用会话）");
      p = hit.path;
    }
    // 路径监狱：无论直接传 .jsonl 还是经 resolveSession 解析，最终文件必须落在 sessionDir 内
    return { sessionPath: bridge.jailSessionPath(p) };
  }
  if (kind === "fork") {
    let entryId = a.entryId ? String(a.entryId) : "";
    if (!entryId) {
      const ms = bridge.cmdGetForkMessages().messages;
      if (!ms.length) throw new RemoteError("not_found", "会话中没有 user 消息可 fork");
      entryId = ms[ms.length - 1].entryId; // 默认 fork 最后一条 user 消息
    }
    const out: any = { entryId };
    if (a.position === "at" || a.position === "before") out.position = a.position;
    return out;
  }
  if (kind === "navigate_tree") {
    let targetId = String(a.targetId || a.entryId || "").trim();
    if (!targetId) {
      // 不带参时默认跳到当前叶（等价于"刷新到模型当前所见"），与远端语义一致
      const tree = bridge.cmdGetTree();
      if (!tree || !tree.leafId) throw new RemoteError("bad_args", "navigate_tree 需要 targetId（用 get_tree 拿节点 id）");
      targetId = String(tree.leafId);
    }
    const out: any = { targetId };
    // 与 pi 的 navigateTree(targetId, {summarize}) 同名参数；只有明确 true 才生成摘要，
    // 缺省/旧客户端保持原来的直接跳转（不伪造上游没有的默认值）。
    if (a.summarize === true) out.summarize = true;
    return out;
  }
  if (kind === "clone") return {};
  throw new RemoteError("unsupported", "不支持的操作：" + kind);
}

/** 换会话或跳树前先等当前回答停下来。空闲时不调用 abort。
 *  正在输出时走现有 cmdAbort（内部最多等 10 秒）；到点仍不空闲就报 busy，调用方不得改会话。
 *  压缩中跳树会和摘要写入打架：直接报 busy，不 abort，不写分支摘要。 */
export async function bridgeSettleBeforeSessionOp(bridge: any, kind: string): Promise<void> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi 正在压缩上下文，不能跳转");
  }
  if (bridge.isIdleNow()) return;
  await bridge.cmdAbort();
  if (!bridge.isIdleNow()) throw new RemoteError("busy", "会话仍在输出，未切换");
}

/** ================= 会话操作：直接执行，无需本机确认 ================= */
/** 远端命令与终端里输命令**完全等价**：直接改 SessionManager，不排队、不要求本机按键。
 *
 *  背景：早先以为"pi 的会话替换 API 只在命令上下文可用"，于是做成
 *  "远程入队 → 本机按 Ctrl+Alt+S → 才真执行"。实测（见 tests/probe3-ext.ts）：
 *  `ctx.sessionManager` 上本来就有 newSession/setSessionFile/createBranchedSession/branch，
 *  在 WebSocket 回调这种**非 pi 生命周期**的上下文里直接调用完全不会死锁，
 *  而且运行时确实跟着切（下一条 prompt 落进新会话/新分支），与终端行为一致。
 *
 *  注意：这些操作**不会触发 session_start**，所以完成后必须自己重新绑定房间 + 推快照，
 *  否则镜像还停在旧会话/旧分支上。 */
/** 找 pi 的公开 navigateTree：命令上下文（ExtensionCommandContext）优先；AgentSession / 未来
 *  可能挂到 ctx 上的同名额也可用。事件/WS 回调的普通 ExtensionContext 在 pi 1.3 没有该方法，
 *  返回 null 时由调用方走等价的手动实现（不会伪造钩子）。 */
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
      // getter 在 runtime 失效时可能抛：换下一个候选
    }
  }
  return null;
}

/** pi navigateTree 抛出的错误 → 协议错误码。保持真实原因，不把“没模型”伪装成内部错误。 */
export function bridgeNavigateTreeError(bridge: any, e: any): RemoteError {
  if (e instanceof RemoteError) return e;
  const msg = String((e && e.message) || e || "未知错误");
  if (/no model/i.test(msg)) return new RemoteError("no_model", "pi 未选择模型，无法生成分支摘要；可改用直接跳转");
  if (/not found/i.test(msg)) return new RemoteError("not_found", "找不到要跳转的节点");
  if (/wait for the current|compaction|navigat.*finish|streaming/i.test(msg)) return new RemoteError("busy", msg);
  if (/abort|cancel/i.test(msg)) return new RemoteError("timeout", "分支摘要已中止，未跳转");
  return new RemoteError("internal", "跳转失败：" + msg);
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
      try { await bridge.pi.setModel(target); } catch (e: any) { log("切换会话后应用模型失败（已忽略）:", e?.message); }
    }
  }
  if (desiredThinking && typeof bridge.pi.setThinkingLevel === "function") {
    try {
      const curLvl = typeof bridge.pi.getThinkingLevel === "function" ? bridge.pi.getThinkingLevel() : null;
      if (curLvl !== desiredThinking) await bridge.pi.setThinkingLevel(desiredThinking);
    } catch (e: any) {
      log("切换会话后应用思考等级失败（已忽略）:", e?.message);
    }
  }
}

export async function bridgeRunSessionOp(bridge: any, kind: string, args: any, commandCtx?: any): Promise<any> {
  if (kind === "navigate_tree" && bridge.compacting) {
    throw new RemoteError("busy", "pi 正在压缩上下文，不能跳转");
  }
  const opArgs = bridge.normalizeOpArgs(kind, args || {});
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm) throw new RemoteError("not_ready", "当前上下文不可用（runtime 可能已失效），请重试");
  await bridge.settleBeforeSessionOp(kind);
  const before = bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  const norm = (p: any) => (p ? String(p).replace(/\\/g, "/") : null);
  const readSessionId = () => {
    const sid = bridge.safeRead(() => (typeof sm.getSessionId === "function" ? sm.getSessionId() : null), null);
    return sid ? String(sid) : null;
  };

  if (kind === "navigate_tree" && opArgs.summarize) {
    // 优先走 pi 的公开 navigateTree：它内部会发 session_before_tree / session_tree，
    // 其他扩展的钩子与终端 /tree 自然一致。pi 1.3 只在命令上下文/AgentSession 上暴露它，
    // 事件/WS 回调的 ctx 没有；拿不到才走下面的等价手动实现（说明见报告）。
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
        // 摘要被中止（aborted）不是“用户取消跳转”：沿用扩展原来的 timeout 语义，别伪装成已跳转。
        if (result.aborted) throw new RemoteError("timeout", "分支摘要已中止，未跳转");
        return { ok: true, cancelled: true, kind, sessionFile: norm(before), summarize: true, summary: false };
      }
      bridge.markSessionContextDirty(commandCtx);
      // 成功换代由 pi 的 session_tree 事件驱动（forward 里 bumpEpoch），这里不能再 bump 一次。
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
    // 兜底：pi 版本/上下文没有公开 navigateTree。摘要算法与 AgentSession 内部一致，但钩子不会触发；
    // 生成失败时不改叶（原子性），只有 branchWithSummary 成功才换代。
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
    // 官方 fork 语义：position==="before"（或未显式传 position 时的 user 消息）停在所选条目的 parentId
    // 并回填用户输入；position==="at"（或非 user 条目缺省）停在所选条目本身且不回填 text。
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
    // pi RPC clone：把当前活动分支原样复制进一个新会话。
    // pi 的对应原语就是 createBranchedSession(当前叶)（probe 实测存在）。
    const leaf = typeof sm.getLeafId === "function" ? bridge.safeRead(() => sm.getLeafId(), null) : null;
    if (!leaf) throw new RemoteError("not_found", "当前会话为空，无法 clone");
    const r = sm.createBranchedSession(leaf);
    newFile = typeof r === "string" ? r : bridge.safeRead(() => (sm.getSessionFile ? String(sm.getSessionFile()) : null), null);
  } else if (kind === "navigate_tree") {
    sm.branch(opArgs.targetId); // 同一会话，只把活动叶切到目标节点
  } else {
    throw new RemoteError("unsupported", "不支持的操作：" + kind);
  }

  bridge.markSessionContextDirty(commandCtx);
  const beforeN = norm(before);
  const afterN = norm(newFile);

  if (kind === "navigate_tree") {
    // 换分支：房间 id 与会话文件都不变，但内容全变 → 换代（relay reset 存储 → 回 0 条 → 推新分支全量）
    bridge.bumpEpoch("navigate_tree");
    return { ok: true, cancelled: false, kind, sessionFile: beforeN, sessionId: readSessionId() };
  }

  // 换会话：先对齐目标会话模型（已有会话恢复最后模型，新会话恢复默认模型），再下线旧房间并重新绑定
  try {
    await applySessionModelAfterOp(bridge, kind, sm);
  } catch (e: any) {
    log("换会话后对齐模型失败（已忽略）:", e?.message);
  }
  if (beforeN && afterN && beforeN !== afterN) {
    bridge.flushPending();
    bridge.send({ type: "room_closed", room: bridge.roomId }, { essential: true });
  }
  try {
    bridge.bindSession(bridge.ctx, { preserveContextDirty: true });
  } catch (e: any) {
    log("换会话后重新绑定失败:", e?.message);
  }
  const out: any = { ok: true, cancelled: false, kind, sessionFile: afterN || beforeN, sessionId: readSessionId() };
  if (kind === "fork" && forkText) out.text = forkText;
  return out;
}

/** 跳树并总结被放弃的分支（**兜底路径**：仅当 resolveNavigateTree() 拿不到公开 API 时使用）。
 *
 *  pi 1.3 的 AgentSession.navigateTree(targetId, {summarize}) 只通过 ExtensionCommandContext /
 *  AgentSession 暴露，事件 ctx 与 WebSocket 回调里没有这个方法。此时这里直接调用 pi 导出的
 *  collectEntriesForBranchSummary + generateBranchSummary（与 AgentSession 内部同一条实现），
 *  成功后用 SessionManager.branchWithSummary 落一条 branch_summary。
 *
 *  已知差异：这条兜底路径不会触发其他扩展的 session_before_tree / session_tree 钩子（没有公开的
 *  emit 入口，无法在不改 pi 的前提下手动触发）；能拿到公开 API 时走上面的 navigateTree。
 *
 *  与终端 /tree 的差异：终端选中 user message 时会把叶移到它的 parent 并把原文放回编辑器；
 *  本扩展的历史语义一直是“叶移到所选节点”，这里保持该语义，只额外附加摘要，避免同类节点
 *  在“直接跳转/跳转并总结”两种模式下落到不同位置。
 */
export async function bridgeNavigateTreeWithSummary(bridge: any, targetId: string, commandCtx?: any): Promise<any> {
  const sm: any = bridge.ctx && bridge.ctx.sessionManager;
  if (!sm || typeof sm.getLeafId !== "function" || typeof sm.branchWithSummary !== "function" || typeof sm.getEntry !== "function") {
    throw new RemoteError("not_ready", "当前上下文不支持带摘要的跳转");
  }
  const target = bridge.safeRead(() => sm.getEntry(targetId), null);
  if (!target) throw new RemoteError("not_found", "找不到要跳转的节点：" + targetId);
  const oldLeaf = bridge.safeRead(() => sm.getLeafId(), null);
  if (oldLeaf && String(oldLeaf) === String(targetId)) return { summary: false, noop: true };

  const pkg = await bridge.loadPiPackage();
  const collect = pkg && typeof pkg.collectEntriesForBranchSummary === "function" ? pkg.collectEntriesForBranchSummary : null;
  const generate = pkg && typeof pkg.generateBranchSummary === "function" ? pkg.generateBranchSummary : null;
  if (!collect || !generate) {
    throw new RemoteError("unsupported", "当前 pi 版本没有分支摘要接口（需要 collectEntriesForBranchSummary / generateBranchSummary）；请升级 pi，或改用直接跳转");
  }
  let entries: any[] = [];
  try {
    const prep = collect(sm, oldLeaf, targetId);
    entries = prep && Array.isArray(prep.entries) ? prep.entries : [];
  } catch (e: any) {
    throw new RemoteError("internal", "收集待总结分支失败：" + String((e && e.message) || e));
  }
  if (!entries.length) {
    // 没有可总结的条目（例如旧叶为空），仍然完成跳转，不能把“没摘要”当成“已成功总结”。
    bridge.snapshotPreSwitchContext(sm);
    try { sm.branch(targetId); } catch (e: any) {
      throw new RemoteError("internal", "跳转失败：" + String((e && e.message) || e));
    }
    bridge.markSessionContextDirty(commandCtx);
    return { summary: false, noop: false };
  }

  const model = bridge.ctx ? bridge.ctx.model : null;
  if (!model) throw new RemoteError("no_model", "pi 未选择模型，无法生成分支摘要；可改用直接跳转");

  // 认证与 pi 内部同源：模型注册表按 provider 解析；拿不到就交给 provider 自己的环境变量。
  let auth: any = {};
  try {
    const registry: any = bridge.ctx ? bridge.ctx.modelRegistry : null;
    if (registry && typeof registry.getApiKeyAndHeaders === "function") {
      const resolved = await registry.getApiKeyAndHeaders(model);
      if (resolved && resolved.ok) auth = resolved;
    }
  } catch (e: any) {
    log("分支摘要取认证失败（继续尝试环境变量）:", e?.message);
  }

  // relay 对 summarize 的 timeout 是 120s；这里留 10s 余量，超时就中止且不写摘要。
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
    if (ac.signal.aborted) throw new RemoteError("timeout", "分支摘要超时，未跳转");
    throw new RemoteError("internal", "生成分支摘要失败：" + String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
  }
  if (ac.signal.aborted || (result && result.aborted)) throw new RemoteError("timeout", "分支摘要已中止，未跳转");
  if (result && result.error) throw new RemoteError("internal", "生成分支摘要失败：" + String(result.error));
  const summary = String((result && result.summary) || "").trim();
  if (!summary) throw new RemoteError("internal", "分支摘要为空，未跳转");

  bridge.snapshotPreSwitchContext(sm);
  try {
    sm.branchWithSummary(targetId, summary, {
      readFiles: Array.isArray(result.readFiles) ? result.readFiles : [],
      modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles : [],
    }, false, result.usage);
  } catch (e: any) {
    throw new RemoteError("internal", "写入分支摘要失败：" + String((e && e.message) || e));
  }
  bridge.markSessionContextDirty(commandCtx);
  return {
    summary: true,
    summaryChars: summary.length,
    readFiles: Array.isArray(result.readFiles) ? result.readFiles.length : 0,
    modifiedFiles: Array.isArray(result.modifiedFiles) ? result.modifiedFiles.length : 0,
  };
}

/** 手动入口 /pi-remote：与远端命令走同一个 runSessionOp，行为完全一致 */
export async function bridgeRunManualOp(bridge: any, manualArgs: string, cmdCtx: any): Promise<any> {
  const m = String(manualArgs || "").trim();
  if (!m) {
    bridge.notifySafe(cmdCtx, `用法：/pi-remote [status | online | offline | new | switch <路径> | fork [entryId] | goto <entryId>]`, "warning");
    return { ok: false, error: "缺少参数" };
  }
  const sp = m.split(/\s+/);
  const kind = sp[0];
  const rest = sp.slice(1).join(" ").trim();
  try {
    if (kind === "status") {
      const idn = deviceIdentity(process.env, bridge.platform);
      const attach = attachDiagState(process.env, Date.now());
      const connState = bridge.authed ? "在线" : bridge.connected ? "鉴权中" : "离线";
      const attachState = attach.active ? "窗口已开" : "窗口未开";
      const summary = `Pi-Remote ${connState} · 设备 ${idn.deviceName}${idn.deviceId ? ` (${idn.deviceId.slice(0, 8)})` : ""} · ${attachState} · relay ${relayUrlOf(process.env)}`;
      bridge.notifySafe(cmdCtx, summary, bridge.authed ? "info" : "warning");
      return { ok: true, status: connState, attach, device: idn, relay: relayUrlOf(process.env) };
    }
    if (kind === "online") {
      bridge.autoStopped = false;
      bridge.autoAttachLastAt = 0;
      bridge.evaluateGate("manual-online");
      bridge.notifySafe(cmdCtx, "Pi-Remote：正在上线连接...", "info");
      return { ok: true };
    }
    if (kind === "offline") {
      bridge.autoStopped = true;
      const stopped = stopAttachWindow(process.env);
      bridge.suspendConnection();
      bridge.notifySafe(
        cmdCtx,
        stopped.stopped ? `Pi-Remote：已断开并停止后台 attach (pid=${stopped.pid})` : "Pi-Remote：当前会话已离线",
        "info",
      );
      return { ok: true, stopped };
    }
    // 命令上下文（ExtensionCommandContext）里有 pi 的公开 navigateTree；传给 runSessionOp，
    // 让手动 /pi-remote goto 与终端一样触发 session_before_tree / session_tree。
    if (kind === "new" || kind === "new_session") return await bridge.runSessionOp("new_session", {}, cmdCtx);
    if (kind === "switch" || kind === "switch_session" || kind === "resume") {
      if (!rest) throw new Error("用法：/pi-remote switch <sessionPath 或会话 id>");
      return await bridge.runSessionOp("switch_session", { sessionPath: rest }, cmdCtx);
    }
    if (kind === "fork") return await bridge.runSessionOp("fork", { entryId: rest || undefined }, cmdCtx);
    if (kind === "goto" || kind === "navigate_tree") {
      if (!rest) throw new Error("用法：/pi-remote goto <entryId>");
      return await bridge.runSessionOp("navigate_tree", { targetId: rest }, cmdCtx);
    }
    throw new Error("用法：/pi-remote [status | online | offline | new | switch <路径> | fork [entryId] | goto <entryId>]");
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
    const r = ui.notify(`📱 远程消息：${short}`, "info");
    if (r && typeof r.catch === "function") r.catch(() => {});
  } catch {}
}
