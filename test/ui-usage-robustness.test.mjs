// UI usage hardening regressions (pure functions + static wiring; no network or React):
//  - Negative timezone offsets (Americas) pass validation (signed offset);
//  - "Today" derives from snapshot generatedAt + device tz offset rather than viewer browser tz;
//  - Validation failure uses distinct `invalid` reason with error summary and retry instead of "no activity yet";
//  - Per-day isolation drops only malformed days while keeping structural/privacy errors fatal;
//  - Low-risk regressions: invalid calendar dates (2/31), response device check, coverage/snapshot line, 9s timeout, unauth exit.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import {
  USAGE_DROPPED_WARNINGS_MAX,
  USAGE_TZ_OFFSET_MAX,
  isUsageDateKey,
  piUsageEmptySnapshot,
  validateUsageSnapshot,
} from "../ui/src/pi/usage/validate.ts"
import {
  addDaysToDayKey,
  dayKeyDiff,
  dayKeyInOffset,
  isValidDayKey,
  snapshotMomentLabel,
  todayDayKey,
  usageCoverageText,
  usageTodayDayKey,
  weekdayOfDayKey,
} from "../ui/src/pi/usage/format.ts"
import { calendarTarget, heatmapWeekDates, weeklyUsage } from "../ui/src/pi/usage/calendar.ts"
import { USAGE_UNAVAILABLE, usageStatus } from "../ui/src/pi/usage/activityStatus.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { ComputerUsage } from "../ui/src/relay/data/computerUsage.ts"
import { usageDisplay, usageFailure, usageFrameDeviceMatches } from "../ui/src/pi/usage/useUsage.ts"
import { USAGE_REQUEST_TIMEOUT_MS, USAGE_VIEWER_TIMEOUT_MS } from "../ui/src/pi/usage/types.ts"

const usageDay = (date, patch = {}) => ({
  date,
  tokens: { total: 10, input: 8, output: 2, cacheRead: 0, cacheWrite: 0 },
  messages: { user: 1, assistant: 1 },
  sessions: 1,
  ...patch,
})

/** Minimal snapshot skeleton using valid piUsageEmptySnapshot defaults for summary/coverage/cache. */
const snapshotOf = (days, generatedAt = Date.UTC(2026, 9, 27, 4, 0, 0), timezone = { id: "Asia/Shanghai", offsetMinutes: 480 }) => {
  const snapshot = piUsageEmptySnapshot({ deviceId: "dev-usage", generatedAt, timezone })
  snapshot.days = days
  snapshot.range = { firstDay: days[0]?.date ?? null, lastDay: days[days.length - 1]?.date ?? null, days: days.length }
  return snapshot
}

test("negative timezone: Americas -300 passes validation; +/-14h accepted, outside rejected", () => {
  assert.equal(USAGE_TZ_OFFSET_MAX, 840)
  const ny = piUsageEmptySnapshot({ deviceId: "d-ny", generatedAt: Date.UTC(2026, 9, 28, 2, 0, 0), timezone: { id: "America/New_York", offsetMinutes: -300 } })
  const nyChecked = validateUsageSnapshot(ny)
  assert.equal(nyChecked.ok, true, nyChecked.ok ? "" : nyChecked.errors.join("; "))
  for (const offsetMinutes of [-840, -300, 0, 480, 840]) {
    const snapshot = piUsageEmptySnapshot({ timezone: { id: "tz", offsetMinutes } })
    assert.equal(validateUsageSnapshot(snapshot).ok, true, `offsetMinutes=${offsetMinutes} should be valid`)
  }
  for (const offsetMinutes of [-841, 841, -300.5, 480.5, Number.NaN, Infinity]) {
    const snapshot = piUsageEmptySnapshot({ timezone: { id: "tz", offsetMinutes } })
    assert.equal(validateUsageSnapshot(snapshot).ok, false, `offsetMinutes=${offsetMinutes} should be rejected`)
  }
})

test("per-day isolation: drops only malformed day, rebuilds range from survivors, leaves input unmutated", () => {
  const snapshot = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-26", { tokens: { total: -1, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }), usageDay("2026-10-27")])
  const checked = validateUsageSnapshot(snapshot)
  assert.equal(checked.ok, true)
  assert.equal(checked.droppedDays, 1)
  assert.deepEqual(checked.snapshot.days.map((day) => day.date), ["2026-10-25", "2026-10-27"])
  assert.deepEqual(checked.snapshot.range, { firstDay: "2026-10-25", lastDay: "2026-10-27", days: 2 }, "range must match surviving days")
  assert.equal(checked.warnings.length, 1)
  assert.match(checked.warnings[0], /days\[1\]/)
  // Original snapshot is never mutated in place
  assert.equal(snapshot.range.days, 3)
})

test("per-day isolation: drops invalid date/missing field days; all-bad still returns ok with empty days", () => {
  const mixedSnapshot = snapshotOf([usageDay("2026-13-40"), usageDay("2026-10-26", { sessions: -2 }), usageDay("2026-10-27")])
  // range dates themselves must be valid (extensions emit valid range dates)
  mixedSnapshot.range = { firstDay: "2026-10-26", lastDay: "2026-10-27", days: 2 }
  const mixed = validateUsageSnapshot(mixedSnapshot)
  assert.equal(mixed.ok, true, mixed.ok ? "" : mixed.errors.join("; "))
  assert.equal(mixed.droppedDays, 2)
  assert.deepEqual(mixed.snapshot.days.map((day) => day.date), ["2026-10-27"])
  assert.deepEqual(mixed.snapshot.range, { firstDay: "2026-10-27", lastDay: "2026-10-27", days: 1 })

  const allBad = validateUsageSnapshot(snapshotOf([usageDay("2026-10-25", { messages: null }), usageDay("2026-10-26", { sessions: "1" })]))
  assert.equal(allBad.ok, true)
  assert.equal(allBad.droppedDays, 2)
  assert.deepEqual(allBad.snapshot.days, [])
  assert.deepEqual(allBad.snapshot.range, { firstDay: null, lastDay: null, days: 0 })
})

test("per-day isolation does not mask structural/privacy errors: cost key, missing summary, unsorted/duplicate days reject whole snapshot", () => {
  const withCostInDay = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-26", { cost: 0.01 })])
  assert.equal(validateUsageSnapshot(withCostInDay).ok, false, "sensitive key inside day still rejects whole snapshot")

  const noSummary = snapshotOf([usageDay("2026-10-25")])
  delete noSummary.summary
  assert.equal(validateUsageSnapshot(noSummary).ok, false)

  const daysNotArray = snapshotOf([usageDay("2026-10-25")])
  daysNotArray.days = { 0: usageDay("2026-10-25") }
  assert.equal(validateUsageSnapshot(daysNotArray).ok, false)

  const unsorted = snapshotOf([usageDay("2026-10-26"), usageDay("2026-10-25")])
  assert.equal(validateUsageSnapshot(unsorted).ok, false, "ordering is a structural invariant")

  const duplicated = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-25")])
  assert.equal(validateUsageSnapshot(duplicated).ok, false)

  const rangeMismatch = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-26")])
  rangeMismatch.range.days = 3
  assert.equal(validateUsageSnapshot(rangeMismatch).ok, false, "range mismatch with no bad days is structural error")
})

test("per-day warnings are capped: 120 bad days do not emit 120 warning lines", () => {
  const days = []
  for (let i = 0; i < 120; i += 1) {
    const date = new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10)
    days.push(usageDay(date, { tokens: null }))
  }
  const checked = validateUsageSnapshot(snapshotOf(days))
  assert.equal(checked.ok, true)
  assert.equal(checked.droppedDays, 120)
  assert.ok(checked.warnings.length <= USAGE_DROPPED_WARNINGS_MAX + 1, `warnings=${checked.warnings.length}`)
  assert.match(checked.warnings.at(-1), /Another \d+ days/)
})

test("today anchor uses snapshot generatedAt + device offset (handles negative-tz day boundary)", () => {
  assert.equal(dayKeyInOffset(Date.UTC(2026, 9, 28, 2, 0, 0), -300), "2026-10-27", "UTC 10-28 02:00 = NYC 10-27 21:00")
  assert.equal(dayKeyInOffset(Date.UTC(2026, 9, 27, 17, 0, 0), 480), "2026-10-28", "UTC 10-27 17:00 = Shanghai 10-28 01:00")
  assert.equal(dayKeyInOffset(Date.UTC(2026, 9, 27, 4, 0, 0), 480), "2026-10-27")

  const snapshot = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-26")], Date.UTC(2026, 9, 28, 2, 0, 0), { id: "America/New_York", offsetMinutes: -300 })
  assert.equal(usageTodayDayKey(snapshot), "2026-10-27", "device generated on 10-27 -> today is 10-27")
  // Generated time earlier than range.lastDay (clock/tz skew): anchor to lastDay
  assert.equal(
    usageTodayDayKey({ generatedAt: Date.UTC(2026, 9, 20, 2, 0, 0), timezone: { offsetMinutes: -300 }, range: { lastDay: "2026-10-26" } }),
    "2026-10-26",
  )
  // Missing generatedAt: fall back to range.lastDay
  assert.equal(usageTodayDayKey({ range: { lastDay: "2026-10-26" }, days: snapshot.days, timezone: snapshot.timezone }), "2026-10-26")
  // Missing both: fall back to viewer local today
  assert.equal(usageTodayDayKey(null, new Date(2026, 9, 27, 12).getTime()), todayDayKey(new Date(2026, 9, 27, 12).getTime()))
})

test("wiring: page derives today from snapshot; validation failure uses invalid + error summary + retry", () => {
  const page = fs.readFileSync(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.match(page, /const todayKey = usageTodayDayKey\(snapshot\)/, "today must derive from snapshot")
  assert.doesNotMatch(page, /todayDayKey\(\)/, "page must not call viewer browser todayDayKey()")
  assert.equal(USAGE_UNAVAILABLE.invalid.title, "Failed to read usage activity data")
  assert.match(page, /reason === "invalid" && errorSummary/, "degraded state renders error summary")
  assert.match(page, /reason === "timeout" \|\| reason === "invalid"/, "invalid provides retry action")
  assert.match(page, /data-pi-usage-error/)

  const data = { available: true, deviceId: "dev-usage", receivedAt: 100, stale: false }
  const invalid = usageDisplay({ ...data, snapshot: { ...snapshotOf([]), summary: null } }, data.deviceId)
  assert.equal(invalid.reason, "invalid")
  assert.ok(invalid.error.includes("summary"))
  const date = "2026-10-20"
  const skipped = usageDisplay({ ...data, snapshot: snapshotOf([usageDay(date), usageDay("2026-10-21", { sessions: -1 })]) }, data.deviceId)
  assert.deepEqual(skipped.snapshot.days.map(day => day.date), [date])
  assert.ok(skipped.error.includes("Skipped 1"))

})

test("low-risk 25 date validation: rejects 2/31 and non-leap 2/29 instead of normalizing via Date.parse", () => {
  assert.equal(isUsageDateKey("2024-02-29"), true, "leap year 2/29 is valid")
  for (const bad of ["2026-02-29", "2026-02-31", "2026-04-31", "2026-13-01", "2026-00-10", "2026-1-01", "2026-02-31T00:00:00Z"]) {
    assert.equal(isUsageDateKey(bad), false, `${bad} must be invalid`)
    assert.equal(isValidDayKey(bad), false, `format.isValidDayKey(${bad}) must be invalid`)
  }
  // Validator isolates invalid day without discarding valid snapshot
  const badDay = snapshotOf([usageDay("2026-02-31")])
  badDay.range = { firstDay: "2026-02-28", lastDay: "2026-02-28", days: 1 }
  const checked = validateUsageSnapshot(badDay)
  assert.equal(checked.ok, true, checked.ok ? "" : checked.errors.join("; "))
  assert.equal(checked.droppedDays, 1)
  assert.deepEqual(checked.snapshot.days, [])
  assert.deepEqual(checked.snapshot.range, { firstDay: null, lastDay: null, days: 0 })
  // Invalid range date remains a fatal structural error
  const badRange = snapshotOf([usageDay("2026-03-01")])
  badRange.range.firstDay = "2026-02-31"
  assert.equal(validateUsageSnapshot(badRange).ok, false)
  // Date helpers must not silently roll 2/31 into 3/3
  assert.equal(addDaysToDayKey("2026-02-31", 1), "2026-02-31")
  assert.ok(Number.isNaN(dayKeyDiff("2026-02-31", "2026-03-03")))
  assert.ok(Number.isNaN(weekdayOfDayKey("2026-02-31")))
})

test("usage rejects mismatched or absent device IDs, including inside the snapshot", () => {
  assert.equal(usageFrameDeviceMatches({ deviceId: "dev-a" }, "dev-a"), true)
  for (const deviceId of [" dev-a ", "dev-b", undefined, " ", null, 1]) {
    assert.equal(usageFrameDeviceMatches({ deviceId }, "dev-a"), false)
    const frame = { deviceId: "dev-a", available: true, receivedAt: 1, snapshot: { ...snapshotOf([]), deviceId } }
    const result = usageDisplay(frame, "dev-a")
    assert.equal(result.reason, "invalid")
    assert.equal(result.snapshot, null)
  }
})

test("low-risk 23 coverage/snapshot line: range + device-time snapshot + truncation lower-bound hint", () => {
  const snapshot = snapshotOf([usageDay("2026-10-25"), usageDay("2026-10-26")], Date.UTC(2026, 9, 27, 4, 0, 0), { id: "Asia/Shanghai", offsetMinutes: 480 })
  snapshot.coverage.truncated = true
  snapshot.coverage.skippedFiles = 3
  assert.equal(snapshotMomentLabel(snapshot), "2026-10-27 12:00", "generatedAt converted using device tz (+480)")
  assert.equal(snapshotMomentLabel({ generatedAt: Date.UTC(2026, 9, 28, 2, 0, 0), timezone: { offsetMinutes: -300 } }), "2026-10-27 21:00")
  assert.equal(snapshotMomentLabel(null), null)
  const text = usageCoverageText(snapshot)
  assert.match(text, /Data coverage: 2026-10-25 ~ 2026-10-26 \(2 days with records\)/)
  assert.match(text, /Snapshot 2026-10-27 12:00 \(device time\)/)
  assert.match(text, /Scan truncated/)
  assert.match(text, /numbers may be lower bounds only/)
  assert.equal(usageCoverageText(null), null)

  // Future dates included (low-risk 26 visible warning): range end later than device today
  const future = snapshotOf([usageDay("2026-10-26"), usageDay("2026-10-28")], Date.UTC(2026, 9, 27, 4, 0, 0), { id: "Asia/Shanghai", offsetMinutes: 480 })
  assert.match(usageCoverageText(future), /Data includes dates later than today on the device; stats may be inflated/)

  // Page renders this line (not just defined in helper)
  const page = fs.readFileSync(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.match(page, /usageCoverageText\(snapshot\)/)
  assert.match(page, /data-pi-usage-coverage/)
  const css = fs.readFileSync(new URL("../ui/src/pi/usage/usage.css", import.meta.url), "utf8")
  assert.match(css, /\.pi-usage-root \.pi-usage-coverage/)
})

test("the usage deadline belongs to the query client and leaves a one-second relay response margin", () => {
  assert.equal(USAGE_REQUEST_TIMEOUT_MS, 8000)
  assert.equal(USAGE_VIEWER_TIMEOUT_MS, USAGE_REQUEST_TIMEOUT_MS + 1000)
  const hook = fs.readFileSync(new URL("../ui/src/pi/usage/useUsage.ts", import.meta.url), "utf8")
  assert.doesNotMatch(hook, /setTimeout|USAGE_VIEWER_TIMEOUT_MS/)
  assert.match(hook, /return \(\) => controller\.abort\(\)/)
})

test("an unavailable refresh keeps the last verified measurement marked stale until a successful scan", () => {
  const snapshot = snapshotOf([usageDay("2026-10-20")])
  const data = { available: true, deviceId: "dev-usage", receivedAt: 123, stale: false, snapshot }
  const good = usageDisplay(data, "dev-usage")
  for (const reason of ["timeout", "device_offline", "invalid"]) {
    const stale = usageFailure(reason, good)
    assert.equal(stale.stale, true)
    assert.equal(stale.snapshot, snapshot)
    assert.equal(stale.updatedAt, 123)
    assert.equal(stale.reason, reason)
  }
  const empty = usageDisplay({ ...data, snapshot: snapshotOf([]) }, data.deviceId, good)
  assert.deepEqual(empty.snapshot.days, [])
  assert.equal(empty.stale, false)
  assert.equal(usageFailure("no_data", good).snapshot, null)
  assert.equal(usageFailure("device_offline").snapshot, null)
})

test("usage freshness reports real refresh state and distinguishes failed, empty, partial and offline scans", () => {
  const snapshot = snapshotOf([usageDay("2026-10-20")])
  snapshot.coverage.errors = 1
  const good = usageDisplay({ deviceId: "dev-usage", available: true, receivedAt: 123, stale: false, snapshot }, "dev-usage")
  const status = (state, offline = false) => usageStatus(state, "dev-usage", offline)
  assert.equal(status(good).canRefresh, true)
  assert.equal(status(good).warning, null)
  assert.match(status(good).coverage, /Snapshot .*device time/)
  assert.match(status(good).coverage, /lower bounds/)
  assert.equal(status({ ...good, loading: true }).canRefresh, false)
  const timeout = status(usageFailure("timeout", good))
  assert.equal(timeout.canRefresh, true)
  assert.match(timeout.warning, /Read timed out/)
  assert.doesNotMatch(timeout.warning, /offline/i)
  assert.equal(status(usageFailure("device_offline")).warning, null)
  assert.match(status(usageFailure("device_offline")).unavailable.title, /no data/i)
  assert.match(status(good, true).warning, /offline/i)
  assert.equal(status(good, true).canRefresh, false)
  assert.equal(usageStatus(usageFailure("no_data"), null, false).canRefresh, false)
})

test("aggregates outside the schema or representable calendar never replace a previous verified snapshot", () => {
  const data = { deviceId: "dev-usage", available: true, receivedAt: 123, stale: false, snapshot: snapshotOf([]) }
  const good = usageDisplay(data, "dev-usage")
  for (const fields of [{ generatedAt: Number.MAX_SAFE_INTEGER }, { arbitraryPayload: "private" }, { deviceId: undefined }]) {
    const rejected = usageDisplay({ ...data, snapshot: { ...data.snapshot, ...fields } }, data.deviceId, good)
    assert.equal(rejected.reason, "invalid")
    assert.equal(rejected.stale, true)
    assert.equal(rejected.snapshot, good.snapshot)
  }
})

test("usage reopens conditionally within one login and scope and always requests a full manual refresh", async t => {
  const frames = []
  const socket = { readyState: 1, send(raw) { frames.push(JSON.parse(raw)) } }
  const client = new QueryClient()
  t.after(() => client.disconnect())
  const connect = () => client.connect(socket, { acceptsFrame: () => true })
  const answer = data => {
    const frame = frames.at(-1)
    assert.equal(client.receive(socket, { type: "result", op: frame.op, id: frame.id, ok: true, data }), true)
  }
  const deviceId = "dev-usage", accessRevision = "ab".repeat(16)
  const data = { available: true, deviceId, snapshotId: "cd".repeat(16), receivedAt: 123, stale: false, snapshot: snapshotOf([]) }
  const read = () => client.usage.read(deviceId, { accessRevision })
  connect()
  const first = read()
  assert.deepEqual(frames.at(-1).params, { deviceId, accessRevision })
  answer(data)
  const good = await first
  assert.equal(client.usage.peek(deviceId, accessRevision), good)
  assert.equal(client.usage.peek("another", accessRevision), undefined)
  assert.equal(client.usage.peek(deviceId, "12".repeat(16)), undefined)
  const second = read()
  assert.deepEqual(frames.at(-1).params, { deviceId, accessRevision, ifSnapshotId: data.snapshotId })
  const { snapshot, ...version } = data
  answer({ ...version, receivedAt: 124, stale: true, unchanged: true })
  const verified = await second
  assert.equal(verified.snapshot, snapshot)
  assert.equal(verified.stale, true)
  assert.equal(verified.receivedAt, 124)
  assert.equal("unchanged" in verified, false)
  const force = client.usage.read(deviceId, { accessRevision, force: true })
  assert.deepEqual(frames.at(-1).params, { deviceId, accessRevision, force: true })
  answer({ ...data, snapshotId: "ef".repeat(16) })
  assert.equal((await force).snapshotId, "ef".repeat(16))
  client.retireHistory("another")
  assert.ok(client.usage.peek(deviceId, accessRevision))
  client.retireHistory(deviceId)
  assert.equal(client.usage.peek(deviceId, accessRevision), undefined)
  const fresh = read()
  assert.deepEqual(frames.at(-1).params, { deviceId, accessRevision })
  answer(data)
  await fresh
  connect()
  assert.equal(client.usage.peek(deviceId, accessRevision), undefined)
})

test("a conditional hit overtaken by a refresh fetches one full report and never combines mismatched bodies", async () => {
  const requests = []
  const client = new ComputerUsage(params => new Promise(resolve => requests.push({ params, resolve })))
  const deviceId = "dev-usage", accessRevision = "ab".repeat(16)
  const version = { deviceId, available: true, receivedAt: 123, snapshotId: "22".repeat(16), stale: false }
  const saved = { ...version, snapshot: snapshotOf([]) }
  const changed = { ...version, snapshotId: "33".repeat(16), receivedAt: 456, snapshot: snapshotOf([usageDay("2026-10-25")]) }
  const first = client.read(deviceId, { accessRevision })
  requests[0].resolve(saved)
  await first
  const conditional = client.read(deviceId, { accessRevision })
  const refresh = client.read(deviceId, { accessRevision, force: true })
  requests[2].resolve(changed)
  await refresh
  requests[1].resolve({ ...version, unchanged: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 4)
  assert.deepEqual(requests[3].params, { deviceId, accessRevision })
  requests[3].resolve(changed)
  assert.equal((await conditional).snapshot, changed.snapshot)
  assert.equal(client.peek(deviceId, accessRevision), changed)
  const cancelled = client.read(deviceId, { accessRevision })
  client.clear()
  requests[4].resolve({ ...version, unchanged: true })
  await assert.rejects(cancelled, { name: "AbortError" })
  assert.equal(requests.length, 5, "scope retirement must not start an unconditioned read")
  assert.equal(client.peek(deviceId, accessRevision), undefined)
})

test("unverified access and malformed reports cannot seed a usage cache or a misleading retry", async () => {
  const deviceId = "dev-usage", accessRevision = "aa".repeat(16)
  const data = { deviceId, available: true, receivedAt: 123, snapshotId: "11".repeat(16), stale: false, snapshot: snapshotOf([]) }
  const previous = usageDisplay(data, deviceId)
  const access = usageFailure("access", previous)
  assert.equal(access.snapshot, null)
  const status = usageStatus(access, deviceId, false)
  assert.equal(status.canRefresh, false)
  assert.match(status.unavailable.title, /session access/i)
  const client = new ComputerUsage(async () => ({ ...data, snapshot: { ...data.snapshot, summary: null } }))
  assert.equal(usageDisplay(await client.read(deviceId, { accessRevision }), deviceId).reason, "invalid")
  assert.equal(client.peek(deviceId, accessRevision), undefined)
})

test("Monday usage columns and totals agree across New Year, leap day, daylight transitions and device offsets", () => {
  const samples = [
    ["2025-12-31T11:05:00Z", 840, "2026-01-01", "2025-12-29"],
    ["2026-01-01T08:15:00Z", -600, "2025-12-31", "2025-12-29"],
    ["2024-03-01T02:00:00Z", -300, "2024-02-29", "2024-02-26"],
    ["2026-03-08T06:55:00Z", -300, "2026-03-08", "2026-03-02"],
    ["2026-03-08T07:05:00Z", -240, "2026-03-08", "2026-03-02"],
    ["2026-03-09T03:30:00Z", -240, "2026-03-08", "2026-03-02"],
    ["2026-03-09T04:30:00Z", -240, "2026-03-09", "2026-03-09"],
    ["2026-11-01T05:30:00Z", -240, "2026-11-01", "2026-10-26"],
    ["2026-11-01T06:30:00Z", -300, "2026-11-01", "2026-10-26"],
    ["2026-11-02T04:30:00Z", -300, "2026-11-01", "2026-10-26"],
  ]
  for (const [iso, offsetMinutes, date, monday] of samples) {
    const today = usageTodayDayKey({ generatedAt: Date.parse(iso), timezone: { offsetMinutes } })
    assert.equal(today, date)
    const phone = heatmapWeekDates(today, 26)
    const desktop = heatmapWeekDates(today, 52)
    assert.deepEqual(phone, desktop.slice(-26))
    assert.equal(phone.at(-1)[0], monday)
    assert.ok(phone.at(-1).includes(today))
    assert.equal(new Set(desktop.flat()).size, 364)
    const days = [
      usageDay(addDaysToDayKey(monday, -1)), usageDay(monday),
      ...(monday === today ? [] : [usageDay(today)]),
      usageDay(addDaysToDayKey(today, 1)),
    ]
    for (const [metric, unit] of [["tokens", 10], ["messages", 1], ["sessions", 1]]) {
      const weeks = weeklyUsage(days, today, metric, 8)
      assert.deepEqual(weeks, weeklyUsage(days, today, metric, 14).slice(-8))
      assert.deepEqual(weeks.at(-1), { start: monday, end: today, value: unit * (monday === today ? 1 : 2), recorded: true })
      assert.equal(weeks.at(-2).value, unit)
      assert.equal(weeks.at(-3).recorded, false)
    }
  }
  const zero = weeklyUsage([usageDay("2026-03-01", { sessions: 0 })], "2026-03-01", "sessions", 2)
  assert.deepEqual(zero.map(row => [row.value, row.recorded]), [[0, false], [0, true]])
})

test("calendar keys follow visual axes and do not wrap into another week or the future", () => {
  const move = (from, key) => calendarTarget(from, key, "2025-12-22", "2026-01-01")
  assert.equal(move("2026-01-01", "ArrowLeft"), "2025-12-25")
  assert.equal(move("2025-12-25", "ArrowRight"), "2026-01-01")
  assert.equal(move("2026-01-01", "ArrowUp"), "2025-12-31")
  assert.equal(move("2025-12-31", "ArrowDown"), "2026-01-01")
  assert.equal(move("2025-12-26", "ArrowRight"), "2025-12-26")
  assert.equal(move("2025-12-29", "ArrowUp"), "2025-12-29")
  assert.equal(move("2025-12-28", "ArrowDown"), "2025-12-28")
  assert.equal(move("2026-01-01", "Home"), "2025-12-22")
  assert.equal(move("2025-12-22", "End"), "2026-01-01")
  assert.equal(move("2026-01-01", "Tab"), null)
})

test("the history limit and an incomplete scan are independent signals", () => {
  const short = snapshotOf([usageDay("2026-10-26")])
  short.range.hasEarlierDays = true
  assert.equal(validateUsageSnapshot(short).ok, false)
  const full = snapshotOf(Array.from({ length: 400 }, (_, i) => usageDay(addDaysToDayKey("2026-10-26", i - 399))))
  full.range.hasEarlierDays = true
  assert.equal(validateUsageSnapshot(full).ok, true)
  assert.match(usageCoverageText(full), /Earlier activity is outside this date range/)
  assert.doesNotMatch(usageCoverageText(full), /truncated|lower bounds/)
  full.coverage.truncated = true
  assert.match(usageCoverageText(full), /Earlier activity.*Scan truncated.*lower bounds/)
})
