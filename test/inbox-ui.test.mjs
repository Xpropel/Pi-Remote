// Inbox ledger UI (Design D §1.5): pure functions in inbox.ts (sanitize / incremental merge / seed extraction) +
// attention reducer ledger slice (other-room waiting comes only from ledger, active room deduplicated strictly,
// falls back to legacy summary without slice, count identity: waiting+error+done == pending ledger count).
import test from "node:test"
import assert from "node:assert/strict"
import { attentionCountOf, attentionItemsOf } from "../ui/src/relay/attention.ts"
import { applyInboxUpdate, inboxDialogIdOf, inboxTurnSeedsOf, parseInboxEntries } from "../ui/src/relay/inbox.ts"

function room(id, extra = {}) {
  return {
    id,
    label: null,
    name: null,
    firstMessage: null,
    cwd: `/work/${id}`,
    online: true,
    busy: false,
    viewers: 1,
    lastActivity: 0,
    deviceId: "dev-1",
    ...extra,
  }
}

function snapshot(extra = {}) {
  return {
    currentRoomId: "room-a",
    rooms: [room("room-a", { name: "Session A" }), room("room-b", { name: "Session B" }), room("room-c", { name: "Session C" })],
    dialogs: [],
    uiPrompt: null,
    turnEnd: null,
    selectedDevice: { id: "dev-1", name: "My Computer", online: true },
    ...extra,
  }
}

const entry = (over = {}) => ({
  key: "dialog:d-9",
  accountId: "admin",
  roomId: "room-b",
  deviceId: "dev-1",
  kind: "waiting",
  subkind: "dialog",
  dialogKind: "confirm",
  title: "Allow execution?",
  answerable: true,
  at: 500,
  ...over,
})

test("parseInboxEntries: drops bad shapes, fills defaults, strips body fields", () => {
  const out = parseInboxEntries([
    entry(),
    { key: "x" },
    null,
    "nope",
    entry({ key: "turn:room-b:900", subkind: "turn", kind: "done", at: 900, options: ["disallowed"] }),
    entry({ key: "dialog:bad", at: "not-a-number" }),
  ])
  assert.equal(out.length, 2)
  assert.equal(out[0].key, "dialog:d-9")
  assert.equal("options" in out[1], false)
  assert.deepEqual(parseInboxEntries(undefined), [])
  assert.deepEqual(parseInboxEntries({}), [])
})

test("applyInboxUpdate: overwrite / remove / keep reference when unchanged", () => {
  const base = parseInboxEntries([entry(), entry({ key: "dialog:d-10", at: 600 })])
  const same = applyInboxUpdate(base, [entry()], [])
  assert.equal(same, base, "identical upsert preserves reference")
  const changed = applyInboxUpdate(base, [entry({ title: "New title" })], [])
  assert.notEqual(changed, base)
  assert.equal(changed.find((e) => e.key === "dialog:d-9").title, "New title")
  const removed = applyInboxUpdate(changed, [], ["dialog:d-9", "dialog:missing"])
  assert.deepEqual(removed.map((e) => e.key), ["dialog:d-10"])
  assert.equal(applyInboxUpdate(base, [], []), base)
})

test("inboxTurnSeedsOf: extracts only turn done/error; inboxDialogIdOf matches only dialog entries", () => {
  const seeds = inboxTurnSeedsOf([
    entry(),
    entry({ key: "turn:room-b:900", subkind: "turn", kind: "done", at: 900 }),
    entry({ key: "turn:room-c:950", subkind: "turn", kind: "error", roomId: "room-c", at: 950 }),
    entry({ key: "turn:room-c:990", subkind: "turn", kind: "waiting", roomId: "room-c", at: 990 }),
  ])
  assert.deepEqual(seeds, [
    { roomId: "room-b", kind: "done", at: 900 },
    { roomId: "room-c", kind: "error", at: 950 },
  ])
  assert.equal(inboxDialogIdOf(entry()), "d-9")
  assert.equal(inboxDialogIdOf(entry({ key: "ask:a1", subkind: "ask" })), null)
})

test("ledger slice: other-room dialog/prompt/ask entries become waiting items with standard key format", () => {
  const items = attentionItemsOf(snapshot({
    inbox: [
      entry(),
      entry({ key: "prompt:room-c:700", subkind: "prompt", roomId: "room-c", dialogKind: undefined, title: "", answerable: undefined, at: 700 }),
      entry({ key: "ask:a1", subkind: "ask", roomId: "room-c", dialogKind: undefined, title: "Which option?", at: 800 }),
    ],
  }))
  const waiting = items.filter((i) => i.kind === "waiting")
  assert.deepEqual(waiting.map((i) => i.key), ["dialog:d-9", "prompt:room-c", "ask:a1"])
  assert.equal(waiting[0].answerable, true)
  assert.equal(waiting[0].dialogId, "d-9")
  assert.equal(waiting[0].title, "Session B")
  assert.equal(waiting[2].dialogId, null, "ask entries do not carry dialogId yet (to be refined in Design B)")
})

test("active-room rule: skip ledger entries for current room; live dialogs are authoritative (no double counting)", () => {
  const items = attentionItemsOf(snapshot({
    dialogs: [{ dialogId: "d-9", kind: "confirm", title: "Allow execution?", startedAt: 500, answerable: true }],
    inbox: [entry({ roomId: "room-a" })],
  }))
  const waiting = items.filter((i) => i.kind === "waiting")
  assert.equal(waiting.length, 1)
  assert.equal(waiting[0].roomId, "room-a")
})

test("slice is the single source when present: empty inbox suppresses room.waiting summary (no dual source)", () => {
  const items = attentionItemsOf(snapshot({
    inbox: [],
    rooms: [
      room("room-a", { name: "Session A" }),
      room("room-b", { name: "Session B", waiting: [{ dialogId: "ghost", kind: "confirm", startedAt: 1 }] }),
    ],
  }))
  assert.deepEqual(items, [])
})

test("fallback without slice: room.waiting summary still produces items (legacy relay behavior unchanged)", () => {
  const items = attentionItemsOf(snapshot({
    rooms: [
      room("room-a", { name: "Session A" }),
      room("room-b", { name: "Session B", waiting: [{ dialogId: "d-1", kind: "confirm", title: "Delete file?", startedAt: 100, answerable: true }] }),
    ],
  }))
  assert.equal(items.length, 1)
  assert.equal(items[0].key, "dialog:room-b:d-1")
})

test("count identity: waiting+error+done count == pending ledger count (after seeding turn tracker)", () => {
  const inbox = [
    entry(),
    entry({ key: "prompt:room-c:700", subkind: "prompt", roomId: "room-c", dialogKind: undefined, title: "", answerable: undefined, at: 700 }),
    entry({ key: "turn:room-b:900", subkind: "turn", kind: "done", at: 900 }),
    entry({ key: "turn:room-c:950", subkind: "turn", kind: "error", roomId: "room-c", at: 950 }),
  ]
  // Same convention as useRelay: ledger turn entries seed the tracker and roomTurnEnds is its output
  const roomTurnEnds = inboxTurnSeedsOf(inbox).map((seed, i) => ({ seq: i + 1, at: seed.at, roomId: seed.roomId, error: seed.kind === "error" }))
  const items = attentionItemsOf(snapshot({ inbox, roomTurnEnds }))
  const counted = items.filter((i) => i.kind === "waiting" || i.kind === "error" || i.kind === "done")
  assert.equal(attentionCountOf(items), items.length, "no offline-device rows in this snapshot, so total equals the three categories")
  assert.equal(counted.length, inbox.length, "sum of the three categories equals pending ledger count")
  assert.deepEqual(counted.map((i) => i.kind).sort(), ["done", "error", "waiting", "waiting"])
})

test("an active session can have its own unresolved scheduled delivery and a separate turn", () => {
  const failed = entry({ roomId: "room-a", key: "sched:sch_abcdef00", kind: "error", subkind: "schedule", title: "Failed to deliver scheduled message" })
  const items = attentionItemsOf(snapshot({ inbox: [failed, failed] }))
  assert.equal(items.length, 1)
  assert.equal(items[0].detail, failed.title)
  assert.equal(items[0].kind, "error")
  assert.equal(items[0].roomId, "room-a")
})
