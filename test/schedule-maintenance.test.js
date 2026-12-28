"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ACCT, T0, makeWorld } = require("./helpers/schedule");
const { InboxStore, INBOX_PENDING_MAX } = require("../relay/inbox");
const { ScheduleStore, ScheduleEngine } = require("../relay/schedule");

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
