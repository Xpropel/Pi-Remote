// Inbox ledger InboxStore unit tests (design D §1): state transitions, tombstones preventing
// ghost resurrection and reason backfill, eviction rules (waiting is never evicted), per-room
// turn replacement, restored markers and stale sweeping, persistence round-trip.
"use strict";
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
  assert.equal(s.dismiss("dialog:d1"), null);
  assert.equal(s.snapshot().length, 2, "waiting entry remains");
  const gone = s.dismiss("turn:room-1:2000");
  assert.equal(gone.kind, "done");
  assert.deepEqual(s.snapshot().map((e) => e.key), ["dialog:d1"]);
  assert.equal(s.dismiss("turn:room-1:2000"), null, "dismissing an already cleared entry is a no-op");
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

test("corrupted ledger file does not crash: starts empty and heals on next write", () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, safeKey(ACCT)), { recursive: true });
  fs.writeFileSync(path.join(dir, safeKey(ACCT), "inbox.json"), "{not json");
  const s = store(dir);
  s.prime(ACCT);
  assert.deepEqual(s.snapshot(), []);
  s.upsert(turnEntry());
  assert.equal(s.snapshot().length, 1);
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
  assert.equal(s.dismiss("ask:a1"), null);
  assert.equal(s.removeAsk(ACCT, "a1", true), true);
  assert.equal(s.snapshot().length, 1);
  // schedule error is error: can dismiss
  assert.ok(s.dismiss("sched:sch-1"));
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
