"use strict";
/**
 * Read the local pi sessions directory (~/.pi/agent/sessions) and build a summary that fits in a single frame.
 * Does not launch pi. Keeps only visible user/assistant text; thinking, raw tool output, and images are omitted.
 * When over budget, keeps the newest messages and reports how many earlier messages were omitted.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const stream = require("./lib/session-stream.cjs");

const TEXT_BUDGET = 140_000;
const PER_MESSAGE = 8_000;
const SESSION_FILE_EXPORT_DEFAULT_BYTES = 512 * 1024;
const SESSION_FILE_TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;
const SESSION_INFO_NAME_MAX = 200;

function diskError(code, message) {
  const err = new Error(message);
  err.code = code;
  err._structured = true;
  return err;
}

function fsToDiskError(err, action) {
  if (err && err._structured) return err;
  const code = err && typeof err.code === "string" ? err.code : "";
  const detail = String((err && err.message) || err || "unknown error");
  if (code === "ENOENT") return diskError("not_found", action + " failed: file not found (" + detail + ")");
  if (code === "EACCES" || code === "EPERM") return diskError("internal", action + " failed: permission denied (" + detail + ")");
  if (code === "EISDIR") return diskError("bad_args", action + " failed: target is a directory");
  return diskError("internal", action + " failed: " + detail);
}

function writeAllSync(fd, chunk) {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off);
    if (!n) throw diskError("internal", "Disk write returned 0 bytes");
    off += n;
  }
}

function textOf(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && block.text) parts.push(String(block.text));
    else if (block.type === "image") parts.push("[image]");
    else if (block.type === "toolCall") parts.push("call " + String(block.name || "tool"));
  }
  return parts.join("\n");
}

function plainTextOf(message) {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && b.type === "text")
    .map((b) => String(b.text || ""))
    .join("\n");
}

/**
 * Parse JSONL session text.
 * strict=true is used for disk writes/exports (any corrupt line or missing header throws a structured error);
 * strict=false is used for fault-tolerant scanning in readArchive.
 */
function* parseSessionRaw(raw, { strict = false, action = "read session", textOnly = false } = {}) {
  const source = String(raw || "").replace(/^\uFEFF/, "");
  let header = null;
  let sawFirst = false;
  let name = "";
  let leafId = null;
  const entries = [];
  const byId = new Map();
  const labels = new Map();

  // Parse incrementally. A single split of a dense conversation can
  // allocate tens of thousands of strings before cancellation can run.
  for (let i = 0, start = 0; start < source.length; i++) {
    if (i && i % 128 === 0) yield;
    const newline = source.indexOf("\n", start);
    const end = newline < 0 ? source.length : newline;
    const line = source.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      if (strict) throw diskError("internal", action + " failed: line " + (i + 1) + " of session file is not valid JSON (file may be corrupted)");
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      if (strict) throw diskError("internal", action + " failed: line " + (i + 1) + " of session file is not a pi session entry (file may be corrupted)");
      continue;
    }
    if (!sawFirst) {
      sawFirst = true;
      if (strict) {
        if (entry.type !== "session" || typeof entry.id !== "string" || !entry.id) {
          throw diskError("internal", action + " failed: not a valid pi session file (missing session header)");
        }
        header = entry;
        if (typeof entry.leafId === "string" && entry.leafId) leafId = entry.leafId;
        continue;
      }
    }
    if (strict && entry.type === "session" && header) {
      throw diskError("internal", action + " failed: multiple session headers");
    }
    if (entry.type === "session" && !header) {
      header = entry;
      if (typeof entry.leafId === "string" && entry.leafId) leafId = entry.leafId;
      continue;
    }
    // A text export needs branch links for tool messages, never their
    // potentially large contents. Keep original entries for all edits.
    if (textOnly && entry.type === "message" && entry.message?.role !== "user" &&
        entry.message?.role !== "assistant") entry.message = undefined;
    entries.push(entry);
    if (entry.type === "leaf" && typeof (entry.leafId || entry.leaf) === "string") {
      leafId = String(entry.leafId || entry.leaf);
    }
    if (typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry);
      leafId = entry.id;
    }
    if (entry.type === "session_info" && entry.name) {
      name = String(entry.name).trim();
    } else if (entry.type === "label" && typeof entry.targetId === "string" && entry.targetId) {
      if (typeof entry.label === "string" && entry.label) {
        labels.set(entry.targetId, { label: entry.label, timestamp: typeof entry.timestamp === "string" ? entry.timestamp : undefined });
      } else {
        labels.delete(entry.targetId);
      }
    }
  }
  if (strict && (!header || header.type !== "session" || typeof header.id !== "string" || !header.id)) {
    throw diskError("internal", action + " failed: not a valid pi session file (missing session header)");
  }
  return { header, entries, byId, leafId, name, labels };
}

function parseTimestampMs(raw) {
  const ms = typeof raw === "number" ? Math.trunc(raw) : typeof raw === "string" ? Date.parse(raw) : NaN;
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

/** Only non-session_info body/tree entries with parentId make a session tree-structured;
 *  an appended session_info (rename) must not make a legacy flat session look like a tree and hide history. */
function hasTreeEntries(entries) {
  return (
    Array.isArray(entries) &&
    entries.some(
      (e) => e && e.type !== "session_info" && typeof e.id === "string" && e.id && Object.prototype.hasOwnProperty.call(e, "parentId"),
    )
  );
}

/** Walk parentId back to root from leafId and reverse to root->leaf; falls back to sequential order for legacy/test entries without parentId or id. */
function* buildActiveBranch(entries, { byId = null, leafId = null } = {}) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const hasTree = hasTreeEntries(entries);
  if (!hasTree) return [...entries];
  const map = byId instanceof Map ? byId : new Map();
  if (!(byId instanceof Map)) {
    for (const e of entries) {
      if (e && typeof e.id === "string" && e.id) map.set(e.id, e);
    }
  }
  let cur = leafId && map.has(leafId) ? map.get(leafId) : null;
  if (!cur) {
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      if (entries[i] && typeof entries[i].id === "string" && entries[i].id) {
        cur = entries[i];
        break;
      }
    }
  }
  if (!cur) return [...entries];
  // A common Pi log is already in branch order. Unique IDs, a real
  // root, the selected final leaf and every parent link must agree.
  // Only return the original array for a verified linear branch so the
  // preview can safely use file order. Fall back to the cancellable walk.
  if (map.size === entries.length && cur === entries.at(-1) && entries[0]?.parentId === null) {
    let i = 1;
    while (i < entries.length && entries[i].parentId === entries[i - 1].id) {
      if (++i % 512 === 0) yield;
    }
    if (i === entries.length) return entries;
  }
  const out = [];
  const seen = new Set();
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    if (out.length % 512 === 0) yield;
    cur = cur.parentId ? map.get(String(cur.parentId)) || null : null;
  }
  return out.reverse();
}

function traceBranchToId(byId, targetId) {
  if (!byId || !targetId) return [];
  let cur = byId.get(String(targetId)) || null;
  const out = [];
  const seen = new Set();
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id);
    out.push(cur);
    cur = cur.parentId ? byId.get(String(cur.parentId)) || null : null;
  }
  return out.reverse();
}

function* readStrictFile(file, action) {
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (err) {
    throw fsToDiskError(err, action);
  }
  if (!stat.isFile()) throw diskError("bad_args", action + " failed: not a regular file");
  if (stat.size > stream.LARGE) {
    try {
      const parsed = yield* stream.scan(file, stat, { strict: true, textOf, clipPreview, perMessage: PER_MESSAGE });
      return { stat, parsed };
    } catch (error) { throw fsToDiskError(error, action); }
  }
  let raw;
  try {
    raw = yield* stream.contents(file, stat, true);
  } catch (err) {
    throw fsToDiskError(err, action);
  }
  return { stat, parsed: { ...(yield* parseSessionRaw(raw, { strict: true, action })), endsWithNewline: raw.endsWith("\n") } };
}

function trimNonEmpty(raw, maxLen = 200) {
  if (typeof raw !== "string") return "";
  const s = raw.trim();
  return s ? s.slice(0, maxLen) : "";
}

/** Extract the last-used model and thinking level along the active branch (in root -> leaf order).
 *  Covers model_change / thinking_level_change as well as provider / model / thinkingLevel on assistant messages. */
function extractSessionModelMeta(branch) {
  const { lastModel, lastThinkingLevel } = modelState(branch);
  return { lastModel, lastThinkingLevel };
}

function modelState(branch, prior) {
  let lastModel = prior?.lastModel ?? null;
  let lastModelChange = prior?.lastModelChange ?? null;
  let lastThinkingLevel = prior?.lastThinkingLevel ?? null;
  for (const entry of branch) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.type === "model_change") {
      const provider = trimNonEmpty(entry.provider, 100);
      const modelId = trimNonEmpty(entry.modelId || entry.model, 200);
      if (modelId) {
        const next = provider ? { provider, modelId } : { modelId };
        lastModelChange = next;
        lastModel = next;
      }
    } else if (entry.type === "thinking_level_change") {
      const lvl = trimNonEmpty(entry.thinkingLevel || entry.level, 32);
      if (lvl) lastThinkingLevel = lvl;
    } else if (entry.type === "message" && entry.message && entry.message.role === "assistant") {
      const msg = entry.message;
      const modelId = trimNonEmpty(msg.modelId || msg.model, 200);
      let provider = trimNonEmpty(msg.provider, 100);
      if (!provider && modelId && lastModelChange && lastModelChange.modelId === modelId && lastModelChange.provider) {
        provider = lastModelChange.provider;
      }
      if (modelId) {
        lastModel = provider ? { provider, modelId } : { modelId };
      }
      const msgThinking = trimNonEmpty(msg.thinkingLevel, 32);
      if (msgThinking) lastThinkingLevel = msgThinking;
    }
  }
  return { lastModel, lastModelChange, lastThinkingLevel };
}

function clipPreview(value, limit) {
  if (value.length <= limit) return value;
  let end = Math.max(0, limit - 1);
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return value.slice(0, end) + "…";
}

function readArchive(file, options = {}) {
  return stream.collect(archiveSteps(file, options));
}

function readLibraryMetadata(file, current, index, observed, admit, rememberWindow) {
  const steps = archiveSteps(file, { requireHeader: true, metadataOnly: true, index, observed, admit, rememberWindow });
  return observed && observed.size <= 65536n ? stream.collect(steps) : stream.collectAsync(steps, current);
}

function readLibraryPreview(file, current, index) {
  return stream.collectAsync(archiveSteps(file, { requireHeader: true, index }), current, 3);
}

function readFirstExcerpt(file, stat, entry) {
  const fd = stream.open(file, stat);
  try {
    const excerpt = clipPreview(textOf(stream.readEntry(fd, entry, true).message).trim(), 80);
    stream.check(fd, stat);
    return excerpt;
  } finally { fs.closeSync(fd); }
}

function* archiveSteps(file, options) {
  const budget = options.textBudget || TEXT_BUDGET;
  const perMessage = options.perMessage || PER_MESSAGE;
  const stat = options.observed ?? fs.lstatSync(file);
  if (!stat.isFile()) throw diskError("bad_args", "Not a regular session file");
  let parsed;
  const index = options.index;
  const learn = options.metadataOnly && index?.startLinear && stat.size <= stream.LARGE;
  const preview = !options.metadataOnly && index?.unchanged && !options.admit &&
    budget === TEXT_BUDGET && perMessage === PER_MESSAGE;
  const cached = preview && index.prior?.preview &&
    stream.sameVersion(stat, index.prior.stat) ? index.prior : null;
  if (cached) parsed = cached.parsed;
  else if ((index && !learn) || stat.size > stream.LARGE) {
    parsed = yield* stream.scan(file, stat, { strict: false, textOf, clipPreview, perMessage,
      index, admit: options.admit, metadataOnly: options.metadataOnly, preview: !options.metadataOnly,
      window: preview && !index.prior ? index.window : undefined });
    if (!parsed) return null;
  } else {
    const raw = yield* stream.contents(file, stat, false, options.admit, false, learn ? index : null);
    if (raw === null) return null;
    parsed = yield* parseSessionRaw(raw, { strict: false });
    if (learn) {
      parsed.endsWithNewline = raw.endsWith("\n");
      index.next.parsed = parsed;
    }
  }
  const { header, entries, byId, leafId, name } = parsed;
  if (options.requireHeader && (!header || header.type !== "session" || typeof header.id !== "string" || !header.id)) {
    throw diskError("bad_args", "Missing Pi session header");
  }
  const next = index?.next;
  const previous = next?.retained?.linear;
  const window = next?.window;
  // A compact index or an exact, contiguous preview window already
  // identifies the suffix in branch order. Other files need a parent walk.
  const branch = cached ? cached.preview.entries :
    previous || window ? entries : yield* buildActiveBranch(entries, { byId, leafId });
  const models = window ? { lastModel: window.row.lastModel, lastThinkingLevel: window.row.lastThinkingLevel }
    : cached ? cached.linear.models : modelState(branch, previous?.models);
  const { lastModel, lastThinkingLevel } = models;
  const messages = [];
  let messageCount = window ? window.row.messageCount - window.count :
    cached ? cached.linear.messageCount - branch.length : previous?.messageCount || 0;
  let firstMessage = null, firstUser = window?.first ?? cached?.preview.firstUser;
  if (previous?.hasFirstUser) index.sameExcerpt = true;
  for (const entry of branch) {
    if (entry?.type !== "message" || !entry.message) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = parsed.streamed ? "" : clipPreview(textOf(entry.message).trim(), perMessage);
    const length = parsed.streamed ? entry.chars : text.length;
    if (!length) continue;
    if (role === "user" && !firstUser && !previous?.hasFirstUser) {
      firstUser = entry;
      if (!parsed.streamed) firstMessage = clipPreview(text, 80);
    }
    messageCount++;
    if (!options.metadataOnly) messages.push({ id: String(entry.id || messages.length), role, entry, text, length });
  }
  if (window) {
    next.linear = { entryCount: window.entryCount, messageCount, models, hasFirstUser: !!firstUser };
  } else if (next) {
    // The active totals can stand in for the prefix only when its
    // parent chain reaches a real root and the selected leaf is known.
    const compact = options.metadataOnly ? (previous ||
      (index.batch && stream.SessionIndexes.exceedsBudget(entries.length)) ||
      (stat.size <= stream.LARGE && stream.SessionIndexes.sequentialPreview(messageCount))) :
      preview && stat.size > stream.LARGE && stream.SessionIndexes.exceedsBudget(entries.length);
    if (compact && (previous || (branch[0]?.parentId === null &&
        byId.get(leafId) === branch.at(-1) && hasTreeEntries(branch)))) {
      const entryCount = (previous?.entryCount || 0) + entries.length;
      next.linear = { entryCount, messageCount, models, hasFirstUser: !!(previous?.hasFirstUser || firstUser) };
    } else if (learn) index.next = null;
    else next.firstUser = firstUser;
  }
  if (parsed.streamed && firstUser) {
    // Retained entries preserve identity only after the full old byte
    // prefix matched. A branch switch can still select a different user.
    if (options.metadataOnly && index?.reuseExcerpt && next?.retained?.firstUser === firstUser) {
      index.sameExcerpt = true;
    } else if (firstUser.summary) firstMessage = firstUser.summary;
    else if (options.metadataOnly) firstMessage = readFirstExcerpt(file, stat, firstUser);
  }
  const mtime = Number(stat.mtimeMs);
  const headerTs = header ? parseTimestampMs(header.timestamp) : undefined;
  const metadata = {
    id: header && header.id ? String(header.id) : sessionIdFromFileName(file),
    path: options.metadataOnly ? "" : file,
    cwd: header && header.cwd ? String(header.cwd) : "",
    name: name || null,
    firstMessage,
    messageCount,
    ...(!options.metadataOnly && { modified: new Date(mtime).toISOString() }),
    updatedAt: mtime,
    sizeBytes: Number(stat.size),
    createdAt: headerTs !== undefined ? headerTs : mtime,
    parentSession: header && header.parentSession ? String(header.parentSession) : null,
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  };
  // A cached index can reread the first user record for the excerpt.
  // Read the remaining selected records only for an actual preview.
  if (options.metadataOnly) {
    // Do not retain a slice of a large user message or duplicate the
    // already-owned absolute path in every confirmed observation.
    if (options.rememberWindow && messageCount * perMessage > budget) {
      const range = stream.previewWindow(parsed, branch, firstUser, budget, metadata.sizeBytes);
      if (range) options.rememberWindow(range);
    }
    const detached = JSON.parse(JSON.stringify(metadata));
    detached.path = file;
    return detached;
  }
  let used = 0;
  let start = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const next = messages[index].length;
    if (used + next > budget && start < messages.length) break;
    used += next;
    start = index;
  }
  const kept = [];
  const fd = parsed.streamed ? stream.open(file, stat) : null;
  try {
    if (fd !== null) stream.check(fd, stat);
    for (let n = start; n < messages.length; n++) {
      const { id, role, entry, text } = messages[n];
      const body = window ? entry.previewText :
        fd === null ? text : clipPreview(textOf(stream.readEntry(fd, entry, true).message).trim(), perMessage);
      const timestamp = parseTimestampMs(entry.timestamp);
      if (entry === firstUser && !metadata.firstMessage) metadata.firstMessage = clipPreview(body, 80);
      kept.push({ id, role, text: body, ...(timestamp !== undefined && { timestamp }) });
      if (fd !== null) yield;
    }
    if (fd !== null) {
      if (firstUser && !metadata.firstMessage) {
        metadata.firstMessage = clipPreview(textOf(stream.readEntry(fd, firstUser, true).message).trim(), 80);
      }
      stream.check(fd, stat);
    }
  } finally { if (fd !== null) fs.closeSync(fd); }
  if (parsed.streamed && preview && !cached && (index.prior?.linear || next?.linear) &&
      !stream.SessionIndexes.exceedsBudget(kept.length)) {
    index.preview = { count: messageCount, firstUser, entries: messages.slice(start).map(item => item.entry) };
  }
  const omitted = messageCount - kept.length;
  return {
    ...metadata,
    truncated: omitted > 0,
    omitted,
    messages: kept,
  };
}

// Text export is the visible conversation. Tool payloads, attachments,
// internal instructions and summaries belong only in an explicit raw export.
function* conversationTextFromEntries(branch) {
  const parts = [];
  let visited = 0;
  for (const entry of branch) {
    if (++visited % 512 === 0) yield;
    if (entry?.type !== "message") continue;
    const role = entry.message?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = plainTextOf(entry.message);
    if (text) parts.push((role === "user" ? "[User]: " : "[Assistant]: ") + text);
  }
  return parts.join("\n\n");
}

// Append just one small rename entry. Opening without O_CREAT avoids
// recreating a file removed by Pi between validation and the write.
function verifyAndTruncateAppended(handle, stat, data, written) {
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

function appendSessionInfo(file, stat, line) {
  const data = Buffer.from(line, "utf8");
  let fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0));
  let written = 0;
  try {
    const live = fs.fstatSync(fd);
    if (live.dev !== stat.dev || live.ino !== stat.ino || live.size !== stat.size ||
        live.mtimeMs !== stat.mtimeMs || live.ctimeMs !== stat.ctimeMs) {
      throw diskError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    }
    written = fs.writeSync(fd, data, 0, data.length);
    if (written !== data.length) throw new Error("Incomplete session name write");
    fs.fsyncSync(fd);
    const after = fs.fstatSync(fd);
    if (after.size !== stat.size + written || !stream.sameVersion(after, fs.lstatSync(file))) {
      throw diskError("result_unknown", "Another process changed the file during the write");
    }
  } catch (error) {
    // On a short write or sync error undo only a verifiable suffix from
    // this operation. Never truncate through another writer's append.
    if (written > 0) {
      try {
        if (!verifyAndTruncateAppended(fd, stat, data, written)) throw new Error("Session changed");
      } catch {
        // On Windows, ftruncateSync (or positioned read) on an O_APPEND handle can fail.
        // Close it and retry on a non-append read/write ("r+") handle after re-verifying identity and bytes.
        fs.closeSync(fd);
        fd = null;
        let truncFd = null;
        try {
          truncFd = fs.openSync(file, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
          if (!verifyAndTruncateAppended(truncFd, stat, data, written)) throw new Error("Session changed");
        } catch {
          throw diskError("result_unknown", "The session write could not be verified");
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

function renameSessionFileOnDisk(file, rawName, options = {}) {
  return stream.collect(renameSteps(file, rawName, options));
}

function renameSessionFileAsync(file, rawName, options = {}) {
  return stream.collectAsync(renameSteps(file, rawName, options), options.current);
}

function* renameSteps(file, rawName, options) {
  const name = String(rawName == null ? "" : rawName).replace(/[\r\n]+/g, " ").trim();
  if (!name) throw diskError("bad_args", "rename_session_file requires name");
  if (name.length > SESSION_INFO_NAME_MAX) {
    throw diskError("bad_args", "Session name is too long (max " + SESSION_INFO_NAME_MAX + " characters)");
  }
  const { stat, parsed } = yield* readStrictFile(file, "rename");
  if (options.sessionId && options.sessionId !== parsed.header.id) {
    throw diskError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  const entryId = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
  const entry = {
    type: "session_info",
    id: entryId,
    ...(hasTreeEntries(parsed.entries) ? { parentId: parsed.leafId || null } : {}),
    timestamp: new Date().toISOString(),
    name,
  };
  const prefix = parsed.endsWithNewline ? "" : "\n";
  try {
    options.ensureCurrent?.();
    appendSessionInfo(file, stat, prefix + JSON.stringify(entry) + "\n");
  } catch (err) {
    throw fsToDiskError(err, "rename");
  }
  if (options.committed) return options.committed(parsed.header.id, file);
  const archive = yield* archiveSteps(file, {});
  archive.name = name;
  const session = manifestRow(archive);
  return {
    ok: true,
    id: String(parsed.header.id),
    sessionPath: file.replace(/\\/g, "/"),
    name,
    previousName: parsed.name || null,
    entryId,
    session,
    archive,
  };
}

function exportSessionFileOnDisk(file, rawFormat = "text", options = {}) {
  return stream.collect(exportSteps(file, rawFormat, options));
}

function exportSessionFileAsync(file, format, options) {
  return stream.collectAsync(exportSteps(file, format, options), options.current, 3);
}

function* exportSteps(file, format = "text", options) {
  if (format !== "text" && format !== "jsonl") throw diskError("bad_args", "Choose text or JSONL");
  const stat = fs.lstatSync(file);
  if (!stat.isFile()) throw diskError("bad_args", "Not a regular session file");
  const limit = format === "jsonl" ? SESSION_FILE_EXPORT_DEFAULT_BYTES : SESSION_FILE_TEXT_READ_MAX_BYTES;
  if (stat.size > limit) throw diskError("payload_too_large", "Session exceeds the export limit");
  // Even on a warm disk let an in-flight download close between 256 KiB reads.
  const raw = yield* stream.contents(file, stat, true, undefined, true);
  // Make cancellation observable after reading a large body even if
  // the disk supplied every chunk in less than one scheduler slice.
  if (stat.size >= 65536) yield true;
  const parsed = yield* parseSessionRaw(raw, { strict: true, action: "export", textOnly: format === "text" });
  if (options.sessionId && options.sessionId !== parsed.header.id) {
    throw diskError("session_switched", "The selected session changed");
  }
  let text = raw;
  if (format === "text") {
    const branch = yield* buildActiveBranch(parsed.entries, parsed);
    text = yield* conversationTextFromEntries(branch);
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > SESSION_FILE_EXPORT_DEFAULT_BYTES) throw diskError("payload_too_large", "Export exceeds 512 KiB");
  options.ensureCurrent?.();
  return { format, text, chars: text.length, bytes };
}

function forkSessionFileOnDisk(file, options = {}) {
  return stream.collect(forkSteps(file, options));
}

function forkSessionFileAsync(file, options = {}) {
  return stream.collectAsync(forkSteps(file, options), options.current);
}

// Only completed forks have .jsonl names. A scan or a concurrent Pi launch
// must never discover a prefix of a branch still being copied.
function publishBranch(temp, target) {
  try { fs.linkSync(temp, target); }
  catch (error) {
    if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EPERM"].includes(error.code)) throw error;
    // Filesystems without hard links still get exclusive creation.
    fs.copyFileSync(temp, target, fs.constants.COPYFILE_EXCL);
  }
}

function* forkSteps(file, options) {
  const { stat, parsed } = yield* readStrictFile(file, "fork");
  if (options.sessionId && options.sessionId !== parsed.header.id) {
    throw diskError("session_switched", "The selected session file has changed. Refresh the list and try again.");
  }
  const entryId = typeof options.entryId === "string" ? options.entryId.trim() : "";
  const rawPos = options.position;
  if (rawPos != null && rawPos !== "at" && rawPos !== "before") {
    throw diskError("bad_args", "fork_session_file position must be at or before");
  }
  const position = rawPos === "before" ? "before" : rawPos === "at" ? "at" : undefined;

  let targetEntry = null;
  let pathEntries;
  let allowEmptyBefore = false;
  if (entryId) {
    targetEntry = parsed.byId.get(entryId) || null;
    if (!targetEntry) throw diskError("not_found", "Fork entry not found: " + entryId);
    if (position === "before") {
      allowEmptyBefore = true;
      pathEntries = targetEntry.parentId ? traceBranchToId(parsed.byId, targetEntry.parentId) : [];
    } else {
      pathEntries = traceBranchToId(parsed.byId, targetEntry.id);
    }
  } else {
    pathEntries = yield* buildActiveBranch(parsed.entries, { byId: parsed.byId, leafId: parsed.leafId });
  }

  const isMessageEntry = (e) => e && e.type === "message" && e.message && (e.message.role === "user" || e.message.role === "assistant");
  if (!allowEmptyBefore) {
    if (!pathEntries.length) {
      const anyMessage = parsed.entries.some(isMessageEntry);
      if (!anyMessage) throw diskError("bad_args", "This session has no user/assistant messages to fork");
      throw diskError("bad_args", "This session has no active branch");
    }
    if (!pathEntries.some(isMessageEntry)) {
      throw diskError("bad_args", "This session has no user/assistant messages to fork");
    }
  }

  const kept = [];
  const replacementByLabelId = new Map();
  const pendingLabelIds = [];
  let lastId = null;
  for (const entry of pathEntries) {
    if (entry.type === "label") {
      if (typeof entry.id === "string" && entry.id) pendingLabelIds.push(entry.id);
      continue;
    }
    if (typeof entry.id === "string" && entry.id) {
      for (const lid of pendingLabelIds) replacementByLabelId.set(lid, entry.id);
      lastId = entry.id;
    }
    pendingLabelIds.length = 0;
    kept.push(entry);
  }
  const pathIds = new Set(kept.map((e) => e.id).filter(Boolean));
  const extraLabels = [];
  let labelParent = lastId;
  for (const [targetId, label] of parsed.labels) {
    if (!pathIds.has(targetId)) continue;
    let lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    while (pathIds.has(lid)) lid = crypto.randomUUID().replace(/-/g, "").slice(0, 8);
    pathIds.add(lid);
    extraLabels.push({
      type: "label",
      id: lid,
      parentId: labelParent,
      timestamp: label.timestamp || new Date().toISOString(),
      targetId,
      label: label.label,
    });
    labelParent = lid;
  }

  const newId = crypto.randomUUID();
  const timestamp = new Date().toISOString();
  const fileName = timestamp.replace(/[:.]/g, "-") + "_" + newId + ".jsonl";
  const newFile = path.join(path.dirname(file), fileName);
  const cwd = String(parsed.header.cwd || options.cwd || process.cwd());
  const header = {
    type: "session",
    version: Number(parsed.header.version) || 3,
    id: newId,
    timestamp,
    cwd,
    parentSession: file,
  };

  let sourceFd = null;
  const temp = newFile + ".partial";
  let outFd = null;
  let created = false;
  try {
    sourceFd = stream.open(file, stat);
    if (position === "before" && targetEntry?.message?.role === "user") {
      targetEntry = stream.readEntry(sourceFd, targetEntry);
    }
    options.ensureCurrent?.();
    outFd = fs.openSync(temp, "wx", 0o600);
    created = true;
    writeAllSync(outFd, JSON.stringify(header) + "\n");
    let nextParent = null;
    for (const meta of kept) {
      if (parsed.streamed) yield;
      const entry = stream.readEntry(sourceFd, meta);
      const copy = { ...entry, parentId: nextParent };
      if (entry.type === "compaction") {
        if (entry.firstKeptEntryId === entry.id) copy.firstKeptEntryId = entry.id;
        else copy.firstKeptEntryId = replacementByLabelId.get(String(entry.firstKeptEntryId)) || entry.firstKeptEntryId;
      }
      writeAllSync(outFd, JSON.stringify(copy) + "\n");
      if (typeof entry.id === "string" && entry.id) nextParent = entry.id;
    }
    for (const label of extraLabels) writeAllSync(outFd, JSON.stringify(label) + "\n");
    stream.check(sourceFd, stat);
    const current = fs.statSync(file);
    if (!stream.sameVersion(current, stat)) throw diskError("session_switched", "The selected session file has changed. Refresh the list and try again.");
    fs.fsyncSync(outFd);
    fs.closeSync(outFd);
    outFd = null;
    options.ensureCurrent?.();
    publishBranch(temp, newFile);
  } catch (err) {
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} outFd = null; }
    throw fsToDiskError(err, "write new session");
  } finally {
    if (created) { try { fs.unlinkSync(temp); } catch {} }
    if (sourceFd !== null) { try { fs.closeSync(sourceFd); } catch {} }
    if (outFd !== null) { try { fs.closeSync(outFd); } catch {} }
  }

  if (options.committed) return options.committed(newId, newFile);
  const archive = yield* archiveSteps(newFile, {});
  const session = manifestRow(archive);
  let forkText = null;
  if (position === "before" && targetEntry && targetEntry.type === "message" && targetEntry.message && targetEntry.message.role === "user") {
    forkText = plainTextOf(targetEntry.message).trim() || null;
  }
  return {
    ok: true,
    id: newId,
    sessionPath: newFile.replace(/\\/g, "/"),
    parentSession: file.replace(/\\/g, "/"),
    cwd,
    name: archive.name || null,
    firstMessage: archive.firstMessage || null,
    session,
    archive,
    ...(forkText ? { text: forkText } : {}),
  };
}

/** Strip only a Pi date/time prefix. Underscores can be part of an id. */
function sessionIdFromFileName(file) {
  const value = String(file || "");
  const base = value.slice(Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\")) + 1).replace(/\.jsonl$/i, "");
  const id = base.replace(/^(?:\d+|\d{4}-\d{2}-\d{2}(?:T[\d:.-]+Z?)?)_/, "");
  return /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(id) ? id : "";
}

// Additions and replacements can share a directory timestamp. Every
// discovery pass must observe names again. Known-file hints bypass this
// walk, and unchanged file contents still reuse their verified rows.
function filesInFolder(dir, onIncomplete) {
  if (!fs.lstatSync(dir).isDirectory()) throw diskError("bad_args", "Invalid history folder");
  const files = [];
  const prefix = path.join(dir, path.sep);
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.endsWith(".jsonl")) continue;
    if (!entry.isFile()) { onIncomplete?.(); continue; }
    files.push(prefix === "." + path.sep ? entry.name : prefix + entry.name);
  }
  return files;
}

function* sessionFolders(root, onIncomplete, excluded) {
  if (!root) throw diskError("bad_args", "No session directory");
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (excluded?.has(dir.name)) continue;
    if (dir.isSymbolicLink()) { onIncomplete?.(); continue; }
    if (dir.isDirectory()) yield path.join(root, dir.name);
  }
}

function listSessionFiles(root, onIncomplete, excluded) {
  const out = [];
  for (const dir of sessionFolders(root, onIncomplete, excluded)) {
    try {
      for (const file of filesInFolder(dir, onIncomplete)) out.push(file);
    } catch (error) {
      if (!onIncomplete) throw error;
      onIncomplete();
    }
  }
  return out;
}

function defaultSessionRoot(home = process.env.HOME || process.env.USERPROFILE || "") {
  return path.join(home, ".pi", "agent", "sessions");
}

/** Manifest row for session_manifest (excludes message body). */
function manifestRow(archive) {
  return {
    id: archive.id,
    path: archive.path,
    cwd: archive.cwd,
    name: archive.name,
    firstMessage: archive.firstMessage,
    messageCount: archive.messageCount,
    sizeBytes: archive.sizeBytes,
    createdAt: Math.max(0, Math.trunc(archive.createdAt || 0)),
    updatedAt: Math.max(0, Math.trunc(archive.updatedAt || 0)),
    parentSession: archive.parentSession,
    ...(archive.lastModel ? { lastModel: archive.lastModel } : {}),
    ...(archive.lastThinkingLevel ? { lastThinkingLevel: archive.lastThinkingLevel } : {}),
    active: false,
  };
}

module.exports = {
  TEXT_BUDGET,
  extractSessionModelMeta,
  readLibraryPreview,
  readLibraryMetadata,
  readArchive,
  listSessionFiles,
  filesInFolder,
  sessionFolders,
  sessionIdFromFileName,
  defaultSessionRoot,
  manifestRow,
  renameSessionFileAsync,
  forkSessionFileAsync,
  renameSessionFileOnDisk,
  exportSessionFileOnDisk,
  exportSessionFileAsync,
  forkSessionFileOnDisk,
};
