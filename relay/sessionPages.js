"use strict";

// A revision identifies an ordered, visible device library in this relay
// process. No cursors on disk and no retained per-viewer copy of the rows.
const { randomBytes } = require("node:crypto");
const { canonicalCwd, UNREGISTERED_DEVICE } = require("./devices");
const { DEFAULT_ACCOUNT } = require("./index");
const { limits } = require("./protocol.json");
const { errorFrame } = require("./wire");
const { log } = require("./util");

const CURSOR = /^([a-zA-Z0-9_-]{16})\.([1-9][0-9]{0,14})$/;
const REVISION = /^[a-zA-Z0-9_-]{16}$/;
const views = new WeakMap();

function equalIds(a, b) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function visibleSessions(index, rooms, accountId, deviceId, platform) {
  const rows = index.orderedSessions(accountId, deviceId);
  const online = new Set();
  for (const room of rooms.map.values()) {
    if (room.online && (room.deviceId || UNREGISTERED_DEVICE) === deviceId &&
        (room.accountId || DEFAULT_ACCOUNT) === accountId) online.add(room.id);
  }
  const hidden = new Set();
  if (rooms.cleanup?.pending.size) {
    for (const { id } of rows) if (rooms.cleanup.has(accountId, deviceId, id)) hidden.add(id);
  }
  const last = views.get(rows);
  if (last && last.platform === platform && equalIds(last.online, online) && equalIds(last.hidden, hidden)) return last;
  const view = {
    revision: randomBytes(12).toString("base64url"),
    rows: hidden.size ? rows.filter(row => !hidden.has(row.id)) : rows,
    platform, online, hidden, pageEnds: new Map(),
  };
  views.set(rows, view);
  return view;
}

function publicRow(row, view, paged) {
  return {
    ...(row.clearedAt ? { clearedAt: row.clearedAt } : {}),
    id: row.id,
    name: row.name || "",
    path: row.path || "",
    parentSession: row.parentSession || null,
    firstMessage: row.firstMessageEnc || row.firstMessage || null,
    cwd: canonicalCwd(row.cwd || "", view.platform),
    messageCount: row.messageCount || 0,
    sizeBytes: row.sizeBytes || 0,
    updatedAt: row.updatedAt || 0,
    active: !!row.active,
    online: view.online.has(row.id),
    deleted: false,
    ...(paged && row.lastModel ? { lastModel: row.lastModel } : {}),
    ...(paged && row.lastThinkingLevel ? { lastThinkingLevel: row.lastThinkingLevel } : {}),
  };
}

// Search the visible index from an ordinary page boundary or an earlier
// match cursor. Keep neither query strings nor extra result caches. Even
// when no rows match, one request has a bounded number of rows to inspect.
function matchPage(view, response, needle, start, limit, budget, fail) {
  const { rows, revision } = view;
  const sessions = [];
  const page = { ...response, type: "session_matches", revision, sessions };
  const end = Math.min(rows.length, start + limits.sessionScanMax);
  let bytes = Buffer.byteLength(JSON.stringify({ ...page, truncated: false, nextCursor: revision + "." + rows.length }));
  const includes = value => typeof value === "string" && value.toLowerCase().includes(needle);
  let i = start, chars = 0;
  for (; i < end; i++) {
    const row = rows[i];
    // A few unusually long previews can otherwise occupy the event loop
    // for far longer than an ordinary 8k-row scan. Always advance one row.
    chars += (row.name?.length || 0) + (row.cwd?.length || 0) + (row.firstMessage?.length || 0);
    if (i > start && chars > limits.sessionScanChars) break;
    if (!includes(row.name) && !includes(canonicalCwd(row.cwd || "", view.platform)) &&
        (row.firstMessageEnc || !includes(row.firstMessage))) continue;
    if (sessions.length >= limit) break;
    const entry = publicRow(row, view, true);
    bytes += Buffer.byteLength(JSON.stringify(entry)) + (sessions.length ? 1 : 0);
    if (bytes > budget) {
      if (!sessions.length) return fail("payload_too_large");
      break;
    }
    sessions.push(entry);
  }
  const truncated = i < rows.length;
  return { ...page, truncated, nextCursor: truncated ? revision + "." + i : null };
}

// Only page when both ends opted in. Filter pending removals BEFORE
// slicing even on the legacy path so they cannot displace visible rows.
function sessionList(frame, { accountId, index, rooms, config, paged, changes, search, tokens }) {
  const id = frame.id ? String(frame.id) : null;
  const deviceId = typeof frame.deviceId === "string" ? frame.deviceId.trim() : "";
  const fail = (code, message) => errorFrame(code, message, { id, deviceId });
  if (!deviceId) return fail("no_device");
  const max = config.maxSessionsListed || limits.sessionPageMax;
  const searching = frame.type === "search_sessions";
  if (searching && (!paged || !search)) return fail("unsupported");
  const cap = searching ? limits.sessionMatchesMax : limits.sessionPageMax;
  const limit = paged && frame.limit !== undefined ? frame.limit : cap;
  if (searching && (typeof frame.query !== "string" || frame.query.length > limits.sessionSearchChars || !frame.query.trim() ||
      frame.ifRevision !== undefined || frame.loaded !== undefined)) return fail("bad_args");
  let cursor = null;
  const history = paged && changes && rooms.sessionChanges;
  if (paged) {
    if (history && frame.loaded !== undefined && (frame.ifRevision === undefined ||
        !Number.isSafeInteger(frame.loaded) || frame.loaded <= 0)) return fail("bad_args");
    if (deviceId.length > 256 || !Number.isSafeInteger(limit) || limit < 1 || limit > cap ||
        (frame.ifRevision !== undefined && (typeof frame.ifRevision !== "string" || !REVISION.test(frame.ifRevision))) ||
        (frame.cursor !== undefined && (frame.ifRevision !== undefined || typeof frame.cursor !== "string" ||
          !(cursor = CURSOR.exec(frame.cursor))))) return fail("bad_args");
  }
  try {
    const device = index.getDeviceRow(accountId, deviceId);
    if (!device) return fail("no_device");
    if (rooms.cleanup?.unavailable) return fail("server_error", "Session cleanup status is unavailable. Try again shortly.");
    const view = visibleSessions(index, rooms, accountId, deviceId, device.platform);
    const { rows, revision } = view;
    const total = rows.length;
    const response = { type: "session_list", id, deviceId };
    // A deep background refresh shares the socket's bucket with user
    // input. Leave room for small interactive frames while it refills.
    const reserve = Math.min(3, config.ratePerSec, config.rateBurst);
    if (paged && tokens < reserve) response.nextReadAfterMs = Math.ceil((reserve - tokens) * 1000 / config.ratePerSec);
    const start = cursor ? Number(cursor[2]) : 0;
    if (cursor && (cursor[1] !== revision || start >= total)) return fail("stale_cursor");
    const count = paged ? Math.min(max, limit) : max;
    const page = end => ({ ...response, revision, total, truncated: end < total, nextCursor: end < total ? revision + "." + end : null });
    const unchanged = paged && frame.ifRevision === revision;
    const budget = config.viewerMaxBufferBytes || Infinity;
    if (searching) return matchPage(view, response, frame.query.trim().toLowerCase(), start, count, budget, fail);
    if (unchanged && view.pageEnds.has(count)) {
      if (history && frame.loaded <= total) history.remember(accountId, deviceId, view, frame.loaded);
      return { ...page(view.pageEnds.get(count)), unchanged: true };
    }
    if (history && !unchanged && frame.loaded) {
      const result = history.diff(accountId, deviceId, view, frame.ifRevision, frame.loaded, count, publicRow);
      if (result) {
        const changed = { ...page(result.end), changes: result.changes };
        if (Buffer.byteLength(JSON.stringify(changed)) <= budget) {
          history.remember(accountId, deviceId, view, result.end);
          return changed;
        }
      }
    }

    // A smaller socket budget may require fewer than 'limit' rows.
    // Count UTF-8 bytes and keep the cursor at the first unsent row.
    const sessions = [];
    const header = paged
      ? { ...page(total), truncated: false, nextCursor: revision + "." + total, sessions }
      : { ...response, truncated: false, sessions };
    let bytes = Buffer.byteLength(JSON.stringify(header));
    for (let i = start; i < Math.min(total, start + count); i++) {
      const row = publicRow(rows[i], view, paged);
      bytes += Buffer.byteLength(JSON.stringify(row)) + (sessions.length ? 1 : 0);
      if (bytes > budget) {
        if (!sessions.length) return fail("payload_too_large");
        break;
      }
      sessions.push(row);
    }
    if (!paged) return { ...response, sessions, truncated: sessions.length < total };
    const end = start + sessions.length;
    if (history) history.remember(accountId, deviceId, view, end);
    if (!start) view.pageEnds.set(count, end);
    return { ...page(end), ...(unchanged ? { unchanged: true } : { sessions }) };
  } catch (error) {
    log("Session index read failed:", error.message);
    return fail("server_error", "Failed to read session list");
  }
}

module.exports = { sessionList };
