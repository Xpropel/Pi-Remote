"use strict";

// Reads and writes use the same account, device, history and deletion
// coordinates. A bare schedule ID is never sufficient to select a copy.
const { hasCap } = require("../wire");
const { UNREGISTERED_DEVICE } = require("../devices");
const { DEFAULT_ACCOUNT } = require("../index");
const { ReadFailure } = require("./replies");

/**
 * @import { QueryFrame, MutationFrame, QueryMap, ScheduleUpdate } from "./contract.mjs"
 * @import { Services, RoomRegistry, Viewer } from "./queries"
 * @import { ScheduleStore, Access } from "../scheduleStore"
 * @import { InvalidInput, Preview, Target } from "../scheduleRecord"
 * @typedef {{entry: Preview} | InvalidInput} CreationReply
 * @typedef {MutationFrame<"schedules.create">["params"] & {creationKey: string}} Creation
 * @typedef {Omit<ScheduleUpdate, "schedules">} Coordinates
 * @typedef {RoomRegistry & {
 *   sharedTarget?: (target: Pick<Coordinates, "accountId" | "deviceId" | "roomId">) => Access
 * }} Registry
 * @typedef {Pick<Services, "index" | "devices"> & {rooms: Registry, accountId: string}} Scope
 * @typedef {QueryFrame<"schedules.list" | "schedules.text"> | MutationFrame<"schedules.create" | "schedules.cancel">} Request
 */

/** @param {Registry} rooms @param {Target} room @returns {Coordinates | null} */
function coordinates(rooms, room) {
  const accountId = room.accountId || DEFAULT_ACCOUNT;
  const deviceId = room.deviceId || UNREGISTERED_DEVICE;
  const roomId = room.id;
  if (rooms.cleanup?.unavailable) throw new ReadFailure("server_error");
  const access = rooms.sharedTarget?.({ accountId, deviceId, roomId });
  if (access && !access.shared) return null;
  const row = rooms.sessionLookup?.(accountId, deviceId, roomId);
  if (row?.deleted || rooms.cleanup?.holdsRoom(roomId)) return null;
  return { accountId, deviceId, roomId, accessRevision: access?.revision ?? null, clearedAt: row?.clearedAt || 0 };
}

/** @param {ScheduleStore} store @param {Coordinates} target */
function visibleSchedules(store, target) {
  if (store.unavailable(target.accountId)) throw new ReadFailure("server_error");
  const rows = store.listRoom(target.accountId, target.roomId, undefined, target.deviceId);
  if (store.unavailable(target.accountId)) throw new ReadFailure("server_error");
  return rows;
}

/**
 * @param {Registry} rooms @param {string} accountId @param {string} roomId
 * @returns {ScheduleUpdate | {barrier: Set<() => void>} | null}
 */
function changedSchedules(rooms, accountId, roomId) {
  if (!rooms.schedule) return null;
  const room = rooms.peek(roomId);
  if (!room || (room.accountId || DEFAULT_ACCOUNT) !== accountId) return null;
  const barrier = rooms.catalogImports?.committing.get(room.deviceId || UNREGISTERED_DEVICE);
  if (barrier) return { barrier };
  const target = coordinates(rooms, room);
  if (!target) return null;
  return { ...target, schedules: visibleSchedules(rooms.schedule.store, target) };
}

/**
 * @param {Scope} scope @param {Viewer} socket @param {Request} frame
 * @returns {Preview | ScheduleUpdate | QueryMap["schedules.text"]["data"]}
 */
function scheduleRequest(scope, socket, frame) {
  const { accountId, index, rooms, devices } = scope;
  const { ifAccountId, deviceId, roomId, accessRevision, clearedAt } = frame.params;
  if (!rooms.schedule || !hasCap(socket, "room.schedule")) throw new ReadFailure("unsupported");
  if (ifAccountId !== accountId) throw new ReadFailure("session_switched");
  const device = devices.get(deviceId);
  if (device?.accessFailed || (device && device.accountId !== accountId)) throw new ReadFailure("access_changed");
  const policy = index.sessionPolicy(accountId, deviceId);
  if ((policy?.revision ?? null) !== accessRevision ||
      (deviceId === UNREGISTERED_DEVICE && index.hasProjectRestrictions(accountId))) {
    throw new ReadFailure("access_changed");
  }
  const room = rooms.peek(roomId);
  if (room && ((room.accountId || DEFAULT_ACCOUNT) !== accountId ||
      (room.deviceId || UNREGISTERED_DEVICE) !== deviceId)) throw new ReadFailure("session_switched");
  const row = index.getSession(accountId, deviceId, roomId);
  if (row?.deleted || (row?.clearedAt || 0) !== clearedAt || rooms.cleanup?.holdsRoom(roomId)) {
    throw new ReadFailure("session_switched");
  }
  const target = { accountId, roomId, deviceId, accessRevision, clearedAt };
  if (!rooms.sharedTarget?.(target).shared) throw new ReadFailure("access_changed");
  const store = rooms.schedule.store;
  if (frame.op === "schedules.list") return { ...target, schedules: visibleSchedules(store, target) };
  if (store.unavailable(accountId)) throw new ReadFailure("server_error");
  if (frame.op === "schedules.create") {
    const request = { ...frame.params, creationKey: frame.idempotencyKey };
    // After the host window closes, only a retained creation may be
    // reconciled. Never manufacture a room in order to accept a timer.
    const result = room ? rooms.createSchedule(accountId, request) : rooms.previousSchedule(accountId, request);
    if (!result) throw new ReadFailure("no_room");
    if ("code" in result) throw new ReadFailure(result.reason || result.code);
    if (result.entry.deviceId !== deviceId) throw new ReadFailure("session_switched");
    return result.entry;
  }
  const { scheduleId } = frame.params;
  const item = store.get(accountId, scheduleId);
  if (store.unavailable(accountId)) throw new ReadFailure("server_error");
  if (!item || item.roomId !== roomId || (item.deviceId || UNREGISTERED_DEVICE) !== deviceId ||
      item.retireReason === "replaced") throw new ReadFailure("not_found");
  if (frame.op === "schedules.text") return { deviceId, roomId, id: item.id, text: item.text };
  if (frame.op !== "schedules.cancel") throw new ReadFailure("unknown_operation");
  const canceled = rooms.cancelSchedule(accountId, scheduleId, true);
  if (!canceled) throw new ReadFailure("not_found");
  if ("code" in canceled) throw new ReadFailure(canceled.code === "server_error" ? "schedule_cancel_failed" : canceled.code);
  return canceled;
}

module.exports = { scheduleRequest, changedSchedules };
