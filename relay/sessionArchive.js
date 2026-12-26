"use strict";
/** Session transcripts while a device is online: kept in memory only to forward to viewers, never written to data/. */
const { send, broadcast, hasCap, errorFrame } = require("./wire");
const {
  watching, previewStatus, updateWatchers, discardPreview, stopPreview, fetchPreview, acceptPreview,
} = require("./previewRequests");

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
  const recipients = [];
  for (const viewer of rooms.viewers) {
    if (accountId && viewer?._state?.accountId !== accountId) continue;
    if (hasCap(viewer, "session.preview") &&
        !watching(viewer, accountId ?? viewer._state.accountId, deviceId, sanitized.id)) continue;
    if (sealed && !hasCap(viewer, "crypto.content")) {
      previewStatus(viewer, "crypto_required", config);
      continue;
    }
    if (viewer._preview?.requestId) {
      send(viewer, { type: "session_archive", id: viewer._preview.requestId, deviceId, session: sanitized }, config);
    } else recipients.push(viewer);
  }
  if (recipients.length) broadcast(recipients, { type: "session_archive", deviceId, session: sanitized }, config);
  return true;
}

function warmLegacy(device, config) {
  const socket = device?.conn;
  if (!hasCap(socket, "session.preview") || socket._legacyPreviews) return;
  socket._legacyPreviews = true;
  send(socket, { type: "session_preview", deviceId: device.id, legacy: true }, config);
}

function requestPreview(socket, frame, { devices, rooms, index, accountId, config }) {
  if (!hasCap(socket, "session.preview")) return;
  const tracked = hasCap(socket, "session.preview-status");
  const requestId = tracked && typeof frame.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(frame.id) ? frame.id : undefined;
  if (tracked && !requestId) {
    send(socket, errorFrame("bad_args", "A preview needs a request id"), config);
    return;
  }
  const { deviceId, sessionId: id } = frame;
  if (deviceId === undefined && id === undefined) {
    if (!tracked || socket._preview?.requestId === requestId) stopPreview(socket, rooms, devices);
    return;
  }
  if (typeof deviceId !== "string" || !deviceId || deviceId.length > 256 ||
      typeof id !== "string" || !id || id.length > 200) {
    if (tracked) send(socket, errorFrame("bad_args", undefined, { id: requestId }), config);
    else stopPreview(socket, rooms, devices);
    return;
  }
  if (!watching(socket, accountId, deviceId, id)) stopPreview(socket, rooms, devices);
  socket._preview = { deviceId, id, ...(requestId && { requestId }) };
  const fail = code => previewStatus(socket, code, config);
  const device = devices.get(deviceId);
  if (device && device.accountId !== accountId) return fail("no_device");
  if (rooms.cleanup?.unavailable) return fail("server_error");
  if (rooms.cleanup?.has(accountId, deviceId, id)) return fail("cleanup_pending");
  let row;
  try { row = index.getSession(accountId, deviceId, id); }
  catch { return fail("server_error"); }
  if (row?.deleted) return fail("not_found");
  const cached = device?.archives?.get(id);
  if (!row && !cached) return fail("not_found");
  if (cached) {
    if (isSealedArchive(cached) && !hasCap(socket, "crypto.content")) return fail("crypto_required");
    send(socket, { type: "session_archive", ...(requestId && { id: requestId }), deviceId, session: cached }, config);
    return;
  }
  if (!device) return fail("device_offline");
  previewStatus(socket, fetchPreview(device, id, rooms, config), config);
}

// Only open previews need a fresh disk read. One changed manifest
// invalidates all outstanding reads for the reported file versions.
function refreshPreviews(device, rooms, entries, config) {
  if (!device || !Array.isArray(entries)) return;
  const viewing = new Set();
  for (const viewer of rooms.viewers) {
    if (viewer._state?.accountId === device.accountId && viewer._preview?.deviceId === device.id) viewing.add(viewer._preview.id);
  }
  if (!hasCap(device.conn, "session.preview")) return;
  for (const id of new Set(entries.map(row => row?.id))) {
    if (!id) continue;
    device.archives?.delete(id);
    discardPreview(device.conn, id);
    if (viewing.has(id) && !rooms.cleanup?.has(device.accountId, device.id, id)) {
      const code = fetchPreview(device, id, rooms, config);
      updateWatchers(rooms, device.accountId, device.id, id, code, config);
    }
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
