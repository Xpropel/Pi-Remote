/**
 * Pure formatting/derivation helpers for "Usage Activity" (no React/Node, shared by all three UIs; loaded directly by node --test).
 *
 * Conventions (see p10-usage-data-plan §1 / design notes §9):
 * - Tokens use K/M abbreviations (86.4K / 12.6M); messages/sessions use comma-grouped integers;
 * - Delta arrows show only when the previous window has data (previous<=0 -> hidden, avoiding "↑∞%");
 * - Heatmap buckets split by **quantiles**, not linearly (linear washes out long-tail usage).
 */

import { translate as __piT, tpl } from "../../i18n/index.ts"
const ONE_K = 1000
const ONE_M = 1_000_000

const trimFixed = (value: number, digits: number): string => {
  const s = value.toFixed(digits)
  return s.replace(/\.0+$/, "").replace(/(\.\d*?)0+$/, "$1")
}

/** Token count -> display string: <1000 raw int; >=1000 K (1 dec, trim .0); >=1e6 M; >=1e9 B (2 dec, trim .0). Negatives clamp to 0. */
export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0"
  if (tokens < ONE_K) return String(Math.round(tokens))
  if (tokens < ONE_M) return `${trimFixed(tokens / ONE_K, 1)}K`
  if (tokens < 1_000_000_000) return `${trimFixed(tokens / ONE_M, 1)}M`
  return `${trimFixed(tokens / 1_000_000_000, 2)}B`
}

/** Message/session count -> comma-grouped integer (3,214). */
export function formatCount(count: number): string {
  if (!Number.isFinite(count)) return "0"
  return Math.round(count).toLocaleString("en-US")
}

/** Percentage display: 0.384 -> "38%". */
export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "0%"
  return `${Math.round(ratio * 100)}%`
}

export const usageMessageUnit = (value: number) => value === 1 ? __piT("message") : __piT("messages")
export const usageDayUnit = (value: number) => value === 1 ? __piT("day") : __piT("days")
export const currentStreakText = (value: number) => __piT("Current streak · {0} {1}", [formatCount(value), usageDayUnit(value)])

export interface UsageDelta {
  /** Whether to show (no data in prior window -> false, shows "Collecting data") */
  show: boolean
  dir: "up" | "down" | "flat"
  /** Proportional change (0.38 = +38%); null when previous<=0 */
  ratio: number | null
  /** Display text: ↑38% / ↓12% / — */
  text: string
}

/** Period-over-period delta (last 30d vs prior 30d); show=false when previous<=0. */
export function usageDeltaOf(current: number, previous: number): UsageDelta {
  if (!Number.isFinite(current) || !Number.isFinite(previous) || previous <= 0) return { show: false, dir: "flat", ratio: null, text: __piT("Accumulating data") }
  const ratio = (current - previous) / previous
  if (Math.abs(ratio) < 0.005) return { show: true, dir: "flat", ratio, text: ratio === 0 ? "0%" : "≈0%" }
  const dir = ratio > 0 ? "up" : "down"
  return { show: true, dir, ratio, text: `${dir === "up" ? "↑" : "↓"}${formatCount(Math.abs(ratio) * 100)}%` }
}

const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const pad2 = (value: number): string => String(value).padStart(2, "0")
const offsetMinutesOf = (snapshot: { timezone?: { offsetMinutes?: number } | null } | null | undefined): number => {
  const offset = snapshot?.timezone?.offsetMinutes
  return typeof offset === "number" && Number.isFinite(offset) ? Math.trunc(offset) : 0
}

/**
 * Valid day key (UI·usage low-25): `YYYY-MM-DD` **and a real calendar date**.
 *
 * Cannot validate with `Date.parse("2026-02-31T00:00:00Z")` -- V8 normalizes it to 2026-03-03,
 * letting Feb 31 pass and skewing heatmap/diff/weekday math. Read back via UTC to compare.
 */
export function isValidDayKey(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = DAY_KEY_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

/** Local day key (browser/device timezone): 2026-10-27. */
export function localDayKey(timestampMs: number): string {
  const d = new Date(timestampMs)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, "0")
  const day = String(d.getDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** Add/subtract days on a day key (UTC arithmetic avoids DST issues); returns YYYY-MM-DD. Invalid keys returned unchanged without silent normalization. */
export function addDaysToDayKey(dayKey: string, delta: number): string {
  if (!isValidDayKey(dayKey)) return dayKey
  const [y, m, d] = dayKey.split("-").map(Number)
  const base = Date.UTC(y, m - 1, d)
  const next = new Date(base + Math.trunc(delta) * 86_400_000)
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, "0")}-${String(next.getUTCDate()).padStart(2, "0")}`
}

/** Days between two day keys (to - from); returns NaN if either is invalid (matching legacy behavior on malformed strings). */
export function dayKeyDiff(from: string, to: string): number {
  if (!isValidDayKey(from) || !isValidDayKey(to)) return Number.NaN
  const parse = (key: string): number => {
    const [y, m, d] = key.split("-").map(Number)
    return Date.UTC(y, m - 1, d)
  }
  return Math.round((parse(to) - parse(from)) / 86_400_000)
}

/** Day of week (0=Sun ... 6=Sat; aligned with heatmap columns); returns NaN for invalid day keys. */
export function weekdayOfDayKey(dayKey: string): number {
  if (!isValidDayKey(dayKey)) return Number.NaN
  const [y, m, d] = dayKey.split("-").map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/** Today (local day key). */
export function todayDayKey(now = Date.now()): string {
  return localDayKey(now)
}

/**
 * Natural day key in device timezone: converted using the snapshot's UTC offset (not viewer browser timezone).
 * Example: UTC 2026-10-28T02:00Z + New York -300 -> 2026-10-27; + Shanghai 480 -> 2026-10-28.
 */
export function dayKeyInOffset(timestampMs: number, offsetMinutes: number): string {
  const ts = Number.isFinite(timestampMs) ? timestampMs : 0
  const offset = Number.isFinite(offsetMinutes) ? Math.trunc(offsetMinutes) : 0
  const d = new Date(ts + offset * 60_000)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

/** Minimal snapshot surface needed for the "today" anchor (structural type, independent of full usage contract shape). */
export interface UsageTodayAnchor {
  generatedAt?: number
  timezone?: { offsetMinutes?: number } | null
  range?: { lastDay?: string | null } | null
  days?: readonly { date: string }[]
}

/**
 * Device-timezone "today" anchor for the Usage Activity page (UI·usage med-1):
 * computed from **snapshot generation time + device UTC offset** instead of viewer local timezone -- when timezones differ,
 * last-30d window / heatmap / weekly bars all follow device natural days. Falls back to last day in snapshot range when generatedAt is unavailable,
 * then to viewer local today (empty snapshot).
 */
export function usageTodayDayKey(snapshot: UsageTodayAnchor | null | undefined, now = Date.now()): string {
  const offset = offsetMinutesOf(snapshot)
  const lastDay = snapshot?.range?.lastDay
  const lastKnownDay = isValidDayKey(lastDay) ? lastDay : null
  const generatedAt = snapshot?.generatedAt
  if (typeof generatedAt === "number" && Number.isFinite(generatedAt) && generatedAt > 0) {
    const generatedDay = dayKeyInOffset(generatedAt, offset)
    // If generatedAt converted to device tz precedes range end (clock/tz anomaly), anchor at range end so existing data isn't pushed past today.
    return lastKnownDay && lastKnownDay > generatedDay ? lastKnownDay : generatedDay
  }
  if (lastKnownDay) return lastKnownDay
  const last = snapshot?.days?.[snapshot.days.length - 1]?.date
  if (isValidDayKey(last)) return last
  return todayDayKey(now)
}

/** Snapshot generation time (device local timezone): 2026-10-27 12:00; null if generatedAt unavailable. */
export function snapshotMomentLabel(snapshot: { generatedAt?: number; timezone?: { offsetMinutes?: number } | null } | null | undefined): string | null {
  const generatedAt = snapshot?.generatedAt
  if (typeof generatedAt !== "number" || !Number.isFinite(generatedAt) || generatedAt <= 0) return null
  const d = new Date(generatedAt + offsetMinutesOf(snapshot) * 60_000)
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

/** Minimal snapshot surface for coverage/freshness copy (structural type, independent of full usage contract shape). */
export interface UsageCoverageAnchor {
  generatedAt?: number
  timezone?: { offsetMinutes?: number } | null
  range?: { firstDay?: string | null; lastDay?: string | null; days?: number; hasEarlierDays?: boolean } | null
  days?: readonly { date?: string }[]
  coverage?: { skippedFiles?: number; truncated?: boolean; errors?: number } | null
}

/**
 * Visible single-line "data coverage / snapshot time / lower-bound flag" (UI·usage low-23):
 * - Coverage: range.firstDay ~ range.lastDay (falls back to days head/tail if missing);
 * - Snapshot time: generatedAt converted with device tz offset (not viewer tz);
 * - Truncated/skipped/parse errors -> explicitly say "numbers may be a lower bound" so incomplete totals aren't read as complete;
 * - Range end later than device today (future dates mixed in, UI·usage low-26) -> explicitly say "stats may be overstated".
 */
export function usageCoverageText(snapshot: UsageCoverageAnchor | null | undefined): string | null {
  const first = snapshot?.range?.firstDay
  const last = snapshot?.range?.lastDay
  const days = snapshot?.days ?? []
  const start = isValidDayKey(first) ? first : isValidDayKey(days[0]?.date) ? days[0].date : null
  const end = isValidDayKey(last) ? last : isValidDayKey(days[days.length - 1]?.date) ? days[days.length - 1].date : null
  const rangeDays = snapshot?.range?.days
  const count = typeof rangeDays === "number" && Number.isInteger(rangeDays) && rangeDays >= 0 ? rangeDays : days.length
  const parts: string[] = []
  if (start && end && start <= end) parts.push(tpl`Data coverage: ${start} ~ ${end} (${count} days with records)`)
  if (snapshot?.range?.hasEarlierDays) parts.push(__piT("Earlier activity is outside this date range"))
  const moment = snapshotMomentLabel(snapshot)
  if (moment) parts.push(tpl`Snapshot ${moment} (device time)`)
  const truncated = snapshot?.coverage?.truncated === true
  const skipped = Math.max(0, Math.trunc(Number(snapshot?.coverage?.skippedFiles) || 0))
  const errors = Math.max(0, Math.trunc(Number(snapshot?.coverage?.errors) || 0))
  if (truncated || skipped > 0) {
    const reason = truncated && skipped > 0 ? __piT("Scan truncated; some files skipped") : truncated ? __piT("Scan truncated") : tpl`Skipped ${skipped} files`
    parts.push(tpl`${reason}, numbers may be lower bounds only`)
  } else if (errors > 0) parts.push(tpl`Failed to parse ${errors} records; numbers may be lower bounds only`)
  const generatedAt = snapshot?.generatedAt
  if (end && typeof generatedAt === "number" && Number.isFinite(generatedAt) && generatedAt > 0) {
    const deviceToday = dayKeyInOffset(generatedAt, offsetMinutesOf(snapshot))
    if (end > deviceToday) parts.push(__piT("Data includes dates later than today on the device; stats may be inflated"))
  }
  return parts.length ? parts.join(" · ") : null
}

export type HeatLevel = 0 | 1 | 2 | 3 | 4

export interface HeatmapScale {
  /** Positive quantile thresholds (length = levels-1), used by bucketOf; value 0 always maps to level 0 */
  thresholds: number[]
  levels: number
  /** Value -> 0..levels-1 (0 -> 0) */
  bucketOf(value: number): HeatLevel
}

/**
 * Heatmap bucketing (default 5 levels: 0 = blank + 4 purple steps, aligned with design "Less -> More").
 * Split by positive quantiles (q = i/levels) so long-tail distributions still separate nicely; empty/all-zero values map all positives to 0.
 */
export function heatmapScaleOf(values: readonly number[], levels = 5): HeatmapScale {
  const safe = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b)
  const bucketCount = Math.max(2, Math.trunc(levels))
  // Compute quantiles over **deduplicated values**: in long-tail usage with many ties (e.g. a pile of 1s), full quantiles collapse thresholds to the same number,
  // capping even high values in low buckets. Deduplicating lets 1 / 100 / 10000 split into 3 distinct thresholds with full color spread.
  const unique = safe.filter((v, i) => i === 0 || v !== safe[i - 1])
  const thresholds: number[] = []
  for (let i = 1; i < bucketCount; i++) {
    if (!unique.length) break
    const idx = Math.min(unique.length - 1, Math.floor((i / bucketCount) * unique.length))
    const threshold = unique[idx]
    if (threshold > 0 && (thresholds.length === 0 || threshold > thresholds[thresholds.length - 1])) thresholds.push(threshold)
  }
  const bucketOf = (value: number): HeatLevel => {
    if (!Number.isFinite(value) || value <= 0) return 0
    if (!thresholds.length) return 1 as HeatLevel
    let bucket = 1
    for (const t of thresholds) if (value >= t) bucket += 1
    return Math.min(bucketCount - 1, bucket) as HeatLevel
  }
  return { thresholds, levels: bucketCount, bucketOf }
}

/** Heatmap date window: contiguous day keys from start through end (inclusive). */
export function dayKeyRange(start: string, end: string): string[] {
  const out: string[] = []
  const total = dayKeyDiff(start, end)
  if (total < 0) return out
  for (let i = 0; i <= total; i++) out.push(addDaysToDayKey(start, i))
  return out
}

/* ---- R10 component convenience aliases/helpers (same source as contract functions above; do not reimplement) ---- */

/** Alias for formatTokenCount (legacy component naming). */
export const formatTokens = formatTokenCount

/** Delta display text: returns null when prior window has no data (signifying "Collecting data"). */
export function deltaText(current: number, previous: number | null | undefined): string | null {
  if (previous == null || previous <= 0) return null
  const pct = Math.round(((current - previous) / previous) * 100)
  if (!Number.isFinite(pct)) return null
  return tpl`${pct >= 0 ? "↑" : "↓"}${Math.abs(pct)}% vs. the previous 30 days`
}

/** Date -> local day key (convenience wrapper for component entry). */
export function dayKey(date: Date): string {
  return localDayKey(date.getTime())
}

export function dateLabel(key: string): string {
  if (!isValidDayKey(key)) return key
  const [, m, d] = key.split("-").map(Number)
  return tpl`${m}/${d}`
}

export function weekdayLabel(key: string): string {
  const names = [__piT("Sunday"), __piT("Monday"), __piT("Tuesday"), __piT("Wednesday"), __piT("Thursday"), __piT("Friday"), __piT("Saturday")]
  const index = weekdayOfDayKey(key)
  return Number.isInteger(index) ? names[index] : ""
}

/** Quantile thresholds (4 thresholds -> level 0..4; preserves color spread on long-tail data). */
export function quantileLevels(values: readonly number[]): number[] {
  const positive = values.filter((v) => Number.isFinite(v) && v > 0).slice().sort((a, b) => a - b)
  if (positive.length === 0) return [0, 0, 0, 0]
  const q = (p: number) => positive[Math.min(positive.length - 1, Math.max(0, Math.floor((positive.length - 1) * p)))]
  return [q(0.25), q(0.5), q(0.75), q(0.9)]
}

export function levelOf(value: number, thresholds: readonly number[]): 0 | 1 | 2 | 3 | 4 {
  if (!Number.isFinite(value) || value <= 0) return 0
  if (value <= thresholds[0]) return 1
  if (value <= thresholds[1]) return 2
  if (value <= thresholds[2]) return 3
  return 4
}
