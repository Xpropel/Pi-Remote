"use strict";
/**
 * Clean up server-side copies after deletion (P9 B).
 *
 * A device confirmation authorizes relay cleanup for this account and
 * device only. Record unfinished work before removing a copy. Reconcile
 * metadata even if transcript storage is temporarily unavailable. Clients
 * receive session_removed only after every store has committed the change.
 */
const fs = require("node:fs");
const { broadcast, hasCap } = require("./wire");
const { discardPreview, updateWatchers } = require("./previewRequests");
const { log, safeId } = require("./util");

/**
 * Delete the transcript copy in the store and return whether it is confirmed gone.
 * Older store.drop() implementations swallow unlink failures and return undefined, so after calling it
 * we double-check whether the room file still exists (an explicit false return is also treated as failure).
 * Any error during verification is conservatively treated as failure so a later pass can retry.
 */
function dropStoredRoom(roomStore, roomId, deviceId, recovering) {
  let result;
  try {
    result = roomStore.drop(roomId, { deviceId, recovering });
  } catch (dropError) {
    log("purge store.drop failed:", roomId, dropError.message);
    return false;
  }
  if (result === false) return false;
  try {
    if (typeof roomStore.roomFileExists === "function") return !roomStore.roomFileExists(roomId, { deviceId });
    const file = typeof roomStore._file === "function" ? roomStore._file(roomId) : "";
    if (file) return !fs.existsSync(file);
  } catch (verifyError) {
    log("purge failed to verify transcript deletion:", roomId, verifyError.message);
    return false;
  }
  return true;
}

function canRemove(rooms, accountId, deviceId, id) {
  if (!safeId(id) || typeof accountId !== "string" || !accountId) return false;
  const room = rooms.peek(id);
  return !room || (!room.online && (!room.deviceId || room.deviceId === deviceId) &&
    room.accountId === accountId);
}

/**
 * @param {{accountId:string, deviceId:string, ids:string[], rooms:object, store:object,
 *          devices:Map<string,object>, index:object, config:object}} args
 * @returns {string[]} ids actually purged (online rooms and failed transcript deletions are excluded)
 */
function purgeSessions({ accountId, deviceId, ids, rooms, store, devices, index, config, recovering = false }) {
  const candidates = new Set();
  const deviceRecord = devices.get(deviceId);
  for (const rawId of ids || []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (candidates.has(id) || !canRemove(rooms, accountId, deviceId, id)) continue;
    candidates.add(id);
  }
  if (!candidates.size) return [];
  const journal = rooms.cleanup;
  if (journal && !journal.begin(accountId, deviceId, candidates)) return [];
  // The list is sent on the next turn. It will reflect either completion
  // or a sticky pending status even when there was no preceding manifest.
  if (journal && !recovering) rooms.broadcastRoomList();
  // A confirmation also invalidates queued archive replays. An unrelated
  // disk error may keep the transcript on disk for longer.
  if (journal) for (const id of candidates) {
    deviceRecord?.archives?.delete(id);
    discardPreview(deviceRecord?.conn, id);
    if (rooms.viewers) updateWatchers(rooms, accountId, deviceId, id, "cleanup_pending", config);
  }
  // A timer must never send after the original file was removed, even
  // when the body or the final index rewrite needs another attempt.
  let metadataSaved = true;
  try {
    metadataSaved = rooms.purgeSessionState?.(accountId, deviceId, candidates) !== false;
  } catch (error) {
    metadataSaved = false;
    log("session metadata cleanup will retry:", error.code || "io");
  }
  const removed = new Set();
  const batch = typeof store.dropMany === "function" && candidates.size > 1
    ? store.dropMany(candidates, { deviceId, recovering }) : null;
  for (const id of candidates) {
    if (batch ? !batch.has(id) : !dropStoredRoom(store, id, deviceId, recovering)) {
      log("purge transcript deletion failed. Keeping session for retry:", id);
      continue;
    }
    const room = rooms.peek(id);
    if (room) {
      // Viewers are still watching this offline room: transition them to offline before removing it from the map (avoiding a ghost session in the UI)
      if (room.viewers.size) broadcast([...room.viewers], { type: "room_offline", room: id }, config);
      for (const viewer of room.viewers) {
        if (viewer._room === room) viewer._room = null;
      }
      room.viewers.clear();
      rooms.map.delete(id);
    }
    if (deviceRecord && deviceRecord.archives) deviceRecord.archives.delete(id);
    removed.add(id);
  }
  if (!removed.size) return [];
  // Announce only IDs with a durable index tombstone. Older embedders
  // implement the single-session API and may succeed for a subset.
  const cleaned = [...removed];
  let purgedIds;
  try {
    const now = Date.now();
    if (typeof index.forgetSessions === "function") {
      purgedIds = index.forgetSessions(accountId, deviceId, cleaned, now) ? cleaned : [];
    } else {
      purgedIds = cleaned.filter((id) => index.forgetSession(accountId, deviceId, id, now) !== false);
    }
  } catch (error) {
    log("purge index failed:", error.message);
    return [];
  }
  if (purgedIds.length) {
    if (!metadataSaved || (journal && !journal.finish(deviceId, purgedIds, accountId))) return [];
    // Match the viewer's SESSION_REMOVED_MAX_IDS. A full manifest may retire
    // many more sessions than one viewer frame accepts.
    const recipients = [...rooms.viewers].filter((viewer) => hasCap(viewer, "session.purge") &&
      viewer._state?.accountId === accountId);
    const batchSize = 200;
    for (let i = 0; i < purgedIds.length; i += batchSize) {
      broadcast(recipients, { type: "session_removed", deviceId, ids: purgedIds.slice(i, i + batchSize) }, config);
    }
    rooms.broadcastRoomList();
  }
  return purgedIds;
}

module.exports = { purgeSessions, canRemove };
