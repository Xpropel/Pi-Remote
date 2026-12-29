// Scheduled / heartbeat prompt unit tests (design D §3): validation, cid roundtrip, ScheduleStore persistence/recovery,
// and ScheduleEngine tick state machine (idempotent delivery, non-catchup heartbeats, offline deferral/skip,
// failure stopping + inbox ledger entry, silent expiration, session-end retirement, restart recovery).
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ScheduleStore, ScheduleEngine, validateScheduleInput, scheduleCid, parseScheduleCid } = require("../relay/schedule");
const { ACCT, T0, tmpDir, makeWorld, createOnce, createEvery } = require("./helpers/schedule");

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

test("a failed sharing check during recovery cannot publish or overwrite a partial schedule table", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const items = ["first", "second", "third"].map(roomId => {
    w.addRoom(roomId);
    return createOnce(w, roomId, T0 + 1000);
  });
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file, "utf8");
  const revision = "a".repeat(32);
  let readable = false;
  const store = new ScheduleStore(w.accountsDir, {
    now: w.now,
    access(entry) {
      if (!readable && entry.roomId === "second") throw new Error("catalog temporarily unavailable");
      return { shared: true, fenced: true, revision };
    },
  });
  const engine = new ScheduleEngine({ store, now: w.now });
  engine.bindHost(w.engine.host);
  assert.doesNotThrow(() => store.primeAll());
  assert.equal(store.unavailable(ACCT), true);
  assert.equal(store.readPending, true);
  assert.equal(store.writePending, false);
  assert.deepEqual(store.armedEntries(), []);
  assert.equal(store.get(ACCT, items[0].id), null);
  assert.deepEqual(store.listRoom(ACCT, "first"), []);
  assert.equal(engine.create(ACCT, { ...items[0], creationKey: "retry" }).code, "server_error");
  w.advance(1000);
  engine.tick();
  assert.deepEqual(w.deliveries, []);
  assert.deepEqual(store.drainDirtyRooms(), []);
  assert.equal(fs.readFileSync(file, "utf8"), original);

  readable = true;
  store.retryWrites();
  assert.equal(store.saved(ACCT), true);
  assert.equal(store.readPending, false);
  assert.deepEqual(store.drainDirtyRooms(), items.map(item => ACCT + "|" + item.roomId));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).entries.map(item => [item.id, item.accessRevision]),
    items.map(item => [item.id, revision]));
  engine.tick();
  assert.deepEqual(w.deliveries.map(delivery => delivery.entry.id), items.map(item => item.id));
});

test("startup reports pending reads while an unknown account's schedule table is unreadable", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("r1");
  const entry = createOnce(w, "r1", T0 + 1000);
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, "{");
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  assert.equal(store.readPending, true);
  assert.deepEqual(store.armedEntries(), []);
  fs.writeFileSync(file, original);
  store.retryWrites();
  assert.equal(store.readPending, false);
  assert.deepEqual(store.armedEntries().map(item => item.id), [entry.id]);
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

  const e2 = createOnce(w, "r1", w.now() + 5000, { expireAt: w.now() + 10000 });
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

test("a failed cancellation is paused and automatically persisted on recovery", (t) => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 1000);
  const failure = t.mock.method(w.store, "_persist", () => false);
  assert.equal(w.engine.cancel(ACCT, e.id).code, "server_error");
  w.setNow(e.at);
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  failure.mock.restore();
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  const restored = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.equal(restored.get(ACCT, e.id).retireReason, "canceled");
  assert.equal(w.store.listRoom(ACCT, "r1")[0].retireReason, "canceled");
});

for (const verdict of ["unknown", "failed"]) {
  test("retrying an unsaved stop preserves a later host verdict and the rest of the account: " + verdict, t => {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    const room = w.addRoom("r1");
    const timer = createEvery(w, room.id, 60000);
    const sibling = createOnce(w, room.id, T0 + 120000);
    w.advance(60000);
    w.engine.tick();
    w.deliveries[0].done({ ok: true, pending: true });
    const blocked = t.mock.method(w.store, "_persist", () => false);
    const stop = () => w.engine.cancel(ACCT, timer.id, w.now(), true);
    assert.equal(stop().code, "server_error");
    const cid = scheduleCid(timer, 1);
    if (verdict === "unknown") assert.equal(w.engine.noteRemoteUnknown(cid, w.now(), room), true);
    else assert.equal(w.engine.noteRemoteFailed(cid, "Injection failed", w.now(), room), true);
    assert.equal(stop().code, "server_error");
    blocked.mock.restore();
    const saved = stop();
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.primeAll();
    assert.equal(store.unavailable(ACCT), false);
    assert.equal(saved.state, "failed", "retry saves the new verdict without replacing it with a cancellation");
    assert.equal(store.get(ACCT, timer.id).retireReason, "delivery_failed");
    const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
    engine.bindHost(w.engine.host);
    engine.tick();
    assert.equal(w.inboxEntries().length, 1);
    engine.noteRemoteDelivered(cid, w.now(), room);
    const final = store.get(ACCT, timer.id);
    assert.equal(final.retireReason, verdict === "unknown" ? "confirmed_late" : "delivery_failed");
    if (verdict === "failed") assert.equal(final.lastError, "Injection failed");
    w.advance(60000);
    engine.tick();
    assert.deepEqual(w.deliveries.map(item => item.entry.id), [timer.id, sibling.id]);
  });
}

test("dispatch waits for storage, and a lost post-dispatch write never replays the same prompt", (t) => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 1000);
  w.setNow(e.at);
  const blocked = t.mock.method(w.store, "_persist", () => false);
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  blocked.mock.restore();
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  const lostAck = t.mock.method(w.store, "_persist", () => false);
  w.deliveries[0].done({ ok: true });
  lostAck.mock.restore();
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  engine.bindHost({ peekRoom: () => w.rooms.get("r1"), deliver: () => w.deliveries.push({}) });
  engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(store.get(ACCT, e.id).state, "failed");
  assert.match(store.get(ACCT, e.id).lastError, /not confirmed/);
  assert.equal(w.inboxEntries().length, 1);
});

test("late failure of the final queued interval survives restart and ignores stale or duplicate receipts", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createEvery(w, "r1", 60000, { maxFires: 2 });
  for (let i = 0; i < 2; i++) {
    w.advance(60000);
    w.engine.tick();
    w.deliveries[i].done({ ok: true, pending: true });
    if (i === 0) w.engine.noteRemoteDelivered(scheduleCid(e, 1), w.now(), w.rooms.get("r1"));
  }
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  assert.equal(store.get(ACCT, e.id).deliveryPending, true);
  assert.equal(engine.noteRemoteFailed(scheduleCid(e, 1), "stale"), false);
  assert.equal(engine.noteRemoteFailed(scheduleCid(e, 2), "undelivered"), true);
  assert.equal(engine.noteRemoteFailed(scheduleCid(e, 2), "duplicate"), false);
  assert.equal(w.inboxEntries().length, 1);
  assert.equal(store.get(ACCT, e.id).state, "failed");
  assert.equal(store.get(ACCT, e.id).lastError, "undelivered");
  assert.equal(store.armedCount(ACCT), 0);
});

test("confirmed injection is not undone by a lost command receipt", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 1000);
  w.setNow(e.at);
  w.engine.tick();
  w.engine.noteRemoteDelivered(scheduleCid(e, 1));
  w.deliveries[0].done({ ok: false, error: "Host disconnected" });
  assert.equal(e.retireReason, "max_fires");
  assert.equal(e.deliveryPending, undefined);
  assert.equal(w.engine.noteRemoteFailed(scheduleCid(e, 1), "stale"), false);
  assert.equal(w.inboxEntries().length, 0);
});

test("schedule previews preserve code point boundaries without exposing the suffix", () => {
  const { wireOf } = require("../relay/schedule");
  for (const prefix of ["🌿".repeat(60), "a" + "🌿".repeat(59), "a".repeat(59) + "🌿"]) {
    const wire = wireOf({ text: prefix + "private suffix" });
    assert.equal(wire.textPreview, prefix);
    assert.equal(wire.text, undefined);
  }
});

test("receipt before the command reply is durable for both once and periodic schedules", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const once = createOnce(w, "r1", T0 + 60000);
  const every = createEvery(w, "r1", 60000);
  w.advance(60000);
  w.engine.tick();
  for (const entry of [once, every]) w.engine.noteRemoteDelivered(scheduleCid(entry, 1));
  // Open the actual file at this point, before any command_result or close event.
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  engine.bindHost({ peekRoom: () => w.rooms.get("r1"), deliver: () => assert.fail("unexpected replay") });
  engine.tick();
  assert.equal(store.get(ACCT, once.id).retireReason, "max_fires");
  assert.equal(store.get(ACCT, every.id).nextAt, T0 + 120000);
  assert.equal(store.get(ACCT, every.id).firedCount, 1);
  assert.equal(engine.noteRemoteFailed(scheduleCid(every, 1), "late failure"), false);
  assert.equal(w.inboxEntries().length, 0);
  for (const delivery of w.deliveries) delivery.done({ ok: false, error: "late timeout" });
  assert.equal(once.firedCount, 1);
  assert.equal(every.firedCount, 1);
  assert.equal(w.inboxEntries().length, 0);
});

test("an in-flight schedule accepts receipts only from its original room and device", () => {
  const w = makeWorld();
  const target = w.addRoom("r1");
  const entry = createOnce(w, "r1", T0 + 1000);
  w.setNow(entry.at);
  w.engine.tick();
  const cid = scheduleCid(entry, 1);
  for (const unrelated of [{ ...target, id: "r2" }, { ...target, deviceId: "other" }, { ...target, accountId: "other" }]) {
    w.engine.noteRemoteDelivered(cid, w.now(), unrelated);
    assert.equal(w.engine.noteRemoteFailed(cid, "not this room", w.now(), unrelated), false);
    assert.equal(entry.firedCount, 0);
    assert.equal(entry.state, "armed");
  }
  w.engine.noteRemoteDelivered(cid, w.now(), target);
  assert.equal(entry.firedCount, 1);
  assert.equal(entry.retireReason, "max_fires");
});

for (const source of ["live receipt", "restored receipt", "host acknowledgement after stop"]) {
  test("a matching schedule ID in another account cannot intercept a " + source, t => {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    const first = w.addRoom("first");
    const other = w.addRoom("second", true, "other-account");
    other.deviceId = "dev-2";
    const timer = createEvery(w, first.id, 60000);
    // Each file is valid by itself. Restoring an independent account
    // must not require its timer IDs to be globally unique.
    const raw = JSON.parse(fs.readFileSync(w.store._file(ACCT), "utf8"));
    raw.accountId = other.accountId;
    Object.assign(raw.entries[0], { accountId: other.accountId, roomId: other.id, deviceId: other.deviceId });
    const file = w.store._file(other.accountId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(raw));
    const open = lookupReceipt => {
      const store = new ScheduleStore(w.accountsDir, { now: w.now });
      store.prime(ACCT);
      store.prime(other.accountId);
      const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
      engine.bindHost({ ...w.engine.host, lookupReceipt });
      return engine;
    };
    let engine = open();
    w.advance(60000);
    engine.tick();
    assert.equal(w.deliveries.length, 2);
    const cid = scheduleCid(timer, 1);
    if (source === "live receipt") engine.noteRemoteDelivered(cid, w.now(), other);
    if (source === "restored receipt") {
      for (const run of w.deliveries) run.done({ ok: true, pending: true });
      engine = open(entry => entry.accountId === other.accountId ? { disposition: "delivered", at: w.now() } : null);
      engine.tick();
    }
    if (source === "host acknowledgement after stop") {
      assert.equal(engine.cancel(other.accountId, timer.id, w.now(), true).retireReason, "canceled");
      w.deliveries[1].done({ ok: true, confirmed: true });
    }
    assert.equal(engine.store.get(ACCT, timer.id)._confirmedFire, undefined);
    assert.equal(engine.store.get(other.accountId, timer.id)._confirmedFire, 1);
    assert.equal(engine.noteRemoteFailed(cid, "ambiguous"), false);
    assert.equal(engine.noteRemoteUnknown(cid, w.now(), first), true);
    assert.equal(engine.noteRemoteCanceled(cid, w.now(), first), true);
    assert.equal(engine.store.get(other.accountId, timer.id)._confirmedFire, 1);
  });
}

test("canceling a host queue item settles the final schedule and leaves future intervals available", () => {
  const w = makeWorld();
  const room = w.addRoom("r1");
  const e = createOnce(w, "r1", T0 + 500);
  w.setNow(e.at);
  w.engine.tick();
  assert.equal(w.engine.cancel(ACCT, e.id).code, "queue_locked", "do not claim to cancel an already dispatched prompt");
  w.deliveries[0].done({ ok: true, pending: true });
  assert.equal(e.deliveryPending, true);
  const cid = scheduleCid(e, 1);
  assert.equal(w.engine.noteRemoteCanceled(cid, w.now(), { ...room, deviceId: "wrong" }), false);
  assert.equal(w.engine.noteRemoteCanceled(cid, w.now(), room), true);
  assert.equal(e.retireReason, "canceled");
  assert.equal(e.deliveryPending, undefined);
  assert.equal(w.engine.noteRemoteCanceled(cid, w.now(), room), false);
  assert.equal(w.inboxEntries().length, 0);
  const every = createEvery(w, "r1", 60000, { maxFires: 2 });
  w.advance(60000);
  w.engine.tick();
  assert.equal(w.engine.noteRemoteCanceled(scheduleCid(every, 1), w.now(), room), true);
  w.deliveries[1].done({ ok: true, pending: true });
  assert.equal(every.state, "armed");
  assert.equal(every.firedCount, 1);
  w.advance(60000);
  w.engine.tick();
  w.deliveries[2].done({ ok: true, pending: true });
  assert.equal(w.engine.noteRemoteCanceled(scheduleCid(every, 2), w.now(), room), true);
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  assert.equal(store.get(ACCT, every.id).retireReason, "canceled");
  assert.equal(store.get(ACCT, e.id).retireReason, "canceled");
});

test("final schedule receipts time out without replay and can still reconcile a matching late delivery after restart", () => {
  const w = makeWorld();
  const room = w.addRoom("r1");
  const job = createOnce(w, "r1", T0 + 50);
  w.setNow(job.at);
  w.engine.tick();
  const cid = scheduleCid(job, 1);
  w.deliveries[0].done({ok:true, pending:true});
  w.advance(600000 - 1);
  w.engine.tick();
  assert.equal(job.deliveryPending,true);
  w.advance(1);
  w.engine.tick();
  assert.equal(job.deliveryPending,undefined);
  assert.equal(job.state,"failed");
  assert.equal(w.store.listRoom(ACCT,"r1")[0].deliveryUnknown,true);
  assert.equal(w.inboxEntries().length,1);
  const store = new ScheduleStore(w.accountsDir,{now:w.now});
  store.primeAll();
  const engine = new ScheduleEngine({store,inbox:w.inbox,now:w.now});
  engine.bindHost({peekRoom:()=>room,deliver(){assert.fail("uncertain delivery must not repeat");}});
  engine.tick();
  assert.equal(store.listRoom(ACCT,"r1")[0].deliveryUnknown,true);
  engine.noteRemoteDelivered(cid,w.now(),{...room,deviceId:"unrelated"});
  assert.equal(store.get(ACCT,job.id).state,"failed");
  engine.noteRemoteDelivered(cid,w.now(),room);
  engine.noteRemoteDelivered(cid,w.now(),room);
  assert.equal(store.get(ACCT,job.id).firedCount,1);
  assert.equal(store.get(ACCT,job.id).retireReason,"max_fires");
  assert.equal(store.listRoom(ACCT,"r1")[0].deliveryUnknown,undefined);
  assert.equal(w.inboxEntries().length,0);
  engine.tick();
  assert.equal(w.deliveries.length,1);
});

test("a stop or room reset before the first tick cannot cancel an interrupted run or corrupt its account", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const room = w.addRoom("r1");
  w.addRoom("r2");
  const once = createOnce(w, "r1", T0 + 60000);
  const every = createEvery(w, "r1", 60000);
  const other = createOnce(w, "r2", T0 + 120000);
  w.advance(60000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 2);
  const restart = () => {
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.primeAll();
    const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
    engine.bindHost(w.engine.host);
    return engine;
  };

  const first = restart();
  const stopped = first.cancel(ACCT, once.id, w.now(), true);
  first.retireRoom(room.id);
  first.store.retryWrites();
  const second = restart();
  assert.equal(second.store.unavailable(ACCT), false, "the entire table must remain readable after another restart");
  assert.equal(stopped, null, "a stop cannot claim to have canceled an uncertain delivery");
  assert.deepEqual(second.store.listRoom(ACCT, room.id).map(item => item.deliveryUnknown), [true, true]);
  second.tick();
  assert.equal(w.inboxEntries().length, 2);
  second.noteRemoteDelivered(scheduleCid(once, 1), w.now(), room);
  assert.equal(second.noteRemoteCanceled(scheduleCid(every, 1), w.now(), room), true);
  assert.equal(w.inboxEntries().length, 0);
  const final = restart();
  assert.equal(final.store.get(ACCT, once.id).retireReason, "max_fires");
  assert.equal(final.store.get(ACCT, every.id).retireReason, "canceled");
  w.advance(60000);
  final.tick();
  assert.deepEqual(w.deliveries.map(run => run.entry.id), [once.id, every.id, other.id]);
});

test("a matching receipt arriving before the recovery tick resolves an interrupted run exactly once", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const room = w.addRoom("r1");
  const jobs = Array.from({ length: 3 }, () => createEvery(w, "r1", 60000));
  w.advance(60000);
  w.engine.tick();
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  engine.bindHost(w.engine.host);
  const [sent, canceled, failed] = jobs.map(job => scheduleCid(job, 1));
  engine.noteRemoteDelivered(sent, w.now(), { ...room, deviceId: "different" });
  assert.equal(store.get(ACCT, jobs[0].id).firedCount, 0);
  engine.noteRemoteDelivered(sent, w.now(), room);
  assert.equal(engine.noteRemoteCanceled(canceled, w.now(), room), true);
  assert.equal(engine.noteRemoteFailed(failed, "not queued", w.now(), room), true);
  assert.equal(engine.noteRemoteFailed(sent, "stale", w.now(), room), false);
  assert.equal(engine.noteRemoteCanceled(canceled, w.now(), room), false);
  engine.tick();
  w.advance(60000);
  engine.tick();
  const restored = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.deepEqual(jobs.map(job => restored.get(ACCT, job.id).retireReason),
    ["confirmed_late", "canceled", "delivery_failed"]);
  assert.equal(restored.get(ACCT, jobs[2].id).lastError, "not queued");
  assert.equal(w.inboxEntries().length, 1);
  assert.equal(w.deliveries.length, 3);
});

test("an interrupted interval accepts a late confirmation but never silently resumes billing", () => {
  const w=makeWorld();
  const room=w.addRoom("r1");
  const job=createEvery(w,"r1",60000);
  w.advance(60000);
  w.engine.tick();
  const store = new ScheduleStore(w.accountsDir,{now:w.now});
  store.primeAll();
  const engine = new ScheduleEngine({store,inbox:w.inbox,now:w.now});
  engine.bindHost({peekRoom:()=>room,deliver(){assert.fail("interrupted timer restarted");}});
  engine.tick();
  assert.equal(store.listRoom(ACCT,"r1")[0].deliveryUnknown,true);
  engine.noteRemoteDelivered(scheduleCid(job,2),w.now(),room);
  assert.equal(store.get(ACCT,job.id).state,"failed");
  engine.noteRemoteDelivered(scheduleCid(job,1),w.now(),room);
  assert.equal(store.get(ACCT,job.id).firedCount,1);
  assert.equal(store.get(ACCT,job.id).retireReason,"confirmed_late");
  assert.equal(w.inboxEntries().length,0);
  w.advance(600000);
  engine.tick();
});

test("a late explicit cancel clears an unconfirmed notification, but a definite delivery failure remains failed", () => {
  const w=makeWorld();
  const room=w.addRoom("r1");
  const a=createOnce(w,"r1",T0+500);
  const b=createOnce(w,"r1",T0+500);
  w.setNow(a.at);
  w.engine.tick();
  w.deliveries[0].done({ok:false,unknown:true,error:"connection closed"});
  w.deliveries[1].done({ok:false,error:"rejected"});
  assert.equal(w.engine.noteRemoteCanceled(scheduleCid(a,1),w.now(),room),true);
  assert.equal(a.retireReason,"canceled");
  assert.equal(w.engine.noteRemoteCanceled(scheduleCid(b,1),w.now(),room),false);
  w.engine.noteRemoteDelivered(scheduleCid(b,1),w.now(),room);
  assert.equal(b.state,"failed");
  assert.deepEqual(w.inboxEntries().map(e=>e.key),["sched:"+b.id]);
});

test("retention removes terminal bodies while idle, invalidates old views and retries cleanup after disk recovery", t => {
  const w=makeWorld();
  w.addRoom("r1");
  const day=24*60*60*1000;
  const old=createOnce(w,"r1",T0+1000,{text:"expired body"});
  const keep=createOnce(w,"r1",T0+day*2,{text:"later",expireAt:T0+day*3});
  w.engine.cancel(ACCT,old.id);
  w.store.drainDirtyRooms();
  w.advance(day+1);
  assert.equal(w.store.listRoom(ACCT,"r1").length,1);
  assert.equal(w.engine.textOf(ACCT,old.id),null,"a hidden row's body must also expire");
  const file=w.store._file(ACCT);
  const failed=t.mock.method(w.store,"_persist",()=>false);
  w.engine.tick();
  assert.equal(w.store.findById(old.id),null);
  assert.deepEqual(w.store.drainDirtyRooms(),[ACCT+"|r1"]);
  assert.match(fs.readFileSync(file,"utf8"),/expired body/);
  failed.mock.restore();
  w.engine.tick();
  assert.doesNotMatch(fs.readFileSync(file,"utf8"),/expired body/);
  assert.equal(w.engine.textOf(ACCT,keep.id).text,"later");
  assert.equal(w.deliveries.length,0);
});

test("startup sweeps expired terminal schedules off disk even when there is no new activity", () => {
  const w=makeWorld();
  w.addRoom("r1");
  const job=createOnce(w,"r1",T0+1000,{text:"old text"});
  w.engine.cancel(ACCT,job.id);
  w.advance(25*60*60*1000);
  const store = new ScheduleStore(w.accountsDir,{now:w.now});
  store.primeAll();
  const engine = new ScheduleEngine({store,inbox:w.inbox,now:w.now});
  engine.bindHost({peekRoom:()=>null});
  engine.tick();
  assert.deepEqual(JSON.parse(fs.readFileSync(store._file(ACCT),"utf8")).entries,[]);
  assert.equal(store.get(ACCT,job.id),null);
});

test("failed metadata read does not acknowledge creation on top of an unreadable schedule file", () => {
  const w=makeWorld();
  w.addRoom("r1");
  const first=createOnce(w,"r1",T0+60000);
  const file=w.store._file(ACCT);
  const raw=fs.readFileSync(file,"utf8");
  const unsupported=JSON.stringify({...JSON.parse(raw),v:2});
  fs.writeFileSync(file,unsupported);
  const store=new ScheduleStore(w.accountsDir,{now:w.now});
  store.prime(ACCT);
  const engine=new ScheduleEngine({store,now:w.now});
  engine.bindHost({peekRoom:id=>w.rooms.get(id),deliver:()=>assert.fail("unexpected dispatch")});
  assert.equal(store.unavailable(ACCT),true);
  assert.equal(engine.create(ACCT,{roomId:"r1",segment:"steer",text:"new",kind:"once",at:T0+80000}).code,"server_error");
  assert.equal(fs.readFileSync(file,"utf8"),unsupported);
  fs.writeFileSync(file,raw);
  engine.tick();
  assert.equal(store.unavailable(ACCT),false);
  assert.equal(store.get(ACCT,first.id).text,first.text);
  assert.deepEqual(store.drainDirtyRooms(),[ACCT+"|r1"]);
});

test("schedule creation keys are scoped, survive cancellation and cannot change a target or billing limits", () => {
  const w = makeWorld();
  const room = w.addRoom("r1");
  const input = { roomId: room.id, creationKey: "web-once", text: "one charge", segment: "steer", kind: "once", at: T0 + 2000 };
  const task = w.engine.create(ACCT, input).entry;
  for (let n = 1; n < 10; n++) createOnce(w, room.id, T0 + 5000);
  assert.equal(w.engine.create(ACCT, input).entry?.id, task.id, "retry still resolves at room cap");
  for (const changed of [{ text: "changed" }, { roomId: "r2" }, { segment: "follow_up" }, { maxFires: 2 }, { at: T0 + 1 }, { expireAt: T0 + 8000 }]) {
    assert.equal(w.engine.create(ACCT, { ...input, ...changed }).code, "bad_args");
  }
  room.deviceId = "copied";
  assert.equal(w.engine.create(ACCT, input).code, "bad_args");
  room.deviceId = "dev-1";
  assert.equal(w.engine.create("other", input).code, "no_room", "other account cannot schedule on ACCT's room");
  const otherRoom = w.addRoom("r-other", true, "other");
  assert.notEqual(w.engine.create("other", { ...input, roomId: otherRoom.id }).entry.id, task.id);
  w.engine.cancel(ACCT, task.id);
  w.advance(90_000);
  const retry = w.engine.create(ACCT, input);
  assert.equal(retry.entry?.id, task.id, "past target time does not hide an earlier success");
  assert.equal(retry.entry?.retireReason, "canceled");
  assert.equal(w.store.armedCount(ACCT), 9);
  for (const creationKey of ["", "space here", 1, "a".repeat(65)]) {
    assert.equal(validateScheduleInput({ ...input, creationKey }, T0).code, "bad_args");
  }
});

test("a lost creation ack cannot restart an interval or enqueue two copies on the due tick", () => {
  const w = makeWorld();
  w.addRoom("r1");
  const input = { roomId: "r1", creationKey: "web-every", text: "every", segment: "steer", kind: "every", intervalMs: 60_000, maxFires: 2 };
  const task = w.engine.create(ACCT, input).entry;
  w.advance(55_000);
  assert.equal(w.engine.create(ACCT, input).entry?.nextAt, task.nextAt);
  assert.equal(w.engine.create(ACCT, { ...input, intervalMs: 75_000 }).code, "bad_args");
  w.advance(5_000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  assert.equal(w.engine.create(ACCT, input).entry?.id, task.id);
  assert.equal(w.store.armedCount(ACCT), 1);
});

test("recurring pending run blocks overlap through restart and resumes from a late confirmation without catch-up", () => {
  const w=makeWorld(),room=w.addRoom("r");
  const task=createEvery(w,"r",60000,{maxFires:3});
  w.advance(60000);w.engine.tick();
  w.deliveries[0].done({ok:true,pending:true});
  assert.equal(task.deliveryPending,true);
  w.advance(180000);w.engine.tick();
  assert.equal(w.deliveries.length,1);
  const store=new ScheduleStore(w.accountsDir,{now:w.now});
  store.primeAll();
  const engine=new ScheduleEngine({store,inbox:w.inbox,now:w.now,startGraceMs:0});
  engine.bindHost(w.engine.host);
  const loaded=store.get(ACCT,task.id);
  assert.equal(loaded.deliveryPending,true);
  engine.tick();
  assert.equal(w.deliveries.length,1);
  engine.noteRemoteDelivered(scheduleCid(loaded,1),w.now(),room);
  assert.ok(!loaded.deliveryPending);
  assert.equal(loaded.nextAt,w.now()+60000);
  engine.tick();
  assert.equal(w.deliveries.length,1);
  w.advance(60000);engine.tick();
  assert.equal(w.deliveries.length,2);
  w.deliveries[1].done({ok:true,pending:true});
  w.advance(120000);
  assert.equal(engine.noteRemoteCanceled(scheduleCid(loaded,2),w.now(),room),true);
  assert.equal(loaded.nextAt,w.now()+60000);
  assert.equal(loaded.state,"armed");
  assert.equal(engine.noteRemoteFailed(scheduleCid(loaded,2),"obsolete",w.now(),room),false);
  w.advance(60000);engine.tick();
  assert.equal(w.deliveries.length,3);
});

for (const verdict of ["delivered", "canceled"]) {
  for (const elapsed of [599_999, 600_000, 600_001]) {
    test(`recurring ${verdict} at ${elapsed}ms has the same outcome before a tick, after a tick and after recovery`, () => {
      const timely = elapsed < 600_000;
      for (const order of ["receipt first", "tick first", "restart", "retry read"]) {
        const w = makeWorld();
        const room = w.addRoom("r");
        const task = createEvery(w, room.id, 60_000);
        const cid = scheduleCid(task, 1);
        w.advance(60_000);
        w.engine.tick();
        w.deliveries[0].done({ ok: true, pending: true });
        w.advance(elapsed);
        const at = w.now();
        let engine = w.engine;
        if (order === "restart" || order === "retry read") {
          w.setNow(task.lastFiredAt + 650_000);
          const store = new ScheduleStore(w.accountsDir, { now: w.now });
          store.primeAll();
          engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
          let readable = order === "restart";
          engine.bindHost({
            ...w.engine.host,
            lookupReceipt(entry, requested) {
              assert.equal(requested, cid);
              return readable ? { disposition: verdict, at } : undefined;
            },
          });
          if (!readable) {
            engine.tick();
            assert.equal(w.deliveries.length, 1);
            w.advance(1000);
            readable = true;
          }
        } else {
          if (order === "tick first") engine.tick();
          if (verdict === "delivered") engine.noteRemoteDelivered(cid, at, room);
          else assert.ok(engine.noteRemoteCanceled(cid, at, room));
        }
        engine.tick();
        assert.equal(w.deliveries.length, 1, order);
        assert.equal(w.inboxEntries().length, 0, order);
        const saved = new ScheduleStore(w.accountsDir, { now: w.now }).listRoom(ACCT, room.id)[0];
        assert.equal(saved.state, timely ? "armed" : "retired", order);
        assert.equal(saved.retireReason, timely ? undefined : verdict === "delivered" ? "confirmed_late" : "canceled", order);
        assert.equal(saved.lastDelivery, verdict, order);
        assert.equal(saved.firedCount, 1, order);
        assert.equal(saved.deliveryPending, undefined, order);
        if (timely) assert.equal(saved.nextAt, w.now() + 60_000, order);
        w.advance(60_000);
        engine.noteRemoteDelivered(cid, w.now(), room);
        engine.tick();
        assert.equal(w.deliveries.length, timely ? 2 : 1, order);
      }
    });
  }
}

test("a replay already waiting at the deadline cannot raise a false alarm for a stopped timer", () => {
  const w = makeWorld(), room = w.addRoom("r");
  const closed = w.addRoom("closed");
  const once = createOnce(w, room.id, T0 + 60_000);
  const every = createEvery(w, room.id, 60_000, { expireAt: T0 + 65_000 });
  const ended = createEvery(w, closed.id, 60_000);
  w.advance(60_000);
  w.engine.tick();
  for (const run of w.deliveries) run.done({ ok: true, pending: true });
  w.engine.retireRoom(closed.id);
  const [notice] = w.inboxEntries();
  assert.match(notice.title, /session ended.*check/i);
  const alerts = [];
  w.inbox.onTransition(change => alerts.push(change.type));
  w.advance(599_999);
  const receivedAt = w.now();
  const replay = new Set(w.deliveries.map(run => scheduleCid(run.entry, run.fireNo)));
  w.engine.host.replayPending = (_entry, cid) => replay.has(cid);
  w.advance(1);
  w.engine.tick();
  assert.deepEqual(w.inboxEntries(), [notice]);
  for (const run of w.deliveries) {
    w.engine.noteRemoteDelivered(scheduleCid(run.entry, run.fireNo), w.now(), run.room, receivedAt);
  }
  replay.clear();
  w.engine.tick();
  assert.deepEqual(alerts, ["updated"]);
  assert.match(w.inboxEntries()[0].title, /session ended.*Pi received/i);
  const saved = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.equal(saved.get(ACCT, ended.id).retireReason, "session_ended");
  const outcomes = new Map(saved.listRoom(ACCT, room.id).map(row => [row.id, [row.retireReason, row.lastDelivery]]));
  assert.deepEqual(outcomes.get(once.id), ["max_fires", "delivered"]);
  assert.deepEqual(outcomes.get(every.id), ["expired", "delivered"]);
  assert.equal(w.deliveries.length, 3);
});

test("an unreadable receipt defers active and final timeouts only for the bounded recovery window", () => {
  const w = makeWorld();
  const room = w.addRoom("r");
  const task = createEvery(w, room.id, 60_000);
  const once = createOnce(w, room.id, T0 + 60_000);
  w.advance(60_000);
  w.engine.tick();
  for (const run of w.deliveries) run.done({ ok: true, pending: true });
  w.advance(650_000);
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  engine.bindHost({ ...w.engine.host, lookupReceipt: () => undefined });
  engine.tick();
  w.advance(599_999);
  engine.tick();
  assert.equal(store.get(ACCT, task.id).deliveryPending, true);
  assert.equal(store.get(ACCT, once.id).deliveryPending, true);
  assert.equal(w.inboxEntries().length, 0);
  w.advance(1);
  engine.tick();
  const saved = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.deepEqual(saved.listRoom(ACCT, room.id).map(row => row.deliveryUnknown), [true, true]);
  assert.equal(w.inboxEntries().length, 2);
  engine.noteRemoteDelivered(scheduleCid(task, 1), w.now(), room);
  engine.noteRemoteDelivered(scheduleCid(once, 1), w.now(), room);
  assert.equal(store.get(ACCT, task.id).retireReason, "confirmed_late");
  assert.equal(store.get(ACCT, once.id).retireReason, "max_fires");
  assert.equal(w.inboxEntries().length, 0);
  w.advance(60_000);
  engine.tick();
  assert.equal(w.deliveries.length, 2);
});

test("recurring pending run stops on timeout with no automatic restart after a late injection", () => {
  const w=makeWorld(),room=w.addRoom("r");
  const task=createEvery(w,"r",60000);
  w.advance(60000);w.engine.tick();
  w.deliveries[0].done({ok:true,pending:true});
  w.advance(600001);w.engine.tick();
  assert.equal(w.deliveries.length,1);
  assert.equal(task.state,"failed");
  assert.equal(w.store.listRoom(ACCT,"r")[0].deliveryUnknown,true);
  w.engine.noteRemoteDelivered(scheduleCid(task,1),w.now(),room);
  assert.equal(task.retireReason,"confirmed_late");
  assert.equal(w.inboxEntries().length,0);
  w.advance(60000);w.engine.tick();
  assert.equal(w.deliveries.length,1);
});

test("recurring pending run can be stopped or expire while its last queued prompt awaits confirmation", () => {
  for(const cancel of [false,true]){
    const w=makeWorld(),room=w.addRoom("r");
    const task=createEvery(w,"r",60000,{expireAt:T0+90000});
    w.advance(60000);w.engine.tick();
    w.deliveries[0].done({ok:true,pending:true});
    if(cancel) assert.equal(w.engine.cancel(ACCT,task.id).retireReason,"canceled");
    w.advance(60000);w.engine.tick();
    const reason=cancel?"canceled":"expired";
    assert.equal(task.retireReason,reason);
    assert.equal(task.deliveryPending,true);
    w.engine.noteRemoteDelivered(scheduleCid(task,1),w.now(),room);
    assert.equal(task.retireReason,reason);
    assert.ok(!task.deliveryPending);
    w.advance(180000);w.engine.tick();
    assert.equal(w.deliveries.length,1);
  }
});

for (const reason of ["canceled", "session_ended", "expired", "max_fires"]) {
  test(`a delayed confirmation preserves ${reason} through timeout, an uncertain verdict and restart`, () => {
    for (const order of ["receipt first", "timeout first", "restart", "unknown"]) {
      const w = makeWorld(), room = w.addRoom("r");
      const task = createEvery(w, room.id, 60_000, {
        ...(reason === "expired" && { expireAt: T0 + 65_000 }),
        ...(reason === "max_fires" && { maxFires: 1 }),
      });
      w.advance(60_000);
      w.engine.tick();
      w.deliveries[0].done({ ok: true, pending: true });
      const cid = scheduleCid(task, 1);
      const firedAt = w.now();
      if (reason === "canceled") w.engine.cancel(ACCT, task.id);
      if (reason === "session_ended") w.engine.retireRoom(room.id);
      let engine = w.engine;
      if (order === "unknown") {
        w.advance(5000);
        assert.equal(engine.noteRemoteUnknown(cid, w.now(), room), true);
      }
      w.setNow(firedAt + 600_001);
      if (order !== "receipt first") {
        engine.tick();
        const waiting = w.store.listRoom(ACCT, room.id)[0];
        assert.equal(waiting.deliveryUnknown, true);
        assert.equal(waiting.retireReason, "delivery_failed");
        assert.equal(w.inboxEntries().length, 1);
        if (order === "restart") {
          const store = new ScheduleStore(w.accountsDir, { now: w.now });
          store.primeAll();
          engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
          engine.bindHost(w.engine.host);
          engine.tick();
        }
      }
      engine.noteRemoteDelivered(cid, w.now(), room);
      engine.noteRemoteDelivered(cid, w.now(), room);
      w.advance(60_000);
      engine.tick();
      const saved = new ScheduleStore(w.accountsDir, { now: w.now }).listRoom(ACCT, room.id)[0];
      assert.equal(saved.state, "retired", order);
      assert.equal(saved.retireReason, reason, order);
      assert.equal(saved.lastDelivery, "delivered", order);
      assert.equal(saved.deliveryUnknown, undefined);
      assert.equal(saved.lastFiredAt, firedAt, order);
      assert.equal(w.deliveries.length, 1);
      const alerts = w.inboxEntries();
      assert.equal(alerts.length, reason === "session_ended" ? 1 : 0, order);
      if (alerts.length) assert.match(alerts[0].title, /session ended.*Pi received/i);
    }
  });
}

test("when a long pause spans expiry and confirmation, the earlier deadline determines the outcome", () => {
  for (const untilExpiry of [599_999, 600_000, 600_001]) {
    for (const tickFirst of [true, false]) {
      const w = makeWorld(), room = w.addRoom("r");
      const task = createEvery(w, room.id, 60_000, { expireAt: T0 + 60_000 + untilExpiry });
      w.advance(60_000);
      w.engine.tick();
      w.deliveries[0].done({ ok: true, pending: true });
      w.advance(650_000);
      if (tickFirst) w.engine.tick();
      w.engine.noteRemoteDelivered(scheduleCid(task, 1), w.now(), room);
      assert.equal(task.retireReason, untilExpiry <= 600_000 ? "expired" : "confirmed_late");
      assert.equal(w.deliveries.length, 1);
    }
  }
});

test("a receipt from before expiry cannot publish an armed timer after expiry", () => {
  const w = makeWorld(), room = w.addRoom("r");
  const task = createEvery(w, room.id, 60_000, { expireAt: T0 + 65_000 });
  w.advance(60_000);
  w.engine.tick();
  w.deliveries[0].done({ ok: true, pending: true });
  w.advance(6000);
  w.engine.noteRemoteDelivered(scheduleCid(task, 1), w.now(), room, T0 + 64_999);
  const saved = new ScheduleStore(w.accountsDir, { now: w.now }).listRoom(ACCT, room.id)[0];
  assert.equal(saved.state, "retired");
  assert.equal(saved.retireReason, "expired");
  assert.equal(saved.lastDelivery, "delivered");
  assert.equal(w.store.armedCount(ACCT), 0);
});

test("offline lifetime: missing bound hosts use the once grace and expiry, with no early cancellation", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("r1");
  const one = createOnce(w, "r1", T0 + 3 * 3600000);
  const every = createEvery(w, "r1", 60000, { expireAt: T0 + 7 * 3600000 });
  w.rooms.clear();
  w.setNow(one.at + w.engine.graceMs);
  w.engine.tick();
  assert.equal(one.state, "armed");
  w.advance(1);
  w.engine.tick();
  assert.equal(one.retireReason, "missed");
  assert.equal(every.state, "armed");
  w.setNow(every.expireAt);
  w.engine.tick();
  assert.equal(every.retireReason, "expired");
  assert.equal(w.deliveries.length, 0);
  assert.equal(w.inboxEntries().length, 1);
});

test("offline lifetime: a recovered overdue heartbeat never runs immediately on reattachment", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const room = w.addRoom("r1", false);
  const original = createEvery(w, "r1", 60000);
  w.advance(3600000);
  w.engine.tick();
  // Storage recovers after an online device has already completed registration.
  room.online = true;
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now, startGraceMs: 0 });
  engine.bindHost(w.engine.host);
  engine.tick();
  const restored = store.get(ACCT, original.id);
  assert.equal(w.deliveries.length, 0);
  assert.equal(restored.nextAt, w.now() + 60000);
  w.advance(60000);
  engine.tick();
  assert.equal(w.deliveries.length, 1);
  w.deliveries[0].done({ ok: true });
  assert.equal(restored.firedCount, 1);
});

test("receipt recovery: a timer created hours ago gets a full retry window when its receipt cannot be read at boot", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("r1");
  const job = createOnce(w, "r1", T0 + 4 * 3600000);
  w.setNow(job.at);
  w.engine.tick();
  assert.equal(w.deliveries.length, 1);
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
  let readable = false;
  let calls = 0;
  engine.bindHost({
    ...w.engine.host,
    lookupReceipt(entry, cid) {
      assert.equal(entry.id, job.id);
      assert.equal(cid, job.id + "_1");
      calls++;
      return readable ? { disposition: "delivered", at: job.at } : undefined;
    },
  });
  engine.tick();
  assert.equal(store.listRoom(ACCT, "r1")[0].deliveryUnknown, true);
  w.advance(5000);
  readable = true;
  engine.tick();
  for (let i = 0; i < 20; i++) engine.tick();
  assert.equal(store.get(ACCT, job.id).retireReason, "max_fires");
  assert.equal(w.deliveries.length, 1);
  assert.equal(w.inboxEntries().length, 0);
  assert.equal(calls, 2);
});

test("the earlier of the offline delivery deadline and custom expiry decides the outcome after a long outage", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("d", false);
  const late = T0 + 5 * 86400000;
  const window = late + 15 * 60000;
  const normal = createOnce(w, "d", late, { expireAt: window + 1 });
  const strict = createOnce(w, "d", late, { expireAt: late + 2000 });
  const equal = createOnce(w, "d", late, { expireAt: window });
  w.setNow(window + 3600000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  assert.equal(normal.retireReason, "missed");
  assert.equal(strict.retireReason, "expired");
  assert.equal(equal.retireReason, "expired");
  assert.deepEqual(w.inboxEntries().map(x => x.key), ["sched:" + normal.id]);
});

test("a partial schedule table cannot dispatch or replace its original data until repaired", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("d");
  const job = createEvery(w, "d", 60000, { creationKey: "test-one", maxFires: 5 });
  const file = w.store._file(ACCT);
  const original = fs.readFileSync(file, "utf8");
  for (const mutate of [
    ([item]) => { item.maxFires = 0; },
    ([item]) => { item.firedCount = 5; },
    ([item]) => { item.inFlight = "unknown"; },
    ([item]) => { item.deviceId = 42; },
    ([item]) => { item.nextAt = null; },
    rows => rows.push({ ...rows[0], id: "sch_abcdefff" }),
    rows => rows.push({ ...rows[0], creationKey: "test-two" }),
    rows => rows.push({ state: "armed" }),
  ]) {
    const raw = JSON.parse(original);
    mutate(raw.entries);
    const broken = JSON.stringify(raw);
    fs.writeFileSync(file, broken);
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.primeAll();
    const engine = new ScheduleEngine({ store, now: w.now });
    engine.bindHost(w.engine.host);
    engine.tick(job.nextAt);
    assert.equal(store.unavailable(ACCT), true);
    assert.equal(store.armedCount(ACCT), 0);
    assert.equal(engine.create(ACCT, { kind: "once", at: T0 + 1000, text: "new", segment: "steer", roomId: "d" }).code, "server_error");
    assert.equal(fs.readFileSync(file, "utf8"), broken);
    fs.writeFileSync(file, original);
    engine.tick();
    assert.equal(store.unavailable(ACCT), false);
    assert.equal(store.get(ACCT, job.id).maxFires, 5);
  }
  assert.equal(w.deliveries.length, 0);
});

test("schedule input rejects timestamps outside the JavaScript calendar", () => {
  const fields = { roomId: "valid", text: "sample", segment: "steer" };
  for (const timing of [
    { kind: "once", at: T0 + 1000, expireAt: 1e80 },
    { kind: "once", at: 1e60, expireAt: 1e90 },
    { kind: "every", intervalMs: 1e70, expireAt: 1e80 },
  ]) assert.equal(validateScheduleInput({ ...fields, ...timing }, T0).code, "bad_args");
});

for (const operation of ["close", "expire", "missed", "reconnect", "timeout", "changed device"]) {
  test("simultaneous timer maintenance saves each affected account once: " + operation, t => {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    const room = w.addRoom("r1", operation !== "reconnect");
    const tasks = Array.from({ length: 6 }, () => operation === "reconnect"
      ? createEvery(w, room.id, 60000)
      : createOnce(w, room.id, T0 + 1000, operation === "expire" ? { expireAt: T0 + 1500 } : {}));
    if (operation === "reconnect") {
      w.advance(65000);
      w.engine.tick();
      room.online = true;
    } else if (operation === "timeout") {
      w.advance(1000);
      w.engine.tick();
      for (const delivery of w.deliveries) delivery.done({ ok: true, pending: true });
      w.advance(600000);
    } else {
      if (operation === "changed device") room.deviceId = "other";
      w.advance(operation === "missed" ? 1000000 : 2000);
    }
    const persist = t.mock.method(w.store, "_persist");
    const alerts = t.mock.method(w.inbox, "_persist");
    if (operation === "close") assert.equal(w.engine.retireRoom(room.id), tasks.length);
    else w.engine.tick();
    assert.equal(persist.mock.callCount(), 1);
    assert.equal(w.deliveries.length, operation === "timeout" ? tasks.length : 0);
    assert.equal(w.inboxEntries().length, ["expire", "reconnect"].includes(operation) ? 0 : tasks.length);
    assert.equal(alerts.mock.callCount(), w.inboxEntries().length ? 1 : 0);
    const restored = new ScheduleStore(w.accountsDir, { now: w.now });
    restored.primeAll();
    assert.equal(restored.readPending, false);
    for (const task of tasks) {
      const saved = restored.get(ACCT, task.id);
      assert.equal(saved.state, task.state);
      assert.equal(saved.retireReason, task.retireReason);
      assert.equal(saved.nextAt, task.nextAt);
      if (operation === "reconnect") assert.equal(saved.nextAt, w.now() + 60000);
      if (operation === "timeout") assert.equal(saved._unconfirmedFire, 1);
    }
  });
}

test("a failed grouped timer save remains pending through retry and never sends an expired job", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const room = w.addRoom("r1");
  const tasks = Array.from({ length: 4 }, () => createOnce(w, room.id, T0 + 1000, { expireAt: T0 + 1500 }));
  const blocked = t.mock.method(w.store, "_persist", () => false);
  w.advance(2000);
  w.engine.tick();
  assert.equal(blocked.mock.callCount(), 1);
  assert.equal(w.store.writePending, true);
  blocked.mock.restore();
  w.engine.tick();
  assert.equal(w.store.saved(ACCT), true);
  const restored = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.ok(tasks.every(task => restored.get(ACCT, task.id).retireReason === "expired"));
  assert.equal(w.deliveries.length, 0);
});

test("a later room lookup error still commits the processed timers in each account", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("first");
  w.addRoom("other", true, "second-account");
  w.addRoom("unavailable", true, "second-account");
  const expired = createOnce(w, "first", T0 + 1000, { expireAt: T0 + 1500 });
  const second = w.engine.create("second-account", { ...expired, roomId: "other" }).entry;
  const unresolved = w.engine.create("second-account", {
    ...expired, roomId: "unavailable", expireAt: T0 + 60000,
  }).entry;
  w.engine.host.peekRoom = () => { throw new Error("lookup interrupted"); };
  w.advance(2000);
  const persist = t.mock.method(w.store, "_persist");
  assert.throws(() => w.engine.tick(), /lookup interrupted/);
  assert.deepEqual(persist.mock.calls.map(call => call.arguments[0]), [ACCT, "second-account"]);
  const restored = new ScheduleStore(w.accountsDir, { now: w.now });
  for (const item of [expired, second]) assert.equal(restored.get(item.accountId, item.id).retireReason, "expired");
  assert.equal(restored.get(unresolved.accountId, unresolved.id).state, "armed");
  assert.equal(w.deliveries.length, 0);
});

test("a failed handoff barrier leaves only the sent prefix uncertain, and the untouched suffix retries once", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("d");
  const jobs = Array.from({ length: 8 }, (_, i) => createOnce(w, "d", T0 + 100, { text: "Memo " + i }));
  const write = fs.writeSync;
  let calls = 0;
  const blocked = t.mock.method(fs, "writeSync", function(fd, data, start, length, position) {
    if (Buffer.isBuffer(data) && data.length === 32 && length === 32 && Number.isInteger(position)) {
      if (++calls === 4) throw Object.assign(new Error("disk pressure"), { code: "ENOSPC" });
    }
    return write.apply(this, arguments);
  });
  w.advance(101);
  w.engine.tick();
  blocked.mock.restore();
  assert.equal(calls, 4);
  assert.deepEqual(w.deliveries.map(run => run.entry.id), jobs.slice(0, 3).map(job => job.id));
  const next = new ScheduleStore(w.accountsDir, { now: w.now });
  next.primeAll();
  const engine = new ScheduleEngine({ store: next, now: w.now, inbox: w.inbox });
  engine.bindHost(w.engine.host);
  engine.tick();
  assert.deepEqual(w.deliveries.map(run => run.entry.id), jobs.map(job => job.id));
  assert.equal(w.inboxEntries().length, 3);
  for (const run of w.deliveries.slice(3)) run.done({ ok: true, confirmed: true });
  for (const job of jobs.slice(0, 3)) engine.noteRemoteDelivered(scheduleCid(job, 1));
  engine.tick();
  assert.equal(w.deliveries.length, 8);
  assert.equal(w.inboxEntries().length, 0);
  assert.ok(jobs.every(job => next.get(ACCT, job.id)._confirmedFire === 1));
});

for (const [mode, count, blocked] of [
  ["one timer", 1, false],
  ["several timers", 3, false],
  ["blocked group rollback", 3, true],
  ["clean shutdown after blocked rollback", 1, true],
]) {
  test("a failed dispatch marker directory sync does not strand known unsent work: " + mode, t => {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    w.addRoom("room");
    const jobs = Array.from({ length: count }, () => createOnce(w, "room", T0 + 1000));
    const table = w.store._file(ACCT);
    const open = fs.openSync, rename = fs.renameSync;
    let installed = false, failed = false;
    const directory = t.mock.method(fs, "openSync", (target, flags, ...args) => {
      if (installed && !failed && target === path.dirname(table) && flags === "r") {
        failed = true;
        throw Object.assign(Error("unable to sync directory"), { code: "EIO" });
      }
      return open(target, flags, ...args);
    });
    const restore = t.mock.method(fs, "renameSync", (from, to) => {
      if (installed && to === table && blocked) throw Object.assign(Error("temporarily read-only"), { code: "EROFS" });
      rename(from, to);
      if (to === table) installed = true;
    });
    w.advance(1000);
    w.engine.tick();
    directory.mock.restore();
    restore.mock.restore();
    assert.equal(failed, true);
    assert.equal(w.deliveries.length, 0);
    assert.equal(w.store.writePending, blocked);
    if (blocked && count === 1) w.engine.stop();
    // For a group, simulate an abrupt exit before the failed rollback
    // could retry. Only exact, unspent tickets can authorize those runs.
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.primeAll();
    assert.equal(store.armedCount(ACCT), count);
    const engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now });
    engine.bindHost(w.engine.host);
    engine.tick();
    engine.tick();
    assert.deepEqual(w.deliveries.map(delivery => delivery.entry.id), jobs.map(job => job.id));
    assert.equal(w.inboxEntries().length, 0);
  });
}

test("a torn, missing or stale handoff record never authorizes another send", t => {
  const { prepareHandoff } = require("../relay/scheduleHandoff");
  for (const mode of ["short", "missing", "stale"]) {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    w.addRoom("d");
    const jobs = ["one", "two"].map(text => createOnce(w, "d", T0 + 100, { text }));
    const table = w.store._file(ACCT);
    const marker = prepareHandoff(table, jobs.length);
    assert.ok(w.store.beginFires(jobs.map(entry => ({ entry, fireNo: 1 })), T0 + 100, marker));
    marker.spend(0);
    marker.close(mode !== "missing");
    if (mode === "short") fs.truncateSync(path.join(path.dirname(table), "schedules.handoff"), 31);
    if (mode === "stale") prepareHandoff(table, jobs.length).close(true);
    w.advance(110);
    const restored = new ScheduleStore(w.accountsDir, { now: w.now });
    restored.primeAll();
    const engine = new ScheduleEngine({ store: restored, now: w.now, inbox: w.inbox });
    engine.bindHost(w.engine.host);
    engine.tick();
    assert.equal(w.deliveries.length, 0);
    assert.equal(w.inboxEntries().length, 2);
    assert.ok(jobs.every(job => restored.get(ACCT, job.id)._unconfirmedFire === 1));
  }
});

test("grouped acknowledgements survive immediate shutdown and a queued ack cannot undo a stronger receipt", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const target = w.addRoom("d");
  const jobs = ["one", "two", "three"].map(text => createOnce(w, "d", T0 + 100, { text }));
  w.engine.start();
  t.after(() => w.engine.stop());
  w.advance(110);
  w.engine.tick();
  assert.equal(w.deliveries.length, 3);
  w.deliveries[0].done({ ok: true, pending: true });
  w.engine.noteRemoteDelivered(scheduleCid(jobs[0], 1), w.now(), target);
  w.deliveries[1].done({ ok: true, pending: true });
  w.engine.noteRemoteCanceled(scheduleCid(jobs[1], 1), w.now(), target);
  w.deliveries[2].done({ ok: true, confirmed: true });
  w.engine.stop();
  const stored = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.deepEqual(stored.listRoom(ACCT, "d").map(row => row.lastDelivery), ["delivered", "canceled", "delivered"]);
  assert.equal(w.engine._flushHandle, null);
});

test("a partial file cannot replace a schedule, late directory errors roll back or preserve the creation key", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("r");
  const request = { roomId: "r", kind: "once", at: T0 + 60000, text: "assignment", segment: "steer", creationKey: "new" };
  assert(w.engine.create(ACCT, { ...request, creationKey: "earlier" }).entry);
  const file = w.store._file(ACCT);
  const before = fs.readFileSync(file);
  const write = fs.writeFileSync;
  const short = t.mock.method(fs, "writeFileSync", (f, data, ...args) =>
    write(f, f.startsWith(file + ".") ? data.slice(0, 12) : data, ...args));
  assert.equal(w.engine.create(ACCT, request).code, "server_error");
  short.mock.restore();
  assert.deepEqual(fs.readFileSync(file), before);
  if (process.platform === "win32") return;
  const sync = fs.fsyncSync, rename = fs.renameSync;
  for (const blocked of [false, true]) {
    let installed = false;
    const late = t.mock.method(fs, "fsyncSync", fd => {
      if (installed && fs.fstatSync(fd).isDirectory()) throw Object.assign(Error("temporary"), { code: "EIO" });
      return sync(fd);
    });
    const rollback = t.mock.method(fs, "renameSync", (from, to) => {
      if (to === file && installed && blocked) throw Object.assign(Error("temporary"), { code: "EROFS" });
      rename(from, to);
      if (to === file) installed = true;
    });
    const result = w.engine.create(ACCT, request);
    assert.equal(result.code, blocked ? "result_unknown" : "server_error");
    if (!blocked) assert.deepEqual(fs.readFileSync(file), before);
    else assert.equal(w.engine.create(ACCT, request).code, "result_unknown");
    late.mock.restore();
    rollback.mock.restore();
  }
  const acknowledged = w.engine.create(ACCT, request).entry;
  assert(acknowledged);
  const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.equal(reopened.findCreation(ACCT, "new", T0).id, acknowledged.id);
  assert.equal(reopened.listRoom(ACCT, "r").length, 2);
});

for (const stage of ["dispatch", "queued", "restart"]) {
  test("an uncertain " + stage + " receipt stops repeats, allows late correction and never reschedules", t => {
    const w = makeWorld();
    t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
    const room = w.addRoom("r1");
    let task = createEvery(w, "r1", 60000);
    const cid = scheduleCid(task, 1);
    let { engine, store } = w;
    w.advance(60000);
    engine.tick();
    assert.equal(w.deliveries.length, 1);
    assert.equal(engine.noteRemoteUnknown(cid, w.now(), { ...room, deviceId: "other" }), false);
    assert.equal(engine.noteRemoteUnknown(scheduleCid(task, 2), w.now(), room), false);
    if (stage === "queued") w.deliveries[0].done({ ok: true, pending: true });
    if (stage === "restart") {
      store = new ScheduleStore(w.accountsDir, { now: w.now });
      engine = new ScheduleEngine({ store, inbox: w.inbox, now: w.now, startGraceMs: 0 });
      engine.bindHost({
        peekRoom: () => room,
        deliver() { assert.fail("a recovered uncertain run was sent again"); },
        lookupReceipt: () => ({ disposition: "unknown", at: w.now() }),
      });
      task = store.get(ACCT, task.id);
      engine.tick();
    } else {
      assert.equal(engine.noteRemoteUnknown(cid, w.now(), room), true);
    }
    assert.equal(engine.noteRemoteUnknown(cid, w.now(), room), false);
    if (stage === "dispatch") w.deliveries[0].done({ ok: true, pending: true });
    assert.equal(task.state, "failed");
    assert.equal(store.listRoom(ACCT, "r1")[0].deliveryUnknown, true);
    assert.equal(task.deliveryPending, undefined);
    assert.equal(w.inboxEntries().length, 1);
    w.advance(60000);
    engine.tick();
    engine.noteRemoteDelivered(cid, w.now(), room);
    assert.equal(task.retireReason, "confirmed_late");
    assert.equal(task.firedCount, 1);
    assert.equal(w.inboxEntries().length, 0);
    assert.equal(engine.noteRemoteUnknown(cid, w.now(), room), false);
    w.advance(120000);
    engine.tick();
    assert.equal(w.deliveries.length, 1);
  });
}

test("a recovered timer holds its slot and its body until a reviewed replacement commits", t => {
  const { holdAfterRestore, inspectSchedules } = require("../relay/scheduleRecovery");
  const { safeKey } = require("../relay/index");
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  w.addRoom("selected");
  const saved = [];
  for (let i = 0; i < 10; i++) {
    saved.push(createOnce(w, "selected", T0 + 150000, { creationKey: "key-number-" + i }));
  }
  const file = path.join(w.accountsDir, safeKey(ACCT), "schedules.json");
  const original = JSON.parse(fs.readFileSync(file, "utf8"));
  original.entries[0].inFlight = true;
  original.entries[0].handoff = "a".repeat(32);
  fs.writeFileSync(file, JSON.stringify(original));
  assert.equal(holdAfterRestore(w.accountsDir), 10);
  assert.equal(holdAfterRestore(w.accountsDir), 0);
  assert.deepEqual(inspectSchedules(file), { armed: 0, held: 10 });
  const held = fs.readFileSync(file, "utf8");
  assert.doesNotMatch(held, /handoff|inFlight/);
  let now = Date.now() + 7 * 86400000;
  const store = new ScheduleStore(w.accountsDir, { now: () => now });
  const engine = new ScheduleEngine({ store, now: () => now });
  const room = w.rooms.get("selected");
  engine.bindHost({ peekRoom: id => w.rooms.get(id), deliver: () => assert.fail("a held message was sent") });
  store.primeAll();
  engine.tick();
  assert.equal(store.listRoom(ACCT, room.id).length, 10, "a normal expiration sweep cannot silently clear a held copy");
  const create = { kind: "once", roomId: room.id, at: now + 120000, segment: "steer", text: "Review it" };
  assert.equal(engine.create(ACCT, create).code, "queue_locked");
  const request = { ...create, creationKey: "reviewed-creation", replaces: saved[0].id };
  assert.equal(engine.create(ACCT, { ...request, creationKey: undefined }).code, "bad_args");
  w.addRoom("unrelated");
  assert.equal(engine.create(ACCT, { ...request, roomId: "unrelated" }).code, "not_found");
  const realDevice = room.deviceId;
  room.deviceId = "desk-new";
  assert.equal(engine.create(ACCT, request).code, "not_found");
  room.deviceId = realDevice;

  const rename = fs.renameSync;
  const fault = t.mock.method(fs, "renameSync", (src, target) => {
    if (target === file) throw Object.assign(new Error("simulated full disk"), { code: "ENOSPC" });
    return rename(src, target);
  });
  try { assert.equal(engine.create(ACCT, request).code, "server_error"); }
  finally { fault.mock.restore(); }
  assert.equal(store.get(ACCT, saved[0].id).state, "held");
  assert.equal(fs.readFileSync(file, "utf8"), held, "a failed review keeps every recovered body");
  const replacement = engine.create(ACCT, request).entry;
  assert.ok(replacement && replacement.id !== saved[0].id);
  assert.equal(store.armedCount(ACCT), 1);
  assert.deepEqual(inspectSchedules(file), { armed: 1, held: 9 });
  const again = new ScheduleStore(w.accountsDir, { now: () => now });
  const next = new ScheduleEngine({ store: again, now: () => now });
  next.bindHost({ peekRoom: id => w.rooms.get(id) });
  assert.equal(next.create(ACCT, request).entry.id, replacement.id);
  assert.equal(next.create(ACCT, { ...request, replaces: saved[1].id }).code, "bad_args");
  assert.equal(next.create(ACCT, { ...request, creationKey: "different-operation" }).code, "not_found");
  assert.equal(again.listRoom(ACCT, room.id).length, 10);
  assert.equal(again.listRoom(ACCT, room.id).some(item => item.id === saved[0].id), false);
  assert.equal(next.cancel(ACCT, saved[1].id).state, "retired");
  assert.equal(next.create(ACCT, create).entry.state, "armed");
  now += 1000;
  assert.deepEqual(inspectSchedules(file), { armed: 2, held: 8 });
});

test("a withdrawn intent stays reserved through a new grant and cannot make the table unreadable", t => {
  const root = tmpDir();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let visible = true;
  let revision = "a".repeat(32);
  const scope = { access: () => ({ shared: visible, revision, fenced: true }), now: () => T0 };
  const open = () => {
    const store = new ScheduleStore(root, scope);
    const engine = new ScheduleEngine({ store, now: scope.now });
    engine.bindHost({ peekRoom: id => ({ id, deviceId: "pc", accountId: ACCT }) });
    store.prime(ACCT);
    return { engine, store };
  };
  const { engine, store } = open();
  const input = { roomId: "s1", text: "prior draft", segment: "steer", kind: "once",
    at: T0 + 60000, creationKey: "previous-intent-01" };
  const first = engine.create(ACCT, input);
  assert.ok(first.entry);
  visible = false;
  store.restrict(ACCT, "pc");
  assert.equal(engine.textOf(ACCT, first.entry.id), null);
  visible = true;
  revision = "b".repeat(32);
  store.restrict(ACCT, "pc");
  const duplicate = engine.create(ACCT, input);
  const changed = engine.create(ACCT, { ...input, text: "second copy" });
  assert.equal(engine.priorCreation(ACCT, input).code, "session_switched");
  assert.deepEqual(store.findCreation(ACCT, input.creationKey, T0), { withdrawn: true });
  const fresh = engine.create(ACCT, { ...input, creationKey: "next-creation-0001" });
  assert.ok(fresh.entry);
  const restarted = open();
  assert.equal(restarted.store.unavailable(ACCT), false, "a retry must never persist duplicate creation keys");
  assert.equal(duplicate.code, "session_switched");
  assert.equal(changed.code, "session_switched");
  assert.equal(restarted.engine.create(ACCT, input).code, "session_switched");
  assert.deepEqual(restarted.store.listRoom(ACCT, input.roomId).map(row => row.id), [fresh.entry.id]);
  assert.equal(restarted.engine.textOf(ACCT, first.entry.id), null);
});

test("indexed room projections follow moves, rollbacks, live receipts and purge without retaining stale previews", t => {
  const w = makeWorld();
  t.after(() => fs.rmSync(path.dirname(w.accountsDir), { recursive: true, force: true }));
  const room = w.addRoom("first");
  w.addRoom("second");
  const affected = createEvery(w, "first", 60000, { creationKey: "intent-a" });
  const survivor = createEvery(w, "second", 60000, { creationKey: "intent-b" });
  const rows = (id = "first") => w.store.listRoom(ACCT, id, w.now(), "dev-1");
  const intent = key => w.store.findCreation(ACCT, key, w.now());
  assert.deepEqual(rows().map(r => r.id), [affected.id]);
  assert.equal(intent("intent-a"), affected);
  assert.equal(w.store.keepsRoom(room), true);
  const persist = t.mock.method(w.store, "_persist", () => false);
  assert.equal(w.engine.create(ACCT, { ...affected, roomId: "second", creationKey: "refused" }).code, "server_error");
  persist.mock.restore();
  assert.equal(intent("refused"), null);
  assert.deepEqual(rows("second").map(r => r.id), [survivor.id]);
  assert.equal(w.engine.cancel(ACCT, affected.id), affected);
  assert.equal(rows()[0].retireReason, "canceled");
  assert.equal(w.store.keepsRoom(room), false);
  const active = createEvery(w, "first", 60000, { creationKey: "intent-c" });
  assert.deepEqual(w.store.armedOfRoom("first"), [active]);
  assert.equal(w.store.armedCount(ACCT, "first"), 1);
  assert.equal(w.store.purgeSessions(ACCT, item => item.roomId === "first"), 2);
  assert.deepEqual(rows(), []);
  assert.equal(intent("intent-c"), null);
  assert.equal(intent("intent-a"), null);
  assert.equal(intent("intent-b"), survivor);
  assert.equal(w.store.keepsRoom(room), false);
  assert.deepEqual(w.store.armedOfRoom("first"), []);
  const replacement = createEvery(w, "first", 60000, { creationKey: "intent-a" });
  assert.equal(intent("intent-a"), replacement);
  assert.deepEqual(rows().map(r => r.id), [replacement.id]);
});
