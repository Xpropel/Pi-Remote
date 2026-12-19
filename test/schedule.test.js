// Scheduled / heartbeat prompt unit tests (design D §3): validation, cid roundtrip, ScheduleStore persistence/recovery,
// and ScheduleEngine tick state machine (idempotent delivery, non-catchup heartbeats, offline deferral/skip,
// failure stopping + inbox ledger entry, silent expiration, session-end retirement, restart recovery).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ScheduleStore, ScheduleEngine, validateScheduleInput, scheduleCid, parseScheduleCid } = require("../relay/schedule");
const { InboxStore } = require("../relay/inbox");

const ACCT = "acct-test";
const T0 = 1_700_000_000_000;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-schedule-"));
}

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
    addRoom(id, online = true) {
      const room = { id, online, deviceId: "dev-1" };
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

test("validation: min interval, target time, plain text, enums, and default expiration", () => {
  const now = T0;
  const base = { roomId: "r1", text: "hi", segment: "steer" };
  assert.equal(validateScheduleInput({ ...base, kind: "every", intervalMs: 59999 }, now).code, "bad_args");
  assert.ok(validateScheduleInput({ ...base, kind: "every", intervalMs: 60000 }, now).fields);
  assert.equal(validateScheduleInput({ ...base, kind: "once", at: now - 20000 }, now).code, "bad_args", "rejects past target time");
  assert.ok(validateScheduleInput({ ...base, kind: "once", at: now - 5000 }, now).fields, "allows within 10s tolerance");
  assert.equal(validateScheduleInput({ ...base, kind: "once", at: now + 1000, images: [{ type: "image", data: "x" }] }, now).code, "bad_args", "plain text only in phase 1");
  assert.equal(validateScheduleInput({ ...base, kind: "once", at: now + 1000, text: "  " }, now).code, "bad_args");
  assert.equal(validateScheduleInput({ ...base, kind: "once", at: now + 1000, segment: "now" }, now).code, "bad_args");
  assert.equal(validateScheduleInput({ ...base, kind: "daily" }, now).code, "bad_args");
  const f = validateScheduleInput({ ...base, kind: "every", intervalMs: 60000 }, now).fields;
  assert.equal(f.expireAt, now + 24 * 60 * 60 * 1000, "default expireAt = created + 24h");
  assert.equal(f.nextAt, now + 60000, "first every tick = created + interval");
  const big = validateScheduleInput({ ...base, kind: "once", at: now + 1000, text: "x".repeat(1024 * 1024 + 1) }, now);
  assert.equal(big.code, "payload_too_large");
});

test("cid: sch_<id>_<fireNo> roundtrip; rejects non-schedule cids", () => {
  const entry = { id: "sch_0123456789abcdef" };
  assert.equal(scheduleCid(entry, 3), "sch_0123456789abcdef_3");
  assert.deepEqual(parseScheduleCid("sch_0123456789abcdef_3"), { scheduleId: "sch_0123456789abcdef", fireNo: 3 });
  assert.equal(parseScheduleCid("viewer-cid-1"), null);
  assert.equal(parseScheduleCid("sch_0123456789abcdef"), null);
  assert.equal(parseScheduleCid("sch_0123456789abcdef_0"), null);
  assert.equal(parseScheduleCid(null), null);
});

test("persistence and recovery: primeAll restores armed entries and drops expired terminal entries", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const a = createOnce(w, "r1", T0 + 60000);
  const b = createEvery(w, "r1", 120000);
  // Persisted file shape.
  const acctDir = path.join(w.accountsDir, fs.readdirSync(w.accountsDir)[0]);
  const raw = JSON.parse(fs.readFileSync(path.join(acctDir, "schedules.json"), "utf8"));
  assert.equal(raw.entries.length, 2);
  // Restore into a new store.
  const store2 = new ScheduleStore(w.accountsDir, { now: w.now });
  store2.primeAll();
  const armed = store2.armedEntries().sort((x, y) => x.id.localeCompare(y.id));
  assert.deepEqual(armed.map((e) => e.id), [a.id, b.id].sort());
  assert.equal(store2.get(ACCT, b.id).nextAt, T0 + 120000);
  // Terminal entry older than 24h is dropped on load.
  raw.entries.push({ ...JSON.parse(JSON.stringify(raw.entries[0])), id: "sch_deadbeefdeadbeef", state: "retired", retireReason: "canceled", stateAt: T0 - 25 * 60 * 60 * 1000 });
  fs.writeFileSync(path.join(acctDir, "schedules.json"), JSON.stringify(raw));
  const store3 = new ScheduleStore(w.accountsDir, { now: w.now });
  store3.primeAll();
  assert.equal(store3.get(ACCT, "sch_deadbeefdeadbeef"), null);
});

test("list shape trimming: wire exposes textPreview/hasText only; disk preserves full text; textOf fetches full text", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const longText = "ab".repeat(50); // 100 chars, exceeds 60-char preview
  const res = w.engine.create(ACCT, { roomId: "r1", text: longText, segment: "steer", kind: "once", at: T0 + 60000 });
  assert.ok(res.entry);
  const e = res.entry;
  // Wire list omits text, truncates preview to 60 chars, sets hasText.
  const listed = w.store.listRoom(ACCT, "r1");
  assert.equal(listed.length, 1);
  assert.equal("text" in listed[0], false, "list omits full text");
  assert.equal(listed[0].textPreview, "ab".repeat(30));
  assert.equal(Array.from(listed[0].textPreview).length, 60);
  assert.equal(listed[0].hasText, true);
  // Persisted file keeps full text intact.
  const acctDir = path.join(w.accountsDir, fs.readdirSync(w.accountsDir)[0]);
  const raw = JSON.parse(fs.readFileSync(path.join(acctDir, "schedules.json"), "utf8"));
  assert.equal(raw.entries[0].text, longText);
  // Restored internal entry still holds full text.
  const store2 = new ScheduleStore(w.accountsDir, { now: w.now });
  store2.primeAll();
  assert.equal(store2.get(ACCT, e.id).text, longText);
  // On-demand fetch returns full text or null for unknown/invalid id.
  assert.deepEqual(w.engine.textOf(ACCT, e.id), { id: e.id, roomId: "r1", text: longText });
  assert.equal(w.engine.textOf(ACCT, "sch_0000000000000000"), null);
  assert.equal(w.engine.textOf(ACCT, 42), null);
  // Short body: preview equals full text.
  const short = w.engine.create(ACCT, { roomId: "r1", text: "Short message", segment: "steer", kind: "once", at: T0 + 60000 });
  const shortListed = w.store.listRoom(ACCT, "r1").find((x) => x.id === short.entry.id);
  assert.equal(shortListed.textPreview, "Short message");
  assert.equal(shortListed.hasText, true);
});

test("once delivery retires on success and never double-fires on duplicate done or later ticks", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 5000);
  w.setNow(T0 + 4999); w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  w.setNow(T0 + 5000); w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(w.deliveries[0].fireNo, 1);
  assert.equal(w.deliveries[0].entry, e);
  // Additional tick while in flight does not re-fire.
  w.setNow(T0 + 6000); w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  w.deliveries[0].done({ ok: true });
  const after = w.store.get(ACCT, e.id);
  assert.equal(after.state, "retired");
  assert.equal(after.retireReason, "max_fires");
  assert.equal(after.firedCount, 1);
  assert.equal(after.lastFiredAt, T0 + 6000, "lastFiredAt records receipt timestamp");
  // Late duplicate done and subsequent ticks cannot revive it.
  w.deliveries[0].done({ ok: true });
  w.setNow(T0 + 999999);
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(w.store.get(ACCT, e.id).firedCount, 1);
});

test("every cadence advances nextAt without catching up missed ticks", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createEvery(w, "r1", 60000); // nextAt = T0+60s
  w.setNow(T0 + 60000); w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  // Ack arrives 5 minutes late: nextAt = max(now, prev) + interval.
  w.setNow(T0 + 360000);
  w.deliveries[0].done({ ok: true });
  assert.equal(w.store.get(ACCT, e.id).nextAt, T0 + 420000);
  w.setNow(T0 + 360000); w.engine.tick();
  assert.equal(w.deliveries.length, 1, "does not fire immediately to catch up");
  w.setNow(T0 + 420000); w.engine.tick();
  assert.equal(w.deliveries.length, 2);
  assert.equal(w.deliveries[1].fireNo, 2);
});

test("delivery failure marks entry failed, writes inbox error entry, and stops future fires", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createEvery(w, "r1", 60000);
  w.setNow(T0 + 60000); w.engine.tick();
  w.deliveries[0].done({ ok: false, error: "Queue is full" });
  const after = w.store.get(ACCT, e.id);
  assert.equal(after.state, "failed");
  assert.equal(after.retireReason, "delivery_failed");
  assert.match(after.lastError, /Queue is full/);
  const errs = w.inboxEntries().filter((x) => x.key === `sched:${e.id}`);
  assert.equal(errs.length, 1);
  assert.equal(errs[0].kind, "error");
  assert.equal(errs[0].subkind, "schedule");
  assert.equal(errs[0].roomId, "r1");
  w.setNow(T0 + 3600000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 1, "does not re-fire after failure");
});

test("offline once defers within grace window and expires as missed afterward", () => {
  const w = makeWorld();
  const room = w.addRoom("r1", false); // offline
  const e = createOnce(w, "r1", T0 + 1000);
  w.setNow(T0 + 1000); w.engine.tick();
  assert.equal(w.deliveries.length, 0, "does not deliver while offline");
  assert.equal(w.store.get(ACCT, e.id).state, "armed", "stays armed within grace window");
  room.online = true; // back within grace window
  w.setNow(T0 + 2000); w.engine.tick();
  assert.equal(w.deliveries.length, 1, "delivers on reconnect");
  w.deliveries[0].done({ ok: true });

  const e2 = createOnce(w, "r1", T0 + 3000);
  room.online = false;
  w.setNow(T0 + 3000 + 15 * 60 * 1000 + 1); // past at+15min grace
  w.engine.tick();
  const after = w.store.get(ACCT, e2.id);
  assert.equal(after.state, "retired");
  assert.equal(after.retireReason, "missed");
  assert.equal(w.deliveries.length, 1, "missed entry is not delivered");
  assert.ok(w.inboxEntries().some((x) => x.key === `sched:${e2.id}` && x.kind === "error"), "missed writes inbox entry");
});

test("offline every skips missed ticks and resumes from reconnect time", () => {
  const w = makeWorld();
  const room = w.addRoom("r1", false);
  const e = createEvery(w, "r1", 60000);
  w.setNow(T0 + 60000 * 5); // 5 missed ticks while offline
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  room.online = true;
  w.engine.tick(); // recovery tick reschedules nextAt without firing
  assert.equal(w.deliveries.length, 0, "does not replay missed ticks");
  assert.equal(w.store.get(ACCT, e.id).nextAt, T0 + 60000 * 5 + 60000);
  w.setNow(T0 + 60000 * 6); w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(w.deliveries[0].fireNo, 1, "fireNo starts at 1; skipped ticks do not consume numbers");
});

test("remote_message_failed stops both counted and in-flight recurring ticks", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createEvery(w, "r1", 60000);
  w.setNow(T0 + 60000); w.engine.tick();
  w.deliveries[0].done({ ok: true }); // queued successfully
  assert.equal(w.store.get(ACCT, e.id).firedCount, 1);
  // Queue drain fails later.
  assert.equal(w.engine.noteRemoteFailed(scheduleCid(e, 1), "Session ended"), true);
  assert.equal(w.store.get(ACCT, e.id).state, "failed");
  assert.ok(w.inboxEntries().some((x) => x.key === `sched:${e.id}`));

  // In-flight failure arrives before done; late ok ack is ignored.
  const e2 = createEvery(w, "r1", 60000);
  w.setNow(T0 + 120000);
  w.engine.tick();
  const d2 = w.deliveries.find((d) => d.entry === e2);
  assert.ok(d2);
  assert.equal(w.engine.noteRemoteFailed(scheduleCid(e2, 1), "Injection failed"), true);
  assert.equal(w.store.get(ACCT, e2.id).state, "failed");
  d2.done({ ok: true });
  assert.equal(w.store.get(ACCT, e2.id).state, "failed", "late ack cannot revive failed entry");
  assert.equal(w.store.get(ACCT, e2.id).firedCount, 0);
  // Unrelated cid is ignored.
  assert.equal(w.engine.noteRemoteFailed("plain-cid", "x"), false);
});

test("maxFires retires on limit; expireAt retires silently without inbox entry", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createEvery(w, "r1", 60000, { maxFires: 2 });
  w.setNow(T0 + 60000); w.engine.tick();
  w.deliveries[0].done({ ok: true });
  assert.equal(w.store.get(ACCT, e.id).state, "armed");
  w.setNow(T0 + 120000);
  w.engine.tick();
  w.deliveries[1].done({ ok: true });
  const after = w.store.get(ACCT, e.id);
  assert.equal(after.state, "retired");
  assert.equal(after.retireReason, "max_fires");
  assert.equal(after.firedCount, 2);

  const e2 = createOnce(w, "r1", w.now() + 3600000, { expireAt: w.now() + 10000 });
  w.setNow(w.now() + 10001);
  w.engine.tick();
  assert.equal(w.store.get(ACCT, e2.id).retireReason, "expired");
  assert.equal(w.inboxEntries().some((x) => x.key === `sched:${e2.id}`), false, "expected expiry skips inbox");
});

test("cancel stops armed entry only; retireRoom retires all entries for room with inbox notices", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 60000);
  const canceled = w.engine.cancel(ACCT, e.id);
  assert.equal(canceled.retireReason, "canceled");
  assert.equal(w.engine.cancel(ACCT, e.id), null, "terminal entry returns null");
  w.setNow(T0 + 60000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 0, "canceled entry never fires");

  const a = createOnce(w, "r1", T0 + 120000);
  const b = createEvery(w, "r1", 60000);
  assert.equal(w.engine.retireRoom("r1"), 2);
  for (const x of [a, b]) {
    assert.equal(w.store.get(ACCT, x.id).state, "retired");
    assert.equal(w.store.get(ACCT, x.id).retireReason, "session_ended");
    assert.ok(w.inboxEntries().some((en) => en.key === `sched:${x.id}`), "session_ended writes inbox entry");
  }
});

test("caps: 10 armed per room / 30 armed per account", () => {
  const w = makeWorld();
  w.addRoom("r1");
  w.addRoom("r2");
  for (let i = 0; i < 10; i++) createOnce(w, "r1", T0 + 60000 + i);
  const over = w.engine.create(ACCT, { roomId: "r1", text: "x", segment: "steer", kind: "once", at: T0 + 999999 });
  assert.equal(over.code, "queue_locked");
  w.addRoom("r3");
  for (let i = 0; i < 10; i++) createOnce(w, "r2", T0 + 60000 + i);
  for (let i = 0; i < 10; i++) createOnce(w, "r3", T0 + 60000 + i);
  const overAcct = w.engine.create(ACCT, { roomId: "r2", text: "x", segment: "steer", kind: "once", at: T0 + 999999 });
  assert.equal(overAcct.code, "queue_locked", "account cap of 30 reached");
});

test("missing room retires as session_ended once start grace elapses", () => {
  const w = makeWorld(); // startGraceMs: 0, no addRoom
  const e = createOnce(w, "ghost", T0 + 60000);
  w.setNow(T0 + 1000); w.engine.tick();
  assert.equal(w.store.get(ACCT, e.id).state, "retired");
  assert.equal(w.store.get(ACCT, e.id).retireReason, "session_ended");
  assert.ok(w.inboxEntries().some((x) => x.key === `sched:${e.id}`));
});

test("engine restart recovery reloads schedule table and fires on schedule", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 30000);
  // Simulate relay restart with fresh store/engine bound to the same dir and room map.
  const store2 = new ScheduleStore(w.accountsDir, { now: w.now });
  store2.primeAll();
  const deliveries2 = [];
  const engine2 = new ScheduleEngine({ store: store2, inbox: w.inbox, now: w.now, startGraceMs: 0 });
  engine2.bindHost({
    peekRoom: (id) => w.rooms.get(id) || null,
    deliver: (room, entry, fireNo, done) => deliveries2.push({ entry, fireNo, done }),
    flushInbox: () => {}, onDirty: () => {},
  });
  engine2.tick(T0 + 29999);
  assert.equal(deliveries2.length, 0);
  engine2.tick(T0 + 30000);
  assert.equal(deliveries2.length, 1);
  assert.equal(deliveries2[0].entry.id, e.id);
  deliveries2[0].done({ ok: true });
  assert.equal(store2.get(ACCT, e.id).state, "retired");
});
