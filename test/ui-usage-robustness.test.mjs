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
import { usageFrameDeviceMatches } from "../ui/src/pi/usage/useUsage.ts"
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
  assert.match(page, /invalid: \{ title: t\("Failed to read usage activity data"\)/)
  assert.match(page, /reason === "invalid" && errorSummary/, "degraded state renders error summary")
  assert.match(page, /reason === "timeout" \|\| reason === "invalid"/, "invalid provides retry action")
  assert.match(page, /data-pi-usage-error/)

  const hook = fs.readFileSync(new URL("../ui/src/pi/usage/useUsage.ts", import.meta.url), "utf8")
  assert.match(hook, /setReason\("invalid"\)/, "validation failure must set invalid, not no_data")
  assert.doesNotMatch(hook, /setReason\("no_data"\)\s*\n\s*setError\((?:t\()?"Data validation failed/, "validation failure must not pose as empty data")
  assert.match(hook, /usageErrorSummaryOf\(checked\.errors\)/)
  assert.match(hook, /droppedDays > 0 \? usageErrorSummaryOf\(checked\.warnings, checked\.droppedDays\)/)
  assert.match(hook, /setError\(checked\.droppedDays > 0/, "per-day drop keeps summary for page diagnostics")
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

test("low-risk 22 response device check: rejects mismatched deviceId; legacy missing deviceId stays compatible", () => {
  assert.equal(usageFrameDeviceMatches({ deviceId: "dev-a" }, "dev-a"), true)
  assert.equal(usageFrameDeviceMatches({ deviceId: " dev-a " }, "dev-a"), true)
  assert.equal(usageFrameDeviceMatches({ deviceId: "dev-b" }, "dev-a"), false, "wrong device must not render")
  assert.equal(usageFrameDeviceMatches({}, "dev-a"), true, "legacy relay omitting deviceId stays compatible")
  assert.equal(usageFrameDeviceMatches({ deviceId: "  " }, "dev-a"), true, "blank treated as missing")
  assert.equal(usageFrameDeviceMatches({ deviceId: "dev-a" }, "  "), false, "missing requested device does not match")
  const hook = fs.readFileSync(new URL("../ui/src/pi/usage/useUsage.ts", import.meta.url), "utf8")
  assert.match(hook, /usageFrameDeviceMatches\(frame, target\)/, "hook validates response device before displaying")
  assert.match(hook, /Response device does not match requested device/)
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

test("low-risk 24 timeout: viewer cap derives from 8s protocol (9s), no hardcoded 12s", () => {
  assert.equal(USAGE_REQUEST_TIMEOUT_MS, 8000)
  assert.equal(USAGE_VIEWER_TIMEOUT_MS, USAGE_REQUEST_TIMEOUT_MS + 1000)
  assert.ok(USAGE_VIEWER_TIMEOUT_MS < 12_000)
  const hook = fs.readFileSync(new URL("../ui/src/pi/usage/useUsage.ts", import.meta.url), "utf8")
  assert.match(hook, /USAGE_VIEWER_TIMEOUT_MS/, "hook must use shared timeout constant")
  assert.doesNotMatch(hook, /12_?000/, "hook must not hardcode 12s")
  assert.match(hook, /Read timed out \(\$\{Math\.round\(USAGE_VIEWER_TIMEOUT_MS \/ 1000\)\} seconds\)/)
})

test("low-risk 27 unauthenticated never spins forever: resolves to retryable timeout and reruns after auth", () => {
  const hook = fs.readFileSync(new URL("../ui/src/pi/usage/useUsage.ts", import.meta.url), "utf8")
  assert.match(hook, /authed === false[\s\S]*?setTimeout\([\s\S]*?USAGE_VIEWER_TIMEOUT_MS[\s\S]*?setLoading\(false\)[\s\S]*?setReason\("timeout"\)/, "unauth branch has timeout exit")
  assert.match(hook, /Timed out waiting for relay authentication/)
  assert.match(hook, /clearTimeout\(authTimer\)/, "clears timer on auth recovery or unmount")
  // Page offers retry for timeout (existing wiring guard)
  const page = fs.readFileSync(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.match(page, /reason === "timeout" \|\| reason === "invalid"/)
})
