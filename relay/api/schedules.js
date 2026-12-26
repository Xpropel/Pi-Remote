"use strict";

// Reads and writes use the same account, device, history and deletion
// coordinates. A bare schedule ID is never sufficient to select a copy.
const { hasCap } = require("../wire");
const { UNREGISTERED_DEVICE } = require("../devices");
const { DEFAULT_ACCOUNT } = require("../index");
const { ReadFailure } = require("./replies");

function coordinates(rooms, room) {
  const accountId = room.accountId || DEFAULT_ACCOUNT;
  const deviceId = room.deviceId || UNREGISTERED_DEVICE;
  const roomId = room.id;
  const access = rooms.sharedTarget?.({ accountId, deviceId, roomId });
  if (access && !access.shared) return null;
  const row = rooms.sessionLookup?.(accountId, deviceId, roomId);
  if (row?.deleted || rooms.cleanup?.holdsRoom(roomId)) return null;
  return { accountId, deviceId, roomId, accessRevision: access?.revision ?? null, clearedAt: row?.clearedAt || 0 };
}

function visibleSchedules(rooms, target) {
  return rooms.schedule.store.listRoom(target.accountId, target.roomId, undefined, target.deviceId);
}

function changedSchedules(rooms, accountId, roomId) {
  const room = rooms.peek(roomId);
  if (!room || (room.accountId || DEFAULT_ACCOUNT) !== accountId) return null;
  const target = coordinates(rooms, room);
  if (!target) return null;
  return { ...target, schedules: visibleSchedules(rooms, target) };
}

function scheduleRequest(scope, socket, frame) {
  const { accountId, index, rooms, devices } = scope;
  const { op, params } = frame;
  const { ifAccountId, deviceId, roomId, accessRevision, scheduleId, clearedAt } = params;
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
  if (!rooms.sharedTarget(target).shared) throw new ReadFailure("access_changed");
  const store = rooms.schedule.store;
  if (store.unavailable(accountId)) throw new ReadFailure("server_error");

  if (op === "schedules.list") {
    const schedules = visibleSchedules(rooms, target);
    if (store.unavailable(accountId)) throw new ReadFailure("server_error");
    return { ...target, schedules };
  }
  if (op === "schedules.create") {
    const request = { ...params, creationKey: frame.idempotencyKey };
    // After the host window closes, only a retained creation may be
    // reconciled. Never manufacture a room in order to accept a timer.
    const result = room ? rooms.createSchedule(accountId, request) : rooms.previousSchedule(accountId, request);
    if (!result?.entry) throw new ReadFailure(result?.reason || result?.code || "no_room");
    if (result.entry.deviceId !== deviceId) throw new ReadFailure("session_switched");
    return result.entry;
  }
  const item = store.get(accountId, scheduleId);
  if (store.unavailable(accountId)) throw new ReadFailure("server_error");
  if (!item || item.roomId !== roomId || (item.deviceId || UNREGISTERED_DEVICE) !== deviceId ||
      item.retireReason === "replaced") throw new ReadFailure("not_found");
  if (op === "schedules.text") return { deviceId, roomId, id: item.id, text: item.text };
  if (op !== "schedules.cancel") throw new ReadFailure("unknown_operation");
  const canceled = rooms.cancelSchedule(accountId, scheduleId, true);
  if (canceled?.code === "server_error") throw new ReadFailure("schedule_cancel_failed");
  if (!canceled || canceled.error) throw new ReadFailure(canceled?.code || "not_found");
  return canceled;
}

module.exports = { scheduleRequest, changedSchedules };
