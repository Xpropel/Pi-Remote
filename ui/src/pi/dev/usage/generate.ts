/**
 * P10.3 "Usage activity" mock data generator (**dev-only**, deterministic, no Math.random / wall clock).
 *
 * Imported only by dev galleries / mock harnesses / unit tests; production entrypoints never import this folder or `usage-fixtures/*.json`
 * (those JSON files are static reference snapshots for UI/verification lanes; official mocks use this generator).
 *
 * Contract: `usage.activity.v1` (`UsageSnapshotV1`) in `ui/src/pi/usage/types.ts`.
 * Semantics (aligned with arch `p10-usage-data-plan.md`):
 * - tokens.total = daily sum of assistant `usage.totalTokens` (API volume processed, not "input size");
 * - messages.user counts role=user only; sessions = session files started that day; bucketing uses device local timezone;
 * - contains no sensitive fields like cost/content/cwd/title/path (`validateUsageSnapshot` rejects them).
 *
 * Five fixtures (see `fixtures.ts`):
 * - `design`   : **design diff sample, non-self-consistent** (user decision): keeps exact mockup numbers (12.6M/3,214/24·30/9·6/214K peak/412·17/68·24·8),
 *                with peak explicitly overridden to 214K; "↑38%" and "annual 18.9M · Oct 67%" cannot both hold from one daily series, diff targets 18.9M/67% (see README).
 * - `realistic`: **self-consistent** (for e2e / data correctness): 365-day long tail + today; last 30d 12.6M tokens / 3,214 user messages / 24 active days / streak 9 · current 6;
 *                annual 18.9M, Oct 67%; most active 10-22 = 412 msgs / 17 sessions / 86.4K tokens;
 *                model mix 68% / 24% / 8% (step-5-preview / step-3.7-flash / other).
 * - `empty`    : brand-new user (`piUsageEmptySnapshot`).
 * - `short`    : 12-day sparse series (2 gap days, current streak 3; legacy alias `sparse` preserved).
 * - `longtail` : 365-day extreme long tail (9 peak days = 80%), 8 model rows to verify "Top 4 + Other" rollup.
 */
import {
  addDaysToDayKey,
  dayKeyDiff,
  dayKeyRange,
} from "../../usage/format.ts"
import {
  USAGE_ACTIVITY_VERSION,
  type UsageCoverage,
  type UsageDay,
  type UsageModelSlice,
  type UsagePeak,
  type UsageSnapshotV1,
  type UsageSummary,
} from "../../usage/types.ts"
import { piUsageEmptySnapshot } from "../../usage/validate.ts"

/** Mock "today" (device local day; fixed baseline for screenshots/assertions, never reads system clock) */
export const PI_UI_USAGE_MOCK_TODAY = "2026-10-27"
/** First day of mock history (365-day window: 2025-10-28 -> 2026-10-27) */
export const PI_UI_USAGE_MOCK_YEAR_START = "2025-10-28"
/** Snapshot generatedAt (UTC ms for 2026-10-27 12:00 Asia/Shanghai) */
export const PI_UI_USAGE_MOCK_GENERATED_AT = Date.UTC(2026, 9, 27, 4, 0, 0)
/** Mock device (Pi semantics: MacBook Pro) */
export const PI_UI_USAGE_MOCK_DEVICE_ID = "d-mbp"
/** Device local timezone (matches local day of generatedAt) */
export const PI_UI_USAGE_MOCK_TIMEZONE = { id: "Asia/Shanghai", offsetMinutes: 480 } as const
/** Generator seeds (fixed constants; change seed and resync snapshots if fixture shape changes) */
export const PI_UI_USAGE_MOCK_SEEDS = { normal: 20261027, short: 20261028, longtail: 20261029 } as const
/** Mock coverage.scanMs (real full local scan measured ~162ms; fixed for determinism) */
const MOCK_SCAN_MS = 162

const WINDOW_DAYS = 30
const OCT_START = "2026-10-01"
const OCT_PEAK_DAY = "2026-10-19"
const OCT_MOST_ACTIVE_DAY = "2026-10-22"
const OCT_INACTIVE_DAYS = ["2026-10-10", "2026-10-15", "2026-10-21"] as const
/** Targets for `realistic` (used only inside this generator; tests read expectations from fixtures metadata) */
const NORMAL_TARGETS = {
  yearTokens: 18_900_000,
  windowTokens: 12_600_000,
  windowUserMessages: 3_214,
  windowActiveDays: 24,
  windowSessions: 97,
  streakLongest: 9,
  streakCurrent: 6,
  peakTokens: 1_300_000,
  mostActiveUserMessages: 412,
  mostActiveSessions: 17,
  mostActiveTokens: 86_400,
  /** Prior 30d (2026-08-29..2026-09-27) targets: 4.5M tokens (+180% MoM), 2,870 user messages (+12% MoM) */
  prevTokens: 4_500_000,
  prevUserMessages: 2_870,
} as const

/* ------------------------------------------------------------------------------------------------
 * Core helpers (deterministic)
 * ---------------------------------------------------------------------------------------------- */

/** mulberry32: deterministic PRNG (same family as reference mockup; avoids Math.random) */
export function piUiUsageMulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Allocate integer `total` across `n` buckets by weight (largest-remainder method; sum equals `total` exactly) */
function distributeInt(total: number, weights: readonly number[]): number[] {
  const n = weights.length
  const out = new Array<number>(n).fill(0)
  if (n === 0) return out
  const weightSum = weights.reduce((sum, w) => sum + (Number.isFinite(w) && w > 0 ? w : 0), 0)
  if (weightSum <= 0 || total <= 0) return out
  const raw = weights.map((w) => (total * (Number.isFinite(w) && w > 0 ? w : 0)) / weightSum)
  let assigned = 0
  const remainders: Array<{ index: number; fraction: number }> = []
  for (let i = 0; i < n; i++) {
    out[i] = Math.floor(raw[i])
    assigned += out[i]
    remainders.push({ index: i, fraction: raw[i] - out[i] })
  }
  remainders.sort((a, b) => b.fraction - a.fraction || a.index - b.index)
  for (let k = 0; assigned < total; k = (k + 1) % n) {
    out[remainders[k].index] += 1
    assigned += 1
  }
  return out
}

const roundInt = (value: number): number => Math.max(0, Math.round(value))

/** Token breakdown (input/output/cacheRead/cacheWrite sum exactly to total, all non-negative ints) */
function splitTokens(total: number): UsageDay["tokens"] {
  const safeTotal = roundInt(total)
  const input = roundInt(safeTotal * 0.78)
  const output = roundInt(safeTotal * 0.12)
  const cacheRead = roundInt(safeTotal * 0.08)
  const cacheWrite = Math.max(0, safeTotal - input - output - cacheRead)
  return { total: input + output + cacheRead + cacheWrite, input, output, cacheRead, cacheWrite }
}

function zeroDay(date: string): UsageDay {
  return { date, tokens: splitTokens(0), messages: { user: 0, assistant: 0 }, sessions: 0 }
}

function makeDay(date: string, tokens: number, userMessages: number, assistantMessages: number, sessions: number): UsageDay {
  return {
    date,
    tokens: splitTokens(tokens),
    messages: { user: roundInt(userMessages), assistant: roundInt(assistantMessages) },
    sessions: roundInt(sessions),
  }
}

/** Assistant reply count (mock heuristic: ~4.2x user messages; at least 1 reply when user messages > 0) */
function assistantOf(userMessages: number): number {
  if (userMessages <= 0) return 0
  return roundInt(userMessages * 4.2) + 1
}

function coverageOf(files: number, truncated = false): UsageCoverage {
  return { files, parsedFiles: files, cacheHitFiles: 0, skippedFiles: 0, truncated, errors: 0, scanMs: MOCK_SCAN_MS, source: "pi-sessions" }
}

/** Index days by date key (missing = all-zero blank day for streak/window math) */
function dayMapOf(days: readonly UsageDay[]): Map<string, UsageDay> {
  return new Map(days.map((day) => [day.date, day]))
}

function sumWindow(days: readonly UsageDay[], from: string, to: string): { tokens: number; messagesUser: number; messagesAssistant: number; sessions: number; activeDays: number } {
  const map = dayMapOf(days)
  let tokens = 0
  let messagesUser = 0
  let messagesAssistant = 0
  let sessions = 0
  let activeDays = 0
  for (const date of dayKeyRange(from, to)) {
    const day = map.get(date)
    if (!day) continue
    tokens += day.tokens.total
    messagesUser += day.messages.user
    messagesAssistant += day.messages.assistant
    sessions += day.sessions
    if (day.sessions > 0) activeDays += 1
  }
  return { tokens, messagesUser, messagesAssistant, sessions, activeDays }
}

/** Consecutive active days (anchored at lastDay; calendar continuity uses local days, gaps break streaks) */
function streaksOf(days: readonly UsageDay[]): { current: number; longest: number } {
  if (days.length === 0) return { current: 0, longest: 0 }
  const map = dayMapOf(days)
  const first = days[0].date
  const last = days[days.length - 1].date
  let current = 0
  for (let date = last; date >= first; date = addDaysToDayKey(date, -1)) {
    if ((map.get(date)?.sessions ?? 0) > 0) current += 1
    else break
    if (date === first) break
  }
  let longest = 0
  let run = 0
  for (const date of dayKeyRange(first, last)) {
    if ((map.get(date)?.sessions ?? 0) > 0) {
      run += 1
      if (run > longest) longest = run
    } else run = 0
  }
  return { current, longest }
}

function peaksOf(days: readonly UsageDay[]): { tokens: UsagePeak | null; messages: UsagePeak | null } {
  let tokens: UsagePeak | null = null
  let messages: UsagePeak | null = null
  for (const day of days) {
    if (!tokens || day.tokens.total > tokens.value) tokens = { date: day.date, value: day.tokens.total }
    if (!messages || day.messages.user > messages.value) messages = { date: day.date, value: day.messages.user }
  }
  return { tokens: tokens && tokens.value > 0 ? tokens : null, messages: messages && messages.value > 0 ? messages : null }
}

/** Last-30-day totals (including today) + full-range derived metrics */
function summarize(days: readonly UsageDay[], today: string, models: UsageModelSlice[]): UsageSummary {
  const windowFrom = addDaysToDayKey(today, -(WINDOW_DAYS - 1))
  const totals = sumWindow(days, windowFrom, today)
  const streaks = streaksOf(days)
  const peaks = peaksOf(days)
  return {
    totals: {
      tokens: totals.tokens,
      messagesUser: totals.messagesUser,
      messagesAssistant: totals.messagesAssistant,
      sessions: totals.sessions,
      activeDays: totals.activeDays,
    },
    streaks,
    peaks,
    models: models.map((row) => ({ ...row })).sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model)),
    modelsWindowDays: 30,
  }
}

/** Last-30-day total tokens (denominator for model distribution) */
function windowTokensOf(days: readonly UsageDay[], today: string): number {
  return sumWindow(days, addDaysToDayKey(today, -(WINDOW_DAYS - 1)), today).tokens
}

/** Generate model slices by share (shares must sum to 1; integer rounding preserves exact sum) */
function modelsOf(shares: ReadonlyArray<{ provider: string; model: string; share: number }>, totalTokens: number): UsageModelSlice[] {
  const tokens = distributeInt(totalTokens, shares.map((share) => share.share))
  return shares
    .map((share, index) => ({ provider: share.provider, model: share.model, tokens: tokens[index] }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
}

/* ------------------------------------------------------------------------------------------------
 * realistic: 365-day long tail + today (self-consistent; mockup overrides live in `design` wrapper)
 * ---------------------------------------------------------------------------------------------- */

function buildRealistic(): UsageSnapshotV1 {
  const rnd = piUiUsageMulberry32(PI_UI_USAGE_MOCK_SEEDS.normal)
  const yearDates = dayKeyRange(PI_UI_USAGE_MOCK_YEAR_START, PI_UI_USAGE_MOCK_TODAY)
  const dayMap = new Map<string, UsageDay>(yearDates.map((date) => [date, zeroDay(date)]))

  /* --- October (bulk of last 30d): 24 active days, 12.6M tokens, 3,214 user messages, 97 sessions --- */
  const octDates = dayKeyRange(OCT_START, PI_UI_USAGE_MOCK_TODAY)
  const octInactive = new Set<string>(OCT_INACTIVE_DAYS)
  const octActive = octDates.filter((date) => !octInactive.has(date))
  const fixed = new Map<string, { tokens: number; user: number; sessions: number }>()
  fixed.set(OCT_PEAK_DAY, { tokens: NORMAL_TARGETS.peakTokens, user: 360, sessions: 12 })
  fixed.set(OCT_MOST_ACTIVE_DAY, { tokens: NORMAL_TARGETS.mostActiveTokens, user: NORMAL_TARGETS.mostActiveUserMessages, sessions: NORMAL_TARGETS.mostActiveSessions })
  const flexibleOct = octActive.filter((date) => !fixed.has(date))
  // Tokens: subtract peak day and most-active day first, distribute remainder with long-tail weights (keeps peak day maximum)
  const flexibleTokenTotal = NORMAL_TARGETS.windowTokens - NORMAL_TARGETS.peakTokens - NORMAL_TARGETS.mostActiveTokens
  const flexibleTokenWeights = flexibleOct.map(() => 0.35 + Math.pow(rnd(), 2.4) * 0.65)
  const flexibleTokens = distributeInt(flexibleTokenTotal, flexibleTokenWeights)
  // User messages: pin 10-22 to 412, distribute remaining 2,802 across other 23 days (capped at 380 so it stays below peak)
  const flexibleUserTotal = NORMAL_TARGETS.windowUserMessages - NORMAL_TARGETS.mostActiveUserMessages - 360 // minus 10-19 pinned at 360
  const flexibleUserWeights = flexibleOct.map(() => 0.55 + rnd() * 0.6)
  const flexibleUsers = distributeInt(flexibleUserTotal, flexibleUserWeights).map((value) => Math.min(380, value))
  // Sessions: pin 10-22 to 17, give each of the other 23 days 1 then distribute remainder by weight
  const flexibleSessionTotal = NORMAL_TARGETS.windowSessions - NORMAL_TARGETS.mostActiveSessions - 12 // minus 10-19 pinned at 12
  const sessionBase = flexibleSessionTotal - flexibleOct.length
  const flexibleSessions = distributeInt(sessionBase, flexibleOct.map(() => 0.5 + rnd())).map((value) => value + 1)
  flexibleOct.forEach((date, index) => {
    const tokens = flexibleTokens[index]
    const user = flexibleUsers[index]
    dayMap.set(date, makeDay(date, tokens, user, assistantOf(user), flexibleSessions[index]))
  })
  for (const [date, value] of fixed) dayMap.set(date, makeDay(date, value.tokens, value.user, assistantOf(value.user), value.sessions))

  /* --- Before October (<= 2026-09-27): remaining 6.3M tokens of the year; 9-day peak streak in June --- */
  const preDates = yearDates.filter((date) => date < OCT_START)
  const preActive = new Set<string>()
  // Longest streak: 9 days (2026-06-05..06-13)
  for (let i = 0; i < 9; i++) preActive.add(addDaysToDayKey("2026-06-05", i))
  // Four 8-day streaks (non-adjacent so max stays 9)
  for (const start of ["2025-12-01", "2026-02-10", "2026-04-14", "2026-05-20"]) {
    for (let i = 0; i < 8; i++) preActive.add(addDaysToDayKey(start, i))
  }
  // 8 single days inside the prior 30d window + 9 earlier single days
  for (const date of ["2026-09-01", "2026-09-05", "2026-09-10", "2026-09-14", "2026-09-18", "2026-09-22", "2026-09-25", "2026-09-27"]) preActive.add(date)
  for (const date of ["2025-11-12", "2025-11-28", "2026-01-06", "2026-01-25", "2026-03-08", "2026-03-29", "2026-07-07", "2026-08-02", "2026-08-19"]) preActive.add(date)
  const preActiveDates = preDates.filter((date) => preActive.has(date))
  const prevWindow = new Set(dayKeyRange(addDaysToDayKey(PI_UI_USAGE_MOCK_TODAY, -(WINDOW_DAYS * 2 - 1)), addDaysToDayKey(PI_UI_USAGE_MOCK_TODAY, -WINDOW_DAYS)))
  const prevActiveDates = preActiveDates.filter((date) => prevWindow.has(date))
  const earlyActiveDates = preActiveDates.filter((date) => !prevWindow.has(date))
  // Tokens: prior 30d target 4.5M (+180% MoM; mockup +38% contradicts 12.6M/18.9M, so use self-consistent value here), remaining 1.8M earlier
  const prevTokenWeights = prevActiveDates.map(() => 0.75 + rnd() * 0.6)
  const earlyTokenWeights = earlyActiveDates.map(() => 0.75 + rnd() * 1.2)
  const prevTokens = distributeInt(NORMAL_TARGETS.prevTokens, prevTokenWeights)
  const earlyTokens = distributeInt(NORMAL_TARGETS.yearTokens - NORMAL_TARGETS.windowTokens - NORMAL_TARGETS.prevTokens, earlyTokenWeights)
  // User messages: prior 30d = 2,870 (+12% MoM), earlier = 230
  const prevUsers = distributeInt(NORMAL_TARGETS.prevUserMessages, prevActiveDates.map(() => 0.9 + rnd() * 0.2))
  const earlyUsers = distributeInt(230, earlyActiveDates.map(() => 0.8 + rnd()))
  prevActiveDates.forEach((date, index) => {
    const user = prevUsers[index]
    dayMap.set(date, makeDay(date, prevTokens[index], user, assistantOf(user), 1))
  })
  earlyActiveDates.forEach((date, index) => {
    const user = earlyUsers[index]
    dayMap.set(date, makeDay(date, earlyTokens[index], user, assistantOf(user), 1))
  })

  const days = yearDates.map((date) => dayMap.get(date) ?? zeroDay(date))
  const models = modelsOf(
    [
      { provider: "stepfun", model: "step-5-preview", share: 0.68 },
      { provider: "stepfun", model: "step-3.7-flash", share: 0.24 },
      { provider: "openai", model: "gpt-6.1-sol", share: 0.08 },
    ],
    NORMAL_TARGETS.windowTokens,
  )
  const sessions = days.reduce((sum, day) => sum + day.sessions, 0)
  return {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: PI_UI_USAGE_MOCK_GENERATED_AT,
    deviceId: PI_UI_USAGE_MOCK_DEVICE_ID,
    timezone: { ...PI_UI_USAGE_MOCK_TIMEZONE },
    range: { firstDay: days[0]?.date ?? null, lastDay: days[days.length - 1]?.date ?? null, days: days.length },
    days,
    summary: summarize(days, PI_UI_USAGE_MOCK_TODAY, models),
    coverage: coverageOf(sessions),
    cache: { hit: false, generatedFrom: "full" },
  }
}

/**
 * design: visual diff sample (**non-self-consistent**, user decision). Applies two mockup overrides atop `realistic`:
 * 1) Raises prior 30d tokens to 9,130,435 so UI delta displays "↑38%" (12.6M/9.13M ~= 1.38);
 * 2) Overrides summary.peaks.tokens to 214K (10-19) while the true daily peak stays 1.3M.
 * Intentionally non-self-consistent: raising prior 30d to 9.13M pushes full-year daily sum to 23,530,435; mockup "18.9M / Oct 67%"
 * lives only in fixture metadata/README (designTargets), not derived from days. Diff/verification reference mockup figures.
 */
function buildDesign(): UsageSnapshotV1 {
  const snapshot = buildRealistic()
  const lastDay = snapshot.range.lastDay ?? PI_UI_USAGE_MOCK_TODAY
  const from = addDaysToDayKey(lastDay, -(WINDOW_DAYS * 2 - 1))
  const to = addDaysToDayKey(lastDay, -WINDOW_DAYS)
  const prevDates = new Set(dayKeyRange(from, to))
  const prevActive = snapshot.days.filter((day) => prevDates.has(day.date) && day.sessions > 0)
  const prevTarget = 9_130_435
  const prevWeights = prevActive.map((day) => Math.max(1, day.tokens.total))
  const prevTokens = distributeInt(prevTarget, prevWeights)
  prevActive.forEach((day, index) => {
    day.tokens = splitTokens(prevTokens[index] ?? 0)
  })
  snapshot.summary.peaks = {
    tokens: { date: OCT_PEAK_DAY, value: 214_000 },
    messages: { date: OCT_MOST_ACTIVE_DAY, value: NORMAL_TARGETS.mostActiveUserMessages },
  }
  return snapshot
}

/* ------------------------------------------------------------------------------------------------
 * short: 12-day sparse data (3 gap days; longest streak 4, current streak 3)
 * ---------------------------------------------------------------------------------------------- */

function buildShort(): UsageSnapshotV1 {
  const rnd = piUiUsageMulberry32(PI_UI_USAGE_MOCK_SEEDS.short)
  const windowDates = dayKeyRange(addDaysToDayKey(PI_UI_USAGE_MOCK_TODAY, -14), PI_UI_USAGE_MOCK_TODAY)
  // Gap days: 10-16 / 10-21 / 10-24 -> 12 active days, longest streak 4 (10-17..20), current streak 3 (10-25..27)
  const gaps = new Set(["2026-10-16", "2026-10-21", "2026-10-24"])
  const active = windowDates.filter((date) => !gaps.has(date))
  const tokenWeights = active.map(() => 0.6 + rnd())
  const tokens = distributeInt(42_000, tokenWeights)
  const userWeights = active.map(() => 0.6 + rnd())
  const users = distributeInt(96, userWeights)
  const days = active.map((date, index) => makeDay(date, tokens[index], users[index], assistantOf(users[index]), index % 3 === 0 ? 2 : 1))
  const models = modelsOf(
    [
      { provider: "stepfun", model: "step-5-preview", share: 0.68 },
      { provider: "stepfun", model: "step-3.7-flash", share: 0.32 },
    ],
    days.reduce((sum, day) => sum + day.tokens.total, 0),
  )
  return {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: PI_UI_USAGE_MOCK_GENERATED_AT,
    deviceId: PI_UI_USAGE_MOCK_DEVICE_ID,
    timezone: { ...PI_UI_USAGE_MOCK_TIMEZONE },
    range: { firstDay: days[0]?.date ?? null, lastDay: days[days.length - 1]?.date ?? null, days: days.length },
    days,
    summary: summarize(days, PI_UI_USAGE_MOCK_TODAY, models),
    coverage: coverageOf(days.reduce((sum, day) => sum + day.sessions, 0)),
    cache: { hit: true, generatedFrom: "incremental" },
  }
}

/* ------------------------------------------------------------------------------------------------
 * longtail: 365-day extreme long tail (9 peak days = 80%), 8 model rows (Top 4 + Other regression)
 * ---------------------------------------------------------------------------------------------- */

const LONGTAIL_HEAVY_DAYS = [
  "2025-12-15",
  "2026-01-20",
  "2026-02-18",
  "2026-03-22",
  "2026-04-19",
  "2026-05-24",
  "2026-06-21",
  "2026-08-30",
  "2026-10-05",
] as const
const LONGTAIL_HEAVY_TOKENS = 1_680_000
const LONGTAIL_TOTAL_TOKENS = 18_900_000

function buildLongtail(): UsageSnapshotV1 {
  const rnd = piUiUsageMulberry32(PI_UI_USAGE_MOCK_SEEDS.longtail)
  const yearDates = dayKeyRange(PI_UI_USAGE_MOCK_YEAR_START, PI_UI_USAGE_MOCK_TODAY)
  const heavy = new Set<string>(LONGTAIL_HEAVY_DAYS)
  const lowDates = yearDates.filter((date) => !heavy.has(date))
  // Low-volume days: 120 scattered active days, rest near zero (extreme long tail), sum = year - 9 peak days
  const lowTokensTotal = LONGTAIL_TOTAL_TOKENS - LONGTAIL_HEAVY_DAYS.length * LONGTAIL_HEAVY_TOKENS
  const lowActive: string[] = []
  for (let index = 0; index < lowDates.length && lowActive.length < 120; index += 3) lowActive.push(lowDates[index])
  if (lowActive.length < 120) lowActive.push(lowDates[lowDates.length - 1])
  const lowTokenWeights = lowActive.map(() => 0.2 + Math.pow(rnd(), 5) * 1.8)
  const lowTokens = distributeInt(lowTokensTotal, lowTokenWeights)
  const lowUserWeights = lowActive.map(() => 0.5 + rnd())
  const lowUsers = distributeInt(1_600, lowUserWeights)
  const dayMap = new Map<string, UsageDay>(yearDates.map((date) => [date, zeroDay(date)]))
  for (const date of LONGTAIL_HEAVY_DAYS) dayMap.set(date, makeDay(date, LONGTAIL_HEAVY_TOKENS, 300, assistantOf(300), 20))
  lowActive.forEach((date, index) => {
    const user = Math.max(1, lowUsers[index])
    dayMap.set(date, makeDay(date, Math.max(1, lowTokens[index]), user, assistantOf(user), 1))
  })
  const days = yearDates.map((date) => dayMap.get(date) ?? zeroDay(date))
  const recentTokens = windowTokensOf(days, PI_UI_USAGE_MOCK_TODAY)
  const models = modelsOf(
    [
      { provider: "stepfun", model: "step-5-preview", share: 0.68 },
      { provider: "stepfun", model: "step-3.7-flash", share: 0.24 },
      { provider: "openai", model: "gpt-6.1-sol", share: 0.04 },
      { provider: "openai", model: "gpt-6-astra", share: 0.02 },
      { provider: "anthropic", model: "claude-sonnet-4.5", share: 0.008 },
      { provider: "deepseek", model: "deepseek-v3.1", share: 0.005 },
      { provider: "qwen", model: "qwen3-coder", share: 0.004 },
      { provider: "google", model: "gemini-2.5-pro", share: 0.003 },
    ],
    recentTokens,
  )
  return {
    v: USAGE_ACTIVITY_VERSION,
    generatedAt: PI_UI_USAGE_MOCK_GENERATED_AT,
    deviceId: PI_UI_USAGE_MOCK_DEVICE_ID,
    timezone: { ...PI_UI_USAGE_MOCK_TIMEZONE },
    range: { firstDay: days[0]?.date ?? null, lastDay: days[days.length - 1]?.date ?? null, days: days.length },
    days,
    summary: summarize(days, PI_UI_USAGE_MOCK_TODAY, models),
    coverage: coverageOf(days.reduce((sum, day) => sum + day.sessions, 0)),
    cache: { hit: false, generatedFrom: "full" },
  }
}

/* ------------------------------------------------------------------------------------------------
 * Exports
 * ---------------------------------------------------------------------------------------------- */

export type PiUiUsageFixtureId = "design" | "realistic" | "short" | "empty" | "longtail"

function buildEmpty(): UsageSnapshotV1 {
  return piUsageEmptySnapshot({ deviceId: PI_UI_USAGE_MOCK_DEVICE_ID, timezone: { ...PI_UI_USAGE_MOCK_TIMEZONE }, generatedAt: PI_UI_USAGE_MOCK_GENERATED_AT })
}

/** All fixture snapshots (deterministic; rebuilt per call so results never depend on import order) */
export function piUiUsageFixtures(): Record<PiUiUsageFixtureId, UsageSnapshotV1> {
  return { design: buildDesign(), realistic: buildRealistic(), short: buildShort(), empty: buildEmpty(), longtail: buildLongtail() }
}

/** Single fixture (unknown id falls back to realistic) */
export function piUiUsageFixtureOf(id: string): { id: PiUiUsageFixtureId; snapshot: UsageSnapshotV1 } {
  const fixtures = piUiUsageFixtures()
  const fixtureId = (["design", "realistic", "short", "empty", "longtail"] as const).find((candidate) => candidate === id) ?? (id === "sparse" ? "short" : id === "normal" ? "realistic" : "realistic")
  return { id: fixtureId, snapshot: fixtures[fixtureId] }
}

/** Derived helper (e2e/unit assertions; shares `format.ts` with UI) */
export function piUiUsageLast30Of(snapshot: UsageSnapshotV1): { tokens: number; messagesUser: number; sessions: number; activeDays: number } {
  const lastDay = snapshot.range.lastDay ?? PI_UI_USAGE_MOCK_TODAY
  const totals = sumWindow(snapshot.days, addDaysToDayKey(lastDay, -(WINDOW_DAYS - 1)), lastDay)
  return { tokens: totals.tokens, messagesUser: totals.messagesUser, sessions: totals.sessions, activeDays: totals.activeDays }
}

/** Prior 30-day window (for delta; may be 0 on sparse/empty fixtures) */
export function piUiUsagePrev30Of(snapshot: UsageSnapshotV1): { tokens: number; messagesUser: number; sessions: number; activeDays: number } {
  const lastDay = snapshot.range.lastDay ?? PI_UI_USAGE_MOCK_TODAY
  const from = addDaysToDayKey(lastDay, -(WINDOW_DAYS * 2 - 1))
  const to = addDaysToDayKey(lastDay, -WINDOW_DAYS)
  const totals = sumWindow(snapshot.days, from, to)
  return { tokens: totals.tokens, messagesUser: totals.messagesUser, sessions: totals.sessions, activeDays: totals.activeDays }
}

/** Full-range total tokens (heatmap footer "Local total") */
export function piUiUsageYearTokensOf(snapshot: UsageSnapshotV1): number {
  return snapshot.days.reduce((sum, day) => sum + day.tokens.total, 0)
}

/** Total tokens for a given month (YYYY-MM; footer "Oct share 67%") */
export function piUiUsageMonthTokensOf(snapshot: UsageSnapshotV1, monthPrefix: string): number {
  return snapshot.days.filter((day) => day.date.startsWith(monthPrefix)).reduce((sum, day) => sum + day.tokens.total, 0)
}

/** "Top 4 + Other" display rows (matches design/UI rollup; used by e2e assertions) */
export function piUiUsageModelDisplayRows(models: readonly UsageModelSlice[], maxRows = 4): Array<{ label: string; provider: string; model: string; tokens: number; share: number; other: boolean }> {
  const total = models.reduce((sum, row) => sum + row.tokens, 0)
  if (total <= 0) return []
  const top = models.slice(0, maxRows)
  const rest = models.slice(maxRows)
  const rows = top.map((row) => ({
    label: row.model,
    provider: row.provider,
    model: row.model,
    tokens: row.tokens,
    share: row.tokens / total,
    other: false,
  }))
  const otherTokens = rest.reduce((sum, row) => sum + row.tokens, 0)
  if (otherTokens > 0) rows.push({ label: "Other models", provider: "", model: "", tokens: otherTokens, share: otherTokens / total, other: true })
  return rows
}

/** Window span in days (for assertions) */
export function piUiUsageRangeDays(snapshot: UsageSnapshotV1): number {
  return snapshot.range.firstDay && snapshot.range.lastDay ? dayKeyDiff(snapshot.range.firstDay, snapshot.range.lastDay) + 1 : 0
}
