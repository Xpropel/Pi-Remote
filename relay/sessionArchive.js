"use strict";
const { isArchive, previewReply } = require("./api/contract.mjs");
const { hasCap } = require("./wire");
const { knownProtected, mayRead } = require("./store/searchPrivacy");
const { inspectFile, checkPlaintext, selectionKey } = require("./api/filePrivacy");
const { ReadFailure } = require("./api/replies");
const {
  publish, updateWatchers, stopPreview, fetchPreview, acceptPreview, discardPreview,
} = require("./previewRequests");

const ARCHIVE_MAX_BYTES = 200 * 1024;
const ARCHIVE_MAX_SESSIONS = 64;
const TOTAL_BYTES = 16 * 1024 * 1024;
const TOTAL_SESSIONS = 512;

function sanitizeArchive(body) {
  if (!isArchive(body) || Buffer.byteLength(JSON.stringify(body)) > ARCHIVE_MAX_BYTES) return null;
  return body;
}

// Serialized bodies bound memory even when a file contains thousands of
// short messages. The cache lives only as long as this relay and the
// attached computer. It cannot replay into a new login on its own.
class ArchiveCache {
  constructor({ maxBytes = TOTAL_BYTES, maxItems = TOTAL_SESSIONS } = {}) {
    this.lru = new Map();
    this.bytes = 0;
    this.maxBytes = maxBytes;
    this.maxItems = maxItems;
  }

  forget(device, id) {
    const entry = device?.archives?.get(id);
    if (!entry) return;
    device.archives.delete(id);
    if (this.lru.delete(entry)) this.bytes -= entry.bytes;
  }

  drop(device) {
    for (const id of device?.archives?.keys() || []) this.forget(device, id);
  }

  clear() {
    for (const item of this.lru.keys()) this.forget(item.device, item.id);
  }

  get(device, id, fileRevision, policy = false) {
    const entry = device?.archives?.get(id);
    if (!entry) return null;
    if (entry.fileRevision !== fileRevision || entry.policy !== policy || entry.host !== device.conn || !this.lru.delete(entry)) {
      this.forget(device, id);
      return null;
    }
    device.archives.delete(id);
    device.archives.set(id, entry);
    this.lru.set(entry, true);
    return JSON.parse(entry.body);
  }

  put(device, body, fileRevision, policy = false, access = {}) {
    this.forget(device, body?.id);
    if (!device || !isArchive(body) || (policy && body.enc !== 1)) return false;
    const text = JSON.stringify(body);
    const bytes = Buffer.byteLength(text);
    if (bytes > Math.min(ARCHIVE_MAX_BYTES, this.maxBytes)) return false;
    const archives = device.archives ??= new Map();
    // Do not retain a socket, timer or reader via the completed request.
    // Highly segmented sessions remain readable without filling the cache
    // with a second large index of disk versions.
    const { checks, selection } = access;
    if (checks?.get(body.id)?.files.length > 64) return true;
    const entry = { device, id: body.id, fileRevision, policy, host: device.conn, bytes, body: text, selection, checks };
    this.bytes += bytes;
    archives.set(entry.id, entry);
    this.lru.set(entry, true);
    while (archives.size > ARCHIVE_MAX_SESSIONS) this.forget(device, archives.keys().next().value);
    while (this.lru.size > this.maxItems || this.bytes > this.maxBytes) {
      const oldest = this.lru.keys().next().value;
      this.forget(oldest.device, oldest.id);
    }
    return true;
  }
}

function status(rooms, accountId, deviceId, id) {
  if (rooms.cleanup?.unavailable) return "server_error";
  if (rooms.cleanup?.has(accountId, deviceId, id)) return "cleanup_pending";
}

// A file revision describes the source on disk, not its current privacy
// settings. Re-keying the excerpt or locking a room must also retire a
// previous plaintext cache and any read that began under the old policy.
function previewPolicy(device, row, config, store, rooms) {
  return row.firstMessageEnc?.ct ||
    !!(device.requiresSealedContent || config.cryptoPlaintextRooms === "deny" ||
      (store && knownProtected(store, rooms, row.id)));
}

function revision(device, row) {
  return JSON.stringify([selectionKey(row), device.platform, device.sessionPolicy?.revision]);
}

function beginRead(device, row, policy, rooms, config, index, store) {
  const { accountId, id: deviceId } = device;
  const access = { selection: revision(device, row) };
  if (!policy && store?.persist) {
    const scope = { accountId, rooms, store };
    access.inspect = (reader, submit) => inspectFile(scope, device, reader, row, checks => {
      const blocked = status(rooms, accountId, deviceId, row.id);
      if (blocked) throw new ReadFailure(blocked);
      const latest = index.getSession(accountId, deviceId, row.id);
      if (!latest || latest.deleted) throw new ReadFailure("not_found");
      if (device.accessFailed || access.selection !== revision(device, latest)) throw new ReadFailure("session_switched");
      if (previewPolicy(device, latest, config, store, rooms)) throw new ReadFailure("crypto_required");
      checkPlaintext(scope, checks, latest);
      submit(checks);
    });
  }
  return fetchPreview(device, row.id, rooms, config, row.fileRevision, policy, access);
}

function requestPreview(socket, frame, { devices, rooms, index, accountId, config, store }) {
  const { deviceId, sessionId: id } = frame.params;
  const watch = socket._preview = { deviceId, id, requestId: frame.id };
  const report = code => publish(socket, config, code);
  const device = devices.get(deviceId);
  if (device && device.accountId !== accountId) return report("no_device");
  if (!device && !index.getDeviceRow(accountId, deviceId)) return report("no_device");
  const row = index.getSession(accountId, deviceId, id);
  if (!row && index.sessionPolicy(accountId, deviceId)?.fenced) return report("not_found");
  const blocked = status(rooms, accountId, deviceId, id);
  if (blocked) return report(blocked);
  if (!row || row.deleted) return report("not_found");
  if (!device?.online || !device.conn) return report("device_offline");
  watch.selection = revision(device, row);
  watch.fileRevision = row.fileRevision;
  watch.policy = previewPolicy(device, row, config, store, rooms);
  const saved = device.archives?.get(id);
  if (saved && (saved.selection !== watch.selection || saved.policy !== watch.policy ||
      (!watch.policy && store?.persist && (!saved.checks || !mayRead({ store, rooms }, saved.checks, id, new Map()))))) {
    rooms.archiveCache.forget(device, id);
  }
  if (watch.policy && !hasCap(socket, "crypto.content")) return report("crypto_required");
  const cached = rooms.archiveCache.get(device, id, row.fileRevision, watch.policy);
  if (cached) return publish(socket, config, null, cached);
  report(beginRead(device, row, watch.policy, rooms, config, index, store));
}

function receiveArchive(socket, frame, { devices, rooms, config, index, store }) {
  const device = devices.get(frame.deviceId);
  if (device?.conn !== socket || device.id !== socket._deviceId) return;
  const { accountId, id: deviceId } = device;
  if (socket._state.accountId && socket._state.accountId !== accountId) return;
  const failed = frame.type === "session_preview_result";
  const id = failed ? frame.sessionId : frame.session?.id;
  const read = socket._previewRequests?.get(id);
  if (!id || !acceptPreview(socket, id, frame)) return;
  const report = (code, session) => updateWatchers(rooms, accountId, deviceId, id, code, config, session);
  rooms.archiveCache.forget(device, id);
  const blocked = status(rooms, accountId, deviceId, id);
  if (blocked) return report(blocked);
  let row;
  try { row = index.getSession(accountId, deviceId, id); } catch { return report("server_error"); }
  if (!row || row.deleted) return report("not_found");
  if (device.accessFailed || read.selection !== revision(device, row)) return report("session_switched");
  if (!previewReply.is(frame)) return report("invalid_response");
  if (failed) return report(frame.code);
  const body = frame.session;
  const policy = previewPolicy(device, row, config, store, rooms);
  if (policy !== read.policy || (policy && body.enc !== 1)) return report("crypto_required");
  if (!policy && store?.persist && (!read.checks || !mayRead({ store, rooms }, read.checks, id, new Map()))) {
    return report("crypto_required");
  }
  if (!rooms.archiveCache.put(device, body, row.fileRevision, policy, read)) return report("payload_too_large");
  report(null, body);
}

// Metadata-only changes, repeat scans and changes to a different session
// do not cancel a pending read. A reconnect must reconfirm each selection.
function refreshPreviews(device, rooms, changed, config, index, store) {
  const { id: deviceId, accountId } = device;
  for (const row of changed) {
    const saved = device.archives?.get(row.id);
    if (saved && (saved.selection !== revision(device, row) || saved.policy !== previewPolicy(device, row, config, store, rooms))) {
      rooms.archiveCache.forget(device, row.id);
    }
  }
  const rows = new Map();
  for (const viewer of rooms.viewers) {
    const watch = viewer._preview;
    if (!watch || watch.deviceId !== deviceId || viewer._state?.accountId !== accountId) continue;
    if (status(rooms, accountId, deviceId, watch.id)) continue;
    if (!rows.has(watch.id)) {
      try {
        const row = index.getSession(accountId, deviceId, watch.id);
        const policy = row && previewPolicy(device, row, config, store, rooms);
        const key = row && revision(device, row);
        rows.set(watch.id, { row, policy, key });
        const pending = device.conn?._previewRequests?.get(watch.id);
        if (pending && (policy !== pending.policy || key !== pending.selection)) {
          discardPreview(device.conn, watch.id);
        }
      } catch {
        // A metadata failure must not interrupt a room privacy transition
        // or prevent other viewers from losing access to obsolete data.
        rooms.archiveCache.forget(device, watch.id);
        discardPreview(device.conn, watch.id);
        rows.set(watch.id, null);
      }
    }
    const selection = rows.get(watch.id);
    if (!selection) {
      watch.fileRevision = null;
      publish(viewer, config, "server_error");
      continue;
    }
    const { row, policy, key } = selection;
    if (!row || row.deleted) continue;
    if (watch.fileRevision === row.fileRevision && watch.policy === policy && watch.selection === key) continue;
    watch.selection = key;
    watch.fileRevision = row.fileRevision;
    watch.policy = policy;
    if (policy && !hasCap(viewer, "crypto.content")) {
      publish(viewer, config, "crypto_required");
      continue;
    }
    publish(viewer, config, beginRead(device, row, policy, rooms, config, index, store));
  }
}

module.exports = {
  ARCHIVE_MAX_BYTES, ARCHIVE_MAX_SESSIONS, ArchiveCache,
  sanitizeArchive, stopPreview, receiveArchive, refreshPreviews, requestPreview,
};
