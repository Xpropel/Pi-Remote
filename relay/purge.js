"use strict";
/**
 * Clean up server-side copies after deletion (P9 B).
 *
 * A device confirmation authorizes relay cleanup for this account and
 * device only. Record unfinished work before removing a copy. Reconcile
 * metadata even if transcript storage is temporarily unavailable. Clients
 * receive a removal update only after every store has committed the change.
 */
const fs = require("node:fs");
const { broadcast } = require("./wire");
const { announce } = require("./api/lifecycle");
const { discardPreview, updateWatchers } = require("./previewRequests");
const { fileErrorCode, log, safeId } = require("./util");

/**
 * @import {Store} from "./store"
 * @import {Audience} from "./api/lifecycle"
 * @import {WireLimits} from "./wire"
 * @typedef {import("./rooms").Rooms & Audience & {archiveCache?: import("./sessionArchive").ArchiveCache}} Rooms
 * @typedef {Pick<Store, "drop"> & Partial<Pick<Store, "dropMany" | "roomFileExists">> & {_file?: (id: string) => string}} RoomStore
 * @typedef {{accountId: string, deviceId: string, ids: readonly string[], rooms: Rooms,
 *   store: RoomStore, devices: ReadonlyMap<string, {conn?: unknown}>, index: import("./index").AccountIndex,
 *   config: WireLimits, recovering?: boolean}} Removal
 */

/**
 * Delete the transcript copy in the store and return whether it is confirmed gone.
 * Older store.drop() implementations swallow unlink failures and return undefined, so after calling it
 * we double-check whether the room file still exists (an explicit false return is also treated as failure).
 * Any error during verification is conservatively treated as failure so a later pass can retry.
 * @param {RoomStore} roomStore @param {string} roomId @param {string} deviceId @param {boolean} recovering
 */
function dropStoredRoom(roomStore, roomId, deviceId, recovering) {
  let result;
  try {
    result = roomStore.drop(roomId, { deviceId, recovering });
  } catch (dropError) {
    log("purge store.drop failed:", fileErrorCode(dropError) || "io");
    return false;
  }
  if (result === false) return false;
  try {
    if (typeof roomStore.roomFileExists === "function") return !roomStore.roomFileExists(roomId, { deviceId });
    const file = typeof roomStore._file === "function" ? roomStore._file(roomId) : "";
    if (file) return !fs.lstatSync(file, { throwIfNoEntry: false });
  } catch (verifyError) {
    log("purge failed to verify transcript deletion:", fileErrorCode(verifyError) || "io");
    return false;
  }
  return true;
}

/** @param {Pick<Rooms, "peek">} rooms @param {string} accountId @param {string} deviceId @param {string} id */
function canRemove(rooms, accountId, deviceId, id) {
  if (!safeId(id) || typeof accountId !== "string" || !accountId) return false;
  const room = rooms.peek(id);
  return !room || (!room.online && !room.local && (!room.deviceId || room.deviceId === deviceId) &&
    room.accountId === accountId);
}

/**
 * @param {Removal} args
 * @returns {string[]} ids actually purged (online rooms and failed transcript deletions are excluded)
 */
function purgeSessions({ accountId, deviceId, ids, rooms, store, devices, index, config, recovering = false }) {
  /** @type {Set<string>} */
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
    rooms.archiveCache?.forget(deviceRecord, id);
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
    log("session metadata cleanup will retry:", fileErrorCode(error) || "io");
  }
  /** @type {Set<string>} */
  const removed = new Set();
  // RoomStore verifies all remaining generations in a second discovery
  // pass even for one id. Only legacy stores need a separate file check.
  /** @type {Set<string> | undefined} */
  let batch;
  if (typeof store.dropMany === "function") {
    try {
      batch = store.dropMany(candidates, { deviceId, recovering });
      if (!(batch instanceof Set)) return [];
    } catch (error) {
      log("purge batch failed; leaving cleanup pending:", fileErrorCode(error) || "io");
      return [];
    }
  }
  for (const id of candidates) {
    if (batch ? !batch.has(id) : !dropStoredRoom(store, id, deviceId, recovering)) {
      log("purge transcript deletion failed. Keeping session for retry.");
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
    rooms.archiveCache?.forget(deviceRecord, id);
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
    log("purge index failed:", fileErrorCode(error) || "io");
    return [];
  }
  if (purgedIds.length) {
    if (!metadataSaved || (journal && !journal.finish(deviceId, purgedIds, accountId))) return [];
    announce(rooms, config, accountId, deviceId, "removed", purgedIds, index);
    rooms.broadcastRoomList();
  }
  return purgedIds;
}

module.exports = { purgeSessions, canRemove };
