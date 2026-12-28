// Inbox ledger InboxStore unit tests (design D §1): state transitions, tombstones preventing
// ghost resurrection and reason backfill, eviction rules (waiting is never evicted), per-room
// turn replacement, restored markers and stale sweeping, persistence round-trip.
"use strict";
const { inboxTarget } = require("./helpers/inbox.cjs");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { InboxStore, INBOX_PENDING_MAX } = require("../relay/inbox.js");
const { safeKey } = require("../relay/index.js");

const ACCT = "admin";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-inbox-"));
}

function store(dir) {
  return new InboxStore(dir || tmpDir());
}

/** Ledger file path: account dir name is safeKey(accountId) (with hash suffix), locate the sole subdir. */
function inboxFile(dir) {
  const subs = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.equal(subs.length, 1);
  return path.join(dir, subs[0].name, "inbox.json");
}

const dialogEntry = (over = {}) => ({
  key: "dialog:d1",
  accountId: ACCT,
  roomId: "room-1",
  deviceId: "dev-1",
  kind: "waiting",
  subkind: "dialog",
  dialogKind: "confirm",
  title: "Allow execution?",
  answerable: true,
  at: 1000,
  ...over,
});

const turnEntry = (over = {}) => ({
  key: "turn:room-1:2000",
  accountId: ACCT,
  roomId: "room-1",
  deviceId: "dev-1",
  kind: "done",
  subkind: "turn",
  at: 2000,
  ...over,
});

test("upsert -> snapshot: keeps metadata allowlist only; drops body fields (options/message)", () => {
  const s = store();
  const r = s.upsert({ ...dialogEntry(), options: ["Yes", "No"], message: "body must not enter ledger", prefill: "x" });
  assert.equal(r.created, true);
  const snap = s.snapshot();
  assert.equal(snap.length, 1);
  assert.deepEqual(Object.keys(snap[0]).sort(), ["accountId", "answerable", "at", "deviceId", "dialogKind", "key", "kind", "roomId", "subkind", "title"].sort());
  assert.equal(snap[0].title, "Allow execution?");
});

test("repeated identical upsert is idempotent: returns null and emits no duplicate change", () => {
  const s = store();
  s.upsert(dialogEntry());
  assert.equal(s.drainChanges().upserts.length, 1);
  assert.equal(s.upsert(dialogEntry()), null);
  assert.equal(s.drainChanges(), null);
  // Field change (answerable flipped) counts as an update
  const r = s.upsert(dialogEntry({ answerable: false }));
  assert.equal(r.created, false);
  assert.equal(s.drainChanges().upserts[0].answerable, false);
});

test("title truncates at 120 code points and malformed entries are rejected", () => {
  const s = store();
  const r = s.upsert(dialogEntry({ title: "T".repeat(200) }));
  assert.equal(Array.from(r.entry.title).length, 120);
  assert.equal(s.upsert({ key: "", accountId: ACCT, roomId: "r", kind: "waiting", subkind: "dialog", at: 1 }), null);
  assert.equal(s.upsert(dialogEntry({ kind: "bogus" })), null);
  assert.equal(s.upsert(dialogEntry({ at: NaN })), null);
});

test("remove writes tombstone; tombstone reason can be backfilled (dialog_close reason arrives late)", () => {
  const dir = tmpDir();
  const s = store(dir);
  s.upsert(dialogEntry());
  assert.equal(s.remove(ACCT, "dialog:d1", "resolved", 5000), true);
  assert.equal(s.snapshot().length, 0);
  assert.equal(s.remove(ACCT, "dialog:d1", "resolved", 5001), false, "duplicate removal is idempotent");
  assert.equal(s.amendTombReason(ACCT, "dialog:d1", "answered"), true);
  // Persisted file reflects the backfilled tombstone reason
  const file = inboxFile(dir);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(raw.tombs["dialog:d1"].goneReason, "answered");
  assert.equal(raw.tombs["dialog:d1"].goneAt, 5000, "backfill updates reason without changing timestamp");
  // Once the entry is recreated the tombstone is cleared and amend no longer matches
  s.upsert(dialogEntry());
  assert.equal(s.amendTombReason(ACCT, "dialog:d1", "timeout"), false);
});

test("tombstone blocks ghost recovery only: removed item stays gone after reload, live re-report recreates it", () => {
  const dir = tmpDir();
  const s1 = store(dir);
  s1.upsert(dialogEntry());
  s1.upsert(turnEntry());
  s1.remove(ACCT, "dialog:d1", "answered", 5000);
  // Restart: new store reads the same directory
  const s2 = store(dir);
  s2.prime(ACCT);
  const snap = s2.snapshot();
  assert.deepEqual(snap.map((e) => e.key), ["turn:room-1:2000"], "removed dialog stays gone while unread turn remains");
  // Live slot re-reports the same dialogId: recreate from live state
  const r = s2.upsert(dialogEntry({ at: 6000 }));
  assert.equal(r.created, true);
  assert.equal(s2.snapshot().length, 2);
});

test("restart recovery marker: waiting restores unconfirmed (_restored), turn unchanged; sweepRestored clears only unconfirmed waiting", () => {
  const dir = tmpDir();
  const s1 = store(dir);
  s1.upsert(dialogEntry());
  s1.upsert(turnEntry());
  const s2 = store(dir);
  s2.prime(ACCT);
  assert.deepEqual([...s2.restoredWaitingKeys(ACCT, "room-1")], ["dialog:d1"]);
  // Re-report confirmation (upsert with same key) clears unconfirmed status
  s2.upsert(dialogEntry());
  assert.equal(s2.restoredWaitingKeys(ACCT, "room-1").size, 0);
  // Reload again without confirmation -> sweep marks it stale
  const s3 = store(dir);
  s3.prime(ACCT);
  assert.equal(s3.sweepRestored("room-1"), 1);
  const snap = s3.snapshot();
  assert.deepEqual(snap.map((e) => e.key), ["turn:room-1:2000"], "turn is unaffected by sweep");
  const raw = JSON.parse(fs.readFileSync(inboxFile(dir), "utf8"));
  assert.equal(raw.tombs["dialog:d1"].goneReason, "stale");
});

test("dismiss allows only done/error: rejects waiting (prevents fake clear), writes reason=dismissed", () => {
  const s = store();
  s.upsert(dialogEntry());
  s.upsert(turnEntry());
  assert.equal(s.dismissChecked(ACCT, inboxTarget(dialogEntry())).code, "inbox_pending");
  assert.equal(s.snapshot().length, 2, "waiting entry remains");
  const displayed = inboxTarget(s.snapshot().find(row => row.subkind === "turn"));
  const gone = s.dismissChecked(ACCT, displayed).entry;
  assert.equal(gone.kind, "done");
  assert.deepEqual(s.snapshot().map((e) => e.key), ["dialog:d1"]);
  assert.ok(s.dismissChecked(ACCT, displayed).absent, "dismissing an already cleared entry is a no-op");
});

test("eviction policy: over limit evicts oldest done then oldest error; waiting is never evicted", () => {
  const s = store();
  for (let i = 0; i < INBOX_PENDING_MAX; i++) {
    s.upsert(turnEntry({ key: `turn:room-1:${2000 + i}`, at: 2000 + i, roomId: "room-1" }));
  }
  // Note: replaceRoomTurn replaces per room; direct upsert inserts distinct keys individually
  s.upsert(dialogEntry({ key: "dialog:w1", at: 9000 }));
  let snap = s.snapshot();
  assert.equal(snap.length, INBOX_PENDING_MAX, "overflow by one: oldest done is evicted");
  assert.equal(snap.some((e) => e.key === "turn:room-1:2000"), false);
  assert.equal(snap.some((e) => e.key === "dialog:w1"), true);
  // All waiting entries may exceed cap — never evict a waiting entry
  const s2 = store();
  for (let i = 0; i < INBOX_PENDING_MAX + 5; i++) {
    s2.upsert(dialogEntry({ key: `dialog:x${i}`, at: 1000 + i }));
  }
  assert.equal(s2.snapshot().length, INBOX_PENDING_MAX + 5);
});

test("replaceRoomTurn replaces per room: keeps only latest settled turn, tombstones old with reason=resolved", () => {
  const dir = tmpDir();
  const s = store(dir);
  s.replaceRoomTurn(turnEntry());
  s.replaceRoomTurn(turnEntry({ key: "turn:room-1:3000", at: 3000, kind: "error" }));
  const snap = s.snapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0].kind, "error");
  const raw = JSON.parse(fs.readFileSync(inboxFile(dir), "utf8"));
  assert.equal(raw.tombs["turn:room-1:2000"].goneReason, "resolved");
  // Other rooms' turns are unaffected
  s.replaceRoomTurn(turnEntry({ key: "turn:room-2:2500", roomId: "room-2", at: 2500 }));
  assert.equal(s.snapshot().length, 2);
});

test("clearRoomTurns clears turn entries only (entering room marks read); waiting stays", () => {
  const s = store();
  s.upsert(dialogEntry());
  s.upsert(turnEntry());
  assert.equal(s.clearRoomTurns(ACCT, "room-1"), 1);
  assert.deepEqual(s.snapshot().map((e) => e.key), ["dialog:d1"]);
  assert.equal(s.clearRoomTurns(ACCT, "room-1"), 0);
});

test("corrupted ledger file does not crash: live reminders remain visible while the unreadable file is protected", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, safeKey(ACCT)), { recursive: true });
  fs.writeFileSync(path.join(dir, safeKey(ACCT), "inbox.json"), "{not json");
  const s = store(dir);
  s.prime(ACCT);
  assert.deepEqual(s.snapshot(), []);
  s.upsert(turnEntry());
  assert.equal(s.snapshot().length, 1);
  assert.equal(fs.readFileSync(inboxFile(dir),"utf8"),"{not json");
});

test("expired tombstones (>24h) are pruned on load while fresh tombstones remain", () => {
  const dir = tmpDir();
  const now = Date.now();
  fs.mkdirSync(path.join(dir, safeKey(ACCT)), { recursive: true });
  fs.writeFileSync(path.join(dir, safeKey(ACCT), "inbox.json"), JSON.stringify({
    v: 1,
    entries: [],
    tombs: {
      "dialog:old": { goneAt: now - 25 * 3600 * 1000, goneReason: "answered" },
      "dialog:new": { goneAt: now - 1000, goneReason: "timeout" },
    },
  }));
  const s = store(dir);
  s.prime(ACCT);
  // Trigger a persist and inspect the file: old tombstone removed, new one kept
  s.upsert(turnEntry());
  const raw = JSON.parse(fs.readFileSync(inboxFile(dir), "utf8"));
  assert.equal("dialog:old" in raw.tombs, false);
  assert.equal(raw.tombs["dialog:new"].goneReason, "timeout");
});

test("transition events (§1.6 push API): created/removed carry key and reason", () => {
  const s = store();
  const events = [];
  s.onTransition((e) => events.push(e));
  s.upsert(dialogEntry());
  s.upsert(dialogEntry({ title: "Updated title" }));
  s.remove(ACCT, "dialog:d1", "answered");
  assert.deepEqual(events.map((e) => e.type), ["created", "updated", "removed"]);
  assert.equal(events[2].key, "dialog:d1");
  assert.equal(events[2].reason, "answered");
});

test("§3/§B reserved surface: schedule error and ask entries enter and leave ledger", () => {
  const s = store();
  s.upsertScheduleError({ key: "sched:sch-1", accountId: ACCT, roomId: "room-1", title: "Scheduled message failed to send", at: 7000 });
  s.upsertAsk({ key: "ask:a1", accountId: ACCT, roomId: "room-1", title: "Which option?", at: 8000 });
  const snap = s.snapshot();
  assert.deepEqual(snap.map((e) => [e.subkind, e.kind]), [["schedule", "error"], ["ask", "waiting"]]);
  // ask is waiting: cannot dismiss; resolved via removeAsk
  assert.equal(s.dismissChecked(ACCT, inboxTarget(snap[1])).code, "inbox_pending");
  assert.equal(s.removeAsk(ACCT, "a1", true), true);
  assert.equal(s.snapshot().length, 1);
  // schedule error is error: can dismiss
  assert.ok(s.dismissChecked(ACCT, inboxTarget(snap[0])).entry);
  assert.equal(s.snapshot().length, 0);
});

test("drainChanges: upsert and remove within the same window cancel out to net result", () => {
  const s = store();
  s.upsert(dialogEntry());
  s.remove(ACCT, "dialog:d1", "resolved");
  const changes = s.drainChanges();
  assert.deepEqual(changes.upserts, []);
  assert.deepEqual(changes.removed, ["dialog:d1"]);
  assert.equal(s.drainChanges(), null);
});

test("simultaneous schedule alerts preserve account boundaries, receipt identities and publication order", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const rows = [ACCT, "second"].flatMap(accountId => ["a", "b", "c"].map((key, i) => ({
    accountId, key: "sched:" + key, roomId: "room", at: 1000 + i,
  })));
  const published = [];
  s.onTransition(({ entry }) => {
    const saved = JSON.parse(fs.readFileSync(s._file(entry.accountId), "utf8")).entries;
    published.push([entry.accountId, entry.key, saved.length, saved.some(row => row.receiptId === entry.receiptId)]);
  });
  const persist = t.mock.method(s, "_persist");
  s.upsertScheduleErrors(rows, 1100);
  assert.deepEqual(published, rows.map(row => [row.accountId, row.key, 3, true]));
  assert.deepEqual(persist.mock.calls.map(call => call.arguments[0]), [ACCT, "second"]);
  const before = s.snapshot();
  s.upsertScheduleErrors(rows, 1200);
  assert.equal(persist.mock.callCount(), 2);
  assert.equal(published.length, rows.length);
  const restored = store(dir);
  restored.primeAll();
  const ids = snapshot => snapshot.map(entry => entry.receiptId).sort();
  assert.deepEqual(ids(restored.snapshot()), ids(before));
  assert.equal(new Set(ids(before)).size, rows.length);
});

test("an incomplete account directory scan remains visible until the inbox can recover", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const initial = store(dir);
  initial.upsertScheduleError({ key: "sched:scan", accountId: ACCT, roomId: "room", at: Date.now() });
  const saved = initial.snapshot();
  assert.ok(saved.length);
  const read = fs.readdirSync;
  const fault = t.mock.method(fs, "readdirSync", (file, ...args) => {
    if (file === dir) throw Object.assign(new Error("not ready"), { code: "EIO" });
    return read(file, ...args);
  });
  const next = store(dir);
  next.primeAll();
  assert.equal(next.readPending, true);
  assert.deepEqual(next.storageBacklog, { reads: 1, writes: 0 });
  fault.mock.restore();
  next.retryWrites();
  assert.equal(next.readPending, false);
  assert.deepEqual(next.storageBacklog, { reads: 0, writes: 0 });
  assert.deepEqual(next.snapshot().map(row => row.receiptId), saved.map(row => row.receiptId));
});

test("an unavailable inbox write retries the complete alert group without issuing new receipts", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = store(dir);
  const rename = fs.renameSync;
  const events = [];
  s.onTransition(event => events.push(event.entry.receiptId));
  const fault = t.mock.method(fs, "renameSync", (from, to) => {
    if (to.endsWith("inbox.json")) throw Object.assign(Error("read-only"), { code: "EROFS" });
    rename(from, to);
  });
  const rows = ["a", "b", "c"].map((id, index) => ({ key: "sched:" + id, accountId: ACCT, roomId: "room", at: 1000 + index }));
  s.upsertScheduleErrors(rows, 1100);
  assert.equal(s.writePending, true);
  assert.equal(events.length, 3);
  fault.mock.restore();
  s.retryWrites();
  assert.equal(s.writePending, false);
  const restored = store(dir);
  restored.primeAll();
  assert.deepEqual(restored.snapshot().map(item => item.receiptId).sort(), [...events].sort());
});

test("a full inbox preserves schedule eviction order and tombstones when many timers end together", () => {
  const s = new InboxStore(null);
  const item = n => ({ key: "sched:" + n, accountId: ACCT, roomId: "room", at: 1000 + n });
  for (let i = 1; i <= INBOX_PENDING_MAX; i++) s.upsertScheduleError(item(i));
  s.drainChanges();
  const events = [];
  s.onTransition(event => events.push([event.type, event.entry.key]));
  s.upsertScheduleErrors([item(0), item(80), item(81)], 1200);
  assert.deepEqual(events, [
    ["removed", "sched:1"], ["created", "sched:80"], ["removed", "sched:2"], ["created", "sched:81"],
  ]);
  assert.equal(s.snapshot().length, INBOX_PENDING_MAX);
  for (const n of [0, 1, 2]) s.reconcileSchedule({ ...item(n), at: 1300 + n, title: "Restored" }, 1400);
  assert.equal(events.length, 4, "capacity eviction prevents restoration from timer metadata");
});

test("at capacity, a new entry evicted immediately changes neither deltas nor notifications", () => {
  const s = new InboxStore(null);
  for (let i = 0; i < INBOX_PENDING_MAX; i++) {
    s.upsertScheduleError({ key: "sched:" + i, accountId: ACCT, roomId: "room-1", at: 1000 + i });
  }
  const before = s.snapshot();
  s.drainChanges();
  const events = [];
  s.onTransition((e) => events.push([e.type, e.entry.key]));
  assert.equal(s.replaceRoomTurn(turnEntry()), null, "a new done item loses to all existing errors");
  assert.equal(s.upsertScheduleError({ key: "sched:older", accountId: ACCT, roomId: "room-1", at: 500 }), null);
  assert.deepEqual(s.snapshot(), before);
  assert.equal(s.drainChanges(), null);
  assert.deepEqual(events, []);

  const kept = s.upsert(dialogEntry());
  const delta = s.drainChanges();
  assert.deepEqual(delta.removed, ["sched:0"]);
  assert.deepEqual(delta.upserts, [kept.entry]);
  assert.deepEqual(events, [["removed", "sched:0"], ["created", kept.entry.key]]);
  assert.equal(s.snapshot().length, INBOX_PENDING_MAX);
});

test("over-cap waiting entries cannot be displaced and a rejected replacement removes only its prior row", () => {
  const s = new InboxStore(null);
  for (let i = 0; i <= INBOX_PENDING_MAX; i++) s.upsert(dialogEntry({ key: "dialog:" + i }));
  s.drainChanges();
  const events = [];
  s.onTransition((e) => events.push(e));
  assert.equal(s.upsert(turnEntry()), null);
  assert.equal(s.drainChanges(), null);
  assert.equal(s.upsert(dialogEntry({ key: "dialog:0", kind: "done" })), null);
  assert.deepEqual(s.drainChanges(), { upserts: [], removed: ["dialog:0"] });
  assert.deepEqual(events.map((e) => [e.type, e.key, e.entry.kind]), [["removed", "dialog:0", "waiting"]]);
  assert.equal(s.snapshot().length, INBOX_PENDING_MAX);
  assert.ok(s.snapshot().every((row) => row.kind === "waiting"));
});

test("unreadable inbox: reconcile the live overlay without reviving a read turn or a deleted session", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, {force:true,recursive:true}));
  const existing = store(dir);
  existing.upsert(turnEntry());
  existing.upsert(dialogEntry({ roomId:"other" }));
  existing.upsert(turnEntry({ key:"turn:gone:2000",roomId:"gone" }));
  const file = inboxFile(dir);
  const before = fs.readFileSync(file,"utf8");
  const read = fs.readFileSync;
  const fault = t.mock.method(fs,"readFileSync",function (f,...args) {
    if (f===file) throw Object.assign(new Error("temporary failure"),{code:"EIO"});
    return read.call(this,f,...args);
  });
  const recovered=new InboxStore(dir,{isDeleted:e=>e.roomId==="gone"});
  recovered.prime(ACCT);
  recovered.clearRoomTurns(ACCT,"room-1");
  recovered.upsertScheduleError({accountId:ACCT,key:"sched:new",roomId:"test",at:Date.now()});
  recovered.retryWrites();
  assert.equal(read(file,"utf8"),before);
  fault.mock.restore();
  assert.equal(recovered.retryWrites(),true);
  assert.deepEqual(recovered.snapshot().map(e=>e.key).sort(),["dialog:d1","sched:new"]);
  assert.deepEqual(JSON.parse(read(file,"utf8")).entries.map(e=>e.key).sort(),["dialog:d1","sched:new"]);
  assert.equal(recovered.retryWrites(),false);
});

test("restored confirm is read-only until replay. A missing schedule alert can be repaired without undoing a dismissal", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = store(dir);
  const alert = { key: "sched:sch_abcdef00", roomId: "room-1", accountId: ACCT, deviceId: "dev-1", title: "Failure", at: Date.now() };
  ledger.upsert(dialogEntry());
  const next = store(dir);
  next.prime(ACCT);
  assert.equal(next.snapshot()[0].answerable, false);
  next.upsert(dialogEntry());
  assert.equal(next.snapshot()[0].answerable, true);
  assert.equal(next.reconcileSchedule(alert), true);
  assert.equal(next.hasScheduleAlert(ACCT, "room-1"), true);
  assert.equal(next.reconcileSchedule({ ...alert, title: undefined }), true);
  assert.equal(next.hasScheduleAlert(ACCT, "room-1"), false);
  next.upsertScheduleError(alert);
  assert.ok(next.dismissChecked(ACCT, inboxTarget(next.snapshot().find(item => item.key === alert.key))).entry);
  const again = store(dir);
  assert.equal(again.reconcileSchedule(alert), true);
  assert.equal(again.hasScheduleAlert(ACCT, "room-1"), false);
  assert.equal(again.dismissChecked(ACCT, inboxTarget(dialogEntry())).code, "inbox_pending");
});

test("a parseable but partial inbox is not replaced by a new live event. A repair merges the overlay once", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = store(dir);
  original.upsert(dialogEntry());
  const file = inboxFile(dir);
  const clean = fs.readFileSync(file, "utf8");
  for (const change of [
    data => data.entries.push({}),
    data => data.entries.push({ ...data.entries[0] }),
    data => { data.entries[0].accountId = "another"; },
    data => { data.tombs = []; },
    data => { data.tombs[data.entries[0].key] = { goneAt: Date.now(), goneReason: "dismissed" }; },
    data => { data.tombs["bad"] = { goneAt: "unknown" }; },
  ]) {
    const broken = JSON.parse(clean);
    change(broken);
    const bytes = JSON.stringify(broken);
    fs.writeFileSync(file, bytes);
    const recovered = store(dir);
    recovered.prime(ACCT);
    recovered.upsert(turnEntry());
    recovered.retryWrites();
    assert.equal(recovered.unavailable(ACCT), true);
    assert.equal(fs.readFileSync(file, "utf8"), bytes);
    fs.writeFileSync(file, clean);
    assert.equal(recovered.retryWrites(), true);
    assert.equal(recovered.snapshot().length, 2);
    assert.equal(recovered.retryWrites(), false);
  }
});

test("replacing a turn publishes one complete disk state and listeners never see an empty interval", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = store(dir);
  const prior = turnEntry(), next = turnEntry({ key: "turn:room-1:3000", at: 3000, kind: "error" });
  ledger.replaceRoomTurn(prior, prior.at);
  ledger.drainChangesByAccount();
  const file = inboxFile(dir);
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"));
  const states = [], events = [];
  const rename = fs.renameSync;
  const hook = t.mock.method(fs, "renameSync", (source, target) => {
    if (target === file && states.length) throw Object.assign(Error("second write unavailable"), { code: "EIO" });
    rename(source, target);
    if (target === file) states.push(read().entries.map(item => item.key));
  });
  ledger.onTransition(event => events.push([event.type, event.entry.key, ledger.snapshot().map(row => row.key)]));
  const updated = ledger.replaceRoomTurn(next, next.at);
  hook.mock.restore();
  assert.deepEqual(states, [[next.key]]);
  assert.equal(ledger.saved(ACCT), true);
  assert.deepEqual(events, [["removed", prior.key, [next.key]], ["created", next.key, [next.key]]]);
  const delta = ledger.drainChangesByAccount().get(ACCT);
  assert.deepEqual(delta.removed, [prior.key]);
  assert.equal(delta.upserts[0].receiptId, updated.entry.receiptId);
  assert.equal(read().tombs[prior.key].goneReason, "resolved");
  const reopened = store(dir);
  reopened.prime(ACCT);
  assert.deepEqual(reopened.snapshot(), ledger.snapshot());
  assert.equal(ledger.replaceRoomTurn(next, next.at), null);
  assert.equal(ledger.drainChangesByAccount(), null);
});

test("a failed turn replacement keeps the last saved reminder until retry without repeating notifications", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = store(dir);
  ledger.replaceRoomTurn(turnEntry());
  const before = ledger.snapshot(), file = inboxFile(dir);
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, "renameSync", (source, target) => {
    if (target === file) throw Object.assign(Error("no space"), { code: "ENOSPC" });
    rename(source, target);
  });
  const updates = [];
  ledger.onTransition(event => updates.push(event.type));
  ledger.replaceRoomTurn(turnEntry({ key: "turn:latest", at: Date.now() }));
  fail.mock.restore();
  assert.equal(ledger.saved(ACCT), false);
  const previous = store(dir);
  previous.prime(ACCT);
  assert.deepEqual(previous.snapshot(), before);
  const current = ledger.snapshot();
  assert.equal(current[0].key, "turn:latest");
  ledger.retryWrites();
  assert.equal(ledger.saved(ACCT), true);
  const next = store(dir);
  next.prime(ACCT);
  assert.deepEqual(next.snapshot(), current);
  assert.deepEqual(updates, ["removed", "created"]);
});

test("clearing or expiring a room with many reminders writes the ledger once per affected account", t => {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const seed = store(dir);
  const roomId = "room-1";
  for (let i = 0; i < 12; i++) {
    seed.upsert(turnEntry({ key: "turn:" + i }));
    seed.upsert(dialogEntry({ key: "dialog:" + i }));
    seed.upsert(dialogEntry({ key: "dialog:extra-" + i, accountId: "secondary" }));
  }
  seed.upsert(turnEntry({ key: "turn:other", roomId: "other" }));
  const ledger = store(dir);
  ledger.prime(ACCT);
  ledger.prime("secondary");
  const writes = t.mock.method(ledger, "_persist");
  const changes = [];
  ledger.onTransition(event => changes.push(event));
  assert.equal(ledger.clearRoomTurns(ACCT, roomId), 12);
  assert.equal(writes.mock.callCount(), 1);
  assert.equal(ledger.sweepRestored(roomId), 24);
  assert.equal(writes.mock.callCount(), 3);
  assert.equal(changes.length, 36);
  assert.ok(changes.slice(0, 12).every(event => event.reason === "resolved"));
  assert.ok(changes.slice(12).every(event => event.reason === "stale"));
  assert.deepEqual(ledger.snapshot().map(row => row.key), ["turn:other"]);
  assert.equal(ledger.sweepRestored(roomId), 0);
  assert.equal(writes.mock.callCount(), 3);
});

test("a read during turn replacement cannot publish an already cleared notification", () => {
  const ledger = new InboxStore(null);
  const first = turnEntry();
  const next = turnEntry({ key: "turn:next", at: 3000 });
  ledger.replaceRoomTurn(first);
  ledger.drainChanges();
  const events = [];
  ledger.onTransition(event => {
    events.push([event.type, event.entry.key]);
    if (event.type === "removed" && event.key === first.key) ledger.clearRoomTurns(ACCT, next.roomId);
  });
  ledger.replaceRoomTurn(next);
  assert.deepEqual(ledger.snapshot(), []);
  assert.deepEqual(events, [["removed", first.key], ["removed", next.key]]);
  assert.deepEqual(ledger.drainChanges(), { upserts: [], removed: [first.key, next.key] });
});
