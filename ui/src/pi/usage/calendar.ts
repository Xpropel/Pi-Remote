import { addDaysToDayKey, dayKeyDiff, isValidDayKey, todayDayKey, weekdayOfDayKey } from "./format.ts"
import type { UsageDay, UsageSnapshotV1 } from "./types.ts"

export type UsageMetric = "tokens" | "messages" | "sessions"

export function usageValue(day: UsageDay, metric: UsageMetric): number {
  if (metric === "messages") return day.messages.user
  if (metric === "sessions") return day.sessions
  return day.tokens.total
}

/** The previous window consists of calendar days 30 through 59 before
 * the computer's snapshot. A row belongs to one window at most. */
export function previousUsage(days: readonly UsageDay[], anchor: string) {
  const first = addDaysToDayKey(anchor, -59)
  const last = addDaysToDayKey(anchor, -30)
  let tokens = 0, messages = 0
  for (let i = days.length - 1; i >= 0; i--) {
    const day = days[i]
    if (day.date < first) break
    if (day.date > last) continue
    tokens += day.tokens.total
    messages += day.messages.user
  }
  return { tokens, messages }
}

const monthNumber = (date: string) => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1
const monthKey = (month: number) => `${Math.floor(month / 12)}-${String(month % 12 + 1).padStart(2, "0")}`

/** Count intervening months without activity in the denominator. Omit a
 * left-clipped month and avoid comparisons when the scan was incomplete. */
export function monthlyComparison(snapshot: Pick<UsageSnapshotV1, "days" | "range" | "coverage">, anchor: string, metric: UsageMetric) {
  const { days, range, coverage } = snapshot
  if (!days.length) return { current: 0 }
  const month = monthNumber(anchor)
  const start = days[0].date
  const first = monthNumber(start) + Number(!!range.hasEarlierDays && !start.endsWith("-01"))
  const count = month - first
  let current = 0, previous = 0
  for (const day of days) {
    const index = monthNumber(day.date)
    if (index === month) current += usageValue(day, metric)
    else if (index >= first && index < month) previous += usageValue(day, metric)
  }
  if (!previous || count <= 0 || coverage.truncated || coverage.skippedFiles || coverage.errors) return { current }
  return {
    current,
    comparison: {
      ratio: current / (previous / count),
      period: count === 1 ? monthKey(first) : `${monthKey(first)} – ${monthKey(month - 1)}`,
    },
  }
}

/** The horizontal axis spans computer calendar dates through the snapshot
 * day. Carry the running total across gaps without enumerating missing days. */
export function cumulativeUsage(days: readonly UsageDay[], anchor: string, metric: UsageMetric) {
  const start = days[0]?.date
  if (!start) return { start: null, total: 0, line: "", area: "" }
  const span = Math.max(1, dayKeyDiff(start, anchor))
  const points: [number, number][] = []
  let total = 0
  let last = 0
  for (const day of days) {
    const offset = dayKeyDiff(start, day.date)
    if (offset > last + 1) points.push([offset - 1, total])
    total += usageValue(day, metric)
    points.push([offset, total])
    last = offset
  }
  // Also give a single recorded day a visible, level line.
  if (last < span) points.push([span, total])
  const max = Math.max(1, total)
  const line = points.map(([offset, value], i) =>
    `${i ? "L" : "M"}${(offset / span * 100).toFixed(2)},${(40 - value / max * 36).toFixed(2)}`,
  ).join(" ")
  return { start, total, line, area: `${line} L100,40 L0,40 Z` }
}

/** The computer already assigned local dates to the historical records.
 * Arithmetic on those dates must never apply the viewer's offset, or
 * reuse today's UTC offset for a day across a DST transition. */
export function heatmapWeekDates(anchorDayKey: string, count = 26): string[][] {
  const anchor = isValidDayKey(anchorDayKey) ? anchorDayKey : todayDayKey()
  const weeks = Number.isFinite(count) ? Math.min(52, Math.max(1, Math.trunc(count))) : 26
  const monday = addDaysToDayKey(anchor, -((weekdayOfDayKey(anchor) + 6) % 7))
  const start = addDaysToDayKey(monday, -(weeks - 1) * 7)
  return Array.from({ length: weeks }, (_, column) =>
    Array.from({ length: 7 }, (_, row) => addDaysToDayKey(start, column * 7 + row)))
}

export function weeklyUsage(days: readonly UsageDay[], anchor: string, metric: UsageMetric, count: number) {
  const byDate = new Map(days.map(day => [day.date, day]))
  return heatmapWeekDates(anchor, count).map(week => {
    let value = 0
    let recorded = false
    for (const date of week) {
      if (date > anchor) break
      const day = byDate.get(date)
      if (day) {
        recorded = true
        value += usageValue(day, metric)
      }
    }
    return { start: week[0], end: week[6] > anchor ? anchor : week[6], value, recorded }
  })
}

/** Columns are weeks and rows are weekdays. Never wrap across columns
 * when moving vertically or jump into a future day of the current week. */
export function calendarTarget(date: string, key: string, first: string, today: string): string | null {
  const row = (weekdayOfDayKey(date) + 6) % 7
  let step: number
  switch (key) {
    case "ArrowLeft": step = -7; break
    case "ArrowRight": step = 7; break
    case "ArrowUp": step = row === 0 ? 0 : -1; break
    case "ArrowDown": step = row === 6 ? 0 : 1; break
    case "Home": return first
    case "End": return today
    default: return null
  }
  const next = addDaysToDayKey(date, step)
  return next < first || next > today ? date : next
}
