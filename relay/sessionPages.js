"use strict";

// A revision identifies an ordered, visible device library in this relay
// process. No cursors on disk and no retained per-viewer copy of the rows.
const { randomBytes } = require("node:crypto");
const { canonicalCwd, UNREGISTERED_DEVICE } = require("./devices");
const { DEFAULT_ACCOUNT } = require("./index");
const { limits } = require("./protocol.json");
const { ReadFailure, dataBudget } = require("./api/replies");

/**
 * @import { QueryFrame, QueryMap, SessionList, SessionMatches, SessionRow } from "./api/contract.mjs"
 * @import { Services, RoomRegistry } from "./api/queries"
 * @import { AccountIndex } from "./index"
 * @import { LiveSession } from "./catalogRows"
 * @typedef {{revision: string, catalog: string, total: number, platform?: string, online: ReadonlySet<string>,
 *   hidden: string | null, pageEnds: Map<number, number>}} Window
 * @typedef {Window & {store: ReturnType<AccountIndex["sessionCatalog"]>}} View
 * @typedef {{entry: SessionRow, platform?: string, bytes: number}} Display
 * @typedef {{deviceId: string, nextReadAfterMs?: number}} ResponseHeader
 * @typedef {Pick<Services, "rooms" | "index"> & {accountId: string}} Scope
 */

const CURSOR = /^([a-zA-Z0-9_-]{16})\.([1-9][0-9]{0,14})$/;
/** @type {WeakMap<RoomRegistry, Map<string, Window>>} */
const views = new WeakMap();
/** @type {WeakMap<LiveSession, Display>} */
const projected = new WeakMap();

/** @param {ReadonlySet<string>} a @param {ReadonlySet<string>} b */
function equalIds(a, b) {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

/**
 * @param {AccountIndex} index @param {RoomRegistry} rooms @param {string} accountId
 * @param {string} deviceId @param {string} [platform] @returns {View}
 */
function visibleSessions(index, rooms, accountId, deviceId, platform) {
  const store = index.sessionCatalog(accountId, deviceId);
  /** @type {Set<string>} */
  const online = new Set();
  for (const room of rooms.map.values()) {
    if (room.online && (room.deviceId || UNREGISTERED_DEVICE) === deviceId &&
        (room.accountId || DEFAULT_ACCOUNT) === accountId) online.add(room.id);
  }
  const pending = rooms.cleanup?.pendingIds(accountId, deviceId);
  const hidden = pending?.length ? JSON.stringify(pending) : null;
  let latest = views.get(rooms);
  if (!latest) views.set(rooms, latest = new Map());
  const key = JSON.stringify([accountId, deviceId]);
  let view = latest.get(key);
  if (!view || view.catalog !== store.revision || view.platform !== platform ||
      !equalIds(view.online, online) || view.hidden !== hidden) {
    view = {
      revision: randomBytes(12).toString("base64url"),
      catalog: store.revision, total: store.visibleTotal(hidden),
      platform, online, hidden, pageEnds: new Map(),
    };
  }
  // Cache the public revision, never a database handle or its rows.
  latest.delete(key);
  latest.set(key, view);
  if (latest.size > 128) {
    const oldest = latest.keys().next();
    if (!oldest.done) latest.delete(oldest.value);
  }
  return { ...view, store };
}

/** @param {LiveSession} row @param {View} view @returns {SessionRow} */
function publicRow(row, view, online = view.online.has(row.id)) {
  return {
    ...(row.clearedAt ? { clearedAt: row.clearedAt } : {}),
    id: row.id, fileRevision: row.fileRevision || null,
    name: row.name || "",
    path: row.path || "",
    parentSession: row.parentSession || null,
    firstMessage: row.firstMessageEnc || row.firstMessage || null,
    cwd: canonicalCwd(row.cwd || "", view.platform),
    messageCount: row.messageCount || 0,
    sizeBytes: row.sizeBytes || 0,
    updatedAt: row.updatedAt || 0,
    active: !!row.active,
    online,
    ...(row.lastModel ? { lastModel: row.lastModel } : {}),
    ...(row.lastThinkingLevel ? { lastThinkingLevel: row.lastThinkingLevel } : {}),
  };
}

/** @param {LiveSession} row @param {View} view @returns {Display} */
function display(row, view) {
  const online = view.online.has(row.id);
  const cached = projected.get(row);
  if (cached && cached.platform === view.platform && cached.entry.online === online) return cached;
  const entry = publicRow(row, view, online);
  const result = { entry, platform: view.platform, bytes: Buffer.byteLength(JSON.stringify(entry)) };
  if (Object.isFrozen(row)) projected.set(row, result);
  return result;
}

// Search the visible index from an ordinary page boundary or an earlier
// match cursor. Keep neither query strings nor extra result caches. Even
// when no rows match, one request has a bounded number of rows to inspect.
/**
 * @param {View} view @param {ResponseHeader} response @param {string} needle
 * @param {number} start @param {number} limit @param {number} budget @returns {SessionMatches}
 */
function matchPage(view, response, needle, start, limit, budget) {
  const { total, revision, store, hidden } = view;
  /** @type {SessionRow[]} */
  const sessions = [];
  const page = { ...response, revision, sessions };
  let bytes = Buffer.byteLength(JSON.stringify({ ...page, truncated: false, nextCursor: revision + "." + total }));
  if (needle.includes("\0")) throw new ReadFailure("bad_args");
  const window = store.search(start, limits.sessionScanMax, hidden, needle, limits.sessionScanChars, limit);
  const keys = window.hits.slice(0, limit).map(hit => hit.id);
  for (const row of store.readLive(keys)) {
    if (row.updatedAt !== window.hits[sessions.length].modified) throw new ReadFailure("server_error");
    const { entry, bytes: width } = display(row, view);
    bytes += width + (sessions.length ? 1 : 0);
    if (bytes > budget) {
      if (!sessions.length) throw new ReadFailure("payload_too_large");
      break;
    }
    sessions.push(entry);
  }
  const next = window.hits[sessions.length];
  const i = next ? store.position(next, hidden, window.origin) : window.end;
  const truncated = i < total;
  return { ...page, truncated, nextCursor: truncated ? revision + "." + i : null };
}

/** Read only a validated, account-scoped v5 query. The byte budget
 * includes the concrete result envelope and any optional pacing hint.
 * @param {QueryFrame<"sessions.list" | "sessions.search">} request
 * @param {Scope & {config: Services["config"], tokens: number}} scope
 * @returns {SessionList | SessionMatches}
 */
function sessionList(request, { accountId, index, rooms, config, tokens }) {
  const { params } = request;
  const { deviceId } = params;
  const device = index.getDeviceRow(accountId, deviceId);
  if (!device) throw new ReadFailure("no_device");
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const view = visibleSessions(index, rooms, accountId, deviceId, device.platform);
  const { total, revision } = view;
  /** @type {ResponseHeader} */
  const response = { deviceId };
  const reserve = Math.min(3, config.ratePerSec, config.rateBurst);
  if (tokens < reserve) response.nextReadAfterMs = Math.ceil((reserve - tokens) * 1000 / config.ratePerSec);
  const start = pageStart("cursor" in params ? params.cursor : undefined, view);
  const lookup = request.op === "sessions.search";
  const count = Math.min(config.maxSessionsListed || limits.sessionPageMax,
    params.limit ?? (lookup ? limits.sessionMatchesMax : limits.sessionPageMax));
  const budget = dataBudget(request, config);
  if (lookup) return matchPage(view, response, request.params.query.trim().toLowerCase(), start, count, budget);
  const prior = "ifRevision" in params ? params : undefined;

  /** @param {number} end */
  const page = end => ({ ...response, revision, total, truncated: end < total, nextCursor: end < total ? revision + "." + end : null });
  const history = rooms.sessionChanges;
  const unchanged = prior?.ifRevision === revision;
  if (unchanged) {
    history.touch(revision);
    const end = view.pageEnds.get(count);
    if (end !== undefined) return { kind: "unchanged", ...page(end) };
  }
  if (!unchanged && prior?.loaded) {
    const result = history.diff(accountId, deviceId, view, prior.ifRevision, prior.loaded, count, publicRow, budget);
    if (result) {
      /** @type {SessionList} */
      const changed = { kind: "changes", ...page(result.end), changes: result.changes };
      if (Buffer.byteLength(JSON.stringify(changed)) <= budget) {
        history.remember(accountId, deviceId, view, result);
        return changed;
      }
    }
  }

  // Conservatively reserve a continuation even for the last page. Never
  // split a UTF-8 row and never advance past a row we could not send.
  /** @type {SessionRow[]} */
  const sessions = [];
  const header = { kind: "page", ...page(total), nextCursor: revision + "." + total, sessions };
  let bytes = Buffer.byteLength(JSON.stringify(header));
  for (const item of view.store.scan(start, count, view.hidden)) {
    const { entry: row, bytes: width } = display(item, view);
    bytes += width + (sessions.length ? 1 : 0);
    if (bytes > budget) {
      if (!sessions.length) throw new ReadFailure("payload_too_large");
      break;
    }
    sessions.push(row);
  }
  const end = start + sessions.length;
  if (!unchanged) history.remember(accountId, deviceId, view, { start, end });
  if (!start) view.pageEnds.set(count, end);
  return unchanged ? { kind: "unchanged", ...page(end) } : { kind: "page", ...page(end), sessions };
}

// A context menu or deep search result can verify one exact identity
// without fetching every page or guessing a path from an active room.
/** @param {QueryMap["sessions.get"]["params"]} params @param {Scope} scope @returns {QueryMap["sessions.get"]["data"]} */
function lookupSession({ deviceId, sessionId }, { index, rooms, accountId }) {
  const device = index.getDeviceRow(accountId, deviceId);
  if (!device) throw new ReadFailure("no_device");
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const view = visibleSessions(index, rooms, accountId, deviceId, device.platform);
  const item = view.store.read(sessionId);
  if ((item || !device.sessionPolicy?.fenced) && rooms.cleanup?.has(accountId, deviceId, sessionId)) {
    throw new ReadFailure("cleanup_pending");
  }
  if (!item || item.deleted) throw new ReadFailure("session_not_found");
  return { deviceId, revision: view.revision, session: publicRow(item, view) };
}

/** @param {string | undefined} value @param {View} view */
function pageStart(value, view) {
  if (!value) return 0;
  const cursor = CURSOR.exec(value);
  if (!cursor || cursor[1] !== view.revision || Number(cursor[2]) >= view.total) throw new ReadFailure("stale_cursor");
  return Number(cursor[2]);
}

module.exports = { sessionList, lookupSession, pageStart, visibleSessions };
