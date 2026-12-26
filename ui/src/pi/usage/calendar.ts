import { addDaysToDayKey, isValidDayKey, todayDayKey, weekdayOfDayKey } from "./format.ts"
import type { UsageDay } from "./types.ts"

export type UsageMetric = "tokens" | "messages" | "sessions"

export function usageValue(day: UsageDay, metric: UsageMetric): number {
  if (metric === "messages") return day.messages.user
  if (metric === "sessions") return day.sessions
  return day.tokens.total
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
