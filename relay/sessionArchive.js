"use strict";
/** Session transcripts while a device is online: kept in memory only to forward to viewers, never written to data/. */
const { send, broadcast, hasCap } = require("./wire");

const ARCHIVE_MAX_BYTES = 200 * 1024;
// Maximum number of cached session transcripts per device (aligned with default maxSessionsListed):
// an unbounded cache would grow memory linearly with opened sessions on a long-lived relay, so evict by LRU.
const ARCHIVE_MAX_SESSIONS = 200;

/**
 * Crypto Phase 3 sealed form (design 4.1): the archive body travels as one
 * ACK-sealed blob -- { enc:1, ct } at session level with an empty messages
 * array outside, and firstMessage as its own { enc:1, ct } envelope. The
 * gate mirrors the web consumer (useRelay.decryptAndStoreArchive).
 */
function isSealedArchive(session) {
  return session.enc === 1 && typeof session.ct === "string" && session.ct.length > 0;
}

function sanitizeLastModel(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim().slice(0, 200) : typeof raw.id === "string" ? raw.id.trim().slice(0, 200) : "";
  if (!modelId) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim().slice(0, 100) : "";
  const name = typeof raw.name === "string" ? raw.name.trim().slice(0, 200) : "";
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  };
}

function sanitizeThinkingLevel(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().slice(0, 32);
}

function sanitizeArchive(session) {
  if (!session || typeof session !== "object") return null;
  const id = typeof session.id === "string" ? session.id.trim() : "";
  if (!id || id.length > 200) return null;
  if (isSealedArchive(session)) {
    // Sealed passthrough: the relay holds no ACK and must not shape
    // ciphertext, so the envelope, the firstMessage envelope and the
    // messages array pass exactly as received -- no String() coercion, no
    // per-message filtering. The id is validated exactly like the plaintext
    // path, and the size cap applies to the sealed JSON as a whole:
    // oversize is rejected (null), never truncated, because a truncated ct
    // would be undecryptable garbage; storeSessionArchive then also evicts
    // any stale cached copy, the same as plaintext oversize.
    if (!Array.isArray(session.messages)) return null;
    let bytes = 0;
    try {
      bytes = Buffer.byteLength(JSON.stringify(session), "utf8");
    } catch {
      return null;
    }
    if (bytes > ARCHIVE_MAX_BYTES) return null;
    return session;
  }
  const messages = [];
  if (Array.isArray(session.messages)) {
    for (const item of session.messages) {
      if (!item || (item.role !== "user" && item.role !== "assistant")) continue;
      const text = typeof item.text === "string" ? item.text.slice(0, 8000) : "";
      if (!text.trim()) continue;
      const row = { id: String(item.id || messages.length).slice(0, 80), role: item.role, text };
      if (typeof item.timestamp === "number" && Number.isFinite(item.timestamp)) row.timestamp = item.timestamp;
      messages.push(row);
    }
  }
  const lastModel = sanitizeLastModel(session.lastModel);
  const lastThinkingLevel = sanitizeThinkingLevel(session.lastThinkingLevel);
  const body = {
    id,
    cwd: typeof session.cwd === "string" ? session.cwd.slice(0, 500) : "",
    name: session.name ? String(session.name).slice(0, 200) : null,
    firstMessage: session.firstMessage ? String(session.firstMessage).slice(0, 80) : null,
    messageCount: Number(session.messageCount) || messages.length,
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
    truncated: session.truncated === true,
    omitted: Number(session.omitted) || 0,
    messages,
  };
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > ARCHIVE_MAX_BYTES) return null;
  return body;
}

/** Archive key: matches sanitizeArchive's id check; returns "" when invalid (never matches an existing entry). */
function archiveKey(session) {
  const id = session && typeof session.id === "string" ? session.id.trim() : "";
  return id && id.length <= 200 ? id : "";
}

function storeSessionArchive(deviceRecord, session) {
  const sanitized = sanitizeArchive(session);
  if (!deviceRecord) return null;
  if (!sanitized) {
    // When a new body is rejected (over the 200KB limit or invalid id), evict any old copy with the same id:
    // keeping it makes later viewers replay an outdated snapshot that disagrees with the device's current session
    // (report: stale version lingering after oversize archive rejection). Dropping it just clears the cache; viewers refetch on demand.
    const id = archiveKey(session);
    if (id && deviceRecord.archives) deviceRecord.archives.delete(id);
    return null;
  }
  if (!deviceRecord.archives) deviceRecord.archives = new Map();
  // Re-pushing the same body counts as recently used: delete then re-insert so Map insertion order tracks LRU.
  deviceRecord.archives.delete(sanitized.id);
  deviceRecord.archives.set(sanitized.id, sanitized);
  while (deviceRecord.archives.size > ARCHIVE_MAX_SESSIONS) {
    const oldest = deviceRecord.archives.keys().next().value;
    if (oldest === undefined) break;
    deviceRecord.archives.delete(oldest);
  }
  return sanitized;
}

function broadcastSessionArchive(rooms, deviceId, session, config, accountId) {
  // Sanitize the live path too so the 200KB limit matches the replay path when callers pass a raw object
  // (report relay M-6: broadcasting raw objects bypassed the size limit).
  const sanitized = sanitizeArchive(session);
  if (!sanitized) return false;
  const sealed = isSealedArchive(sanitized);
  const recipients = [...rooms.viewers].filter((viewer) => {
    if (hasCap(viewer, "session.preview") &&
        (viewer._preview?.deviceId !== deviceId || viewer._preview.id !== sanitized.id)) return false;
    if (sealed && !hasCap(viewer, "crypto.content")) return false;
    if (accountId && viewer && viewer._state && viewer._state.accountId && viewer._state.accountId !== accountId) return false;
    return true;
  });
  if (recipients.length) broadcast(recipients, { type: "session_archive", deviceId, session: sanitized }, config);
  return true;
}

function warmLegacy(device, config) {
  const socket = device?.conn;
  if (!hasCap(socket, "session.preview") || socket._legacyPreviews) return;
  socket._legacyPreviews = true;
  send(socket, { type: "session_preview", deviceId: device.id, legacy: true }, config);
}

// Outstanding preview reads live only on the originating device socket.
// A fresh manifest supersedes a slow read. Requests for the same version
// share one host operation, even if several browsers select it together.
function fetchPreview(device, sessionId, config) {
  const socket = device.conn;
  if (!device.online || !hasCap(socket, "session.preview")) return;
  const pending = socket._previewRequests ??= new Map();
  const at = Date.now();
  const prior = pending.get(sessionId);
  if (prior && at - prior.at < 10000) return;
  const previewId = String(socket._nextPreview = (socket._nextPreview || 0) + 1);
  if (!send(socket, { type: "session_preview", deviceId: device.id, sessionId, previewId }, config)) return;
  pending.delete(sessionId);
  pending.set(sessionId, { previewId, at });
  if (pending.size > 256) pending.delete(pending.keys().next().value);
}

function acceptPreview(socket, id, frame) {
  if (frame.previewId === undefined) return true; // legacy push or local edit
  const requests = socket._previewRequests;
  if (!requests || requests.get(id)?.previewId !== frame.previewId) return false;
  requests.delete(id);
  return true;
}

function requestPreview(socket, frame, { devices, rooms, index, accountId, config }) {
  if (!hasCap(socket, "session.preview")) return;
  socket._preview = null;
  const { deviceId, sessionId: id } = frame;
  if (typeof deviceId !== "string" || !deviceId || typeof id !== "string" || !id || id.length > 200) return;
  const device = devices.get(deviceId);
  if (!device || device.accountId !== accountId || rooms.cleanup?.unavailable ||
      rooms.cleanup?.has(accountId, deviceId, id)) return;
  let row;
  try { row = index.getSession(accountId, deviceId, id); }
  catch { return; }
  if (row?.deleted) return;
  const cached = device.archives?.get(id);
  if (!row && !cached) return;
  socket._preview = { deviceId, id };
  if (cached) {
    if (!isSealedArchive(cached) || hasCap(socket, "crypto.content")) {
      send(socket, { type: "session_archive", deviceId, session: cached }, config);
    }
    return;
  }
  fetchPreview(device, id, config);
}

// Once the host changes its directory, invalidate old copies and refresh
// only previews actually displayed. Multiple readers share one host query.
function refreshPreviews(device, rooms, entries, config) {
  if (!device || !Array.isArray(entries) || !hasCap(device.conn, "session.preview")) return;
  const viewing = new Set();
  for (const viewer of rooms.viewers) {
    if (viewer._preview?.deviceId === device.id) viewing.add(viewer._preview.id);
  }
  for (const id of new Set(entries.map(row => row?.id))) {
    if (!id) continue;
    device.archives?.delete(id);
    device.conn._previewRequests?.delete(id);
    if (viewing.has(id) && !rooms.cleanup?.has(device.accountId, device.id, id)) fetchPreview(device, id, config);
  }
}

/** Deliver already-fetched transcripts to newly connected viewers, yielding to the event loop per frame so auth_result is not blocked. */
function replaySessionArchives(socket, devices, config, accountId) {
  if (hasCap(socket, "session.preview")) return;
  const canSealed = hasCap(socket, "crypto.content");
  const targetAccount = accountId || (socket && socket._state && socket._state.accountId) || "";
  const frames = [];
  for (const deviceRecord of devices.values()) {
    if (!deviceRecord || !deviceRecord.id) continue;
    if (targetAccount && deviceRecord.accountId && deviceRecord.accountId !== targetAccount) continue;
    warmLegacy(deviceRecord, config);
    if (!deviceRecord.archives) continue;
    for (const session of deviceRecord.archives.values()) {
      if (isSealedArchive(session) && !canSealed) continue;
      frames.push({ type: "session_archive", deviceId: deviceRecord.id, session });
    }
  }
  let frameIndex = 0;
  const step = () => {
    if (!socket || socket.readyState !== 1) return;
    const frame = frames[frameIndex++];
    if (!frame) return;
    // A removal, replacement or device disconnect can happen between
    // collection and delivery, including while this replay is yielding.
    const current = devices.get(frame.deviceId);
    if (current?.archives?.get(frame.session.id) === frame.session &&
        (!targetAccount || !current.accountId || current.accountId === targetAccount)) {
      send(socket, frame, config);
    }
    if (frameIndex < frames.length) setImmediate(step);
  };
  if (frames.length) setImmediate(step);
}

module.exports = {
  ARCHIVE_MAX_BYTES,
  ARCHIVE_MAX_SESSIONS,
  isSealedArchive,
  sanitizeArchive,
  storeSessionArchive,
  broadcastSessionArchive,
  acceptPreview,
  warmLegacy,
  refreshPreviews,
  requestPreview,
  replaySessionArchives,
};
