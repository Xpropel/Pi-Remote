// P10.3 "Usage activity" mock fixture unit tests (task-27 M1):
// 1. All fixture groups must pass arch `usage.activity.v1` contract validation (`validateUsageSnapshot`);
// 2. Determinism: repeated builds are deepEqual, no Math.random/Date.now/wall clock;
// 3. design/realistic: sample numbers + display strings match shared `format.ts`;
// 4. Models 68/24/8, heatmap long-tail buckets, today cell and most-active day tooltip data;
// 5. empty / short / longtail boundaries (zeros, accumulating data, 9 days = 80%, top 4 + other);
// 6. Static JSON snapshots (`.agents/.../usage-fixtures/`) match generator with no sensitive keys;
// 7. Production code never imports fixture JSON; the npm test manifest includes this file.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { execSync } from "node:child_process"
import { fileURLToPath } from "node:url"

import {
  PI_UI_USAGE_FIXTURES,
  PI_UI_USAGE_FIXTURE_IDS,
  PI_UI_USAGE_STATES,
  PI_UI_USAGE_STATE_IDS,
  PI_UI_USAGE_UNAVAILABLE_REASONS,
  PI_UI_USAGE_MOCK_DEVICE_ID,
  PI_UI_USAGE_MOCK_GENERATED_AT,
  PI_UI_USAGE_MOCK_TIMEZONE,
  PI_UI_USAGE_MOCK_TODAY,
  PI_UI_USAGE_MOCK_YEAR_START,
  formatUsageDayLabel,
  piUiUsageFixtureDayKeys,
  piUiUsageFixtureMeta,
  piUiUsageFixtureMetaOf,
  piUiUsageFixtureOf,
  piUiUsageFixtures,
  piUiUsageLast30Of,
  piUiUsageModelDisplayRows,
  piUiUsageStateMetaOf,
  piUiUsageMonthTokensOf,
  piUiUsagePrev30Of,
  piUiUsageYearTokensOf,
} from "../ui/src/pi/dev/usage/index.ts"
import { validateUsageSnapshot } from "../ui/src/pi/usage/validate.ts"
import { addDaysToDayKey, dayKeyDiff, dayKeyRange, formatCount, formatTokenCount, heatmapScaleOf, usageDeltaOf } from "../ui/src/pi/usage/format.ts"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "..")
const REPO_ROOT = (() => {
  try {
    const common = execSync("git rev-parse --git-common-dir", { cwd: ROOT, encoding: "utf8" }).trim()
    return path.dirname(path.resolve(ROOT, common))
  } catch {
    return ROOT
  }
})()
const FIXTURES_DIR = path.join(REPO_ROOT, ".agents/tasks/pi-ui-refs-2026-10-26/usage-fixtures")
const FORBIDDEN_KEYS = new Set(["cost", "content", "cwd", "title", "text", "path", "body", "prompt", "messagesText"])

const collectForbidden = (value, hits = []) => {
  if (Array.isArray(value)) {
    for (const item of value) collectForbidden(item, hits)
    return hits
  }
  if (!value || typeof value !== "object") return hits
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) hits.push(key)
    collectForbidden(child, hits)
  }
  return hits
}

test("all five fixtures pass usage.activity.v1 contract validation", () => {
  assert.deepEqual(PI_UI_USAGE_FIXTURE_IDS, ["design", "realistic", "short", "empty", "longtail"])
  for (const id of PI_UI_USAGE_FIXTURE_IDS) {
    const snapshot = PI_UI_USAGE_FIXTURES[id]
    const result = validateUsageSnapshot(snapshot)
    assert.equal(result.ok, true, `${id} validation failed: ${result.ok ? "" : result.errors.join("; ")}`)
    assert.equal(snapshot.v, "usage.activity.v1")
    assert.equal(snapshot.generatedAt, PI_UI_USAGE_MOCK_GENERATED_AT)
    assert.equal(snapshot.deviceId, PI_UI_USAGE_MOCK_DEVICE_ID)
    assert.deepEqual(snapshot.timezone, PI_UI_USAGE_MOCK_TIMEZONE)
    assert.equal(snapshot.summary.modelsWindowDays, 30)
    assert.equal(snapshot.coverage.source, "pi-sessions")
    for (const day of snapshot.days) {
      assert.equal(day.tokens.total, day.tokens.input + day.tokens.output + day.tokens.cacheRead + day.tokens.cacheWrite)
      for (const value of [day.messages.user, day.messages.assistant, day.sessions, day.tokens.total]) assert.ok(Number.isInteger(value) && value >= 0)
    }
  }
})

test("fixture determinism: repeated builds are deepEqual and generator has no wall clock/randomness", () => {
  const first = piUiUsageFixtures()
  const second = piUiUsageFixtures()
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(first), JSON.stringify(second))
  for (const id of PI_UI_USAGE_FIXTURE_IDS) assert.deepEqual(PI_UI_USAGE_FIXTURES[id], first[id])
  const genSource = fs.readFileSync(path.join(ROOT, "ui/src/pi/dev/usage/generate.ts"), "utf8")
  assert.equal(/Math\.random\s*\(/.test(genSource), false, "generate.ts must not use Math.random()")
  assert.equal(/Date\.now\s*\(/.test(genSource), false, "generate.ts must not use Date.now() (fixed generatedAt)")
})

test("design: visual-diff mockup sample (preserves target numbers, explicitly non-self-consistent)", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.design
  const meta = piUiUsageFixtureMeta().design
  assert.equal(meta.valid, true)
  assert.equal(snapshot.days.length, 365)
  assert.deepEqual(snapshot.range, { firstDay: PI_UI_USAGE_MOCK_YEAR_START, lastDay: PI_UI_USAGE_MOCK_TODAY, days: 365 })
  assert.deepEqual(piUiUsageLast30Of(snapshot), { tokens: 12_600_000, messagesUser: 3_214, sessions: 97, activeDays: 24 })
  assert.deepEqual(piUiUsagePrev30Of(snapshot), { tokens: 9_130_435, messagesUser: 2_870, sessions: 8, activeDays: 8 })
  // Non-self-consistent sample: prior 30d pinned to 9.13M -> annual days sum = 23.5M; design 18.9M kept in designTargets
  assert.equal(piUiUsageYearTokensOf(snapshot), 23_530_435)
  assert.equal(meta.display.tokenDelta, "↑38%")
  assert.deepEqual(meta.designTargets, {
    tokenDeltaText: "↑38%",
    yearTokens: 18_900_000,
    monthShareText: "67%",
    peakTokensText: "214K",
    note: "Design mockup targets (non-self-consistent): referenced by visual diff/verification; daily-derived totals are 23.5M / Oct 54%.",
  })
  assert.deepEqual(snapshot.summary.streaks, { current: 6, longest: 9 })
  assert.equal(piUiUsageMonthTokensOf(snapshot, "2026-10"), 12_600_000)
  // Design sample: peak explicitly overridden to 214K (true daily peak is 1.3M)
  assert.deepEqual(snapshot.summary.peaks.tokens, { date: "2026-10-19", value: 214_000 })
  assert.deepEqual(snapshot.summary.peaks.messages, { date: "2026-10-22", value: 412 })
  const actualPeak = Math.max(...snapshot.days.map((day) => day.tokens.total))
  assert.ok(actualPeak > snapshot.summary.peaks.tokens.value, "design allows summary.peaks to override daily values")
  const today = snapshot.days.find((day) => day.date === PI_UI_USAGE_MOCK_TODAY)
  assert.ok(today && today.sessions > 0, "design must include an active today")
  // Today is inside the last 30 days window
  assert.ok(meta.last30.activeDays === 24)
})


test("realistic: self-consistent data (windows / peaks / year / prior 30d agree)", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.realistic
  const meta = piUiUsageFixtureMeta().realistic
  assert.equal(meta.valid, true)
  assert.equal(snapshot.days.length, 365)
  const last30 = piUiUsageLast30Of(snapshot)
  const prev30 = piUiUsagePrev30Of(snapshot)
  assert.deepEqual(last30, { tokens: 12_600_000, messagesUser: 3_214, sessions: 97, activeDays: 24 })
  assert.deepEqual(prev30, { tokens: 4_500_000, messagesUser: 2_870, sessions: 8, activeDays: 8 })
  assert.deepEqual(meta.last30, last30)
  assert.equal(piUiUsageYearTokensOf(snapshot), 18_900_000)
  assert.equal(piUiUsageMonthTokensOf(snapshot, "2026-10"), 12_600_000)
  assert.ok(piUiUsageYearTokensOf(snapshot) > last30.tokens + prev30.tokens, "annual total must exceed last 30d + prior 30d")
  assert.ok(last30.tokens >= Math.max(...snapshot.days.map((day) => day.tokens.total)), "last 30d total must be >= daily peak")
  const actualPeakTokens = Math.max(...snapshot.days.map((day) => day.tokens.total))
  const actualPeakMessages = Math.max(...snapshot.days.map((day) => day.messages.user))
  assert.deepEqual(snapshot.summary.peaks.tokens, { date: "2026-10-19", value: actualPeakTokens })
  assert.deepEqual(snapshot.summary.peaks.messages, { date: "2026-10-22", value: actualPeakMessages })
  assert.equal(actualPeakMessages, 412)
  // design differs from realistic only in the prior-30d window tokens overridden to 9.13M
  const prevWindow = new Set(dayKeyRange(addDaysToDayKey(PI_UI_USAGE_MOCK_TODAY, -59), addDaysToDayKey(PI_UI_USAGE_MOCK_TODAY, -30)))
  const designDays = PI_UI_USAGE_FIXTURES.design.days
  assert.equal(designDays.length, snapshot.days.length)
  snapshot.days.forEach((day, index) => {
    const other = designDays[index]
    assert.equal(other.date, day.date)
    if (!prevWindow.has(day.date)) assert.deepEqual(other, day, `${day.date} should match realistic outside design prior-30d`)
  })
  assert.equal(meta.display.tokenDelta, "↑180%")
  assert.equal(meta.display.peakTokens?.text, "1.3M")
})

test("design: card/delta/footer display strings match format.ts (peak 214K)", () => {
  const meta = piUiUsageFixtureMeta().design
  assert.equal(meta.display.tokens, "12.6M")
  assert.equal(meta.display.messagesUser, "3,214")
  assert.equal(meta.display.activeDays, "24")
  assert.deepEqual(meta.display.streak, { current: 6, longest: 9 })
  assert.equal(meta.display.tokenDelta, "↑38%")
  assert.equal(meta.display.messageDelta, "↑12%")
  assert.equal(meta.display.yearTokens, "23.5M") // derived from days; mockup target 18.9M is in designTargets
  assert.equal(meta.display.monthTokens, "12.6M")
  assert.equal(meta.display.monthShare, "54%") // derived from days; mockup target 67% is in designTargets
  assert.equal(meta.display.peakTokens?.date, "2026-10-19")
  assert.equal(meta.display.peakTokens?.dayLabel, formatUsageDayLabel("2026-10-19"))
  assert.equal(meta.display.peakTokens?.text, "214K")
  assert.equal(meta.display.mostActiveMessages?.value, 412)
  assert.equal(meta.display.mostActiveMessages?.text, "412")
  assert.equal(meta.display.mostActiveMessages?.sessions, 17)
  assert.equal(formatUsageDayLabel("2026-10-22"), "10/22 · Thu")
  // Matches format.ts directly (guards against drift between UI and mock formatting)
  assert.equal(meta.display.tokens, formatTokenCount(meta.last30.tokens))
  assert.equal(meta.display.messagesUser, formatCount(meta.last30.messagesUser))
  assert.equal(meta.display.tokenDelta, usageDeltaOf(meta.last30.tokens, meta.prev30?.tokens ?? 0).text)
  assert.equal(meta.display.messageDelta, usageDeltaOf(meta.last30.messagesUser, meta.prev30?.messagesUser ?? 0).text)
})

test("design: most-active day tooltip (86.4K / 412 msgs / 17 sessions) + models 68/24/8 + long-tail buckets", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.design
  const day = snapshot.days.find((entry) => entry.date === "2026-10-22")
  assert.ok(day)
  assert.equal(formatTokenCount(day.tokens.total), "86.4K")
  assert.equal(day.messages.user, 412)
  assert.equal(day.sessions, 17)
  const meta = piUiUsageFixtureMeta().design
  assert.deepEqual(
    meta.display.models.map((row) => [row.label, row.pctText]),
    [
      ["step-5-preview", "68%"],
      ["step-3.7-flash", "24%"],
      ["gpt-6.1-sol", "8%"],
    ],
  )
  assert.equal(snapshot.summary.models.reduce((sum, row) => sum + row.tokens, 0), 12_600_000)
  // Heatmap buckets: 365 days = 82 active + 283 empty; today is in level 1-4
  assert.equal(meta.heatmap.positiveDays, 82)
  assert.equal(meta.heatmap.levels[0], 283)
  assert.equal(meta.heatmap.levels.reduce((sum, count) => sum + count, 0), 365)
  assert.ok(meta.heatmap.todayLevel >= 1 && meta.heatmap.todayLevel <= 4)
  assert.equal(piUiUsageFixtureDayKeys(snapshot).length, 365)
})

test("empty: snapshot has zeros, empty arrays, and nulls without throwing", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.empty
  const meta = piUiUsageFixtureMeta().empty
  assert.equal(meta.valid, true)
  assert.equal(snapshot.days.length, 0)
  assert.deepEqual(snapshot.range, { firstDay: null, lastDay: null, days: 0 })
  assert.deepEqual(snapshot.summary.totals, { tokens: 0, messagesUser: 0, messagesAssistant: 0, sessions: 0, activeDays: 0 })
  assert.deepEqual(snapshot.summary.streaks, { current: 0, longest: 0 })
  assert.equal(snapshot.summary.peaks.tokens, null)
  assert.equal(snapshot.summary.peaks.messages, null)
  assert.deepEqual(snapshot.summary.models, [])
  assert.deepEqual(piUiUsageLast30Of(snapshot), { tokens: 0, messagesUser: 0, sessions: 0, activeDays: 0 })
  assert.equal(meta.prev30, null)
  assert.equal(meta.display.tokens, "0")
  assert.equal(meta.display.messagesUser, "0")
  assert.equal(meta.display.tokenDelta, "Accumulating data")
  assert.equal(meta.display.monthShare, "0%")
  assert.deepEqual(meta.heatmap.levels, [0, 0, 0, 0, 0])
  const scale = heatmapScaleOf([], 5)
  assert.deepEqual(scale.thresholds, [])
  assert.equal(scale.bucketOf(0), 0)
})

test("short: <30 days shows Accumulating data, 3-day current streak, 12-day window", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.short
  const meta = piUiUsageFixtureMeta().short
  assert.equal(meta.valid, true)
  assert.equal(snapshot.days.length, 12)
  assert.equal(snapshot.range.days, 12)
  assert.equal(snapshot.range.lastDay, PI_UI_USAGE_MOCK_TODAY)
  assert.equal(meta.prev30, null)
  assert.equal(meta.display.tokenDelta, "Accumulating data")
  assert.equal(meta.display.messageDelta, "Accumulating data")
  assert.deepEqual(snapshot.summary.streaks, { current: 3, longest: 4 })
  assert.equal(meta.display.activeDays, "12")
  // Dates strictly ascending within last 14 days
  const dates = snapshot.days.map((day) => day.date)
  assert.deepEqual(dates, [...dates].sort())
  assert.equal(new Set(dates).size, dates.length)
  const today = snapshot.days.find((day) => day.date === PI_UI_USAGE_MOCK_TODAY)
  assert.ok(today && today.sessions > 0)
})

test("longtail: 9 peak days hold 80% of total + top 4 + Other models merged", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.longtail
  const meta = piUiUsageFixtureMeta().longtail
  assert.equal(meta.valid, true)
  assert.equal(snapshot.days.length, 365)
  const heavy = snapshot.days.filter((day) => day.tokens.total === 1_680_000)
  assert.equal(heavy.length, 9)
  assert.equal(piUiUsageYearTokensOf(snapshot), 18_900_000)
  assert.equal(meta.heatmap.positiveDays, 129) // 120 low-usage days + 9 peak days
  assert.equal(meta.heatmap.levels[0], 236)
  const scale = heatmapScaleOf(snapshot.days.map((day) => day.tokens.total), 5)
  for (const day of heavy) assert.equal(scale.bucketOf(day.tokens.total), 4, `${day.date} should be in top bucket`)
  const display = piUiUsageModelDisplayRows(snapshot.summary.models, 4)
  assert.equal(snapshot.summary.models.length, 8)
  assert.equal(display.length, 5) // top 4 + other
  assert.deepEqual(display.map((row) => row.pctText ?? "").length, 5)
  const other = display[display.length - 1]
  assert.equal(other.other, true)
  assert.equal(other.label, "Other models")
  assert.deepEqual(display.slice(0, 4).map((row) => Math.round(row.share * 100)), [68, 24, 4, 2])
  assert.equal(Math.round(other.share * 100), 2)
})


test("error / unavailable state fixtures: available=false + 5 reasons + capabilityMissing", () => {
  assert.deepEqual(PI_UI_USAGE_STATE_IDS, ["error", "unavailable"])
  assert.deepEqual(PI_UI_USAGE_UNAVAILABLE_REASONS, ["no_data", "device_offline", "unsupported", "timeout", "stale"])
  assert.deepEqual(PI_UI_USAGE_STATES.error, { kind: "error", id: "error", message: "Failed to load usage activity data", retryable: true })
  for (const reason of PI_UI_USAGE_UNAVAILABLE_REASONS) {
    const state = PI_UI_USAGE_STATES.unavailable[reason]
    assert.equal(state.kind, "unavailable")
    assert.equal(state.reason, reason)
    assert.equal(state.capabilityMissing, reason === "unsupported")
    const meta = piUiUsageStateMetaOf("unavailable", reason)
    assert.equal(meta.available, false)
    assert.equal(meta.state, "unavailable")
    assert.equal(meta.reason, reason)
  }
  const errorMeta = piUiUsageStateMetaOf("error")
  assert.equal(errorMeta.state, "error")
  assert.equal(errorMeta.available, false)
  assert.equal(errorMeta.reason, null)
})

test("realistic spans year boundary with partial first/last weeks; date helpers handle leap day (2024-02-29)", () => {
  const snapshot = PI_UI_USAGE_FIXTURES.realistic
  const dates = new Set(snapshot.days.map((day) => day.date))
  assert.ok(dates.has("2025-12-31") && dates.has("2026-01-01"), "must span year boundary")
  assert.ok(dates.has(PI_UI_USAGE_MOCK_YEAR_START) && dates.has(PI_UI_USAGE_MOCK_TODAY))
  const firstWeekday = new Date(`${PI_UI_USAGE_MOCK_YEAR_START}T00:00:00Z`).getUTCDay()
  const lastWeekday = new Date(`${PI_UI_USAGE_MOCK_TODAY}T00:00:00Z`).getUTCDay()
  assert.notEqual(firstWeekday, 1, "first day is not Monday -> partial first week")
  assert.notEqual(lastWeekday, 0, "last day is not Sunday -> partial last week")
  const leap = dayKeyRange("2024-02-28", "2024-03-01")
  assert.deepEqual(leap, ["2024-02-28", "2024-02-29", "2024-03-01"])
  assert.equal(addDaysToDayKey("2024-02-28", 1), "2024-02-29")
  assert.equal(dayKeyDiff("2024-02-28", "2024-03-01"), 2)
})

test("static JSON snapshots match generator with no sensitive fields (when present locally)", (t) => {
  if (!fs.existsSync(FIXTURES_DIR)) {
    t.skip(`${FIXTURES_DIR} not found; generated by dev tooling not included in public repo`)
    return
  }
  const readme = fs.readFileSync(path.join(FIXTURES_DIR, "README.md"), "utf8")
  assert.match(readme, /usage\.activity\.v1/)
  for (const id of PI_UI_USAGE_FIXTURE_IDS) {
    const file = path.join(FIXTURES_DIR, `${id}.json`)
    assert.ok(fs.existsSync(file), `missing ${id}.json`)
    const raw = fs.readFileSync(file, "utf8")
    const parsed = JSON.parse(raw)
    assert.deepEqual(parsed, PI_UI_USAGE_FIXTURES[id], `${id}.json differs from generator (rerun gen-usage-fixtures.mjs)`)
    assert.deepEqual(collectForbidden(parsed), [])
    assert.equal(validateUsageSnapshot(parsed).ok, true)
  }
  const statesFile = path.join(FIXTURES_DIR, "states.json")
  assert.ok(fs.existsSync(statesFile), "missing states.json")
  const states = JSON.parse(fs.readFileSync(statesFile, "utf8"))
  assert.equal(states.error.kind, "error")
  assert.deepEqual(states.unavailable.map((state) => state.reason), [...PI_UI_USAGE_UNAVAILABLE_REASONS])
  assert.deepEqual(collectForbidden(states), [])
})

test("production code does not import usage-fixtures JSON (dev-only generator is the single source)", () => {
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue
        walk(file)
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        const source = fs.readFileSync(file, "utf8")
        if (/(?:from\s*|import\s*\()\s*["'][^"']*usage-fixtures/.test(source)) offenders.push(path.relative(ROOT, file))
      }
    }
  }
  walk(path.join(ROOT, "ui/src"))
  assert.deepEqual(offenders, [])
})


test("production isolation: variants/settings do not reference dev fixtures or overrides; pi/usage does not import pi/dev", () => {
  const offenders = []
  const walk = (dir, forbidden) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue
        walk(file, forbidden)
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        // Scan code only (strip comments to avoid false positives in doc comments)
        const source = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
        for (const pattern of forbidden) {
          if (pattern.test(source)) offenders.push({ file: path.relative(ROOT, file), term: String(pattern) })
        }
      }
    }
  }
  // 1) Product variants must not reference mock fixtures / dev overrides / dev preview
  walk(path.join(ROOT, "ui/src/pi/variants"), [/PI_UI_USAGE_FIXTURES/, /designTargets/, /displayOverrides/, /previewState/, /previewReason/, /devPreview/, /usage-fixtures/])
  // 2) Settings-mounted <UsageActivityPage> must not pass dev-only props
  const mountChecks = []
  for (const file of ["ui/src/components/pi/composer/PiSettingsPage.tsx", "ui/src/pi/settings/pages/UsagePage.tsx", "ui/src/pi/settings/mobile/pages/UsagePage.tsx"]) {
    const full = path.join(ROOT, file)
    if (!fs.existsSync(full)) continue
    const source = fs.readFileSync(full, "utf8")
    for (const match of source.match(/<UsageActivityPage[\s\S]*?\/?>/g) ?? []) {
      if (/snapshot=|displayOverrides=|previewState=|previewReason=/.test(match)) mountChecks.push({ file, tag: match.replace(/\s+/g, " ").slice(0, 160) })
    }
  }
  // 3) Shared product usage module (@/pi/usage) must not import dev mock / fixtures
  walk(path.join(ROOT, "ui/src/pi/usage"), [/pi\/dev\/usage/, /PI_UI_USAGE_FIXTURES/, /designTargets/, /usage-fixtures/, /devPreview/])
  assert.deepEqual(offenders, [])
  assert.deepEqual(mountChecks, [])
})

test("the npm test manifest includes this file (covered by npm test)", () => {
  const suite = JSON.parse(fs.readFileSync(path.join(ROOT, "test/suite.json"), "utf8"))
  assert.ok(suite.parallel.includes("test/pi-ui-usage-mock.test.mjs"))
})

test("fixture lookup fallbacks and meta consistency", () => {
  assert.equal(piUiUsageFixtureOf("nope").id, "realistic")
  assert.equal(piUiUsageFixtureOf("normal").id, "realistic", "legacy alias normal = realistic")
  assert.equal(piUiUsageFixtureOf("sparse").id, "short", "legacy alias sparse = short")
  assert.equal(piUiUsageFixtureOf("empty").snapshot.days.length, 0)
  assert.equal(piUiUsageFixtureMetaOf("empty").display.tokens, "0")
  const metas = piUiUsageFixtureMeta()
  for (const id of PI_UI_USAGE_FIXTURE_IDS) {
    assert.equal(metas[id].valid, true)
    assert.deepEqual(metas[id].validationErrors, [])
    assert.equal(metas[id].id, id)
  }
})
