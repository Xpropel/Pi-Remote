import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import "./usage.css"
import { PiNumberTicker, PiSkeleton, PiSparkline } from "@/components/pi/shared/PiMicroWidgets"
import { hapticSelection } from "@/platform/haptics"
import {
  addDaysToDayKey,
  dayKeyRange,
  formatCount,
  formatPercent,
  formatTokenCount,
  heatmapScaleOf,
  usageCoverageText,
  usageTodayDayKey,
  usageDeltaOf,
  weekdayOfDayKey,
} from "./format"
import { piUsageEmptySnapshot } from "./validate"
import { useUsageActivity as useUsageActivityState, type UsageActivityRelayLike } from "./useUsage"
import { USAGE_MODELS_MAX, type UsageDay, type UsageSnapshotV1 } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/**
 * P10 "Usage activity" shared page component (contract `usage.activity.v1`).
 *
 * Data: `useUsageActivity({deviceId})` (mock fallback replaced by relay `usage_get/snapshot` with unchanged UI).
 * Snapshots pass `validateUsageSnapshot` (no body/path/cost fields).
 * Visuals: dark glass / host skeleton / serif numerals / violet data / terracotta only for today ring + peak;
 * self-contained styles in usage.css (`.pi-usage-root` + `--pu-*`, independent of host tokens); tracks
 * `<html data-pi-theme>` or forced `theme` prop. Six sections: 2 header switches -> 4 KPI cards -> main chart (heat/weekly/cumulative) ->
 * details + model share -> footnote; covers empty / sparse / 420px narrow layouts.
 */
export type UsageMetric = "tokens" | "messages" | "sessions"
export type UsageViewMode = "daily" | "weekly" | "cumulative"

const METRIC_LABEL: Record<UsageMetric, string> = { tokens: "Token", messages: t("Message"), sessions: t("Sessions") }
const VIEW_LABEL: Record<UsageViewMode, string> = { daily: t("Daily"), weekly: t("Weekly"), cumulative: t("Total") }
const WEEKDAY_LABEL = [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")]

/** Formatted day label: M/D · weekday (shared by tooltip / details / peak) */
function formatDayHuman(dayKey: string): string {
  const [, m, d] = dayKey.split("-").map(Number)
  const weekday = WEEKDAY_LABEL[weekdayOfDayKey(dayKey)]
  return tpl`${m}/${d} · ${weekday}`
}

function metricOf(day: UsageDay, metric: UsageMetric): number {
  return metric === "tokens" ? day.tokens.total : metric === "messages" ? day.messages.user : day.sessions
}

function useDomTheme(): "light" | "dark" {
  const read = (): "light" | "dark" => (typeof document !== "undefined" && document.documentElement.dataset.piTheme === "light" ? "light" : "dark")
  const [theme, setTheme] = useState(read)
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(read()))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-pi-theme"] })
    return () => observer.disconnect()
  }, [])
  return theme
}

/** Dev screenshot display overrides (text only, never affects math or a11y; omitted in prod) */
export interface UsageDisplayOverrides {
  /** e.g. "↑38%"; replaces delta label */
  tokenDeltaText?: string
  /** e.g. "18.9M" */
  yearTokensText?: string
  /** e.g. "67%" */
  monthShareText?: string
  /** e.g. "214K" */
  peakTokensText?: string
}

export interface UsageActivityPageProps {
  deviceId?: string
  /** Live relay (passed by Settings; fetches real data via getUsage or degrades honestly) */
  relay?: UsageActivityRelayLike | null
  /** Force theme (screenshots/static builds); defaults to <html data-pi-theme> */
  theme?: "light" | "dark"
  className?: string
  /** Override data source (dev preview / tests inject mock snapshot; omitted in prod) */
  snapshot?: UsageSnapshotV1
  /**
   * Display-only overrides for dev/screenshot fixtures (groups A/B): **text only**, never affects math or screen readers.
   * Never passed in production (Cursor Settings); devPreview maps designTargets only when ?fixture= is set.
   */
  displayOverrides?: UsageDisplayOverrides
  /** Dev state preview (gallery/screenshots; omitted in prod): forces loading / error / unavailable */
  previewState?: "loading" | "error" | "unavailable"
  /** Dev degradation reason override (paired with previewState=unavailable/error; omitted in prod) */
  previewReason?: "no_data" | "device_offline" | "unsupported" | "timeout" | "stale"
}

/** spec v1.3 §7.6: reason -> degradation copy; invalid = UI-side validation failure (not "no activity yet") */
const REASON_COPY: Record<string, { title: string; body: string }> = {
  unsupported: {
    title: t("Usage activity data unavailable"),
    body: t("The current pi extension / relay version does not support usage activity (usage.activity.v1). Upgrade to view it."),
  },
  no_data: { title: t("No usage activity yet"), body: t("Your usage activity will appear here once you start chatting with pi.") },
  device_offline: { title: t("Device offline; no data to display"), body: t("The device is currently offline, and no cached data is available. It will update automatically when the connection is restored.") },
  timeout: { title: t("Read timed out"), body: t("Timed out reading local usage data. Please try again later.") },
  stale: { title: t("Data may not be up to date"), body: t("Showing relay cached data. It will update automatically when the device reconnects.") },
  invalid: { title: t("Failed to read usage activity data"), body: t("The aggregated data reported by the device failed validation and has been rejected; retry or wait for the device to generate a new snapshot.") },
}

/** Error summary inside degradation card: single short line only; never expose technical dumps or session body. */
const ERROR_SUMMARY_MAX = 160
function errorSummaryOf(error: string | null): string | null {
  if (!error) return null
  const text = error.replace(/\s+/g, " ").trim()
  if (!text) return null
  return text.length > ERROR_SUMMARY_MAX ? `${text.slice(0, ERROR_SUMMARY_MAX - 1)}…` : text
}

export function UsageActivityPage({ deviceId, relay, theme: forcedTheme, className, snapshot: provided, displayOverrides, previewState, previewReason }: UsageActivityPageProps) {
  const domTheme = useDomTheme()
  const theme = forcedTheme ?? domTheme
  // Live pipeline (arch `useUsageActivity(relay,{deviceId})`); overridden by explicit snapshot in dev/tests
  const real = useUsageActivityState(relay ?? null, { deviceId })
  const hasSnapshot = !!provided || !!real.snapshot
  const forcedLoading = previewState === "loading"
  const forcedDegradation = previewState === "error" || previewState === "unavailable" || (previewReason != null && previewState !== "loading")
  const loading = forcedLoading || (!provided && real.loading && !real.snapshot)
  const reason = provided ? null : real.reason
  const stale = !provided && real.stale
  const snapshot = provided ?? real.snapshot ?? piUsageEmptySnapshot({ deviceId })
  const [metric, setMetric] = useState<UsageMetric>("tokens")
  const [view, setView] = useState<UsageViewMode>("daily")
  const days = snapshot.days
  const empty = hasSnapshot && days.length === 0
  const short = !empty && days.length < 30
  // Derive "today" from snapshot (generatedAt + device tz offset) instead of viewer browser timezone (UI usage M-1)
  const todayKey = usageTodayDayKey(snapshot)
  // Low-23: keep coverage / snapshot time / truncation visible so partial scans are never presented as complete totals.
  const coverageText = usageCoverageText(snapshot)
  const errorSummary = errorSummaryOf(real.error)
  // Last 30 days = local calendar days today-29..today (not record slice, which shifts on missing days)
  const prevStart = addDaysToDayKey(todayKey, -59)
  const prevEnd = addDaysToDayKey(todayKey, -30)
  const prev30 = days.filter((day) => day.date >= prevStart && day.date <= prevEnd)
  // Cards/details consume contract summary directly (extension aggregates the 30-day window; never recompute from sparse days)
  const totals = snapshot.summary.totals
  const prevTotals = prev30.reduce((acc, day) => ({ tokens: acc.tokens + day.tokens.total, messages: acc.messages + day.messages.user, sessions: acc.sessions + day.sessions }), { tokens: 0, messages: 0, sessions: 0 })
  const heat = useMemo(() => heatmapScaleOf(days.map((day) => metricOf(day, metric))), [days, metric])
  const cells = useMemo(() => {
    if (days.length === 0) return [] as (UsageDay | null)[]
    // spec §3.3: 52 weeks x 7 rows (Sun -> Sat); end=today, start=Sunday 51 weeks before today's week;
    // cells after today render empty/transparent.
    const currentSunday = addDaysToDayKey(todayKey, -weekdayOfDayKey(todayKey)) // 0=Sun
    const start = addDaysToDayKey(currentSunday, -51 * 7)
    const map = new Map(days.map((day) => [day.date, day]))
    return dayKeyRange(start, addDaysToDayKey(start, 363)).map((date) => (date <= todayKey ? map.get(date) ?? null : null))
  }, [days, todayKey])
  const weeks: (UsageDay | null)[][] = []
  for (let i = 0; i < cells.length; i += 7) weeks.push(cells.slice(i, i + 7))
  const [tip, setTip] = useState<{ day: UsageDay; x: number; y: number; flip: boolean } | null>(null)
  const [focusDate, setFocusDate] = useState<string | null>(null)
  const months = useMemo(() => {
    const result: { key: string; label: string }[] = []
    let lastMonth = ""
    for (const week of weeks) {
      const first = week.find((day): day is UsageDay => day != null)
      if (!first) {
        result.push({ key: `w-${result.length}`, label: "" })
        continue
      }
      const month = first.date.slice(0, 7)
      if (month !== lastMonth) {
        result.push({ key: first.date, label: tpl`Month ${Number(first.date.slice(5, 7))}` })
        lastMonth = month
      } else result.push({ key: `w-${result.length}`, label: "" })
    }
    return result
  }, [weeks])
  const heatScrollRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setTip(null)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])
  useEffect(() => {
    const el = heatScrollRef.current
    if (!el || view !== "daily") return
    // On narrow screens, scroll initially to the most recent edge (today / dense area)
    el.scrollLeft = el.scrollWidth
  }, [view, cells.length])
  const modelRows = snapshot.summary.models.slice(0, 4)
  const otherTokens = snapshot.summary.models.slice(4).reduce((n, row) => n + row.tokens, 0)
  const modelSum = snapshot.summary.models.reduce((n, row) => n + row.tokens, 0)
  const weekBuckets = useMemo(() => {
    // Weeks start on Monday: anchor at Monday of today's week and walk back 14 complete/in-progress weeks
    const todayWeekday = weekdayOfDayKey(todayKey) // 0=Sun
    const mondayOffset = (todayWeekday + 6) % 7
    const currentMonday = addDaysToDayKey(todayKey, -mondayOffset)
    const byDay = new Map(days.map((day) => [day.date, day]))
    const list: { start: string; end: string; value: number }[] = []
    for (let i = 13; i >= 0; i--) {
      const start = addDaysToDayKey(currentMonday, -i * 7)
      const end = addDaysToDayKey(start, 6)
      let value = 0
      for (let d = 0; d < 7; d++) {
        const day = byDay.get(addDaysToDayKey(start, d))
        if (day) value += metricOf(day, metric)
      }
      list.push({ start, end: end > todayKey ? todayKey : end, value })
    }
    return list
  }, [days, metric, todayKey])
  const peakWeek = weekBuckets.reduce((best, week) => (week.value > best.value ? week : best), weekBuckets[0] ?? { start: "", end: "", value: 0 })
  const latestWeek = { start: weekBuckets[weekBuckets.length - 1]?.start ?? todayKey, end: todayKey, value: weekBuckets[weekBuckets.length - 1]?.value ?? 0 }
  const cumulative = useMemo(() => {
    let sum = 0
    const points = days.map((day) => (sum += metricOf(day, metric)))
    const max = Math.max(1, sum)
    const step = points.length > 1 ? 100 / (points.length - 1) : 100
    const line = points.map((value, index) => `${index === 0 ? "M" : "L"}${(index * step).toFixed(2)},${(40 - (value / max) * 36).toFixed(2)}`).join(" ")
    return { line, area: `${line} L100,40 L0,40 Z`, total: sum, start: days[0]?.date ?? null }
  }, [days, metric])
  // Cumulative insight: this month's additions vs. previous months
  const monthlyTotals = new Map<string, number>()
  for (const day of days) monthlyTotals.set(day.date.slice(0, 7), (monthlyTotals.get(day.date.slice(0, 7)) ?? 0) + metricOf(day, metric))
  const currentMonthKey = todayKey.slice(0, 7)
  const currentMonthValue = monthlyTotals.get(currentMonthKey) ?? 0
  const prevMonths = [...monthlyTotals.entries()].filter(([month]) => month < currentMonthKey).map(([, value]) => value)
  const prevMonthsSum = prevMonths.reduce((n, value) => n + value, 0)
  const prevMonthsAvg = prevMonths.length ? prevMonthsSum / prevMonths.length : 0
  const monthLabel = tpl`Month ${Number(currentMonthKey.slice(5, 7))}`
  const cumulativeInsight =
    days.length === 0
      ? ""
      : currentMonthValue === 0
        ? t("No new {1} for {0} yet", [monthLabel, METRIC_LABEL[metric]])
        : prevMonths.length === 0
          ? tpl`${formatTokenCount(currentMonthValue)} new ${METRIC_LABEL[metric]} this month`
          : currentMonthValue > prevMonthsSum
            ? tpl`${formatTokenCount(currentMonthValue)} new ${METRIC_LABEL[metric]} this month, more than the previous ${prevMonths.length} months combined`
            : t("{0} new {1} this month, about {3} times the average of the previous {2} months", [formatTokenCount(currentMonthValue), METRIC_LABEL[metric], prevMonths.length, formatPercent(prevMonthsAvg ? currentMonthValue / prevMonthsAvg : 0)])
  const delta = (current: number, previous: number) => {
    const info = usageDeltaOf(current, previous)
    return short || empty ? t("Accumulating data") : info.show ? tpl`${info.text} vs. previous 30 days` : t("Accumulating data")
  }
  const mostActive = snapshot.summary.peaks.messages
  const tokenPeak = snapshot.summary.peaks.tokens
  const avgMessages = totals.activeDays > 0 ? totals.messagesUser / totals.activeDays : 0
  const forcedReason = previewReason ?? (previewState === "error" ? "timeout" : "unsupported")
  const degradation = forcedDegradation ? REASON_COPY[forcedReason] : !hasSnapshot && !loading ? REASON_COPY[reason ?? "unsupported"] ?? REASON_COPY.unsupported : null
  const overrides = displayOverrides ?? {}
  const yearStart = addDaysToDayKey(todayKey, -364)
  const yearTokens = days.filter((day) => day.date >= yearStart).reduce((n, day) => n + day.tokens.total, 0)
  const monthKey = todayKey.slice(0, 7)
  const monthTokens = days.filter((day) => day.date.startsWith(monthKey)).reduce((n, day) => n + day.tokens.total, 0)
  const yearTokensText = overrides.yearTokensText ?? (yearTokens > 0 ? formatTokenCount(yearTokens) : null)
  const monthShareText = overrides.monthShareText ?? (yearTokens > 0 ? formatPercent(monthTokens / yearTokens) : null)
  const showYearLine = !empty && (yearTokensText != null || monthShareText != null)
  const tokenParts = (tokens: number): { value: string; unit: string } => {
    const text = formatTokenCount(tokens)
    const match = text.match(/^([\d.,]+)([KMB])$/)
    return match ? { value: match[1], unit: match[2] } : { value: text, unit: "" }
  }
  const tokenMain = tokenParts(totals.tokens)
  const recent14Tokens = useMemo(() => {
    const byDay = new Map(days.map((d) => [d.date, d]))
    return dayKeyRange(addDaysToDayKey(todayKey, -13), todayKey).map((k) => byDay.get(k)?.tokens.total ?? 0)
  }, [days, todayKey])
  const recent14Messages = useMemo(() => {
    const byDay = new Map(days.map((d) => [d.date, d]))
    return dayKeyRange(addDaysToDayKey(todayKey, -13), todayKey).map((k) => byDay.get(k)?.messages.user ?? 0)
  }, [days, todayKey])
  const summaryCards = [
    { label: t("Total Tokens in the Last 30 Days"), value: tokenMain.value, unit: tokenMain.unit, sub: overrides.tokenDeltaText ?? delta(totals.tokens, prevTotals.tokens), spark: recent14Tokens },
    { label: t("Messages sent"), value: formatCount(totals.messagesUser), unit: t("items"), sub: delta(totals.messagesUser, prevTotals.messages), spark: recent14Messages },
    { label: t("Active days"), value: String(totals.activeDays), unit: t("/ 30 days"), sub: short || empty ? tpl`Building data · ${days.length} days recorded` : tpl`${formatPercent((totals.activeDays || 0) / 30)} of the last 30 days`, spark: null },
    { label: t("Longest streak"), value: String(snapshot.summary.streaks.longest), unit: t("days"), sub: tpl`Currently on a ${snapshot.summary.streaks.current}-day streak`, spark: null },
  ]
  if (loading || degradation) {
    const showRetry = !loading && (reason === "timeout" || reason === "invalid" || previewState === "error")
    return (
      <div className={className ? `pi-usage-root ${className}` : "pi-usage-root"} data-theme={theme} data-pi-usage="root" data-pi-usage-activity="page">
        <span hidden data-pi-usage-surface="P10-USAGE-00" />
        <span hidden data-pi-usage-surface="P10-USAGE-13" />
        <span hidden data-pi-usage-surface="P10-USAGE-14" />
        {stale ? (
        <p className="pi-usage-stale" role="status">
          {reason === "device_offline" ? t("Device offline; showing last cached data") : t("Data may not be up to date (relay cache)")}
        </p>
      ) : null}
      <section className="pi-usage-head" data-pi-usage-surface="P10-USAGE-01">
          <div>
            <h2 className="pi-usage-title">{t("Usage activity")}</h2>
            <p className="pi-usage-subtitle">{t("Counted by calendar day in the device’s local time zone; tokens represent API processing volume")}</p>
          </div>
        </section>
        <section className="pi-usage-card pi-usage-main" aria-live="polite" data-pi-usage-surface="P10-USAGE-13">
          <h3 className="pi-usage-card-title">{loading ? t("Reading local usage data…") : degradation?.title}</h3>
          <p className="pi-usage-empty-line">{loading ? t("Reading aggregated usage activity from the device (no demo data shown).") : degradation?.body}</p>
          {loading ? <PiSkeleton kind="kpi-grid" count={4} className="mt-4" /> : null}
          {!loading && reason === "invalid" && errorSummary ? (
            <p className="pi-usage-error" role="status" data-pi-usage-error>
              {errorSummary}
            </p>
          ) : null}
          {!loading && (reason === "unsupported" || reason === "timeout" || reason === "invalid" || previewState === "error" || previewState === "unavailable") ? (
            <p className="pi-usage-footnote">
              <span>{t("See project documentation for data definitions (not included in this repository)")}</span>
              {showRetry ? (
                <button type="button" className="pi-usage-retry" onClick={real.refresh}>{t("Retry")}</button>
              ) : null}
            </p>
          ) : null}
        </section>
      </div>
    )
  }
  return (
    <div className={className ? `pi-usage-root ${className}` : "pi-usage-root"} data-theme={theme} data-pi-usage="root" data-pi-usage-activity="page">
      <span hidden data-pi-usage-surface="P10-USAGE-00" />
      <span hidden data-pi-usage-surface="P10-USAGE-11" />
      {short ? <span hidden data-pi-usage-surface="P10-USAGE-10" /> : null}
      {stale ? (
        <p className="pi-usage-stale" role="status">
          {reason === "device_offline" ? t("Device offline; showing last cached data") : t("Data may not be up to date (relay cache)")}
        </p>
      ) : null}
      <section className="pi-usage-head" data-pi-usage-surface="P10-USAGE-01">
        <div>
          <h2 className="pi-usage-title">{t("Usage activity")}</h2>
          <p className="pi-usage-subtitle">{t("Counted by calendar day in the device’s local time zone; tokens represent API processing volume")}{snapshot.cache.hit ? t("(cached)") : ""}
          </p>
        </div>
        <div className="pi-usage-switches">
          <div
            className="pi-usage-seg"
            role="radiogroup"
            aria-label={t("Metric")}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
              event.preventDefault()
              const ids: UsageMetric[] = ["tokens", "messages", "sessions"]
              const index = ids.indexOf(metric)
              setMetric(ids[(index + (event.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length])
            }}
          >
            {(Object.keys(METRIC_LABEL) as UsageMetric[]).map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={metric === id}
                data-active={metric === id ? "" : undefined}
                onClick={() => {
                  hapticSelection()
                  setMetric(id)
                }}
              >
                {METRIC_LABEL[id]}
              </button>
            ))}
          </div>
          <div
            className="pi-usage-seg"
            role="radiogroup"
            aria-label={t("View")}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
              event.preventDefault()
              const ids: UsageViewMode[] = ["daily", "weekly", "cumulative"]
              const index = ids.indexOf(view)
              setView(ids[(index + (event.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length])
            }}
          >
            {(Object.keys(VIEW_LABEL) as UsageViewMode[]).map((id) => (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={view === id}
                data-active={view === id ? "" : undefined}
                onClick={() => {
                  hapticSelection()
                  setView(id)
                }}
              >
                {VIEW_LABEL[id]}
              </button>
            ))}
          </div>
        </div>
      </section>
      {coverageText ? (
        <p className="pi-usage-coverage" data-pi-usage-coverage>
          {coverageText}
        </p>
      ) : null}
      <section className="pi-usage-stats" aria-label={t("Last 30 Days Summary")} data-pi-usage-surface="P10-USAGE-02">
        {summaryCards.map((card, cardIdx) => (
          <div
            key={card.label}
            className="pi-usage-card pi-usage-stat pi-anim-stagger"
            style={{ ["--pi-stagger-i" as string]: cardIdx } as CSSProperties}
          >
            <p className="pi-usage-stat-label">{card.label}</p>
            <div className="flex items-end justify-between gap-2">
              <p className="pi-usage-stat-value pi-tabular">
                <PiNumberTicker value={card.value} />
                {card.unit ? <span className="pi-usage-stat-unit">{card.unit}</span> : null}
              </p>
              {card.spark && !empty && card.spark.some((v) => v > 0) ? (
                <PiSparkline values={card.spark} width={68} height={22} className="shrink-0 opacity-85" />
              ) : null}
            </div>
            <p className="pi-usage-stat-sub">{card.sub}</p>
          </div>
        ))}
      </section>
      <section className="pi-usage-card pi-usage-main" aria-label={tpl`${METRIC_LABEL[metric]} activity`}>
        <div className="pi-usage-main-head">
          <h3 className="pi-usage-card-title">{METRIC_LABEL[metric]}{t(" Activity")}</h3>
          <span className="pi-usage-hint">{view === "daily" ? t("Past year · grouped by percentile") : view === "weekly" ? t("Past 14 weeks") : t("Total since records began")}</span>
        </div>
        {empty ? (
          <div className="pi-usage-empty" data-pi-usage-surface="P10-USAGE-09">
            <div className="pi-usage-empty-grid" aria-hidden>
              {Array.from({ length: 7 * 52 }, (_, i) => (
                <span key={i} className="pi-usage-cell" data-level="0" />
              ))}
            </div>
            <p className="pi-usage-empty-line">{t("Your usage activity will appear here once you start chatting with pi.")}</p>
          </div>
        ) : view === "daily" ? (
          <div className="pi-usage-heat" data-pi-usage-surface="P10-USAGE-03">
            <div className="pi-usage-heat-scroll" ref={heatScrollRef} onPointerDown={(event) => { if (event.currentTarget === event.target) setTip(null) }}>
              <div
                className="pi-usage-heat-grid"
                role="group"
                aria-label={t("Daily Usage Heatmap")}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                  const cell = (event.target as HTMLElement).closest(".pi-usage-cell") as HTMLElement | null
                  const date = cell?.dataset.date
                  if (!date) return
                  event.preventDefault()
                  const delta = event.key === "ArrowUp" ? -7 : event.key === "ArrowDown" ? 7 : event.key === "ArrowLeft" ? -1 : 1
                  const index = cells.findIndex((day) => day?.date === date)
                  if (index < 0) return
                  const nextDay = cells[Math.max(0, Math.min(cells.length - 1, index + delta))]
                  if (!nextDay) return
                  setFocusDate(nextDay.date)
                  const scope = (event.currentTarget as HTMLElement).querySelector(`[data-date="${nextDay.date}"]`) as HTMLElement | null
                  scope?.focus()
                }}
              >
                {weeks.map((week, wi) => (
                  <div key={wi} className="pi-usage-heat-col">
                    {Array.from({ length: 7 }, (_, di) => {
                      const day = week[di]
                      const level = day ? heat.bucketOf(metricOf(day, metric)) : 0
                      return (
                        <button
                          key={di}
                          type="button"
                          className="pi-usage-cell"
                          data-level={level}
                          data-date={day?.date}
                          data-today={day?.date === todayKey ? "" : undefined}
                          tabIndex={day && (focusDate ? day.date === focusDate : day.date === todayKey) ? 0 : -1}
                          aria-label={day ? tpl`${formatDayHuman(day.date)}: ${formatTokenCount(day.tokens.total)} tokens / ${formatCount(day.messages.user)} messages / ${formatCount(day.sessions)} sessions` : t("No data")}
                          onFocus={(event) => {
                            if (!day) return
                            const rect = event.currentTarget.getBoundingClientRect()
                            setFocusDate(day.date)
                            setTip({ day, x: Math.max(8, rect.left), y: Math.max(44, rect.top), flip: rect.left < 190 })
                          }}
                          onBlur={() => setTip(null)}
                          onMouseEnter={(event) => {
                            if (!day) return
                            const rect = event.currentTarget.getBoundingClientRect()
                            setTip({ day, x: Math.max(8, rect.left), y: Math.max(44, rect.top), flip: rect.left < 190 })
                          }}
                          onClick={(event) => {
                            if (!day) return
                            const rect = event.currentTarget.getBoundingClientRect()
                            setTip({ day, x: Math.max(8, rect.left), y: Math.max(44, rect.top), flip: rect.left < 190 })
                          }}
                          onMouseLeave={() => setTip(null)}
                        />
                      )
                    })}
                  </div>
                ))}
              </div>
            <div className="pi-usage-months" aria-hidden>
              {months.map((month) => (
                <span key={month.key} className="pi-usage-month">{month.label}</span>
              ))}
            </div>
              {tip && days.includes(tip.day) ? (
                <div className="pi-usage-tip" data-flip={tip.flip ? "" : undefined} style={{ left: tip.x, top: tip.y }} role="tooltip" data-pi-usage-surface="P10-USAGE-08">
                  <p className="pi-usage-tip-date">{formatDayHuman(tip.day.date)}</p>
                  <p className="pi-usage-tip-values">
                    {formatTokenCount(tip.day.tokens.total)} Token · {formatCount(tip.day.messages.user)}{t(" Messages · ")}{formatCount(tip.day.sessions)}{t(" Sessions")}</p>
                </div>
              ) : null}
            </div>
            <div className="pi-usage-legend">
              <span>{t("Less")}</span>
              {[0, 1, 2, 3, 4].map((level) => (
                <span key={level} className="pi-usage-legend-cell" data-level={level} />
              ))}
              <span>{t("Many")}</span>
            </div>
          </div>
        ) : view === "weekly" ? (
          <div className="pi-usage-week" data-pi-usage-surface="P10-USAGE-04">
            <div className="pi-usage-bars">
              {weekBuckets.map((week) => (
                <div key={week.start} className="pi-usage-bar-col" title={`${week.start} ~ ${week.end}`}>
                  <div className="pi-usage-bar" data-peak={week.start === peakWeek.start ? "" : undefined} style={{ height: `${Math.max(2, Math.round((week.value / Math.max(1, peakWeek.value)) * 100))}%` }} />
                </div>
              ))}
            </div>
            <p className="pi-usage-chart-note">{t("Last 14 weeks (weeks start on Monday); peak week ")}{formatDayHuman(peakWeek.start)} ~ {formatDayHuman(peakWeek.end)}{t(":")}{formatTokenCount(peakWeek.value)} {METRIC_LABEL[metric]}{t("; this week ")}{formatDayHuman(latestWeek.start)}{t(" to date:")}{formatTokenCount(latestWeek.value)}
            </p>
          </div>
        ) : (
          <div className="pi-usage-cum" data-pi-usage-surface="P10-USAGE-05">
            <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="pi-usage-area" role="img" aria-label={t("Cumulative total area chart")}>
              <path d={cumulative.area} className="pi-usage-area-fill" />
              <path d={cumulative.line} className="pi-usage-area-line" />
            </svg>
            <p className="pi-usage-chart-note">
              {t("Cumulative {1} from {0} to today: {2}", [cumulative.start ?? "—", METRIC_LABEL[metric], formatTokenCount(cumulative.total)])}
              {days.length < 30 ? t("(accumulating data)") : ""}
            </p>
            <p className="pi-usage-chart-note">{cumulativeInsight}</p>
          </div>
        )}
      </section>
      <div className="pi-usage-detail-grid">
        <section className="pi-usage-card" aria-label={t("Details")} data-pi-usage-surface="P10-USAGE-06">
          <h3 className="pi-usage-card-title">{t("Details")}</h3>
          <div className="pi-usage-detail-row">
            <span>{t("Most active day")}</span>
            <span>
              {mostActive
                ? tpl`${formatDayHuman(mostActive.date)} · ${formatCount(mostActive.value)} messages · ${formatCount(days.find((day) => day.date === mostActive.date)?.sessions ?? 0)} sessions`
                : "—"}
            </span>
          </div>
          <div className="pi-usage-detail-row">
            <span>{t("Daily token peak")}</span>
            <span className="pi-usage-peak">{overrides.peakTokensText ?? (tokenPeak ? `${formatTokenCount(tokenPeak.value)} · ${formatDayHuman(tokenPeak.date)}` : "—")}</span>
          </div>
          <div className="pi-usage-detail-row">
            <span>{t("Average daily messages (on active days)")}</span>
            <span>{avgMessages > 0 ? tpl`${avgMessages.toFixed(1)} items` : "—"}</span>
          </div>
        </section>
        <section className="pi-usage-card" aria-label={t("Breakdown by Model")} data-pi-usage-surface="P10-USAGE-07">
          <h3 className="pi-usage-card-title">{t("By model (share of tokens in the past 30 days)")}</h3>
          {modelSum > 0 && modelRows.length > 0 ? (
            <div className="pi-usage-segbar" aria-hidden="true">
              {[...modelRows.map((row) => ({ label: `${row.model}`, tokens: row.tokens })), ...(otherTokens > 0 ? [{ label: t("Other"), tokens: otherTokens }] : [])].map((row, index) => (
                <span
                  key={row.label}
                  className="pi-usage-segbar-seg"
                  data-rank={index}
                  style={{ width: `${Math.max(2, (row.tokens / modelSum) * 100)}%` }}
                />
              ))}
            </div>
          ) : null}
          {[...modelRows.map((row) => ({ label: `${row.model}`, tokens: row.tokens })), ...(otherTokens > 0 ? [{ label: t("Other"), tokens: otherTokens }] : [])].map((row, index) => (
            <div key={row.label} className="pi-usage-model-row">
              <span className="pi-usage-model-name">{row.label}</span>
              <span className="pi-usage-model-bar">
                <span className="pi-usage-model-fill" data-rank={index} style={{ width: `${modelSum ? Math.round((row.tokens / modelSum) * 100) : 0}%` }} />
              </span>
              <span className="pi-usage-model-pct">{formatPercent(modelSum ? row.tokens / modelSum : 0)}</span>
            </div>
          ))}
          {modelRows.length === 0 ? <p className="pi-usage-empty-line">{t("No model usage data yet.")}</p> : null}
        </section>
      </div>
      {showYearLine ? (
        <p className="pi-usage-fixture-stats">
          {tpl`Used ${yearTokensText ?? "—"} tokens over the past year · Month ${Number(todayKey.slice(5, 7))} accounts for ${monthShareText ?? "—"}`}
        </p>
      ) : null}
      <p className="pi-usage-footnote">{t("Stats are aggregated locally; only daily aggregate counts (tokens / messages / sessions / model names) are transmitted and cached via relay. No conversation content is included; costs are not tracked. Tokens measure API processing volume (context is counted again each turn); dates are based on the device’s local timezone, and only existing sessions are included.")}{real.error && !provided ? (real.snapshot ? t("(Some anomalous data was skipped)") : t("(Read failed; try again later)")) : ""}
      </p>
    </div>
  )
}

export { USAGE_MODELS_MAX }
