// Scheduled delivery UI helpers (design D §3.7): pure functions in schedule.ts —
// inbound sanitization, room roster snapshot mapping, cid source labels,
// and status line copy (once / interval / terminal states).
import test from "node:test"
import assert from "node:assert/strict"
import { formatDayTime, formatInterval, parseScheduleCid, parseScheduleEntries, scheduleCancelAction, scheduleDisplayText, scheduleMapOfRooms, updateScheduleMap, EMPTY_SCHEDULES, scheduleSourceLabel, scheduleStatusLine } from "../ui/src/relay/schedule.ts"

const NOW = new Date(2026, 9, 29, 14, 0, 0).getTime() // local 2026-10-29 14:00

function entry(extra = {}) {
  const value = {
    id: "sch_0123456789abcdef",
    accountId: "admin",
    roomId: "room-a",
    deviceId: "dev-1",
    textPreview: "Remember weekly report",
    hasText: true,
    segment: "steer",
    kind: "once",
    at: NOW + 60 * 60 * 1000,
    nextAt: NOW + 60 * 60 * 1000,
    firedCount: 0,
    expireAt: NOW + 24 * 60 * 60 * 1000,
    state: "armed",
    createdAt: NOW,
    stateAt: NOW,
    ...extra,
  }
  if (extra.kind === "every" && !extra.at) delete value.at
  return value
}

test("sanitize: accepts valid entries, drops malformed shapes and missing once/every fields", () => {
  const ok = parseScheduleEntries([entry()])
  assert.equal(ok.length, 1)
  assert.equal(ok[0].text, undefined, "new relay list shape omits full text field")
  assert.equal(ok[0].textPreview, "Remember weekly report")
  assert.equal(ok[0].hasText, true)
  assert.equal(scheduleDisplayText(ok[0]), "Remember weekly report")
  assert.deepEqual(parseScheduleEntries([entry({ id: "bad-id" })]), [])
  assert.deepEqual(parseScheduleEntries([entry({ state: "flying" })]), [])
  assert.deepEqual(parseScheduleEntries([entry({ at: undefined })]), [], "once missing at is dropped")
  assert.deepEqual(parseScheduleEntries([entry({ kind: "every", at: undefined, intervalMs: undefined })]), [], "every missing intervalMs is dropped")
  const every = parseScheduleEntries([entry({ kind: "every", at: undefined, intervalMs: 1200000 })])
  assert.equal(every.length, 1)
  assert.deepEqual(parseScheduleEntries("nope"), [])
  assert.deepEqual(parseScheduleEntries(null), [])
})

test("roster metadata forbids full bodies, unrecognized fields and mixed timing", () => {
  assert.deepEqual(parseScheduleEntries([entry({ text: "Full message" })]), [])
  assert.deepEqual(parseScheduleEntries([entry({ creationKey: "never public" })]), [])
  assert.deepEqual(parseScheduleEntries([entry({ textPreview: undefined, hasText: undefined })]), [])
  assert.deepEqual(parseScheduleEntries([entry({ kind: "every", intervalMs: 60000, at: NOW })]), [])
})

test("roster snapshot: rooms with schedules enter map; batch without schedules reports seen=false", () => {
  const rooms = [
    { id: "room-a", accountId: "admin", deviceId: "dev-1", schedules: [
      entry(), entry({ accountId: "other" }), entry({ deviceId: "other" }), entry({ roomId: "other" }),
    ] },
    { id: "room-b", schedules: [] },
    { id: "room-c" },
  ]
  const { map, seen } = scheduleMapOfRooms(rooms)
  assert.equal(seen, true)
  assert.equal(map["room-a"].length, 1)
  assert.equal("room-b" in map, false)
  assert.equal("room-c" in map, false)
  assert.equal(scheduleMapOfRooms([{ id: "room-c" }]).seen, false)
  assert.equal(scheduleMapOfRooms(null).seen, false)
})

test("large idle rosters share an empty projection and special room ids act as ordinary keys", () => {
  const rooms = Array.from({ length: 10000 }, (_, n) => ({ id: "room-" + n, schedules: [] }))
  const { seen, map } = scheduleMapOfRooms(rooms)
  assert.ok(seen)
  assert.equal(map, EMPTY_SCHEDULES)
  assert.equal(updateScheduleMap(map, "missing", []), map)
  for (const roomId of ["constructor", "__proto__", "toString"]) {
    const list = [entry({ roomId })]
    const added = updateScheduleMap(map, roomId, list)
    assert.equal(added[roomId], list)
    assert.equal(map[roomId], undefined)
    assert.equal(updateScheduleMap(added, roomId, [])[roomId], undefined)
    assert.equal(Object.getPrototypeOf(added), null)
  }
})

test("cid label: sch_<id>_<fireNo> parses to 'Scheduled · run N'; normal cids return null", () => {
  assert.deepEqual(parseScheduleCid("sch_0123456789abcdef_3"), { scheduleId: "sch_0123456789abcdef", fireNo: 3 })
  assert.equal(scheduleSourceLabel("sch_0123456789abcdef_3"), "Scheduled · run 3")
  assert.equal(scheduleSourceLabel("q1_abc"), null)
  assert.equal(scheduleSourceLabel(undefined), null)
  assert.equal(parseScheduleCid("sch_0123456789abcdef_0"), null)
})

test("status line: once reports time, interval reports cadence/count/next, terminal states report outcome", () => {
  const at = new Date(2026, 9, 29, 21, 30).getTime()
  assert.equal(scheduleStatusLine(entry({ at, nextAt: at }), NOW), "⏰ Today 21:30 · once · Insert into current turn")
  const tomorrow = new Date(2026, 9, 30, 9, 0).getTime()
  assert.match(scheduleStatusLine(entry({ at: tomorrow, nextAt: tomorrow, segment: "follow_up" }), NOW), /^⏰ Tomorrow 09:00 · once · Send after the turn ends$/)
  const beat = entry({ kind: "every", at: undefined, intervalMs: 20 * 60000, firedCount: 3, nextAt: new Date(2026, 9, 29, 14, 25).getTime() })
  assert.equal(scheduleStatusLine(beat, NOW), "🔁 Every 20 minutes · Triggered 3 times · Next Today 14:25")
  const fresh = entry({ kind: "every", at: undefined, intervalMs: 3600000, firedCount: 0, nextAt: NOW + 3600000 })
  assert.match(scheduleStatusLine(fresh, NOW), /Every hour · Not triggered/)
  assert.equal(scheduleStatusLine(entry({ state: "retired", retireReason: "canceled" }), NOW), "Canceled")
  assert.equal(scheduleStatusLine(entry({ state: "retired", retireReason: "missed" }), NOW), "Invalidated · delivery window missed")
  assert.equal(scheduleStatusLine(entry({ state: "failed", retireReason: "delivery_failed", lastError: "Queue full" }), NOW), "Delivery failed · Queue full")
  assert.equal(
    scheduleStatusLine(entry({ kind: "every", at: undefined, intervalMs: 600000, state: "retired", retireReason: "max_fires", firedCount: 5 }), NOW),
    "Trigger limit reached · 5 times total",
  )
})

test("schedule labels use singular units and local calendar days at both daylight saving boundaries", () => {
  assert.equal(formatInterval(60000), "Every minute")
  assert.equal(formatInterval(3600000), "Every hour")
  assert.equal(formatInterval(7200000), "Every 2 hours")
  const once = entry({ kind: "every", intervalMs: 60000, firedCount: 1 })
  assert.match(scheduleStatusLine(once, NOW), /Triggered once/)
  assert.equal(scheduleStatusLine({ ...once, state: "retired", retireReason: "max_fires" }, NOW), "Trigger limit reached · 1 run")
  const previous = process.env.TZ
  try {
    process.env.TZ = "America/New_York"
    for (const [month, day] of [[2, 8], [10, 1]]) {
      const now = new Date(2026, month, day, 9).getTime()
      const next = new Date(2026, month, day + 1, 10).getTime()
      assert.equal(formatDayTime(next, now), "Tomorrow 10:00")
    }
  } finally {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  }
})

test("pending delivery and unsaved cancel do not show misleading terminal status", () => {
  const [queued, unsaved] = parseScheduleEntries([
    entry({ state: "retired", retireReason: "max_fires", deliveryPending: true }),
    entry({ lastError: "Cancellation could not be saved" }),
  ])
  assert.equal(scheduleStatusLine(queued, NOW), "Waiting for delivery confirmation")
  assert.equal(scheduleStatusLine(unsaved, NOW), "Cancellation could not be saved")
})

test("an unknown schedule verdict does not say delivery failed or imply that an interval resumed", () => {
  const [lost,late] = parseScheduleEntries([
    entry({ state:"failed",retireReason:"delivery_failed",deliveryUnknown:true }),
    entry({ state:"retired",retireReason:"confirmed_late" }),
  ])
  assert.equal(scheduleStatusLine(lost,NOW),"Delivery unconfirmed. Check the session before retrying.")
  assert.equal(scheduleStatusLine(late,NOW),"Delivery confirmed late. The schedule remains stopped.")
})

test("recurring pending run shows its pause and distinguishes a stopped timer from a canceled delivery", () => {
  const task=entry({kind:"every",intervalMs:60000,firedCount:1,deliveryPending:true})
  const [waiting,stopped]=parseScheduleEntries([task,{...task,state:"retired",retireReason:"canceled"}])
  assert.equal(scheduleStatusLine(waiting,NOW),"Waiting for delivery confirmation. Further runs are paused.")
  assert.equal(scheduleStatusLine(stopped,NOW),"Timer stopped. The last run may still be in the host queue.")
})

test("a pending recurring run has a distinct stop-timer control, with the message named for screen readers", () => {
  const waiting = entry({ kind: "every", deliveryPending: true })
  assert.equal(scheduleCancelAction(waiting).text, "Stop timer")
  assert.equal(scheduleCancelAction(waiting).label, "Stop timer for Remember weekly report")
  assert.equal(scheduleCancelAction({ ...waiting, deliveryPending: false }).text, "Cancel")
  assert.equal(scheduleCancelAction(entry()).text, "Cancel")
})

test("local schedule minutes reject gaps and preserve both offsets including half-hour transitions", async () => {
  const { localScheduleTimes, toLocalInputValue, utcOffset } = await import("../ui/src/relay/schedule.ts")
  const tz = process.env.TZ
  try {
    for (const [zone, gap, fold, offsets] of [
      ["America/New_York", "2027-03-14T02:30", "2027-11-07T01:30", ["-04:00", "-05:00"]],
      ["Australia/Lord_Howe", "2027-10-03T02:15", "2027-04-04T01:45", ["+11:00", "+10:30"]],
      ["Europe/Berlin", "2027-03-28T02:15", "2027-10-31T02:45", ["+02:00", "+01:00"]],
    ]) {
      process.env.TZ = zone
      assert.deepEqual(localScheduleTimes(gap), [])
      const both = localScheduleTimes(fold)
      assert.deepEqual(both, offsets.map(offset => Date.parse(fold + offset)))
      for (const at of both) {
        assert.equal(toLocalInputValue(at), fold)
        assert.ok(formatDayTime(at, at).includes(utcOffset(at)))
      }
    }
    process.env.TZ = "Asia/Kathmandu"
    assert.deepEqual(localScheduleTimes("2027-04-04T01:45"), [Date.parse("2027-04-04T01:45+05:45")])
    assert.deepEqual(localScheduleTimes("2027-02-30T10:00"), [])
  } finally {
    if (tz === undefined) delete process.env.TZ
    else process.env.TZ = tz
  }
})

test("a held copy remains reviewable and never advertises a future dispatch", () => {
  const [restored] = parseScheduleEntries([entry({ state: "held", kind: "every", intervalMs: 60000 })])
  assert.equal(restored.state, "held")
  assert.match(scheduleStatusLine(restored, NOW), /On hold after restore/)
  assert.equal(scheduleCancelAction(restored).text, "Dismiss")
  assert.equal(scheduleCancelAction(restored).label, "Dismiss restored message: Remember weekly report")
})

test("a pending action keeps its own warning and retry label", () => {
  const warning = "Dismissal could not be saved. This message is still on hold. Try again."
  const [held, running] = parseScheduleEntries([
    entry({ state: "held", pendingAction: "dismiss", lastError: warning }),
    entry({ id: "sch_secondkey", pendingAction: "cancel", lastError: "The timer may still be sent." }),
  ])
  assert.equal(scheduleStatusLine(held, NOW), warning)
  assert.equal(scheduleCancelAction(held).label, "Retry dismissal of Remember weekly report")
  assert.equal(scheduleCancelAction(running).text, "Retry")
  assert.match(scheduleCancelAction(running).label, /Retry cancellation/)
  assert.match(scheduleStatusLine(running, NOW), /may still be sent/)
})
