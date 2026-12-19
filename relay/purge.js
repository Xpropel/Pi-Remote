"use strict";
/**
 * Clean up server-side copies after deletion (P9 B).
 *
 * Once the device confirms a session was deleted, remove every copy on the relay:
 *   1. Offline room in the room map (skip online rooms -- running sessions must not be deleted; RoomMap.delete also clears resend/TTL timers)
 *   2. Transcript store (in-memory hot cache + data/rooms/<id>.jsonl + checkpoint)
 *   3. Session archive body (the copy in dev.archives forwarded to viewers while the device is online)
 *   4. Old row in the session index -> keep only a minimal tombstone (index.forgetSession)
 * Afterward, broadcast session_removed to viewers that declared session.purge and refresh room_list.
 *
 * Idempotent: cleaning an already-absent copy is a no-op; online rooms are never touched or included in broadcast ids.
 * Broadcast only ids whose transcript copy is confirmed removed and whose index tombstone is persisted:
 * broadcasting "deleted" after a failed unlink tricks the web UI into thinking deletion succeeded, and the session
 * resurrects after a relay restart (report relay M-4). The same applies when forgetSession returns false without throwing:
 * broadcasting while the old row remains lets the session resurrect as an empty shell (R-2).
 */
const fs = require("node:fs");
const { broadcast, hasCap } = require("./wire");
const { log } = require("./util");

/**
 * Delete the transcript copy in the store and return whether it is confirmed gone.
 * Older store.drop() implementations swallow unlink failures and return undefined, so after calling it
 * we double-check whether the room file still exists (an explicit false return is also treated as failure).
 * Any error during verification is conservatively treated as failure so a later pass can retry.
 */
function dropStoredRoom(roomStore, roomId) {
  let result;
  try {
    result = roomStore.drop(roomId);
  } catch (dropError) {
    log("purge store.drop failed:", roomId, dropError.message);
    return false;
  }
  if (result === false) return false;
  try {
    if (typeof roomStore.roomFileExists === "function") return !roomStore.roomFileExists(roomId);
    const file = typeof roomStore._file === "function" ? roomStore._file(roomId) : "";
    if (file) return !fs.existsSync(file);
  } catch (verifyError) {
    log("purge failed to verify transcript deletion:", roomId, verifyError.message);
    return false;
  }
  return true;
}

/**
 * @param {{accountId:string, deviceId:string, ids:string[], rooms:object, store:object,
 *          devices:Map<string,object>, index:object, config:object}} args
 * @returns {string[]} ids actually purged (online rooms and failed transcript deletions are excluded)
 */
function purgeSessions({ accountId, deviceId, ids, rooms, store, devices, index, config }) {
  const purgedIds = [];
  const deviceRecord = devices.get(deviceId);
  for (const rawId of ids || []) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id) continue;
    const room = rooms.peek(id);
    // Online room = session is running: never purge its copy (routeDeleteSession checks first; this is a fallback)
    if (room && room.online) continue;
    // Delete the transcript before touching the room map or index: on failure nothing is broadcast,
    // so the session stays visible in the UI and a retry can finish the cleanup.
    if (!dropStoredRoom(store, id)) {
      log("purge transcript deletion failed; keeping session for retry:", id);
      continue;
    }
    if (room) {
      // Viewers are still watching this offline room: transition them to offline before removing it from the map (avoiding a ghost session in the UI)
      if (room.viewers.size) broadcast([...room.viewers], { type: "room_offline", room: id }, config);
      rooms.map.delete(id);
    }
    if (deviceRecord && deviceRecord.archives) deviceRecord.archives.delete(id);
    // forgetSession can fail in two ways: throwing, or returning false without throwing (bad args / tombstone write failure).
    // Wrapping in try/catch alone treats return false as success: the old index row (with name/path) remains, yet
    // session_removed is broadcast and the session "resurrects" as an empty shell (R-2). Check the return value too:
    // if the tombstone was not persisted, omit id from purgedIds and skip broadcasting so the next purge can retry.
    let tombstoneWritten = false;
    try {
      tombstoneWritten = index.forgetSession(accountId, deviceId, id, Date.now()) !== false;
    } catch (indexError) {
      log("purge index failed:", id, indexError.message);
    }
    if (!tombstoneWritten) {
      log("purge index tombstone was not persisted; skipping session_removed broadcast until retry:", id);
      continue;
    }
    purgedIds.push(id);
  }
  if (purgedIds.length) {
    // Only send the new frame to clients that declared session.purge; older web clients keep using their local hide list
    broadcast([...rooms.viewers].filter((viewer) => hasCap(viewer, "session.purge")), {
      type: "session_removed",
      deviceId,
      ids: purgedIds,
    }, config);
    rooms.broadcastRoomList();
  }
  return purgedIds;
}

module.exports = { purgeSessions };
