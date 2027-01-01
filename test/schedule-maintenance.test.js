"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ACCT, T0, makeWorld } = require("./helpers/schedule");
const { InboxStore, INBOX_PENDING_MAX } = require("../relay/inbox");
const { ScheduleStore, ScheduleEngine, scheduleCid } = require("../relay/schedule");
const { Rooms } = require("../relay/rooms");
const { DeliveryReceipts, FINAL_FRAMES_TTL_MS } = require("../relay/receipts");

function writeHistory(w, accountId, count, reason = "missed") {
  const file = w.store._file(accountId);
  const entries = Array.from({ length: count }, (_, i) => ({
    id: "sch_" + i.toString(16).padStart(16, "0"),
    accountId, roomId: accountId + "-" + i, deviceId: "computer", text: "message-" + i,
    segment: "steer", kind: "once", at: T0 - count, nextAt: T0 - count, firedCount: 0,
    expireAt: T0 + 1000, state: "retired", retireReason: reason, createdAt: T0 - count - 1, stateAt: T0 - count + i,
  }));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, accountId, entries }));
  return entries;
}

function pendingBatch(w, accountId, count) {
  const file = w.store._file(accountId);
  const entries = Array.from({ length: count }, (_, i) => ({
    id: "sch_" + i.toString(16).padStart(16, "0"), accountId, roomId: accountId + "-r" + Math.floor(i / 10),
    deviceId: "dev-1", text: "task " + i, segment: "steer", kind: "every", intervalMs: 60_000,
    nextAt: T0 + 60_000, firedCount: 1, lastFiredAt: T0, deliveryPending: true,
    createdAt: T0 - 60_000, stateAt: T0, state: "armed", expireAt: T0 + 3_600_000,
  }));
  for (const row of entries) w.addRoom(row.roomId, true, accountId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ v: 1, accountId, entries }));
  return entries;
}

test("a restart reads each unchanged receipt file once without sharing outcomes across accounts", t => {
  const w = makeWorld();
  const tasks = [...pendingBatch(w, ACCT, 30), ...pendingBatch(w, "second", 5)];
  w.advance(650_000);
  const createReceipts = () => new DeliveryReceipts(w.accountsDir, { now: w.now, deferSweep: true });
  const writer = createReceipts();
  for (const room of w.rooms.values()) {
    writer.attach(room);
    for (const entry of tasks.filter(row => row.roomId === room.id)) {
      const disposition = entry.accountId === ACCT ? "delivered" : "canceled";
      room.finalFrames.set(scheduleCid(entry, 1), { disposition, at: T0 + 599_999 });
    }
    writer.save(room);
  }
  assert.equal(writer.pending.size, 0);
  const rooms = new Rooms({});
  rooms.receipts = createReceipts();
  const reads = t.mock.method(rooms.receipts, "_restore");
  w.store.primeAll();
  const host = w.engine.host;
  rooms.bindSchedule(w.engine);
  w.engine.bindHost({ ...host, lookupReceipt: w.engine.host.lookupReceipt });
  w.engine.tick();
  for (const task of tasks) {
    const entry = w.store.get(task.accountId, task.id);
    assert.equal(entry.state, "armed");
    assert.equal(entry.nextAt, w.now() + 60_000);
    assert.equal(task.accountId === ACCT ? entry._confirmedFire : entry._canceledFire, 1);
  }
  assert.equal(w.deliveries.length, 0);
  assert.equal(reads.mock.callCount(), 4);
});

test("receipt batches retry unreadable files and observe replacement, deletion and expiry", t => {
  const w = makeWorld();
  let removed = false;
  const reader = new DeliveryReceipts(w.accountsDir, { now: w.now, deferSweep: true, isDeleted: () => removed });
  const reads = t.mock.method(reader, "_restore");
  const target = { accountId: ACCT, deviceId: "computer", roomId: "room" };
  const file = reader._file(ACCT, target.deviceId, target.roomId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const replace = disposition => {
    fs.writeFileSync(file + ".new", JSON.stringify({ v: 1, entries: [{ cid: "first", disposition, at: T0 }] }));
    fs.renameSync(file + ".new", file);
  };
  const batch = new Map();
  const lookup = () => reader.lookup(target, "first", batch);
  fs.writeFileSync(file, "{");
  assert.equal(lookup(), undefined);
  replace("unknown");
  assert.equal(lookup().disposition, "unknown");
  assert.equal(reader.lookup(target, "second", batch), null);
  assert.equal(reads.mock.callCount(), 2);
  replace("delivered");
  assert.equal(lookup().disposition, "delivered");
  removed = true;
  assert.equal(lookup(), null);
  removed = false;
  assert.equal(reader.lookup({ ...target, deviceId: "elsewhere" }, "first", batch), null);
  assert.equal(lookup().disposition, "delivered");
  w.advance(FINAL_FRAMES_TTL_MS);
  assert.equal(lookup(), null);
  fs.unlinkSync(file);
  assert.equal(lookup(), null);
  assert.equal(reads.mock.callCount(), 5);
});

test("one recovery pass commits mixed receipt outcomes once per account before publishing alerts", t => {
  const w = makeWorld();
  const tasks = [...pendingBatch(w, ACCT, 30), ...pendingBatch(w, "second", 5)];
  w.advance(650_000);
  w.store.primeAll();
  const verdicts = ["delivered", "canceled", "failed", "unknown", "late"];
  const expected = task => verdicts[parseInt(task.id.slice(4), 16) % verdicts.length];
  w.engine.host.lookupReceipt = (entry, cid) => {
    assert.equal(cid, entry.id + "_1");
    const verdict = expected(entry);
    return verdict === "late" ? { disposition: "delivered", at: T0 + 600_001 }
      : { disposition: verdict, at: T0 + 599_999 };
  };
  const saves = t.mock.method(w.store, "_persist");
  const alerts = t.mock.method(w.inbox, "_persist");
  const dirty = t.mock.method(w.engine.host, "onDirty");
  const observed = [];
  w.inbox.onTransition(change => {
    const disk = JSON.parse(fs.readFileSync(w.store._file(change.entry.accountId), "utf8"));
    observed.push(disk.entries.every(row => !row.deliveryPending));
  });
  w.engine.tick();
  assert.equal(w.deliveries.length, 0);
  assert.deepEqual(saves.mock.calls.map(call => call.arguments[0]).sort(), [ACCT, "second"]);
  assert.deepEqual(alerts.mock.calls.map(call => call.arguments[0]).sort(), [ACCT, "second"]);
  assert.equal(dirty.mock.callCount(), 1);
  assert.equal(observed.length, 14);
  assert.ok(observed.every(Boolean));
  const fresh = new ScheduleStore(w.accountsDir, { now: w.now });
  fresh.primeAll();
  for (const task of tasks) {
    const entry = fresh.get(task.accountId, task.id);
    const verdict = expected(task);
    assert.equal(entry.firedCount, 1);
    assert.ok(!entry.deliveryPending);
    if (verdict === "delivered" || verdict === "canceled") {
      assert.equal(entry.state, "armed");
      assert.equal(entry.nextAt, w.now() + 60_000);
      assert.equal(verdict === "delivered" ? entry._confirmedFire : entry._canceledFire, 1);
    } else if (verdict === "late") assert.equal(entry.retireReason, "confirmed_late");
    else {
      assert.equal(entry.state, "failed");
      assert.equal(entry._unconfirmedFire, verdict === "unknown" ? 1 : undefined);
    }
  }
  w.engine.tick();
  assert.equal(saves.mock.callCount(), 2);
  assert.equal(alerts.mock.callCount(), 2);
});

test("recovery retries an unavailable receipt separately and a failed table write cannot repeat a run", t => {
  const w = makeWorld();
  const [delayed, first] = pendingBatch(w, ACCT, 2);
  const [other] = pendingBatch(w, "second", 1);
  w.advance(650_000);
  w.store.primeAll();
  let available = false;
  const lookup = t.mock.method(w.engine.host, "peekRoom");
  w.engine.host.lookupReceipt = entry => {
    if (!available && entry.accountId === ACCT && entry.id === delayed.id) throw new Error("transient receipt error");
    return { disposition: "delivered", at: T0 + 599_999 };
  };
  const persist = w.store._persist.bind(w.store);
  const blocked = t.mock.method(w.store, "_persist", id => id === ACCT ? false : persist(id));
  assert.doesNotThrow(() => w.engine.tick());
  assert.equal(w.store.get(ACCT, delayed.id).deliveryPending, true);
  assert.equal(w.store.get(ACCT, first.id)._confirmedFire, 1);
  assert.equal(w.store.saved(ACCT), false);
  assert.equal(new ScheduleStore(w.accountsDir, { now: w.now }).get("second", other.id)._confirmedFire, 1);
  assert.ok(lookup.mock.callCount() > 0);
  available = true;
  w.advance(1_000);
  w.engine.tick();
  assert.equal(w.store.get(ACCT, delayed.id)._confirmedFire, 1);
  assert.equal(w.inboxEntries().length, 0);
  assert.equal(w.deliveries.length, 0);
  blocked.mock.restore();
  w.engine.tick();
  assert.ok(w.store.saved(ACCT));
  const fresh = new ScheduleStore(w.accountsDir, { now: w.now });
  assert.equal(fresh.get(ACCT, delayed.id)._confirmedFire, 1);
  w.advance(59_000);
  w.engine.tick();
  assert.deepEqual(w.deliveries.map(item => [item.entry.accountId, item.fireNo]).sort(), [[ACCT, 2], ["second", 2]]);
  w.advance(1_000);
  w.engine.tick();
  assert.equal(w.deliveries.length, 3);
  assert.ok(w.deliveries.every(item => item.fireNo === 2));
});

test("recovered failure notices wait for their account's schedule save and publish once after retry", t => {
  const w = makeWorld();
  pendingBatch(w, ACCT, 2);
  pendingBatch(w, "second", 2);
  w.store.primeAll();
  w.engine.host.lookupReceipt = () => ({ disposition: "failed", at: T0 });
  const persist = w.store._persist.bind(w.store);
  const blocked = t.mock.method(w.store, "_persist", id => id === ACCT ? false : persist(id));
  const notified = [];
  w.inbox.onTransition(change => notified.push(change.entry.accountId));
  w.engine.tick();
  w.engine.tick();
  assert.deepEqual(notified, ["second", "second"]);
  assert.equal(w.store.saved(ACCT), false);
  blocked.mock.restore();
  w.engine.tick();
  w.engine.tick();
  assert.deepEqual(notified, ["second", "second", ACCT, ACCT]);
  assert.equal(w.deliveries.length, 0);
  assert.equal(w.store.armedEntries(true, true).length, 0);
});

test("startup commits only surviving schedule alerts once per account and restores just those rooms", t => {
  const w = makeWorld();
  const history = writeHistory(w, ACCT, INBOX_PENDING_MAX + 30);
  const second = writeHistory(w, "other", 5);
  const dismissed = history.at(-1);
  w.inbox.remove(ACCT, "sched:" + dismissed.id, "dismissed", T0);
  w.store.primeAll();
  const persist = t.mock.method(w.inbox, "_persist");
  const published = [];
  w.inbox.onTransition(change => published.push([change.type, change.entry.roomId]));
  const restored = [];
  w.engine.host.restoreRoom = entry => restored.push(entry.roomId);
  const flush = t.mock.method(w.engine.host, "flushInbox");
  w.engine.tick();
  const expected = [...history.slice(-INBOX_PENDING_MAX - 1, -1), ...second].map(e => e.roomId).sort();
  assert.deepEqual(persist.mock.calls.map(call => call.arguments[0]).sort(), [ACCT, "other"].sort());
  assert.deepEqual(restored.sort(), expected);
  assert.deepEqual(published.sort(), expected.map(id => ["created", id]));
  assert.equal(flush.mock.callCount(), 1);
  assert.deepEqual(w.inbox.snapshot().map(e => e.roomId).sort(), expected);
  w.engine.tick();
  assert.equal(persist.mock.callCount(), 2);
  // Reopen from disk. Eviction and explicit dismissal must remain final.
  const inbox = new InboxStore(w.accountsDir, { now: w.now });
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  const repeat = new ScheduleEngine({ store, inbox, now: w.now });
  const repersist = t.mock.method(inbox, "_persist");
  store.primeAll();
  repeat.bindHost(w.engine.host);
  repeat.tick();
  const byRoom = (a, b) => a.roomId.localeCompare(b.roomId);
  assert.deepEqual(inbox.snapshot().sort(byRoom), w.inbox.snapshot().sort(byRoom));
  assert.equal(repersist.mock.callCount(), 0);
});

test("an unreadable inbox defers only its own alerts and a retry honors already dismissed rows", t => {
  const w = makeWorld();
  const rows = writeHistory(w, ACCT, 8);
  writeHistory(w, "other", 3);
  const file = w.inbox._file(ACCT);
  const disk = new InboxStore(w.accountsDir, { now: w.now });
  disk.remove(ACCT, "sched:" + rows[0].id, "dismissed", T0);
  const saved = fs.readFileSync(file);
  fs.writeFileSync(file, "{");
  w.store.primeAll();
  const persist = t.mock.method(w.inbox, "_persist");
  w.engine.tick();
  assert.equal(w.store.armedEntries(true, true).length, 8);
  assert.equal(w.inbox.snapshot().length, 3);
  assert.deepEqual(persist.mock.calls.map(call => call.arguments[0]), ["other"]);
  fs.writeFileSync(file, saved);
  w.inbox.retryWrites();
  w.engine.tick();
  assert.deepEqual(persist.mock.calls.map(call => call.arguments[0]), ["other", ACCT]);
  assert.equal(w.inbox.snapshot().length, 10);
  assert.equal(w.store.armedEntries(true, true).length, 0);
  assert.equal(w.inbox.hasScheduleAlert(ACCT, rows[0].roomId), false);
});

test("a restart with canceled timers and no alerts does not rebuild the inbox or restore rooms", t => {
  const w = makeWorld();
  writeHistory(w, ACCT, 1200, "canceled");
  w.store.primeAll();
  const persist = t.mock.method(w.inbox, "_persist");
  const flush = t.mock.method(w.engine.host, "flushInbox");
  const restored = [];
  w.engine.host.restoreRoom = entry => restored.push(entry.roomId);
  w.engine.tick();
  assert.equal(w.store.armedEntries(true, true).length, 0);
  assert.equal(flush.mock.callCount(), 0);
  assert.equal(persist.mock.callCount(), 0);
  assert.deepEqual(restored, []);
});

test("recovery publishes a resolved alert and a newer replacement without reviving a dismissed row", t => {
  const w = makeWorld();
  const rows = writeHistory(w, ACCT, 4);
  const alerts = rows.map(row => ({
    key: "sched:" + row.id, title: "Old", accountId: ACCT,
    roomId: row.roomId, deviceId: row.deviceId, at: row.stateAt,
  }));
  for (const item of alerts) w.inbox.upsertScheduleError(item);
  const prior = w.inbox.snapshot();
  w.inbox.drainChanges();
  w.store.primeAll();
  w.store.get(ACCT, rows[0].id).retireReason = "canceled";
  const events = [];
  const persist = t.mock.method(w.inbox, "_persist");
  w.inbox.onTransition(change => {
    events.push([change.type, change.entry.key]);
    if (change.entry.key === alerts[0].key) {
      w.inbox.remove(ACCT, alerts[1].key, "dismissed", T0);
      w.inbox.upsertScheduleError({ ...alerts[2], title: "Updated elsewhere" }, T0);
    }
  });
  w.engine.tick();
  assert.equal(persist.mock.callCount(), 3);
  assert.deepEqual(events, [
    ["removed", alerts[0].key], ["removed", alerts[1].key],
    ["updated", alerts[2].key], ["updated", alerts[3].key],
  ]);
  const [other, last] = w.inbox.snapshot();
  assert.equal(other.title, "Updated elsewhere");
  assert.equal(last.key, alerts[3].key);
  assert.notEqual(last.receiptId, prior[3].receiptId);
  const changes = w.inbox.drainChanges();
  assert.deepEqual(changes.removed, alerts.slice(0, 2).map(row => row.key));
  assert.deepEqual(changes.upserts, [other, last]);
  const fresh = new InboxStore(w.accountsDir, { now: w.now });
  fresh.primeAll();
  assert.deepEqual(fresh.snapshot(), w.inbox.snapshot());
});

test("idle ticks and counts skip retained history right up to its first expiry", () => {
  const w = makeWorld();
  const rows = writeHistory(w, ACCT, 1200, "canceled");
  w.store.primeAll();
  w.engine.tick();
  w.engine.tick();
  let visits = 0;
  for (const row of rows) {
    const entry = w.store.get(ACCT, row.id);
    Object.defineProperty(entry, "state", {
      configurable: true,
      get() { visits++; return "retired"; },
    });
  }
  for (let i = 0; i < 20; i++) {
    w.engine.tick();
    assert.equal(w.store.armedCount(ACCT, null, true), 0);
  }
  w.setNow(rows[0].stateAt + 24 * 60 * 60 * 1000);
  w.engine.tick();
  assert.equal(visits, 0);
  assert.ok(w.store.get(ACCT, rows[0].id));
  w.advance(1);
  w.engine.tick();
  assert.equal(w.store.get(ACCT, rows[0].id), null);
  assert.ok(w.store.get(ACCT, rows[1].id));
  const disk = JSON.parse(fs.readFileSync(w.store._file(ACCT), "utf8"));
  assert.equal(disk.entries.length, rows.length - 1);
  visits = 0;
  w.engine.tick();
  assert.equal(visits, 0);
});

test("a warm timer list still observes receipt deadlines, an access change and new work", () => {
  const w = makeWorld();
  const day = 24 * 60 * 60 * 1000;
  let shared = true;
  w.store._access = () => ({ shared });
  w.addRoom("room");
  const send = at => w.engine.create(ACCT, { text: "timer", segment: "steer", kind: "once", at,
    roomId: "room", expireAt: at + day }).entry;
  const first = send(T0 + 1);
  w.advance(1);
  w.engine.tick();
  w.deliveries[0].done({ ok: true, pending: true });
  w.engine.tick();
  assert.equal(w.store.armedCount(ACCT), 0);
  assert.deepEqual(w.store.armedEntries(true).map(row => row.id), [first.id]);
  w.advance(10 * 60 * 1000);
  w.engine.tick();
  assert.equal(first.state, "failed");
  assert.equal(w.store.armedEntries(true, true).length, 0);
  const next = send(w.now() + day);
  assert.equal(w.store.armedCount(ACCT), 1);
  shared = false;
  w.store.restrict(ACCT, "dev-1");
  assert.equal(w.store.armedCount(ACCT), 0);
  assert.equal(w.store.armedEntries(true, true).length, 0);
  shared = true;
  const third = send(w.now() + day + 2);
  w.advance(day + 1);
  w.engine.tick();
  const disk = JSON.parse(fs.readFileSync(w.store._file(ACCT), "utf8"));
  assert.deepEqual(disk.entries.map(row => row.id), [third.id]);
  assert.equal(w.store.findById(next.id), null);
  w.advance(1);
  w.engine.tick();
  assert.deepEqual(w.deliveries.map(row => row.entry.id), [first.id, third.id]);
});

for (const action of ["cancel", "purge", "replace", "defer"]) {
  test("an earlier delivery can " + action + " a later account's work before it gets a handoff", () => {
    const w = makeWorld();
    w.addRoom("first");
    w.addRoom("second", true, "later");
    function add(account, roomId, text) {
      return w.engine.create(account, { roomId, text, segment: "steer", kind: "every", intervalMs: 60000 }).entry;
    }
    const first = add(ACCT, "first", "first");
    const changed = add("later", "second", "recalled");
    const ready = add("later", "second", "kept");
    const log = [];
    w.engine.host.deliver = (_room, entry, _number, done) => {
      log.push(entry.text);
      if (entry.id === first.id) {
        if (action === "cancel") assert.equal(w.engine.cancel("later", changed.id).retireReason, "canceled");
        if (action === "purge") assert.equal(w.store.purgeSessions("later", row => row.id === changed.id), 1);
        if (action === "replace") {
          const old = w.store._load("later");
          old.set(changed.id, { ...changed, text: "replacement", nextAt: w.now() + 60000 });
          assert.ok(w.store.saveUpdate("later"));
        }
        if (action === "defer") {
          changed.nextAt = w.now() + 60000;
          assert.ok(w.store.update(changed));
        }
      }
      done({ ok: true, confirmed: true });
    };
    w.advance(60000);
    w.engine.tick();
    assert.deepEqual(log, ["first", "kept"]);
    const reopened = new ScheduleStore(w.accountsDir, { now: w.now });
    reopened.primeAll();
    assert.equal(reopened.readPending, false);
    assert.equal(reopened.get("later", ready.id).firedCount, 1);
    const after = reopened.get("later", changed.id);
    if (action === "purge") assert.equal(after, null);
    else {
      assert.equal(after.state, action === "cancel" ? "retired" : "armed");
      assert.equal(after.firedCount, 0);
      assert.equal(after.text, action === "replace" ? "replacement" : "recalled");
    }
    w.engine.tick();
    assert.equal(log.length, 2);
  });
}

for (const action of ["end session", "cancel timer", "stop interval"]) {
  test("prepared work has no outstanding receipt when an earlier same-account callback can " + action, () => {
    const w = makeWorld();
    w.addRoom("one");
    w.addRoom("two");
    const add = roomId => w.engine.create(ACCT, { roomId, text: roomId, segment: "steer", kind: "every", intervalMs: 60000 }).entry;
    const first = add("one");
    const later = add("two");
    const sent = [];
    let verdict;
    w.engine.host.deliver = (_room, entry, _number, done) => {
      sent.push(entry.id);
      if (entry === first) {
        if (action === "end session") verdict = w.engine.retireRoom("two");
        else verdict = w.engine.cancel(ACCT, later.id, w.now(), action === "stop interval");
      }
      done({ ok: true, confirmed: true });
    };
    w.advance(60000);
    w.engine.tick();
    if (action === "end session") assert.equal(verdict, 1);
    else assert.equal(verdict?.id, later.id);
    assert.deepEqual(sent, [first.id]);
    assert.equal(later.firedCount, 0);
    assert.equal(later.deliveryPending, undefined);
    const fresh = new ScheduleStore(w.accountsDir, { now: w.now });
    fresh.primeAll();
    assert.equal(fresh.readPending, false);
    assert.equal(fresh.get(ACCT, later.id)?.firedCount, 0);
    assert.equal(fresh.get(ACCT, later.id)?.state, "retired");
    w.advance(10 * 60 * 1000);
    w.engine.tick();
    assert.equal(later.state, "retired");
  });
}

for (const action of ["detach", "pause", "disconnect", "switch computer", "lookup error"]) {
  test("a host change during the first delivery leaves later eligible messages recoverable on " + action, () => {
    const w = makeWorld();
    const ids = ["first", "second", "independent"];
    const jobs = ids.map(roomId => {
      w.addRoom(roomId);
      return w.engine.create(ACCT, { roomId, text: roomId, kind: "once", segment: "steer", at: T0 + 10 }).entry;
    });
    const host = w.engine.host;
    const second = w.rooms.get("second");
    let paused = false;
    host.paused = () => paused;
    const log = [];
    let retry = false;
    host.peekRoom = id => {
      if (id === "second" && retry) {
        retry = false;
        throw new Error("Temporary room lookup failure");
      }
      return w.rooms.get(id) ?? null;
    };
    host.deliver = (room, _entry, _number, done) => {
      log.push(room.id);
      if (room.id === "first") {
        if (action === "detach") w.engine.bindHost(null);
        if (action === "pause") paused = true;
        if (action === "lookup error") retry = true;
        if (action === "disconnect") second.online = false;
        if (action === "switch computer") w.rooms.set("second", { ...second, deviceId: "another" });
      }
      done({ ok: true, confirmed: true });
    };
    w.advance(10);
    w.engine.tick();
    const global = action === "detach" || action === "pause";
    assert.deepEqual(log, global ? ["first"] : ["first", "independent"]);
    assert.deepEqual(w.inbox.snapshot(), []);
    const store = new ScheduleStore(w.accountsDir, { now: w.now });
    store.primeAll();
    assert.equal(store.readPending, false);
    assert.equal(store.get(ACCT, jobs[0].id).state, "retired");
    assert.equal(store.get(ACCT, jobs[1].id).state, "armed");
    assert.equal(store.get(ACCT, jobs[1].id).firedCount, 0);
    assert.equal(store.armedCount(ACCT), global ? 2 : 1);
    second.online = true;
    w.rooms.set("second", second);
    paused = false;
    const restored = new ScheduleEngine({ store, now: w.now, inbox: w.inbox });
    restored.bindHost(host);
    restored.tick();
    restored.tick();
    assert.deepEqual(log.sort(), [...ids].sort());
  });
}

test("an offline recurring task defers its first run without a false receipt or a catch-up burst", () => {
  const w = makeWorld();
  w.addRoom("first");
  const later = w.addRoom("later");
  const add = roomId => w.engine.create(ACCT, { roomId, text: roomId, kind: "every", segment: "steer",
    intervalMs: 60000, maxFires: 1 }).entry;
  const first = add("first"), second = add("later");
  const sent = [];
  w.engine.host.deliver = (_room, entry, _number, done) => {
    if (entry === first) later.online = false;
    sent.push(entry.id);
    done({ ok: true, confirmed: true });
  };
  w.advance(60000);
  w.engine.tick();
  assert.deepEqual(sent, [first.id]);
  w.advance(240000);
  later.online = true;
  w.engine.tick();
  assert.equal(second.nextAt, w.now() + 60000);
  assert.equal(second.firedCount, 0);
  assert.equal(second.deliveryPending, undefined);
  w.advance(59999);
  w.engine.tick();
  assert.equal(sent.length, 1);
  w.advance(1);
  w.engine.tick();
  assert.deepEqual(sent, [first.id, second.id]);
  assert.equal(w.store.get(ACCT, second.id).state, "retired");
  assert.deepEqual(w.inbox.snapshot(), []);
});

test("an unspent handoff survives a deferred update failure and reopens without replaying the prefix", t => {
  const w = makeWorld();
  w.addRoom("first");
  const later = w.addRoom("later");
  const add = roomId => w.engine.create(ACCT, { roomId, text: roomId, kind: "once", segment: "steer", at: T0 + 5 }).entry;
  const first = add("first"), second = add("later");
  const file = w.store._file(ACCT);
  const sent = [];
  const rename = fs.renameSync;
  let deferred = false;
  const fault = t.mock.method(fs, "renameSync", (src, dest) => {
    if (deferred && dest === file) throw Object.assign(Error("temporary"), { code: "EIO" });
    return rename(src, dest);
  });
  w.engine.host.deliver = (_room, entry, _number, done) => {
    sent.push(entry.id);
    done({ ok: true, confirmed: true });
    if (entry === first) {
      later.online = false;
      deferred = true;
    }
  };
  w.advance(5);
  w.engine.tick();
  fault.mock.restore();
  assert.deepEqual(sent, [first.id]);
  assert.equal(w.store.writePending, true);
  assert.ok(fs.existsSync(path.join(path.dirname(file), "schedules.handoff")));
  const store = new ScheduleStore(w.accountsDir, { now: w.now });
  store.primeAll();
  assert.equal(store.readPending, false);
  assert.equal(store.get(ACCT, second.id).state, "armed");
  assert.equal(store.get(ACCT, first.id).state, "retired");
  const restored = new ScheduleEngine({ store, now: w.now, inbox: w.inbox });
  restored.bindHost(w.engine.host);
  later.online = true;
  restored.tick();
  restored.tick();
  assert.deepEqual(sent, [first.id, second.id]);
  assert.deepEqual(w.inbox.snapshot(), []);
});
