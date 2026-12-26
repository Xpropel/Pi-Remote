import * as fs from "node:fs";
import * as path from "node:path";
import { MANIFEST_COALESCE_MS, MANIFEST_THROTTLE_MS, MAX_MANIFEST_BATCH, PROTOCOL } from "./constants";
import { deviceIdentity, log } from "./diag";
import { extractMessages, msgText } from "./event-projection";
import { encryptAckText } from "./crypto";
import { buildSessionManifest, defaultSessionLister, normalizeSessionEntry, piSessionSources } from "./session-files";

/** First bind after connect sends full manifest; subsequent session_start/switches send incremental updates. */
export function bridgeNoteSessionBound(bridge: any, changed: boolean, previousId: any) {
  if (!deviceIdentity().deviceId) return;
  if (!bridge.connected || !bridge.roomId) return;
  if (!bridge.manifestArmed) {
    bridge.manifestArmed = true;
    bridge.enqueueManifest({ full: true });
    return;
  }
  if (changed) bridge.enqueueManifest({ ids: [previousId, bridge.roomId].filter(Boolean) });
  else bridge.enqueueManifest({ ids: [bridge.roomId] });
}

/** agent_settled: report active session updatedAt/messageCount, throttled to at least 60s. */
export function bridgeNoteManifestActivity(bridge: any) {
  if (!deviceIdentity().deviceId || !bridge.connected || !bridge.roomId) return;
  const now = Date.now();
  if (bridge.lastActivityManifestAt && now - bridge.lastActivityManifestAt < MANIFEST_THROTTLE_MS) return;
  bridge.lastActivityManifestAt = now;
  bridge.enqueueManifest({ activity: true, ids: [bridge.roomId] });
}

export function bridgeEnqueueManifest(bridge: any, partial: any) {
  if (!deviceIdentity().deviceId) return;
  // The manifest is a business frame: enqueued before auth_result ok it
  // would flush (~40ms later) into a still-unauthenticated connection.
  // onAuthSuccess enqueues a full manifest, which supersedes any
  // partial accumulated here, so dropping the partial loses nothing.
  if (!bridge.connected || !bridge.authed || bridge.closing) return;
  const cur = bridge.pendingManifest || { full: false, ids: new Set<string>(), removed: new Set<string>(), activity: false, rows: [] as any[] };
  if (partial && partial.full) cur.full = true;
  if (partial?.full && partial.resyncId) cur.resyncId = partial.resyncId;
  if (partial && partial.activity) cur.activity = true;
  for (const id of (partial && partial.ids) || []) if (id) cur.ids.add(String(id));
  for (const id of (partial && partial.removed) || []) if (id) cur.removed.add(String(id));
  // File-level ops (rename/cold fork) may touch dirs SessionManager.list doesn't scan: include freshly written rows directly.
  for (const row of (partial && partial.rows) || []) if (row && row.id) cur.rows.push(row);
  bridge.pendingManifest = cur;
  if (bridge.manifestTimer) return;
  bridge.manifestTimer = setTimeout(() => {
    bridge.manifestTimer = null;
    void bridge.flushManifest();
  }, MANIFEST_COALESCE_MS);
  if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
}

export async function bridgeCollectSessions(bridge: any) {
  const { projects } = piSessionSources(bridge);
  if (!projects.length) return null;
  const lister = bridge.sessionLister || defaultSessionLister;
  const merged = new Map<string, any>();
  let ok = false;
  let incomplete = false;
  for (const { cwd, dir } of projects) {
    try {
      const list = await lister(cwd, dir);
      if (!Array.isArray(list)) { incomplete = true; continue; }
      ok = true;
      for (const raw of list) {
        if (!raw || raw.deleted) continue;
        const row = normalizeSessionEntry(raw, cwd, bridge.platform);
        if (!row || !row.id) continue;
        const prev = merged.get(row.id);
        if (!prev || (row.updatedAt || 0) >= (prev.updatedAt || 0)) merged.set(row.id, row);
      }
    } catch (e: any) {
      incomplete = true;
      log("SessionManager.list failed:", cwd, e?.message);
    }
  }
  if (!ok) return null;
  const rows = [...merged.values()];
  return incomplete ? Object.assign(rows, { incomplete: true }) : rows;
}

export function bridgeLiveMessageCount(bridge: any) {
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getBranch === "function") return extractMessages(sm.getBranch() || []).length;
  } catch {}
  return null;
}

export function bridgeSyntheticSession(bridge: any, id: any) {
  const sid = String(id || "");
  if (!sid) return null;
  const cached = bridge.indexCache.get(sid);
  if (cached && sid !== String(bridge.roomId)) return cached;
  // Do not synthesize missing inactive sessions (avoid overwriting accurate relay rows with messageCount:0 / now).
  if (sid !== String(bridge.roomId)) return cached || null;
  let file = "";
  try {
    const sm = bridge.ctx && bridge.ctx.sessionManager;
    if (sm && typeof sm.getSessionFile === "function") file = String(sm.getSessionFile() || "");
    if (file && !path.win32.isAbsolute(file) && !path.isAbsolute(file)) file = path.resolve(file);
  } catch {}
  return normalizeSessionEntry({
    id: sid,
    path: file,
    name: bridge.sessionName,
    cwd: bridge.cwd,
    messageCount: bridge.liveMessageCount() || 0,
    updatedAt: Date.now(),
  }, bridge.cwd || "", bridge.platform);
}

/** File mtime is the baseline. Advance updatedAt to now only when name, count, path, active flag, or cwd changed. */
export function bridgeStampSession(bridge: any, row: any) {
  const id = String(row.id);
  const fileAt = Number(row.updatedAt) || 0;
  const prev = bridge.sentStamp.get(id);
  // Determine active from roomId because row.active isn't stamped until buildSessionManifest runs.
  const active = !!row.active || String(id) === String(bridge.roomId);
  const changed = !prev || prev.name !== row.name || prev.messageCount !== row.messageCount || prev.path !== row.path || prev.active !== active || prev.cwd !== row.cwd;
  const updatedAt = changed ? Math.max(fileAt, prev ? prev.at + 1 : fileAt) : Math.max(fileAt, prev ? prev.at : 0);
  bridge.sentStamp.set(id, { at: updatedAt, name: row.name, messageCount: row.messageCount, path: row.path, active, cwd: row.cwd });
  return { ...row, updatedAt };
}

// Pi's list() streams every entry of every transcript. A settled turn
// already has its own in-memory entries. Use the same session header
// and count message entries, including branches, as Pi's listing does.
function liveManifestRow(bridge: any, id: string) {
  const sm = bridge.ctx?.sessionManager;
  if (String(bridge.roomId) !== id || !sm?.getEntries) return null;
  try {
    const header = sm.getHeader?.();
    if (header?.id !== id) return null;
    const file = sm.getSessionFile?.();
    const full = file ? path.resolve(file) : "";
    const stat = full ? fs.statSync(full, { throwIfNoEntry: false }) : undefined;
    let count = 0;
    let firstMessage = "";
    for (const entry of sm.getEntries()) {
      if (entry?.type !== "message") continue;
      count++;
      if (!firstMessage && entry.message?.role === "user") firstMessage = msgText(entry.message);
    }
    return normalizeSessionEntry({
      id, path: full, cwd: header.cwd || bridge.cwd, parentSession: header.parentSession,
      name: sm.getSessionName?.() ?? bridge.sessionName, firstMessage, messageCount: count,
      sizeBytes: stat?.size ?? 0, createdAt: header.timestamp,
      updatedAt: stat?.mtimeMs ?? bridge.indexCache.get(id)?.updatedAt ?? header.timestamp,
    }, bridge.cwd, bridge.platform);
  } catch { return null; }
}

// Only keep metadata for rooms a viewer could have received, plus a
// second page of recent changes. A deletion also drops its timestamp.
function rememberManifest(bridge: any, frame: any) {
  const current = new Set(frame.sessions.map((row: any) => row.id));
  const removed = new Set(frame.removed);
  for (const row of frame.sessions) {
    bridge.indexCache.delete(row.id);
    bridge.indexCache.set(row.id, { ...row });
  }
  for (const table of [bridge.indexCache, bridge.sentStamp]) {
    for (const id of table.keys()) {
      if (removed.has(id) || (frame.full && !current.has(id))) table.delete(id);
    }
    if (table.size <= 2 * MAX_MANIFEST_BATCH) continue;
    for (const id of table.keys()) {
      if (!current.has(id)) table.delete(id);
      if (table.size <= 2 * MAX_MANIFEST_BATCH) break;
    }
  }
}

export async function bridgeFlushManifest(bridge: any) {
  // A flush timer armed while authenticated can fire inside the next
  // connection's pre-auth window: hold the pending job (do not consume
  // it) and retry on the coalesce cadence until auth completes. While
  // fully disconnected there is no retry loop -- the job stays pending
  // and the post-auth enqueue in onAuthSuccess re-arms the flush.
  if (!bridge.authed || !bridge.connected) {
    if (bridge.connected && bridge.pendingManifest && !bridge.closing && !bridge.manifestTimer) {
      bridge.manifestTimer = setTimeout(() => {
        bridge.manifestTimer = null;
        void bridge.flushManifest();
      }, MANIFEST_COALESCE_MS);
      if (bridge.manifestTimer.unref) bridge.manifestTimer.unref();
    }
    return;
  }
  const active = bridge.manifestFlight;
  if (active && active.socket === bridge.ws && active.gen === bridge.gen) return active.promise;
  const flight = { socket: bridge.ws, gen: bridge.gen, promise: Promise.resolve() };
  bridge.manifestFlight = flight;
  flight.promise = (async () => {
    try {
      while (bridge.pendingManifest && bridge.manifestFlight === flight && bridge.ws === flight.socket &&
             bridge.gen === flight.gen && bridge.connected && bridge.authed && !bridge.closing) {
        await publishManifestJob(bridge);
      }
    } finally {
      if (bridge.manifestFlight === flight) bridge.manifestFlight = null;
    }
  })();
  return flight.promise;
}

async function publishManifestJob(bridge: any) {
  const job = bridge.pendingManifest;
  bridge.pendingManifest = null;
  if (!job || bridge.closing) return;
  const idn = deviceIdentity();
  if (!idn.deviceId) return;
  try {
    const socket = bridge.ws, generation = bridge.gen;
    const extra = new Map<string, any>();
    for (const raw of job.rows || []) {
      const row = normalizeSessionEntry(raw, bridge.cwd, bridge.platform);
      if (!row) continue;
      extra.set(row.id, row);
    }
    let needList = !!job.full;
    if (!needList) {
      for (const id of job.ids) {
        if (job.removed.has(id) || extra.has(id)) continue;
        const live = liveManifestRow(bridge, id);
        if (live) extra.set(id, live);
        else { needList = true; break; }
      }
    }
    const listed = needList ? await bridge.collectSessions() : [];
    if (!bridge.authed || !bridge.connected || bridge.closing || socket !== bridge.ws || generation !== bridge.gen) return;
    if (listed == null && job.full && !extra.size) {
      if (!bridge._manifestSkipLogged) {
        bridge._manifestSkipLogged = true;
        log("Failed to read session list; skipping full manifest report");
      }
      return;
    }
    // A slow list can finish after a later removal, rename or activity
    // update. Leave those IDs to the pending job. This partial view must
    // not be interpreted as a complete reconciliation.
    const next = bridge.pendingManifest;
    const superseded = new Set([...(next?.ids || []), ...(next?.removed || [])]);
    if (next && job.resyncId && superseded.size) {
      next.full = true;
      next.resyncId ??= job.resyncId;
    }
    const byId = new Map<string, any>();
    for (const row of listed || []) byId.set(row.id, row);
    for (const [id, row] of extra) byId.set(id, row);
    let sessions: any[] = [];
    for (const id of job.full ? byId.keys() : job.ids) {
      if (job.removed.has(id) || superseded.has(id)) continue;
      const row = byId.get(id) || bridge.indexCache.get(id) || bridge.syntheticSession(id);
      if (row) sessions.push({ ...row });
    }
    if (bridge.nameDirty && bridge.roomId && sessions.some(row => String(row.id) === String(bridge.roomId))) {
      const current = String(bridge.roomId);
      sessions = sessions.map((s) => (String(s.id) === current ? { ...s, name: bridge.sessionName } : s));
      bridge.nameDirty = false;
    }
    if (bridge.roomId) {
      const current = String(bridge.roomId);
      const curModel = bridge.ctx && bridge.ctx.model ? bridge.ctx.model : null;
      const curModelId = curModel ? String(curModel.modelId || curModel.id || "").trim() : "";
      const curProvider = curModel && typeof curModel.provider === "string" ? curModel.provider.trim() : "";
      const curName = curModel && typeof curModel.name === "string" ? curModel.name.trim() : "";
      const curThinking = bridge.pi && typeof bridge.pi.getThinkingLevel === "function"
        ? String(bridge.safeRead(() => bridge.pi.getThinkingLevel(), "") || "").trim()
        : "";
      if (curModelId || curThinking) {
        const lastModel = curModelId
          ? { ...(curProvider ? { provider: curProvider } : {}), modelId: curModelId, ...(curName ? { name: curName } : {}) }
          : undefined;
        sessions = sessions.map((s) =>
          String(s.id) === current
            ? { ...s, ...(lastModel ? { lastModel } : {}), ...(curThinking ? { lastThinkingLevel: curThinking } : {}) }
            : s,
        );
      }
    }
    sessions = sessions.map((s) => bridge.stampSession(s));
    const pages = bridge.relayCaps?.has("session.batch");
    const frame = buildSessionManifest({
      maxBatch: pages ? sessions.length : MAX_MANIFEST_BATCH,
      accountId: idn.accountId,
      deviceId: idn.deviceId,
      sessions,
      activeId: bridge.roomId,
      full: !!job.full,
      removed: [...job.removed],
      now: Date.now(),
    });
    if (job.full && (superseded.size || listed == null || listed.incomplete)) frame.truncated = true;
    else if (job.full && job.resyncId) frame.resyncId = job.resyncId;
    // Preserve the active row in the bounded local cache even when
    // an older file is outside the first page of a large project.
    if (pages && frame.sessions.length > MAX_MANIFEST_BATCH) {
      const active = frame.sessions.findIndex((row: any) => row.active);
      if (active >= MAX_MANIFEST_BATCH) {
        frame.sessions.splice(MAX_MANIFEST_BATCH - 1, 0, ...frame.sessions.splice(active, 1));
      }
    }
    rememberManifest(bridge, { ...frame, sessions: frame.sessions.slice(0, MAX_MANIFEST_BATCH) });
    const ack = bridge.contentReady() ? bridge.accountAck() : null;
    const seal = (row: any) => {
      if (ack && row && typeof row.firstMessage === "string" && row.firstMessage) {
        row.firstMessageEnc = encryptAckText(ack, row.firstMessage);
        row.firstMessage = null;
      }
    };
    if (!pages) {
      for (const row of frame.sessions) seal(row);
      bridge.send(frame, { essential: true });
      return;
    }
    await publishManifestPages(bridge, frame, seal, () => {
      if (!bridge.authed || !bridge.connected || bridge.closing || socket !== bridge.ws || generation !== bridge.gen) return false;
      const active = bridge.contentReady() ? bridge.accountAck() : null;
      if (active === ack || (active && ack && active.equals(ack))) return true;
      // A key may arrive between pages. Start again using the current
      // content mode instead of transmitting any more old projections.
      bridge.enqueueManifest({ full: true, resyncId: frame.resyncId });
      return false;
    });
  } catch (e: any) {
    log("Session manifest report failed:", e?.message);
  }
}

// A bridge only observes its own projects. Each extra page is an upsert,
// never evidence that another project's session disappeared. A repair
// receipt belongs on the last successfully transmitted page only.
async function publishManifestPages(bridge: any, frame: any, seal: (row: any) => void, current: () => boolean) {
  const { sessions, removed, resyncId, ...header } = frame;
  const maxBytes = Math.min(PROTOCOL.limits.manifestPageBytes, bridge.manifestPageBytes || Infinity);
  const envelope = Buffer.byteLength(JSON.stringify({ ...header, sessions: [], removed, truncated: true, resyncId }));
  const limit = maxBytes - envelope;
  if (limit < 1) { log("Session manifest header exceeds the relay page limit"); return; }
  let page: any[] = [];
  let size = 0;
  let first = true;
  let partial = false;
  const send = (last: boolean) => bridge.send({
    ...header, sessions: page, removed: first ? removed : [],
    ...(!last || !first || partial ? { truncated: true } : {}),
    ...(last && !partial && resyncId ? { resyncId } : {}),
  }, { essential: true });

  for (const row of sessions) {
    seal(row);
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > limit) { partial = true; continue; }
    if (page.length >= MAX_MANIFEST_BATCH || size + bytes > limit) {
      if (!send(false)) return;
      first = false;
      page = [];
      size = 0;
      // Do not block interactive events or queue a whole library on a
      // slow connection. Stop immediately if authentication changes.
      await new Promise<void>(resolve => setImmediate(resolve));
      while (current() && bridge.ws.bufferedAmount > bridge.constructor.SEND_BACKLOG_BYTES) {
        await new Promise<void>(resolve => setTimeout(resolve, 25));
      }
      if (!current()) return;
    }
    const pending = bridge.pendingManifest;
    if (pending?.removed.has(row.id) || pending?.ids.has(row.id)) {
      partial = true;
      if (resyncId) { pending.full = true; pending.resyncId ??= resyncId; }
      continue;
    }
    page.push(row);
    size += bytes;
  }
  send(true);
}
