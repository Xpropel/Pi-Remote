// P5.6 offline outbox: outboxReducer, persistence, and useRelay wiring (no browser, no React).
// Node >= 22.18 strips TS types natively so .ts sources are imported directly (same pattern as ui-relay-fixes.test.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  EMPTY_OUTBOX,
  OUTBOX_CLAIM_MS,
  OUTBOX_DELIVERY_CONFIRM_MS,
  OUTBOX_ROOM_MAX,
  OUTBOX_STORAGE_KEY,
  finalFramesOf,
  claimedOutboxEntry,
  commitStoredOutbox,
  createOutboxReceipts,
  createOutboxLoginGuard,
  OUTBOX_DISCARD_KEY,
  createOutboxCancellationGuard,
  loadOutbox,
  nextReplay,
  outboxOf,
  outboxReducer,
  outboxSize,
  parseOutbox,
  saveOutbox,
  sameOutbox,
  serializeOutbox,
} from "../ui/src/pi/model/outbox.ts"
import { CommandChannel } from "../ui/src/relay/commands.ts"

const reduce = (state, ...actions) => actions.reduce(outboxReducer, state)
const enq = (roomId, n, extra = {}) => ({ type: "enqueue", roomId, cid: `c${n}`, dedupeKey: `k${n}`, text: `Message ${n}`, at: 1000 + n, ...extra })
const statuses = (state, roomId) => outboxOf(state, roomId).map((e) => `${e.cid}:${e.status}`)

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => void data.set(key, String(value)),
    removeItem: (key) => void data.delete(key),
  }
}

/** Mirrors the useRelay.replayOutbox loop: take next -> claim -> send -> receipt / fail / requeue */
async function drain(state, roomId, send) {
  for (;;) {
    const entry = nextReplay(state, roomId)
    if (!entry) return state
    state = outboxReducer(state, { type: "replay", roomId, cid: entry.cid })
    try {
      await send(entry)
      state = outboxReducer(state, { type: "delivered", roomId, cid: entry.cid })
    } catch (error) {
      if (error.code === "offline") return outboxReducer(state, { type: "requeue", roomId, cid: entry.cid })
      state = outboxReducer(state, { type: "fail", roomId, cid: entry.cid, error: error.message, unknown: error.code === "result_unknown" })
    }
  }
}

test("enqueue: appends under room in order with cid + dedupeKey, status queued, trimmed text", () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2, { text: "  Second  " }))
  const list = outboxOf(s, "r1")
  assert.deepEqual(list.map((e) => e.cid), ["c1", "c2"])
  assert.deepEqual(list[0], { cid: "c1", dedupeKey: "k1", roomId: "r1", text: "Message 1", at: 1001, status: "queued" })
  assert.equal(list[1].text, "Second")
  assert.equal(outboxSize(s), 2)
})

test("enqueue rejects: empty text, bad cid, bad dedupeKey, missing room, or full room leaves state unchanged", () => {
  const base = reduce(EMPTY_OUTBOX, enq("r1", 1))
  for (const bad of [
    enq("r1", 9, { text: "   " }),
    enq("r1", 9, { cid: "cid with space" }),
    enq("r1", 9, { dedupeKey: "" }),
    enq("r1", 9, { dedupeKey: "x".repeat(129) }),
    enq("", 9),
  ]) {
    assert.equal(outboxReducer(base, bad), base, JSON.stringify(bad))
  }
  let full = EMPTY_OUTBOX
  for (let n = 0; n < OUTBOX_ROOM_MAX; n += 1) full = outboxReducer(full, enq("r1", n))
  assert.equal(outboxOf(full, "r1").length, OUTBOX_ROOM_MAX)
  assert.equal(outboxReducer(full, enq("r1", 999)), full, "no more enqueues when full (caller leaves message in composer)")
})

test("duplicate cid / dedupeKey: rejected if already present in any room so a message never enters twice", () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1))
  assert.equal(outboxReducer(s, enq("r1", 1)), s, "same cid same room")
  assert.equal(outboxReducer(s, enq("r2", 1)), s, "same cid in another room is also rejected")
  assert.equal(outboxReducer(s, { ...enq("r1", 2), dedupeKey: "k1" }), s, "dedupeKey collision")
  assert.equal(outboxReducer(s, { ...enq("r1", 2), cid: "c1" }), s)
  // Retry replacement ids must not collide with existing entries either
  const failed = reduce(s, enq("r1", 2), { type: "replay", roomId: "r1", cid: "c1" }, { type: "fail", roomId: "r1", cid: "c1", error: "x" })
  assert.equal(outboxReducer(failed, { type: "retry", roomId: "r1", cid: "c1", nextCid: "c2", nextDedupeKey: "kn" }), failed)
  assert.equal(outboxReducer(failed, { type: "retry", roomId: "r1", cid: "c1", nextCid: "cn", nextDedupeKey: "k2" }), failed)
})

test("ordered replay: claims head only, single in-flight per room, advances only after prior finishes", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), enq("r1", 3))
  assert.equal(nextReplay(s, "r1").cid, "c1")
  assert.equal(outboxReducer(s, { type: "replay", roomId: "r1", cid: "c2" }), s, "cannot claim past head")
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  assert.deepEqual(statuses(s, "r1"), ["c1:replaying", "c2:queued", "c3:queued"])
  assert.equal(nextReplay(s, "r1"), null, "returns null while c1 is in flight")
  assert.equal(outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" }), s, "cannot re-claim an already claimed entry")
  s = outboxReducer(s, { type: "delivered", roomId: "r1", cid: "c1" })
  assert.equal(nextReplay(s, "r1").cid, "c2")
})

test("replay loop: sends both entries once in order, then clears outbox and removes room key", async () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  const sent = []
  const done = await drain(s, "r1", async (entry) => void sent.push([entry.cid, entry.dedupeKey, entry.text]))
  assert.deepEqual(sent, [["c1", "k1", "Message 1"], ["c2", "k2", "Message 2"]])
  assert.deepEqual(done.byRoom, {})
  assert.equal(outboxSize(done), 0)
})

test("replay failure: stays in place marked failed (with reason / unknown), subsequent entries still send; fail only applies to replaying", async () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), enq("r1", 3))
  const sent = []
  const done = await drain(s, "r1", async (entry) => {
    sent.push(entry.cid)
    if (entry.cid === "c1") throw Object.assign(new Error("Session no longer exists"), { code: "no_room" })
    if (entry.cid === "c3") throw Object.assign(new Error("No response"), { code: "result_unknown" })
  })
  assert.deepEqual(sent, ["c1", "c2", "c3"], "each entry sent once")
  const list = outboxOf(done, "r1")
  assert.deepEqual(list.map((e) => [e.cid, e.status, e.error, e.unknown]), [
    ["c1", "failed", "Session no longer exists", undefined],
    ["c3", "failed", "No response", true],
  ])
  assert.equal(nextReplay(done, "r1"), null, "failed entries are not auto-replayed")
  assert.equal(outboxReducer(done, { type: "fail", roomId: "r1", cid: "c1", error: "again" }), done)
})

test("offline error: requeues at head unchanged with same cid for next replay", async () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  const done = await drain(s, "r1", async () => {
    throw Object.assign(new Error("Connection unavailable"), { code: "offline" })
  })
  assert.deepEqual(statuses(done, "r1"), ["c1:queued", "c2:queued"])
  assert.equal(nextReplay(done, "r1").cid, "c1")
})

test("retry: failed -> queued in place with new cid + dedupeKey; queued / replaying cannot retry", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), { type: "replay", roomId: "r1", cid: "c1" }, { type: "fail", roomId: "r1", cid: "c1", error: "x", unknown: true })
  assert.equal(outboxReducer(s, { type: "retry", roomId: "r1", cid: "c2", nextCid: "n2", nextDedupeKey: "nk2" }), s, "queued cannot retry")
  const retry = { type: "retry", roomId: "r1", cid: "c1", nextCid: "n1", nextDedupeKey: "nk1" }
  assert.equal(outboxReducer(s, retry), s, "unconfirmed sends require explicit review")
  s = outboxReducer(s, { ...retry, reviewed: true })
  const [first] = outboxOf(s, "r1")
  assert.deepEqual(first, { cid: "n1", dedupeKey: "nk1", roomId: "r1", text: "Message 1", at: 1001, status: "queued" }, "error cleared and old cid gone")
  assert.equal(nextReplay(s, "r1").cid, "n1")
})

test("cancel: queued / failed can be canceled, replaying cannot; canceling last entry removes room key", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), enq("r1", 3), { type: "replay", roomId: "r1", cid: "c1" })
  assert.equal(outboxReducer(s, { type: "cancel", roomId: "r1", cid: "c1" }), s, "replaying cannot cancel")
  s = outboxReducer(s, { type: "cancel", roomId: "r1", cid: "c2" })
  assert.deepEqual(statuses(s, "r1"), ["c1:replaying", "c3:queued"])
  s = reduce(s, { type: "fail", roomId: "r1", cid: "c1", error: "x" }, { type: "cancel", roomId: "r1", cid: "c1" }, { type: "cancel", roomId: "r1", cid: "c3" })
  assert.deepEqual(s.byRoom, {})
  assert.equal(outboxReducer(s, { type: "cancel", roomId: "r1", cid: "nope" }), s)
})

test("per-room isolation: actions affect only the target room; rooms queue and replay independently", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r2", 2), enq("r1", 3))
  assert.deepEqual(outboxOf(s, "r1").map((e) => e.cid), ["c1", "c3"])
  assert.deepEqual(outboxOf(s, "r2").map((e) => e.cid), ["c2"])
  assert.deepEqual(outboxOf(s, "r3"), [])
  assert.deepEqual(outboxOf(s, null), [])
  assert.equal(outboxReducer(s, { type: "cancel", roomId: "r1", cid: "c2" }), s, "cannot cancel another room's cid")
  assert.equal(outboxReducer(s, { type: "replay", roomId: "r2", cid: "c1" }), s)
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  assert.equal(nextReplay(s, "r2").cid, "c2", "r1 in flight does not block r2")
})

test("persistence: serialize -> parse round-trips cleanly; empty outbox deletes key; write failure returns false", () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r2", 2), { type: "replay", roomId: "r1", cid: "c1" }, { type: "fail", roomId: "r1", cid: "c1", error: "x", unknown: true })
  assert.deepEqual(parseOutbox(serializeOutbox(s)), s)
  const storage = memoryStorage()
  assert.equal(saveOutbox(storage, s), true)
  assert.ok(storage.data.has(OUTBOX_STORAGE_KEY))
  assert.deepEqual(loadOutbox(storage), s)
  assert.equal(saveOutbox(storage, EMPTY_OUTBOX), true)
  assert.equal(storage.data.has(OUTBOX_STORAGE_KEY), false)
  const full = { getItem: () => null, removeItem() {}, setItem() { throw new Error("QuotaExceededError") } }
  assert.equal(saveOutbox(full, s), false)
  assert.equal(saveOutbox(null, s), false)
  assert.deepEqual(loadOutbox(null), EMPTY_OUTBOX)
  assert.deepEqual(loadOutbox({ getItem() { throw new Error("SecurityError") } }), EMPTY_OUTBOX)
})

test("recover: entries left replaying on page close become failed (unknown) and do not auto-resend the same cid", () => {
  const s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), { type: "replay", roomId: "r1", cid: "c1" })
  const restored = parseOutbox(serializeOutbox(s))
  assert.equal(outboxOf(restored, "r1")[0].status, "replaying", "parse itself leaves status intact (another tab may be sending)")
  const recovered = outboxReducer(restored, { type: "recover", now: 1000000, error: "Outcome unknown" })
  assert.deepEqual(outboxOf(recovered, "r1").map((e) => [e.cid, e.status, e.unknown]), [["c1", "failed", true], ["c2", "queued", undefined]])
  assert.equal(nextReplay(recovered, "r1").cid, "c2")
  assert.equal(outboxReducer(recovered, { type: "recover", now: 1000000, error: "x" }), recovered, "no-op when nothing is in flight")
})

test("malformed data: bad JSON, wrong version, wrong types, bad entries, and duplicate cids are dropped without throwing", () => {
  for (const raw of [null, "", "{", "[]", "123", '"x"', '{"v":2,"rooms":{}}', '{"v":1}', '{"v":1,"rooms":[]}', '{"v":1,"rooms":{"r1":"x"}}']) {
    assert.deepEqual(parseOutbox(raw), EMPTY_OUTBOX, String(raw))
  }
  const good = { cid: "c1", dedupeKey: "k1", text: "good", at: 1, status: "queued" }
  const raw = JSON.stringify({
    v: 1,
    rooms: {
      r1: [
        good,
        { ...good, dedupeKey: "k9" }, // duplicate cid
        { ...good, cid: "c9" }, // duplicate dedupeKey
        { ...good, cid: "c2", dedupeKey: "k2", status: "sent" },
        { ...good, cid: "c3", dedupeKey: "k3", text: "   " },
        { ...good, cid: "c4", dedupeKey: "k4", at: "1" },
        { ...good, cid: "bad cid", dedupeKey: "k5" },
        { ...good, cid: "c6", dedupeKey: "k6", text: "x".repeat(100_001) },
        null,
        "str",
        { ...good, cid: "c7", dedupeKey: "k7", status: "failed" }, // fills default error when missing
      ],
      r2: [],
      "": [good],
    },
  })
  const s = parseOutbox(raw)
  assert.deepEqual(Object.keys(s.byRoom), ["r1"])
  assert.deepEqual(outboxOf(s, "r1").map((e) => [e.cid, e.status, e.error]), [["c1", "queued", undefined], ["unconfirmed:k5", "failed", "This saved message has no receipt ID. Check the conversation before sending it again."], ["c7", "failed", "Send failed"]])
  assert.equal(outboxOf(s, "r1")[0].roomId, "r1")
})

test("command channel: outbox replay carries its own dedupeKey, preserved when channel resends the frame", () => {
  const frames = []
  const channel = new CommandChannel({ acceptTimeoutMs: 60_000 })
  channel.attach({ readyState: 1, send: (data) => frames.push(JSON.parse(data)) }, () => ({ deviceId: "pc", accountId: "admin", enc: false }))
  void channel.command("r1", "prompt", { message: "hi", cid: "c1" }, "lost", "ob_k1").catch(() => {})
  void channel.command("r1", "prompt", { cid: "test-241", message: "hi" }).catch(() => {})
  assert.equal(frames[0].dedupeKey, "ob_k1")
  assert.equal(frames[0].args.cid, "c1")
  assert.equal(frames[1].dedupeKey, frames[1].id, "defaults to frame id when omitted (online send path unchanged)")
  channel.disconnected()
  channel.connected("")
  channel.dispose()
})

test("B-3 handoff is not delivery: entry stays awaiting after handoff and blocks nextReplay (ordered single-flight)", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1", owner: "w1" })
  s = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c1", at: 5000, owner: "w1" })
  const [first, second] = outboxOf(s, "r1")
  assert.equal(first.status, "awaiting")
  assert.equal(first.handedAt, 5000)
  assert.equal(second.status, "queued")
  assert.equal(nextReplay(s, "r1"), null, "next entry waits until prior receives device confirmation")
  // handoff only applies to replaying: ignored for queued entries
  const untouched = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c2", at: 6000 })
  assert.equal(outboxOf(untouched, "r1")[1].status, "queued")
})

test("B-3 only device confirmation clears entry: delivered removes awaiting / replaying race / late arrival after timeout", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  s = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c1", at: 5000 })
  s = outboxReducer(s, { type: "delivered", roomId: "r1", cid: "c1" })
  assert.deepEqual(statuses(s, "r1"), ["c2:queued"])
  assert.equal(nextReplay(s, "r1")?.cid, "c2", "next entry replays only after confirmation")
  // Race: confirmation arrives before handoff settles (entry still replaying)
  let race = reduce(EMPTY_OUTBOX, enq("r1", 1))
  race = outboxReducer(race, { type: "replay", roomId: "r1", cid: "c1" })
  race = outboxReducer(race, { type: "delivered", roomId: "r1", cid: "c1" })
  assert.equal(outboxSize(race), 0)
  // Late: sweep marked failed (unknown), then device confirms -> device fact wins, remove
  let late = reduce(EMPTY_OUTBOX, enq("r1", 1))
  late = outboxReducer(late, { type: "replay", roomId: "r1", cid: "c1" })
  late = outboxReducer(late, { type: "handoff", roomId: "r1", cid: "c1", at: 5000 })
  late = outboxReducer(late, { type: "confirm-timeout", roomId: "r1", cid: "c1", error: "Device hasn't confirmed receipt for a long time" })
  assert.equal(outboxOf(late, "r1")[0].status, "failed")
  late = outboxReducer(late, { type: "delivered", roomId: "r1", cid: "c1" })
  assert.equal(outboxSize(late), 0)
  // Unmatched cid leaves other entries untouched
  const other = outboxReducer(s, { type: "delivered", roomId: "r1", cid: "nope" })
  assert.equal(other, s)
})

test("B-3 device-reported failure: delivery-failed becomes failed (keeps text, retryable), not unknown", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1))
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  s = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c1", at: 5000 })
  s = outboxReducer(s, { type: "delivery-failed", roomId: "r1", cid: "c1", error: "pi did not accept this message" })
  const entry = outboxOf(s, "r1")[0]
  assert.equal(entry.status, "failed")
  assert.equal(entry.error, "pi did not accept this message")
  assert.equal(entry.unknown, undefined, "explicit device failure is not an unknown outcome")
  assert.equal(entry.text, "Message 1", "text is preserved")
  // Late failure frame does not overwrite an earlier failure reason
  const again = outboxReducer(s, { type: "delivery-failed", roomId: "r1", cid: "c1", error: "other error" })
  assert.equal(again, s)
  // Can retry with a new cid after failure
  const retried = outboxReducer(s, { type: "retry", roomId: "r1", cid: "c1", nextCid: "c9", nextDedupeKey: "k9" })
  assert.deepEqual(statuses(retried, "r1"), ["c9:queued"])
})

test("B-3 confirmation timeout and recovery: confirm-timeout only affects awaiting; recover marks awaiting as failed (unknown)", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  s = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c1", at: 5000 })
  const timed = outboxReducer(s, { type: "confirm-timeout", roomId: "r1", cid: "c1", error: "Device hasn't confirmed receipt of this message for a long time" })
  const entry = outboxOf(timed, "r1")[0]
  assert.equal(entry.status, "failed")
  assert.equal(entry.unknown, true)
  assert.equal(entry.handedAt, undefined, "handedAt cleared once settled")
  // confirm-timeout does not affect queued entries
  const noop = outboxReducer(timed, { type: "confirm-timeout", roomId: "r1", cid: "c2", error: "x" })
  assert.equal(noop, timed)
  // Page reopen: awaiting is settled as unknown just like replaying
  const recovered = outboxReducer(s, { type: "recover", now: 1000000, error: "Page closed during last send; outcome unknown. Check the session before retrying." })
  assert.equal(outboxOf(recovered, "r1")[0].status, "failed")
  assert.equal(outboxOf(recovered, "r1")[0].unknown, true)
  assert.ok(OUTBOX_DELIVERY_CONFIRM_MS >= 60_000, "confirmation bound is on the order of minutes, not seconds")
})

test("B-3 awaiting cannot be canceled (already handed to device) and round-trips persistence (handedAt preserved; bad value falls back to at)", () => {
  let s = reduce(EMPTY_OUTBOX, enq("r1", 1))
  s = outboxReducer(s, { type: "replay", roomId: "r1", cid: "c1" })
  s = outboxReducer(s, { type: "handoff", roomId: "r1", cid: "c1", at: 5000 })
  assert.equal(outboxReducer(s, { type: "cancel", roomId: "r1", cid: "c1" }), s, "awaiting ignores cancel (cancel in device pending queue)")
  const storage = memoryStorage()
  assert.equal(saveOutbox(storage, s), true)
  const back = loadOutbox(storage)
  assert.deepEqual(outboxOf(back, "r1").map((e) => [e.status, e.handedAt]), [["awaiting", 5000]])
  const bad = parseOutbox(JSON.stringify({ v: 1, rooms: { r1: [{ cid: "c1", dedupeKey: "k1", text: "Message 1", at: 1001, status: "awaiting", handedAt: "x" }] } }))
  assert.equal(outboxOf(bad, "r1")[0].handedAt, 1001)
})

test("B-3 useRelay wiring: replay transitions to handoff, delivered/failed events settle outbox, confirmation sweep active", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const replay = relay.slice(relay.indexOf("const replayOutbox = useCallback"), relay.indexOf("const outboxCancel = useCallback"))
  assert.match(replay, /type: "handoff"/, "command success moves to awaiting rather than clearing immediately")
  assert.doesNotMatch(replay, /msg\.cid|type: "sent"/, "no unconfirmed success path")
  assert.match(relay, /case "remote_message_delivered":[\s\S]{0,400}type: "delivered"/, "device delivered frame updates outbox")
  assert.match(relay, /case "remote_message_failed":[\s\S]{0,600}type: "delivery-failed"/, "device failed frame updates outbox")
  assert.match(relay, /outboxFlightExpired\(entry, now\)/, "confirmation timeout sweep exists")
  assert.match(relay, /OUTBOX_DELIVERY_CONFIRM_MS/, "sweep uses model confirmation bound")
})

test("useRelay wiring: enqueues when offline, replays on reconnect, marks failures, supports cancel/retry; empty online outbox uses original path", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const sendText = relay.slice(relay.indexOf("const sendText = useCallback"), relay.indexOf("const replayOutbox = useCallback"))
  const replay = relay.slice(relay.indexOf("const replayOutbox = useCallback"), relay.indexOf("const outboxCancel = useCallback"))
  assert.match(sendText, /if \(offline \|\| backlog\) \{[\s\S]*type: "enqueue"/, "enqueues when offline or outbox has pending items")
  assert.match(sendText, /OFFLINE_SEND_COPY/, "falls back to keeping message in composer if outbox save fails")
  assert.ok(sendText.indexOf('type: "enqueue"') < sendText.indexOf("sendLock.current.acquire(cid)"), "enqueue branch returns before online send path")
  assert.match(replay, /nextReplay\(/)
  assert.match(replay, /type: "replay"[\s\S]*channel\.command\(roomId, plan\.command, args, lostMessageFor\(plan\.command\), entry\.dedupeKey\)/, "claims before sending with entry dedupeKey")
  assert.match(replay, /type: "fail"/)
  assert.match(replay, /type: "requeue"/)
  assert.match(relay, /type: "recover"/, "marks in-flight entries failed on load")
  assert.match(relay, /outbox,\n\s*outboxCancel,\n\s*outboxRetry,/, "exposes outbox / cancel / retry")
})

test("replay delivery plan: once prompt starts a turn in the same round, later entries use busy steer / follow_up (L3 L19)", async () => {
  const { deliveryPlan } = await import("../ui/src/chat/composerTools.ts")
  // Mirrors replayOutbox: busy lags until pi responds, so startedTurn bridges that gap within a replay pass
  const commands = (mode, busy) => {
    let startedTurn = false
    return [1, 2, 3].map(() => {
      const plan = deliveryPlan(mode, busy || startedTurn)
      if (plan.command === "prompt") startedTurn = true
      return plan.command
    })
  }
  assert.deepEqual(commands("auto", false), ["prompt", "steer", "steer"], "second entry does not send prompt while busy")
  assert.deepEqual(commands("follow_up", false), ["prompt", "follow_up", "follow_up"])
  assert.deepEqual(commands("steer", false), ["prompt", "steer", "steer"])
  assert.deepEqual(commands("auto", true), ["steer", "steer", "steer"], "already busy: never sends prompt")
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const replay = relay.slice(relay.indexOf("const replayOutbox = useCallback"), relay.indexOf("const outboxCancel = useCallback"))
  assert.match(replay, /let startedTurn = false/, "resets each replay pass")
  assert.match(replay, /const plan = deliveryPlan\(entry\.mode \?\? sendModeRef\.current, busyRef\.current \|\| startedTurn\)/)
  assert.match(replay, /await channel\.command\([^\n]*\)\n\s*if \(plan\.command === "prompt"\) startedTurn = true/, "marks startedTurn only after send resolves")
})

test("E1/E2 finalFramesOf: validates snapshot finalFrames entries, drops bad ones individually, missing = empty", () => {
  assert.deepEqual(finalFramesOf(undefined), [])
  assert.deepEqual(finalFramesOf(null), [])
  assert.deepEqual(finalFramesOf("nope"), [])
  assert.deepEqual(finalFramesOf([]), [])
  assert.deepEqual(
    finalFramesOf([
      { cid: "c1", disposition: "delivered", at: 123 },
      { cid: "c2", disposition: "failed", at: 456 },
      { cid: "c3", disposition: "failed" },
      { cid: "bad cid!", disposition: "delivered", at: 1 },
      { cid: "c4", disposition: "unknown", at: 1 },
      { cid: "c5", disposition: "bad-result", at: 1 },
      { disposition: "delivered", at: 1 },
      null,
      "x",
    ]),
    [
      { cid: "c1", disposition: "delivered", at: 123 },
      { cid: "c2", disposition: "failed", at: 456 },
      { cid: "c3", disposition: "failed", at: 0 },
      { cid: "c4", disposition: "unknown", at: 1 },
    ],
  )
})

test("E2 wiring: useRelay consumes snapshot finalFrames to settle pending entries; direct awaiting bubbles join the same sweep", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /finalFramesOf\(msg\.finalFrames\)/, "snapshot consumer parses finalFrames")
  assert.match(relay, /applyFinalFrames\(msg, finals\)/, "snapshot handler invokes final-frame reconciliation")
  assert.match(relay, /directAwaitingRef/, "direct awaiting bubbles have a dedicated registry")
  assert.match(relay, /noteDirectAwaiting\(roomId, cid\)/, "registered when direct send is queued by device")
  assert.match(relay, /error: DELIVERY_CONFIRM_TIMEOUT_COPY/, "sweep settles direct bubbles with the same copy as outbox")
})

test("storage failure cannot confirm cancel, claim a replay, or overwrite an unreadable outbox", () => {
  const storage = memoryStorage()
  commitStoredOutbox(storage, enq("r1", 1))
  const before = storage.data.get(OUTBOX_STORAGE_KEY)
  const fail = () => { throw new Error("Storage disabled") }
  assert.equal(commitStoredOutbox({ ...storage, removeItem: fail }, { type: "cancel", roomId: "r1", cid: "c1" }), null)
  assert.equal(commitStoredOutbox({ ...storage, setItem: fail }, { type: "replay", roomId: "r1", cid: "c1", owner: "A" }), null)
  assert.equal(commitStoredOutbox({ ...storage, getItem: fail }, enq("r1", 2)), null)
  assert.equal(storage.data.get(OUTBOX_STORAGE_KEY), before)
  assert.deepEqual(commitStoredOutbox(storage, { type: "cancel", roomId: "r1", cid: "c1" }), EMPTY_OUTBOX)
})

test("opening another tab preserves fresh replay and confirmation windows, then expires abandoned flights", () => {
  const now = 3_600_000
  const recovery = now => ({ type: "recover", now, error: "unknown" })
  const queue = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2))
  const sending = parseOutbox(serializeOutbox(reduce(queue, { type: "replay", roomId: "r1", cid: "c1", owner: "A", at: now })))
  assert.equal(outboxReducer(sending, recovery(now + OUTBOX_CLAIM_MS - 1)), sending)
  assert.equal(nextReplay(sending, "r1"), null)
  const expired = outboxReducer(sending, recovery(now + OUTBOX_CLAIM_MS))
  assert.equal(outboxOf(expired, "r1")[0].unknown, true)
  assert.equal(nextReplay(expired, "r1").cid, "c2")
  const accepted = reduce(sending, { type: "handoff", roomId: "r1", cid: "c1", at: now + 5, owner: "A" })
  assert.equal(outboxReducer(accepted, recovery(now + OUTBOX_DELIVERY_CONFIRM_MS)), accepted)
  assert.equal(nextReplay(accepted, "r1"), null)
  assert.equal(outboxOf(outboxReducer(accepted, recovery(now + 5 + OUTBOX_DELIVERY_CONFIRM_MS)), "r1")[0].unknown, true)
  assert.equal(nextReplay(reduce(accepted, { type: "delivered", roomId: "r1", cid: "c1" }), "r1").cid, "c2")
})

test("deleted rooms cannot replay a queued message or resurrect it on a late receipt", () => {
  const queued = reduce(EMPTY_OUTBOX, enq("r1", 1), enq("r1", 2), enq("r2", 3), enq("r3", 4))
  const sending = reduce(queued, { type: "replay", roomId: "r1", cid: "c1", owner: "A", at: 99 })
  const purged = reduce(sending, { type: "purge", roomIds: new Set(["r1", "r2"]) })
  assert.deepEqual(Object.keys(purged.byRoom), ["r3"])
  assert.equal(nextReplay(purged, "r1"), null)
  assert.equal(nextReplay(purged, "r3").cid, "c4")
  assert.equal(reduce(purged, { type: "handoff", roomId: "r1", cid: "c1", at: 100, owner: "A" }), purged)
})

test("failed cancellation survives same-tab reload, stores only cids and clears on success or logout", () => {
  let value = null
  const storage = {
    get: () => value,
    set: (_key, next) => { value = next; return true },
    remove: () => { value = null },
  }
  const guard = createOutboxCancellationGuard(storage)
  guard.add("c1")
  guard.add("bad id")
  guard.add("c2")
  assert.deepEqual(JSON.parse(value), ["c1", "c2"])
  const afterReload = createOutboxCancellationGuard(storage)
  assert.equal(afterReload.has("c1"), true)
  afterReload.delete("c1")
  assert.deepEqual(JSON.parse(value), ["c2"])
  afterReload.clear()
  assert.equal(value, null)
  value = "{broken"
  const blocked = createOutboxCancellationGuard({ ...storage, set: () => false })
  blocked.add("c3")
  assert.equal(blocked.has("c3"), true)
})

test("live and snapshot host cancellations unblock the FIFO without declaring the item delivered", () => {
  const [final] = finalFramesOf([{ cid: "c1", at: 10, disposition: "canceled" }])
  assert.equal(final?.disposition, "canceled")
  const pending = reduce(EMPTY_OUTBOX, enq("r1",1), enq("r1",2), { type:"replay", roomId:"r1",cid:"c1" })
  const awaiting = reduce(pending, { type:"handoff",roomId:"r1",cid:"c1",at:10 })
  for (const base of [pending,awaiting]) {
    const next=reduce(base,{ type:"canceled",roomId:"r1",cid:final.cid })
    assert.equal(nextReplay(next,"r1").cid,"c2")
    assert.equal(reduce(next,{type:"canceled",roomId:"r1",cid:final.cid}),next)
    assert.equal(reduce(next,{type:"handoff",roomId:"r1",cid:final.cid,at:15}),next)
  }
})

test("device-bound queue isolates copies even when another copy has a pending claim", () => {
  const a = { deviceId:"device-1", accountId:"admin", relayId:"ws://localhost/" };
  const b = { ...a, deviceId:"device-2" };
  const c = { ...a, accountId:"second" };
  const d = { ...a, relayId:"ws://elsewhere/" };
  const enqueue = (target, cid) => ({ type:"enqueue", roomId:"copy", target, cid, dedupeKey:"send-"+cid, text:cid, at:1 });
  const initial = reduce(EMPTY_OUTBOX, enqueue(a,"one"), enqueue(b,"two"), enqueue(c,"three"), enqueue(d,"four"));
  const rows = parseOutbox(serializeOutbox(initial));
  for (const [i, target] of [a,b,c,d].entries()) {
    const visible = outboxOf(rows,"copy",target);
    assert.deepEqual(visible.map(e => e.cid), [["one"],["two"],["three"],["four"]][i]);
  }
  const claim = (target, cid) => ({ type:"replay", target, roomId:"copy", cid, owner:"tab-a", at:500 });
  assert.equal(outboxReducer(rows,claim(b,"one")),rows);
  const first = outboxReducer(rows,claim(a,"one"));
  assert.equal(nextReplay(first,"copy",a),null);
  assert.equal(nextReplay(first,"copy",b)?.cid,"two");
  const purged = outboxReducer(first,{type:"purge",target:b,roomIds:new Set(["copy"])});
  assert.deepEqual(outboxOf(purged,"copy").map(e=>e.cid),["one","three","four"]);
  assert.equal(outboxOf(purged,"copy",null).length,0);
  const malformed = JSON.parse(serializeOutbox(rows));
  malformed.rooms.copy[0].deviceId = false;
  assert.equal(nextReplay(parseOutbox(JSON.stringify(malformed)),"copy",a),null);
});

test("a legacy outbox entry acquires an explicit origin on its first claim and keeps it on retry", () => {
  const target = {deviceId:"d",accountId:"admin",relayId:"ws://example.test/"};
  const claimed = reduce(EMPTY_OUTBOX,
    {type:"enqueue",roomId:"r",text:"legacy",at:1,cid:"old",dedupeKey:"old"},
    {type:"replay",roomId:"r",cid:"old",target,owner:"tab",at:3},
    {type:"fail",roomId:"r",cid:"old",owner:"tab",error:"offline"});
  const wrong = {...target,deviceId:"other"};
  assert.equal(outboxReducer(claimed,{type:"retry",roomId:"r",cid:"old",nextCid:"bad",nextDedupeKey:"bad",target:wrong}),claimed);
  const retry=outboxReducer(claimed,{type:"retry",roomId:"r",cid:"old",nextCid:"new",nextDedupeKey:"new",target});
  assert.equal(nextReplay(retry,"r",wrong),null);
  assert.equal(nextReplay(retry,"r",target)?.cid,"new");
});

test("room command preflight accounts for routing fields and never sends the local relay URL", async () => {
  const {relayStorageId}=await import("../ui/src/relay/sessionTarget.ts");
  assert.equal(relayStorageId("wss://demo:pw@example.test/path/?token=private#data"),"wss://example.test/path/");
  const sent = [];
  const socket={readyState:1,send:x=>sent.push(x)};
  const target={deviceId:"active",accountId:"admin",enc:false,relayId:"wss://example.test/"};
  const channel=new CommandChannel();
  channel.attach(socket,()=>target);
  const request=channel.command("r","prompt",{message:"portable",cid:"m"});
  const actual=JSON.parse(sent[0]);
  assert.equal(actual.expectedDeviceId,"active");
  assert.equal(actual.expectedAccountId,"admin");
  assert.equal("deviceId" in actual,false);
  assert.equal(sent[0].includes("example.test"),false);
  channel.ack({id:actual.id,ok:true});
  await request;
  channel.connected("boot",true,Buffer.byteLength(sent[0])-1);
  assert.equal(channel.acceptsMessage("r","prompt","portable","m"),false);
  channel.dispose();
});

test("logout retries failed deletes before loading and does not wipe a newer entry", () => {
  const local=memoryStorage(),tab=memoryStorage()
  const session={get:tab.getItem,set:(k,v)=>{tab.setItem(k,v);return true},remove:tab.removeItem}
  const old=reduce(EMPTY_OUTBOX,enq("r",1))
  saveOutbox(local,old)
  const blocked={...local,removeItem:key=>{if(key===OUTBOX_STORAGE_KEY)throw new Error("blocked");local.removeItem(key)}}
  assert.equal(createOutboxLoginGuard(()=>blocked,session).logout(),false)
  assert.equal(createOutboxLoginGuard(()=>blocked,session).open(),null)
  assert.deepEqual(JSON.parse(local.getItem(OUTBOX_DISCARD_KEY)),["c1"])
  saveOutbox(local,reduce(old,enq("r",2)))
  assert.deepEqual(outboxOf(loadOutbox(createOutboxLoginGuard(()=>local,session).open()),"r").map(e=>e.cid),["c2"])
  assert.equal(tab.getItem(OUTBOX_DISCARD_KEY),null)
  assert.equal(local.getItem(OUTBOX_DISCARD_KEY),null)
})

test("terminal receipts dominate a stale storage event, replay claim and late handoff without changing other devices", () => {
  const a={deviceId:"A",accountId:"admin",relayId:"ws://test/"}
  let now=2000
  for(const type of ["delivered","canceled","delivery-failed"]) {
    const book=createOutboxReceipts(()=>now)
    const store=memoryStorage()
    const queue=reduce(EMPTY_OUTBOX,{...enq("r",1),target:a},{...enq("r",2),target:a})
    const claim={type:"replay",roomId:"r",cid:"c1",target:a,at:now,owner:"late-tab"}
    const claimed=outboxReducer(queue,claim)
    const handoff={type:"handoff",roomId:"r",cid:"c1",at:now,owner:"late-tab"}
    const awaiting=outboxReducer(claimed,handoff)
    book.note({type,roomId:"r",cid:"c1",error:"offline"},a)
    for(const [base,action] of [[queue,claim],[claimed,handoff],[awaiting,null]]) {
      saveOutbox(store,base)
      const settled=commitStoredOutbox(store,action,book)
      assert.equal(nextReplay(settled,"r",a).cid,"c2")
      assert.deepEqual(outboxOf(settled,"r").map(entry=>entry.status),type==="delivery-failed"?["failed","queued"]:["queued"])
      assert.deepEqual(loadOutbox(store),settled)
      assert.equal(book.reconcile(settled),settled,"an unchanged state must not trigger another write")
    }
    const unrelated=outboxReducer(EMPTY_OUTBOX,{...enq("r",1),target:{...a,deviceId:"B"}})
    assert.equal(book.reconcile(unrelated),unrelated)
    now+=OUTBOX_DELIVERY_CONFIRM_MS
    assert.equal(book.reconcile(queue),queue,"bounded receipt lifetime")
  }
})

test("a receipt batch respects relay, account and device identity, even when room and message IDs are reused", () => {
  const a = { deviceId: "device", accountId: "one", relayId: "ws://example.test/" }
  const book = createOutboxReceipts()
  const store = memoryStorage()
  const first = { type: "delivered", roomId: "r", cid: "c1" }
  const otherTargets = [{ ...a, deviceId: "copy" }, { ...a, accountId: "two" }, { ...a, relayId: "ws://second.test/" }]
  const pending = reduce(EMPTY_OUTBOX, { ...enq("r", 1), target: a }, { type: "replay", roomId: "r", cid: "c1", target: a })
  saveOutbox(store, pending)
  for (const target of otherTargets) {
    book.note(first, target)
    assert.deepEqual(commitStoredOutbox(store, first, book), pending)
  }
  book.noteFrames("r", a, [{ ...first, at: 1, disposition: "failed" }])
  book.noteFrames("r", otherTargets[0], [{ ...first, at: 1, disposition: "canceled" }])
  const failed = commitStoredOutbox(store, null, book)
  assert.equal(outboxOf(failed, "r")[0].status, "failed")
  assert.equal(book.reconcile(failed), failed)
  book.clear()
  assert.equal(book.reconcile(pending), pending)
})

test("queue capacity and delivery mode survive a restart with two copies of the same conversation", () => {
  const a = { deviceId: "one", accountId: "admin", relayId: "wss://a/" }
  const b = { ...a, deviceId: "two" }
  let queue = EMPTY_OUTBOX
  for (let i = 0; i < OUTBOX_ROOM_MAX; i++) queue = outboxReducer(queue, enq("copy", i, { target: a, mode: "steer" }))
  assert.equal(outboxReducer(queue, enq("copy", 90, { target: a })), queue)
  queue = outboxReducer(queue, enq("copy", 91, { target: b, mode: "follow_up" }))
  const saved = parseOutbox(serializeOutbox(queue))
  assert.equal(outboxOf(saved, "copy", a).length, OUTBOX_ROOM_MAX)
  assert.equal(outboxOf(saved, "copy", b).length, 1)
  assert.equal(nextReplay(saved, "copy", b).mode, "follow_up")
  assert.equal(nextReplay(saved, "copy", a).mode, "steer")
})

test("a legacy queue upgrade preserves foreign rows and never automatically replays an unidentified destination", async () => {
  const { completeOutbox, importLegacyQueue, legacyRemainder } = await import("../ui/src/relay/outboxDatabase.ts")
  const origin = { relayId: "wss://a/", deviceId: "home", accountId: "admin" }
  const foreign = { ...origin, relayId: "wss://b/" }
  const rows = [
    { ...origin, cid: "current", dedupeKey: "k-1", text: "one", at: 10, status: "queued" },
    { ...foreign, cid: "other", dedupeKey: "k-2", text: "two", at: 20, status: "queued", extra: { latest: [1,2] } },
    { cid: "older", dedupeKey: "k-3", text: "three", at: 30, status: "queued" },
  ]
  const raw = JSON.stringify({ v: 1, rooms: { same: rows }, meta: "keep" })
  const seen = new Set()
  const source = completeOutbox(raw)
  const result = importLegacyQueue(EMPTY_OUTBOX, source, origin.relayId, seen)
  assert.deepEqual(statuses(result.state, "same"), ["current:queued", "older:failed"])
  assert.deepEqual(JSON.parse(legacyRemainder(raw, result.left)), { v: 1, rooms: { same: [rows[1]] }, meta: "keep" })
  assert.equal(importLegacyQueue(EMPTY_OUTBOX, source, origin.relayId, seen).state, EMPTY_OUTBOX)
  assert.equal(nextReplay(result.state, "same", foreign), null)
  for (const bad of ["{", '{"v":3,"rooms":{}}', '{"v":1,"rooms":[]}', JSON.stringify({ v: 1, rooms: { same: [...rows, rows[1]] } }),
    JSON.stringify({ v: 1, rooms: { same: [{ ...rows[0], mode: "bad" }] } })]) assert.equal(completeOutbox(bad), null)
})

test("a passive queue update may skip only when each room has the same entries in the same order", () => {
  const target = { deviceId: "work", relayId: "ws://local", accountId: "me", accessRevision: "a".repeat(32) }
  const state = reduce(EMPTY_OUTBOX, enq("room", 1, { target }), enq("room", 2, { target }), enq("other", 3))
  const copy = structuredClone(state)
  assert.ok(sameOutbox(state, copy))
  assert.ok(sameOutbox(EMPTY_OUTBOX, { byRoom: {} }))
  assert.equal(sameOutbox(state, EMPTY_OUTBOX), false)
  copy.byRoom.room.reverse()
  assert.equal(sameOutbox(state, copy), false)
  const claim = reduce(state, { type: "replay", roomId: "room", target, cid: "c1", owner: "writer", at: 5040 })
  assert.equal(sameOutbox(state, claim), false)
  const [first, second] = claim.byRoom.room
  assert.equal(first.claim, "writer")
  const changed = update => ({ byRoom: { ...claim.byRoom, room: [{ ...first, ...update }, second] } })
  for (const update of [
    { claim: "replacement" }, { status: "failed", error: "retry" }, { unknown: true }, { claimedAt: 5041 },
    { accessRevision: "b".repeat(32) }, { clearedAt: 8 }, { deviceId: "home" }, { relayId: "ws://elsewhere" },
    { text: "Edited elsewhere" }, { cid: "other" }, { dedupeKey: "another" }, { mode: "steer" },
  ]) {
    assert.equal(sameOutbox(claim, changed(update)), false)
    assert.equal(sameOutbox(changed(update), claim), false)
  }
  const fewer = { byRoom: { ...claim.byRoom, room: [first] } }
  assert.equal(sameOutbox(claim, fewer), false)
  assert.equal(sameOutbox({ byRoom: { constructor: [first] } }, { byRoom: { other: [first] } }), false)
})

test("a burst of peer queue changes needs one outstanding read and a final check, even during the second read", async () => {
  const { queueRefresh } = await import("../ui/src/relay/outboxDatabase.ts")
  const reads = []
  const queue = queueRefresh(() => new Promise(resolve => reads.push(resolve)))
  const done = queue.refresh()
  for (let n = 0; n < 60; n++) void queue.refresh()
  assert.equal(reads.length, 1)
  reads[0]()
  await Promise.resolve()
  assert.equal(reads.length, 2)
  void queue.refresh()
  reads[1]()
  await Promise.resolve()
  assert.equal(reads.length, 3)
  void queue.refresh()
  queue.close()
  reads[2]()
  await done
  await queue.refresh()
  assert.equal(reads.length, 3, "a retired observer cannot reopen the login queue")
})

test("an old database open or close event cannot displace the current queue handle", async () => {
  const { outboxConnection } = await import("../ui/src/relay/outboxDatabase.ts")
  const queue = outboxConnection()
  const make = () => ({ closed: 0, close() { this.closed++ } })
  const first = make(), second = make(), late = make()
  const scope = queue.generation
  queue.keep(first, scope)
  queue.keep(late, scope)
  assert.equal(queue.database, first)
  first.onversionchange()
  assert.equal(first.closed, 1)
  assert.equal(queue.database, undefined)
  queue.keep(late, scope)
  assert.equal(queue.database, undefined)
  queue.keep(second, queue.generation)
  first.onclose()
  assert.equal(queue.database, second)
  assert.equal(second.closed, 0)
  queue.close()
  queue.close()
  assert.equal(second.closed, 1)
  assert.equal(late.closed, 0, "the transaction owning a private connection closes it")
})

test("a locally delayed handoff can only settle the original claim, without resurrecting a final receipt", async () => {
  const { pendingSettlements } = await import("../ui/src/relay/outboxDatabase.ts")
  const { reconcileOutbox } = await import("../ui/src/pi/model/outbox.ts")
  const guard = pendingSettlements()
  const claim = { type: "replay", roomId: "x", cid: "c1", owner: "first" }
  for (const action of [enq("x", 1), claim, { type: "retry", roomId: "x", cid: "c1" }]) guard.note(action)
  assert.deepEqual(guard.snapshot(), [])
  const claimed = reduce(EMPTY_OUTBOX, enq("x", 1), claim)
  guard.note({ type: "handoff", roomId: "x", cid: "c1", owner: "first", at: 3333 })
  const work = guard.snapshot()
  assert.equal(outboxOf(reconcileOutbox(claimed, work[0]), "x")[0].status, "awaiting")
  const newer = reduce(EMPTY_OUTBOX, enq("x", 1), { ...claim, owner: "other" })
  assert.equal(reconcileOutbox(newer, work[0]), newer)
  const done = reduce(claimed, { type: "delivered", roomId: "x", cid: "c1" })
  assert.equal(reconcileOutbox(done, work[0]), done)
  guard.note({ type: "requeue", roomId: "x", cid: "c1", owner: "first" })
  guard.applied(work)
  assert.equal(guard.snapshot()[0].type, "requeue")
  guard.clear()
  assert.equal(guard.snapshot().length, 0)
})

test("cancellation fallback is per-login and text-free across browser tabs", () => {
  const shared = memoryStorage()
  const tab = login => createOutboxCancellationGuard(
    { get: () => null, set: () => false, remove() {} },
    { prefix: login + ":", open: () => shared },
  )
  const a = tab("same")
  a.add("first")
  tab("same").add("second")
  assert.equal(tab("same").has("first"), true)
  assert.equal(tab("different").has("first"), false)
  assert.deepEqual([...shared.data.values()], ["1", "1"])
  tab("same").delete("first")
  assert.equal(tab("same").has("first"), false)
  assert.equal(tab("same").has("second"), true)
})

test("replay uses the committed message, mode and key for the exact owner and destination", () => {
  const target = { deviceId: "laptop", accountId: "admin", relayId: "ws://home/" }
  const original = reduce(EMPTY_OUTBOX, enq("r", 1, { target }))
  const next = nextReplay(original, "r", target)
  const updated = { ...next, mode: "follow_up", text: "Saved in another tab", dedupeKey: "latest" }
  const persisted = { byRoom: { r: [updated] } }
  const result = outboxReducer(persisted, { type: "replay", cid: next.cid, roomId: "r", target, owner: "this-tab", at: 5000 })
  const claimed = claimedOutboxEntry(result, "r", next.cid, "this-tab", target)
  assert.equal(claimed.text, updated.text)
  assert.equal(claimed.mode, updated.mode)
  assert.equal(claimed.dedupeKey, updated.dedupeKey)
  assert.equal(claimedOutboxEntry(result, "r", next.cid, "another-tab", target), null)
  for (const change of [{ deviceId: "other" }, { accountId: "other" }, { relayId: "ws://moved/" }, { clearedAt: 20 }]) {
    assert.equal(claimedOutboxEntry(result, "r", next.cid, "this-tab", { ...target, ...change }), null)
  }
  assert.equal(claimedOutboxEntry(original, "r", next.cid, "this-tab", target), null)
})

test("a saved prompt missing a receipt id stays quarantined until reviewed and explicitly retried", async () => {
  const { completeOutbox, importLegacyQueue, legacyRemainder } = await import("../ui/src/relay/outboxDatabase.ts")
  const target = { deviceId: "work", relayId: "ws://local", accountId: "me", accessRevision: "b".repeat(32) }
  const a = { ...target, dedupeKey: "retained", text: "Check before retry", at: 1, status: "queued" }
  const other = { ...a, dedupeKey: "other", cid: "malformed id", relayId: "ws://other", text: "Other account", extra: true }
  const raw = JSON.stringify({ v: 1, rooms: { old: [a, other] } })
  const entries = completeOutbox(raw)
  assert.ok(entries)
  const { state, left } = importLegacyQueue(EMPTY_OUTBOX, entries, target.relayId, new Set())
  assert.deepEqual(JSON.parse(legacyRemainder(raw, left)).rooms.old, [other])
  const rows = outboxOf(state, "old", target)
  assert.equal(rows.length, 1)
  const [saved] = rows
  assert.equal(saved.text, a.text)
  assert.equal(saved.status, "failed")
  assert.equal(saved.unknown, true)
  assert.equal(nextReplay(state, "old", target), null)
  assert.deepEqual(completeOutbox(serializeOutbox(state)), state)
  const retry = { type: "retry", roomId: "old", target, cid: saved.cid, nextCid: "newCid", nextDedupeKey: "newKey" }
  assert.equal(outboxReducer(state, retry), state)
  const reviewed = outboxReducer(state, { ...retry, reviewed: true })
  assert.equal(nextReplay(reviewed, "old", target).cid, retry.nextCid)
  assert.equal(nextReplay(reviewed, "old", target).text, a.text)
  const handoff = reduce(reviewed, { type: "replay", roomId: "old", target, cid: retry.nextCid },
    { type: "handoff", roomId: "old", cid: retry.nextCid, at: 1200 })
  assert.equal(outboxOf(handoff, "old")[0].status, "awaiting")
  assert.deepEqual(outboxOf(outboxReducer(handoff, { type: "delivered", roomId: "old", cid: retry.nextCid }), "old"), [])
})

test("an uncertain workstation receipt survives reload, blocks automatic retry and yields to a later final verdict", () => {
  const target = { deviceId: "A", accountId: "me", relayId: "ws://local/", accessRevision: "b".repeat(32) }
  const stored = memoryStorage()
  const claim = { type: "replay", roomId: "r", cid: "c1", target, owner: "tab", at: 12 }
  const handoff = { type: "handoff", roomId: "r", cid: "c1", owner: "tab", at: 20 }
  const queued = reduce(EMPTY_OUTBOX, enq("r", 1, { target }))
  const awaiting = reduce(queued, claim, handoff)
  const notice = { type: "delivery-unknown", roomId: "r", cid: "c1" }
  for (const prior of [queued, outboxReducer(queued, claim), awaiting]) {
    for (const disposition of ["failed", "canceled", "delivered"]) {
      const book = createOutboxReceipts(() => 30)
      book.note(notice, target)
      saveOutbox(stored, prior)
      const next = commitStoredOutbox(stored, handoff, book)
      assert.deepEqual(loadOutbox(stored), next)
      const [entry] = outboxOf(next, "r", target)
      assert.ok(entry.unknown)
      assert.equal(entry.status, "failed")
      assert.equal(entry.text, "Message 1")
      assert.equal(nextReplay(next, "r", target), null)
      const retry = { type: "retry", target, roomId: "r", cid: "c1", nextCid: "manual", nextDedupeKey: "next" }
      assert.equal(outboxReducer(next, retry), next)
      assert.equal(nextReplay(outboxReducer(next, { ...retry, reviewed: true }), "r", target).cid, "manual")
      // A newer definitive answer wins, even if a lagging tab then
      // replays the original unknown notification or a prior storage row.
      book.noteFrames("r", target, [{ cid: "c1", disposition, at: 40 }, { cid: "c1", disposition: "unknown", at: 21 }])
      book.note(notice, target)
      for (const base of [next, prior]) {
        const settled = outboxOf(book.reconcile(base), "r", target)
        if (disposition === "failed") {
          assert.equal(settled[0].status, "failed")
          assert.equal(settled[0].unknown, undefined)
        } else assert.deepEqual(settled, [])
      }
    }
  }
})
