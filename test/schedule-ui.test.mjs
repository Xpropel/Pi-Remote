// Scheduled delivery UI helpers (design D §3.7): pure functions in schedule.ts —
// inbound sanitization, room roster snapshot mapping, cid source labels,
// and status line copy (once / interval / terminal states).
import test from "node:test"
import assert from "node:assert/strict"
import { parseScheduleCid, parseScheduleEntries, parseScheduleTextData, scheduleDisplayText, scheduleMapOfRooms, scheduleSourceLabel, scheduleStatusLine } from "../ui/src/relay/schedule.ts"

const NOW = new Date(2026, 9, 29, 14, 0, 0).getTime() // local 2026-10-29 14:00

function entry(extra = {}) {
  return {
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

test("sanitize (legacy relay compat): accepts full text and derives preview; drops entries with neither", () => {
  const legacy = parseScheduleEntries([entry({ text: "Legacy full text", textPreview: undefined, hasText: undefined })])
  assert.equal(legacy.length, 1)
  assert.equal(legacy[0].text, "Legacy full text")
  assert.equal(legacy[0].textPreview, "Legacy full text", "preview derived from full text so display stays uniform")
  assert.equal(legacy[0].hasText, true)
  assert.equal(scheduleDisplayText(legacy[0]), "Legacy full text")
  assert.deepEqual(parseScheduleEntries([entry({ textPreview: undefined, hasText: undefined })]), [], "missing both text and textPreview -> drop invalid entry")
})

test("on-demand full text response: schedule_text data yields {id, text}, malformed returns null", () => {
  assert.deepEqual(parseScheduleTextData({ id: "sch_0123456789abcdef", text: "Full body text" }), { id: "sch_0123456789abcdef", text: "Full body text" })
  assert.equal(parseScheduleTextData({ id: "bad-id", text: "x" }), null)
  assert.equal(parseScheduleTextData({ id: "sch_0123456789abcdef" }), null)
  assert.equal(parseScheduleTextData(null), null)
  assert.equal(parseScheduleTextData("nope"), null)
})

test("roster snapshot: rooms with schedules enter map; batch without schedules reports seen=false", () => {
  const rooms = [
    { id: "room-a", schedules: [entry()] },
    { id: "room-b", schedules: [] },
    { id: "room-c" },
  ]
  const { map, seen } = scheduleMapOfRooms(rooms)
  assert.equal(seen, true)
  assert.equal(map["room-a"].length, 1)
  assert.deepEqual(map["room-b"], [])
  assert.equal("room-c" in map, false)
  assert.equal(scheduleMapOfRooms([{ id: "room-c" }]).seen, false)
  assert.equal(scheduleMapOfRooms(null).seen, false)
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
  assert.match(scheduleStatusLine(fresh, NOW), /Every 1 hours · Not triggered/)
  assert.equal(scheduleStatusLine(entry({ state: "retired", retireReason: "canceled" }), NOW), "Canceled")
  assert.equal(scheduleStatusLine(entry({ state: "retired", retireReason: "missed" }), NOW), "Invalidated · delivery window missed")
  assert.equal(scheduleStatusLine(entry({ state: "failed", retireReason: "delivery_failed", lastError: "Queue full" }), NOW), "Delivery failed · Queue full")
  assert.equal(
    scheduleStatusLine(entry({ kind: "every", at: undefined, intervalMs: 600000, state: "retired", retireReason: "max_fires", firedCount: 5 }), NOW),
    "Trigger limit reached · 5 times total",
  )
})
