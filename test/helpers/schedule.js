"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { ScheduleStore, ScheduleEngine } = require("../../relay/schedule");
const { InboxStore } = require("../../relay/inbox");
const { temporaryDirectories } = require("./temp-dirs");

const ACCT = "acct-test";
const T0 = 1_700_000_000_000;

const tmpDir = temporaryDirectories("pi-remote-schedule-");

/** Fake world: controllable clock + room map + delivery log; uses real InboxStore to verify ledger contract. */
function makeWorld(engineOpts = {}) {
  const accountsDir = path.join(tmpDir(), "accounts");
  let now = T0;
  const clock = () => now;
  const store = new ScheduleStore(accountsDir, { now: clock });
  const inbox = new InboxStore(accountsDir, { now: clock });
  const rooms = new Map();
  const deliveries = [];
  const engine = new ScheduleEngine({
    store, inbox, now: clock, graceMs: 15 * 60 * 1000, startGraceMs: 0, ...engineOpts,
  });
  engine.bindHost({
    peekRoom: (id) => rooms.get(id) || null,
    deliver: (room, entry, fireNo, done) => { deliveries.push({ room, entry, fireNo, done }); },
    flushInbox: () => {},
    onDirty: () => {},
  });
  return {
    accountsDir, store, inbox, engine, rooms, deliveries,
    now: clock,
    setNow(v) { now = v; },
    advance(ms) { now += ms; },
    addRoom(id, online = true, accountId = ACCT) {
      const room = { id, accountId, online, deviceId: "dev-1" };
      rooms.set(id, room);
      return room;
    },
    inboxEntries() { return inbox.snapshot(); },
  };
}

function createOnce(w, roomId, at, extra = {}) {
  const res = w.engine.create(ACCT, { roomId, text: "Meeting reminder", segment: "steer", kind: "once", at, ...extra });
  assert.ok(res.entry, JSON.stringify(res));
  return res.entry;
}
function createEvery(w, roomId, intervalMs, extra = {}) {
  const res = w.engine.create(ACCT, { roomId, text: "Heartbeat check", segment: "follow_up", kind: "every", intervalMs, ...extra });
  assert.ok(res.entry, JSON.stringify(res));
  return res.entry;
}

module.exports = { ACCT, T0, tmpDir, makeWorld, createOnce, createEvery };
