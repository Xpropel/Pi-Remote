// P5.6 offline outbox: outboxReducer, persistence, and useRelay wiring (no browser, no React).
// Node >= 22.18 strips TS types natively so .ts sources are imported directly (same pattern as ui-relay-fixes.test.mjs).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  EMPTY_OUTBOX,
  OUTBOX_DELIVERY_CONFIRM_MS,
  OUTBOX_ROOM_MAX,
  OUTBOX_STORAGE_KEY,
  finalFramesOf,
  loadOutbox,
  nextReplay,
  outboxOf,
  outboxReducer,
  outboxSize,
  parseOutbox,
  saveOutbox,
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

/** Mirrors the useRelay.replayOutbox loop: take next -> claim -> send -> sent / fail / requeue */
async function drain(state, roomId, send) {
  for (;;) {
    const entry = nextReplay(state, roomId)
    if (!entry) return state
    state = outboxReducer(state, { type: "replay", roomId, cid: entry.cid })
    try {
      await send(entry)
      state = outboxReducer(state, { type: "sent", roomId, cid: entry.cid })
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
  s = outboxReducer(s, { type: "sent", roomId: "r1", cid: "c1" })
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
  s = outboxReducer(s, { type: "retry", roomId: "r1", cid: "c1", nextCid: "n1", nextDedupeKey: "nk1" })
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
  const recovered = outboxReducer(restored, { type: "recover", error: "Outcome unknown" })
  assert.deepEqual(outboxOf(recovered, "r1").map((e) => [e.cid, e.status, e.unknown]), [["c1", "failed", true], ["c2", "queued", undefined]])
  assert.equal(nextReplay(recovered, "r1").cid, "c2")
  assert.equal(outboxReducer(recovered, { type: "recover", error: "x" }), recovered, "no-op when nothing is in flight")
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
  assert.deepEqual(outboxOf(s, "r1").map((e) => [e.cid, e.status, e.error]), [["c1", "queued", undefined], ["c7", "failed", "Send failed"]])
  assert.equal(outboxOf(s, "r1")[0].roomId, "r1")
})

test("command channel: outbox replay carries its own dedupeKey, preserved when channel resends the frame", () => {
  const frames = []
  const channel = new CommandChannel({ acceptTimeoutMs: 60_000 })
  channel.attach({ readyState: 1, send: (data) => frames.push(JSON.parse(data)) })
  void channel.command("r1", "prompt", { message: "hi", cid: "c1" }, "lost", "ob_k1").catch(() => {})
  void channel.command("r1", "prompt", { message: "hi" }).catch(() => {})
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
  const recovered = outboxReducer(s, { type: "recover", error: "Page closed during last send; outcome unknown. Check the session before retrying." })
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
  assert.match(replay, /confirmable \? commitOutbox\(\{ type: "handoff"|commitOutbox\(\{ type: "handoff"/, "waits for confirmation only when cid is present")
  assert.match(relay, /case "remote_message_delivered":[\s\S]{0,400}type: "delivered"/, "device delivered frame updates outbox")
  assert.match(relay, /case "remote_message_failed":[\s\S]{0,600}type: "delivery-failed"/, "device failed frame updates outbox")
  assert.match(relay, /type: "confirm-timeout"/, "confirmation timeout sweep exists")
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
  assert.match(replay, /const plan = deliveryPlan\(sendModeRef\.current, busyRef\.current \|\| startedTurn\)/)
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
      { disposition: "delivered", at: 1 },
      null,
      "x",
    ]),
    [
      { cid: "c1", disposition: "delivered", at: 123 },
      { cid: "c2", disposition: "failed", at: 456 },
      { cid: "c3", disposition: "failed", at: 0 },
    ],
  )
})

test("E2 wiring: useRelay consumes snapshot finalFrames to settle pending entries; direct awaiting bubbles join the same sweep", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /finalFramesOf\(msg\.finalFrames\)/, "snapshot consumer parses finalFrames")
  assert.match(relay, /applyFinalFrames\(msg\)/, "snapshot handler invokes final-frame reconciliation")
  assert.match(relay, /directAwaitingRef/, "direct awaiting bubbles have a dedicated registry")
  assert.match(relay, /noteDirectAwaiting\(roomId, cid\)/, "registered when direct send is queued by device")
  assert.match(relay, /error: DELIVERY_CONFIRM_TIMEOUT_COPY/, "sweep settles direct bubbles with the same copy as outbox")
})
