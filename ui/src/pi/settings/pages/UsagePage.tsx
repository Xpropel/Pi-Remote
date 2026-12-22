/**
 * Settings > Usage activity (design spec §12 / source settings-set-usage.html).
 *
 * Data: reuses the live ui/src/pi/usage pipeline (useUsageActivity -> relay.getUsage -> usage.activity.v1),
 * never fabricating numbers; empty / legacy relay / offline / timeout reflect hook.reason honestly.
 * Definitions: tokens count API processing volume, bucketed by device local date, deduplicated per session record; **no cost shown**.
 * Layout: SETTINGS_PAGE_META.usage.wide = true gives an 880px column (other pages use 692px).
 * Color: data accents use --st-accent; today border and daily peak highlights use terracotta.
 */
import { useState, type CSSProperties, type ReactNode } from "react"
import {
  addDaysToDayKey,
  dayKeyRange,
  formatCount,
  formatPercent,
  formatTokenCount,
  heatmapScaleOf,
  MONTHLY_BUDGET_PRESETS,
  monthlyBudgetPresetLabel,
  monthlyQuotaSummaryOf,
  usageCoverageText,
  usageDeltaOf,
  usageTodayDayKey,
  useUsageActivity,
  weekdayOfDayKey,
  type UsageDay,
  type UsageSnapshotV1,
} from "@/pi/usage"
import { settingsDeviceOfflineOf } from "../model"
import { useSettings } from "../SettingsContext"
import type { SettingsUsageMetric, SettingsUsageRange } from "../types"
import { SettingsHoverTitle, SettingsSegmented } from "../ui"
import "./usage.css"
import { t, tpl } from "../../../i18n/index.ts"

const HEAT_LABEL: Record<SettingsUsageMetric, string> = { tokens: t("Token activity"), messages: t("Message activity"), sessions: t("Session activity") }
const METRIC_UNIT: Record<SettingsUsageMetric, string> = { tokens: "Token", messages: t("messages"), sessions: t("sessions") }
const WEEKDAY_LABEL = [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")]

const METRIC_OPTIONS = [
  { value: "messages", label: t("Message count") },
  { value: "tokens", label: "Token" },
  { value: "sessions", label: t("Session count") },
] as const satisfies readonly { value: SettingsUsageMetric; label: string }[]

const VIEW_OPTIONS = [
  { value: "daily", label: t("Daily") },
  { value: "weekly", label: t("Weekly") },
  { value: "cumulative", label: t("Total") },
] as const satisfies readonly { value: SettingsUsageRange; label: string }[]

const REASON_COPY: Record<string, { title: string; body: string }> = {
  unsupported: {
    title: t("Usage activity data unavailable"),
    body: t("The current pi extension / relay version does not support usage activity (usage.activity.v1). Upgrade to view it."),
  },
  no_data: { title: t("No usage activity yet"), body: t("Your usage activity will appear here once you start chatting with pi.") },
  device_offline: {
    title: t("Device offline; no data to display"),
    body: t("The device is currently offline, and no cached data is available. It will update automatically when the connection is restored."),
  },
  timeout: { title: t("Read timed out"), body: t("Timed out reading local usage data. Please try again later.") },
  stale: { title: t("Data may not be up to date"), body: t("Showing relay cached data. It will update automatically when the device reconnects.") },
  invalid: { title: t("Failed to read usage activity data"), body: t("The aggregated data reported by the device failed validation and has been rejected; retry or wait for the device to generate a new snapshot.") },
}

function metricValueOf(day: UsageDay, metric: SettingsUsageMetric): number {
  return metric === "tokens" ? day.tokens.total : metric === "messages" ? day.messages.user : day.sessions
}

function metricTextOf(value: number, metric: SettingsUsageMetric): string {
  return metric === "tokens" ? formatTokenCount(value) : formatCount(value)
}

function formatDayHuman(dayKey: string): string {
  return `${formatDayDate(dayKey)} · ${formatDayWeekday(dayKey)}`
}

function formatDayDate(dayKey: string): string {
  const [, month, day] = dayKey.split("-").map(Number)
  return tpl`${month}/${day}`
}

function formatDayWeekday(dayKey: string): string {
  return WEEKDAY_LABEL[weekdayOfDayKey(dayKey)]
}

function tokenParts(tokens: number): { value: string; unit: string } {
  const text = formatTokenCount(tokens)
  const match = text.match(/^([\d.,]+)([KMB])$/)
  return match ? { value: match[1], unit: match[2] } : { value: text, unit: "" }
}

function errorSummaryOf(error: string | null): string | null {
  if (!error) return null
  const text = error.replace(/\s+/g, " ").trim()
  if (!text) return null
  return text.length > 160 ? `${text.slice(0, 159)}…` : text
}

export function UsagePage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const metric = prefs.usageMetric
  const view = prefs.usageRange
  const deviceId = relay.selectedDeviceId ?? relay.selectedDevice?.id ?? undefined
  const usage = useUsageActivity(relay, { deviceId })
  const snapshot: UsageSnapshotV1 | null = usage.snapshot
  // When device is offline or showing relay cache, lock metric/view toggles so cached data isn't mistaken for live.
  const deviceOffline = settingsDeviceOfflineOf(relay)
  const offlineCache = deviceOffline || usage.stale || usage.reason === "device_offline"
  const offlineText = deviceOffline
    ? t("Device offline; showing the last cached data (may not be up to date). Metrics / view options are locked and will update automatically when the connection is restored.")
    : t("Data may not be up to date (relay cache); metrics / view options are locked and will update automatically when the device reconnects.")
  const [tip, setTip] = useState<{ snapshot: UsageSnapshotV1 | null; date: string; day: UsageDay | null; x: number; y: number } | null>(null)

  const showTip = (date: string, day: UsageDay | null, element: HTMLElement) => {
    const rect = element.getBoundingClientRect()
    setTip({ snapshot, date, day, x: rect.left + rect.width / 2, y: rect.top - 8 })
  }

  const header = (
    <header className="settings-usage-head">
      <div>
        <h1 className="settings-page-title">
          <SettingsHoverTitle tooltip={t("Counted locally by the device running pi per calendar day (tokens are counted by API processing volume); only daily aggregate counts are synced via the relay. Days are based on the device's local time zone, and mirrored copies on the relay are not counted again.")}>{t("Usage activity")}</SettingsHoverTitle>
        </h1>
      </div>
      <div className="settings-usage-controls">
        <div className="settings-usage-control">
          <span className="settings-usage-control-label">{t("Metric")}</span>
          <SettingsSegmented
            label={t("Metric")}
            value={metric}
            options={METRIC_OPTIONS}
            disabled={offlineCache}
            onChange={(value) => act.setPref("usageMetric", value)}
          />
        </div>
        <div className="settings-usage-control">
          <span className="settings-usage-control-label">{t("View")}</span>
          <SettingsSegmented
            label={t("View")}
            value={view}
            options={VIEW_OPTIONS}
            disabled={offlineCache}
            onChange={(value) => act.setPref("usageRange", value)}
          />
        </div>
      </div>
    </header>
  )

  if (!snapshot) {
    // On first render before the hook effect runs (loading=false, reason=null), treat as loading to avoid flashing empty state.
    const loading = usage.loading || usage.reason == null
    const reason = usage.reason ?? "no_data"
    const copy = REASON_COPY[reason] ?? REASON_COPY.no_data
    const error = errorSummaryOf(usage.error)
    return (
      <div className="settings-page settings-usage" data-settings-page="usage">
        {header}
        {offlineCache ? (
          <p className="settings-usage-stale" role="status" data-settings-usage-offline={deviceOffline ? "device" : "cache"}>
            {offlineText}
          </p>
        ) : null}
        <section className="settings-usage-card settings-usage-state" aria-live="polite">
          <h2 className="settings-usage-state-title">{loading ? t("Reading local usage data…") : copy.title}</h2>
          <p className="settings-usage-state-body">
            {loading ? t("Reading aggregated usage activity from the device; demo data will not be shown.") : copy.body}
          </p>
          {!loading && error && (reason === "invalid" || reason === "timeout") ? (
            <p className="settings-usage-state-error">{error}</p>
          ) : null}
          {!loading && (reason === "timeout" || reason === "invalid") ? (
            <button type="button" className="settings-usage-retry" onClick={usage.refresh}>{t("Retry")}</button>
          ) : null}
        </section>
      </div>
    )
  }

  const days = snapshot.days
  const empty = days.length === 0
  const todayKey = usageTodayDayKey(snapshot)
  const quotaSummary = monthlyQuotaSummaryOf(snapshot, todayKey, prefs.monthlyTokenBudget)
  // days is sparse (only recorded dates): measure history span from the first recorded day, not array length.
  const short = !empty && days[0].date > addDaysToDayKey(todayKey, -29)
  const totals = snapshot.summary.totals
  const prevStart = addDaysToDayKey(todayKey, -59)
  const prevEnd = addDaysToDayKey(todayKey, -30)
  const prev30 = days.filter((day) => day.date >= prevStart && day.date <= prevEnd)
  const prevTotals = prev30.reduce(
    (acc, day) => ({ tokens: acc.tokens + day.tokens.total, messages: acc.messages + day.messages.user }),
    { tokens: 0, messages: 0 },
  )
  const tokenMain = tokenParts(totals.tokens)
  const deltaNode = (current: number, previous: number): ReactNode => {
    if (short || empty) return t("Accumulating data")
    const info = usageDeltaOf(current, previous)
    if (!info.show) return t("Accumulating data")
    return (
      <>
        <span className={info.dir === "up" ? "settings-usage-up" : "settings-usage-flat"}>{info.text}</span>{t(" Compared with the previous 30 days")}</>
    )
  }
  const summaryCards: { label: string; value: string; unit: string; sub: ReactNode }[] = [
    { label: t("Total Tokens in the Last 30 Days"), value: tokenMain.value, unit: tokenMain.unit, sub: deltaNode(totals.tokens, prevTotals.tokens) },
    { label: t("Messages sent"), value: formatCount(totals.messagesUser), unit: t("items"), sub: deltaNode(totals.messagesUser, prevTotals.messages) },
    {
      label: t("Active days"),
      value: String(totals.activeDays),
      unit: t("/ 30 days"),
      sub: short || empty ? (
        <>{t("Accumulating data · recorded ")}<span className="settings-usage-flat">{days.length}{t(" days")}</span>
        </>
      ) : (
        <>{t("of the last 30 days ")}<span className="settings-usage-flat">{formatPercent(totals.activeDays / 30)}</span>
        </>
      ),
    },
    {
      label: t("Longest streak"),
      value: String(snapshot.summary.streaks.longest),
      unit: t("days"),
      sub: (
        <>{t("Current consecutive ")}<span className="settings-usage-flat">{snapshot.summary.streaks.current}{t(" days")}</span>
        </>
      ),
    },
  ]

  const currentSunday = addDaysToDayKey(todayKey, -weekdayOfDayKey(todayKey))
  const heatStart = addDaysToDayKey(currentSunday, -51 * 7)
  const byDate = new Map(days.map((day) => [day.date, day]))
  const cells = dayKeyRange(heatStart, addDaysToDayKey(heatStart, 363)).map((date) => ({
    date,
    day: date <= todayKey ? byDate.get(date) ?? null : null,
  }))
  const weeks: (typeof cells)[] = []
  for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7))
  const monthLabels: { key: string; label: string }[] = []
  let lastMonth = ""
  let lastLabelIndex = -1
  for (const week of weeks) {
    const first = week[0]?.date ?? ""
    const month = first.slice(0, 7)
    if (month !== lastMonth) {
      // First column is often leftover days of the prior month: suppress its label if fewer than 3 columns from the next month label.
      const previous = monthLabels[lastLabelIndex]
      if (previous && monthLabels.length - lastLabelIndex < 3) previous.label = ""
      lastLabelIndex = monthLabels.length
      monthLabels.push({ key: first, label: first ? tpl`Month ${Number(first.slice(5, 7))}` : "" })
      lastMonth = month
    } else {
      monthLabels.push({ key: first || `w-${monthLabels.length}`, label: "" })
    }
  }
  const heat = heatmapScaleOf(days.map((day) => metricValueOf(day, metric)))
  const coverage = usageCoverageText(snapshot)
  const coverageWarn =
    snapshot.coverage.truncated || snapshot.coverage.skippedFiles > 0 || snapshot.coverage.errors > 0

  const todayWeekday = weekdayOfDayKey(todayKey)
  const mondayOffset = (todayWeekday + 6) % 7
  const currentMonday = addDaysToDayKey(todayKey, -mondayOffset)
  const weekBuckets: { start: string; end: string; value: number }[] = []
  for (let index = 13; index >= 0; index--) {
    const start = addDaysToDayKey(currentMonday, -index * 7)
    const end = addDaysToDayKey(start, 6)
    let value = 0
    for (let offset = 0; offset < 7; offset++) {
      const day = byDate.get(addDaysToDayKey(start, offset))
      if (day) value += metricValueOf(day, metric)
    }
    weekBuckets.push({ start, end: end > todayKey ? todayKey : end, value })
  }
  const peakWeek = weekBuckets.reduce((best, week) => (week.value > best.value ? week : best), weekBuckets[0] ?? { start: "", end: "", value: 0 })
  const latestWeek = weekBuckets[weekBuckets.length - 1] ?? { start: todayKey, end: todayKey, value: 0 }

  const cumulativePoints = days.reduce<number[]>((points, day) => {
    const previous = points.length > 0 ? points[points.length - 1] : 0
    points.push(previous + metricValueOf(day, metric))
    return points
  }, [])
  const cumulativeValue = cumulativePoints[cumulativePoints.length - 1] ?? 0
  const cumulativeMax = Math.max(1, cumulativeValue)
  const cumulativeStep = cumulativePoints.length > 1 ? 100 / (cumulativePoints.length - 1) : 100
  const cumulativeLine = cumulativePoints
    .map((value, index) => `${index === 0 ? "M" : "L"}${(index * cumulativeStep).toFixed(2)},${(40 - (value / cumulativeMax) * 36).toFixed(2)}`)
    .join(" ")
  const cumulativeArea = `${cumulativeLine} L100,40 L0,40 Z`

  const mostActive = snapshot.summary.peaks.messages
  const tokenPeak = snapshot.summary.peaks.tokens
  const mostActiveDay = mostActive ? days.find((day) => day.date === mostActive.date) ?? null : null
  const averageMessages = totals.activeDays > 0 ? totals.messagesUser / totals.activeDays : 0
  const modelRows = snapshot.summary.models.slice(0, 4)
  const otherTokens = snapshot.summary.models.slice(4).reduce((sum, row) => sum + row.tokens, 0)
  const modelSum = snapshot.summary.models.reduce((sum, row) => sum + row.tokens, 0)

  return (
    <div className="settings-page settings-usage" data-settings-page="usage">
      {header}
      {offlineCache ? (
        <p className="settings-usage-stale" role="status" data-settings-usage-offline={deviceOffline ? "device" : "cache"}>
          {offlineText}
        </p>
      ) : null}
      {coverage && coverageWarn ? <p className="settings-usage-coverage">{coverage}</p> : null}

      <section className="settings-usage-stats" aria-label={t("Last 30 Days Summary")}>
        {summaryCards.map((card) => (
          <div key={card.label} className="settings-usage-card settings-usage-stat">
            <p className="settings-usage-stat-label">
              <span className="settings-usage-dot" aria-hidden="true" />
              {card.label}
            </p>
            <p className="settings-usage-stat-value">
              {card.value}
              {card.unit ? <span className="settings-usage-stat-unit">{card.unit}</span> : null}
            </p>
            <p className="settings-usage-stat-sub">{card.sub}</p>
          </div>
        ))}
      </section>

      <section className="settings-usage-card settings-usage-quota" aria-label={t("This Month's Usage and Provider Budget")}>
        <div className="settings-usage-quota-head">
          <span className="settings-usage-quota-title">
            <SettingsHoverTitle tooltip={t("Local monthly token alert threshold, stored only in the current browser. It does not limit actual model calls.")}>{t("Monthly usage · provider")}</SettingsHoverTitle>
          </span>
          <div className="settings-usage-quota-presets" role="group" aria-label={t("Monthly token budget")}>
            {MONTHLY_BUDGET_PRESETS.map((preset) => {
              const active = prefs.monthlyTokenBudget === preset
              return (
                <button
                  key={preset}
                  type="button"
                  aria-pressed={active}
                  className={active ? "settings-usage-quota-preset is-active" : "settings-usage-quota-preset"}
                  onClick={() => act.setPref("monthlyTokenBudget", preset)}
                >
                  {monthlyBudgetPresetLabel(preset)}
                </button>
              )
            })}
          </div>
        </div>
        <p className="settings-usage-quota-sub">
          {quotaSummary.budgetTokens > 0
            ? tpl`${quotaSummary.monthLabel} used ${formatTokenCount(quotaSummary.monthTokens)} / budget ${formatTokenCount(quotaSummary.budgetTokens)} Tokens (${formatPercent(quotaSummary.usageRatio ?? 0)})`
            : tpl`${quotaSummary.monthLabel} total ${formatTokenCount(quotaSummary.monthTokens)} Tokens · ${quotaSummary.activeDays} active days`}
        </p>
        <div className="settings-usage-quota-bar" aria-hidden="true">
          <span
            className={quotaSummary.overBudget ? "is-over" : undefined}
            style={{
              width: `${quotaSummary.budgetTokens > 0 ? Math.min(100, Math.round((quotaSummary.usageRatio ?? 0) * 100)) : quotaSummary.monthTokens > 0 ? 100 : 0}%`,
            }}
          />
        </div>
        {quotaSummary.topProviders.length > 0 ? (
          <div className="settings-usage-quota-providers">
            {quotaSummary.topProviders.map((row) => (
              <div key={row.provider} className="settings-usage-quota-provider">
                <span className="settings-usage-quota-provider-name">{row.provider}</span>
                <span className="settings-usage-quota-provider-val">
                  {formatTokenCount(row.tokens)} · {formatPercent(row.share)}
                </span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="settings-usage-quota-foot">
          <span>{t("Sessions this month ")}{formatCount(quotaSummary.monthSessions)}{t(" · messages ")}{formatCount(quotaSummary.monthMessages)}
          </span>
          <span>{quotaSummary.resetLabel}</span>
        </div>
      </section>

      <section className="settings-usage-card settings-usage-heat-card" aria-label={HEAT_LABEL[metric]}>
        <div className="settings-usage-heat-head">
          <h2 className="settings-usage-card-title">{HEAT_LABEL[metric]}</h2>
        </div>
        {view === "daily" ? (
          empty ? (
            <div className="settings-usage-empty">
              <p className="settings-usage-empty-title">{t("No usage activity yet")}</p>
              <p className="settings-usage-empty-body">{t("Your usage activity will appear here once you start chatting with pi.")}</p>
            </div>
          ) : (
            <div className="settings-usage-heat">
              <div className="settings-usage-heat-scroll">
                <div
                  className="settings-usage-heat-grid"
                  role="group"
                  aria-label={t("Daily Usage Heatmap")}
                  onKeyDown={(event) => {
                    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) return
                    const cell = (event.target as HTMLElement).closest<HTMLElement>("[data-usage-date]")
                    const date = cell?.dataset.usageDate
                    if (!date) return
                    event.preventDefault()
                    const delta = event.key === "ArrowUp" ? -7 : event.key === "ArrowDown" ? 7 : event.key === "ArrowLeft" ? -1 : 1
                    const index = cells.findIndex((item) => item.date === date)
                    if (index < 0) return
                    const next = cells[Math.max(0, Math.min(cells.length - 1, index + delta))]
                    if (!next) return
                    const grid = (event.currentTarget as HTMLElement).closest(".settings-usage-heat-scroll")
                    const target = grid?.querySelector<HTMLElement>(`[data-usage-date="${next.date}"]`)
                    target?.focus()
                  }}
                >
                  {weeks.map((week, weekIndex) => (
                    <div key={weekIndex} className="settings-usage-heat-week">
                      {Array.from({ length: 7 }, (_, dayIndex) => {
                        const cell = week[dayIndex]
                        if (!cell) return <span key={dayIndex} className="settings-usage-cell" data-level="0" />
                        const level = cell.day ? heat.bucketOf(metricValueOf(cell.day, metric)) : 0
                        const isToday = cell.date === todayKey
                        return (
                          <button
                            key={cell.date}
                            type="button"
                            className="settings-usage-cell"
                            data-level={level}
                            data-today={isToday ? "" : undefined}
                            data-usage-date={cell.date}
                            tabIndex={isToday ? 0 : -1}
                            aria-label={
                              cell.day
                                ? tpl`${formatDayHuman(cell.date)}: ${formatTokenCount(cell.day.tokens.total)} Tokens / ${formatCount(cell.day.messages.user)} messages / ${formatCount(cell.day.sessions)} sessions`
                                : tpl`${formatDayHuman(cell.date)}: no data`
                            }
                            onFocus={(event) => showTip(cell.date, cell.day, event.currentTarget)}
                            onBlur={() => setTip(null)}
                            onMouseEnter={(event) => showTip(cell.date, cell.day, event.currentTarget)}
                            onMouseLeave={() => setTip(null)}
                          />
                        )
                      })}
                    </div>
                  ))}
                </div>
                <div
                  className="settings-usage-months"
                  aria-hidden="true"
                  style={{ gridTemplateColumns: `repeat(${weeks.length}, 13px)` } as CSSProperties}
                >
                  {monthLabels.map((month) => (
                    <span key={month.key} className="settings-usage-month">
                      {month.label}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          )
        ) : view === "weekly" ? (
          empty ? (
            <div className="settings-usage-empty">
              <p className="settings-usage-empty-title">{t("No usage activity yet")}</p>
              <p className="settings-usage-empty-body">{t("Your weekly usage activity will appear here after you start chatting with pi.")}</p>
            </div>
          ) : (
            <div className="settings-usage-week">
              <div className="settings-usage-bars">
                {weekBuckets.map((week) => (
                  <div key={week.start} className="settings-usage-bar-col" title={`${week.start} ~ ${week.end}`}>
                    <span
                      className="settings-usage-bar"
                      data-peak={week.start === peakWeek.start ? "" : undefined}
                      style={{ height: `${Math.max(2, Math.round((week.value / Math.max(1, peakWeek.value)) * 100))}%` }}
                    />
                  </div>
                ))}
              </div>
              <p className="settings-usage-chart-note">{t("Last 14 weeks (weeks start on Monday); peak week ")}{formatDayHuman(peakWeek.start)} ~ {formatDayHuman(peakWeek.end)}{t(":")}{metricTextOf(peakWeek.value, metric)} {METRIC_UNIT[metric]}{t("; this week ")}{formatDayHuman(latestWeek.start)}{t(" to date:")}{metricTextOf(latestWeek.value, metric)}
              </p>
            </div>
          )
        ) : (
          <div className="settings-usage-cumulative">
            {empty ? (
              <p className="settings-usage-empty-body">{t("Your cumulative usage curve will appear here after you start chatting with pi.")}</p>
            ) : (
              <>
                <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="settings-usage-area" role="img" aria-label={t("Cumulative total area chart")}>
                  <path d={cumulativeArea} className="settings-usage-area-fill" />
                  <path d={cumulativeLine} className="settings-usage-area-line" />
                </svg>
                <p className="settings-usage-chart-note">
                  {days[0]?.date ?? "—"}{t(" to ")}{todayKey}{t(" Total ")}{metricTextOf(cumulativeValue, metric)} {METRIC_UNIT[metric]}
                  {short ? t("(accumulating data)") : ""}
                </p>
              </>
            )}
          </div>
        )}
      </section>

      <div className="settings-usage-detail-grid">
        <section className="settings-usage-card settings-usage-detail" aria-label={t("Details")}>
          <h2 className="settings-usage-card-title">{t("Details")}</h2>
          <div className="settings-usage-detail-row">
            <span>{t("Most active day")}</span>
            <span className="settings-usage-detail-value">
              {mostActive ? (
                <>
                  {formatDayDate(mostActive.date)}
                  <small>
                    {formatDayWeekday(mostActive.date)} · {formatCount(mostActive.value)}{t(" messages · ")}{formatCount(mostActiveDay?.sessions ?? 0)}{t(" sessions")}</small>
                </>
              ) : (
                "—"
              )}
            </span>
          </div>
          <div className="settings-usage-detail-row">
            <span>{t("Daily token peak")}</span>
            <span className="settings-usage-detail-value settings-usage-peak">
              {tokenPeak ? (
                <>
                  {formatTokenCount(tokenPeak.value)}
                  <small>
                    {formatDayDate(tokenPeak.date)} · {formatDayWeekday(tokenPeak.date)}
                  </small>
                </>
              ) : (
                "—"
              )}
            </span>
          </div>
          <div className="settings-usage-detail-row">
            <SettingsHoverTitle tooltip={t("Average calculated only across active days with messages in the last 30 days.")}>{t("Average daily messages")}</SettingsHoverTitle>
            <span className="settings-usage-detail-value">
              {averageMessages > 0 ? tpl`${averageMessages.toFixed(1)} items` : "—"}
            </span>
          </div>
        </section>

        <section className="settings-usage-card settings-usage-models" aria-label={t("Breakdown by Model")}>
          <h2 className="settings-usage-card-title">
            <SettingsHoverTitle tooltip={t("Token processing share by model over the last 30 days.")}>{t("Breakdown by Model")}</SettingsHoverTitle>
          </h2>
          {modelRows.length === 0 ? (
            <p className="settings-usage-empty-body">{t("No model usage data yet.")}</p>
          ) : (
            <>
              {modelRows.map((row, index) => (
                <div key={`${row.provider}/${row.model}`} className="settings-usage-model-row">
                  <span className="settings-usage-model-top">
                    <span className="settings-usage-model-name">{row.model}</span>
                    <span className="settings-usage-model-pct">{formatPercent(modelSum > 0 ? row.tokens / modelSum : 0)}</span>
                  </span>
                  <span className="settings-usage-model-bar">
                    <span
                      className="settings-usage-model-fill"
                      data-rank={index}
                      style={{ width: `${modelSum > 0 ? Math.round((row.tokens / modelSum) * 100) : 0}%` }}
                    />
                  </span>
                </div>
              ))}
              {otherTokens > 0 ? (
                <div className="settings-usage-model-row">
                  <span className="settings-usage-model-top">
                    <span className="settings-usage-model-name">{t("Other models")}</span>
                    <span className="settings-usage-model-pct">{formatPercent(modelSum > 0 ? otherTokens / modelSum : 0)}</span>
                  </span>
                  <span className="settings-usage-model-bar">
                    <span
                      className="settings-usage-model-fill"
                      data-rank="other"
                      style={{ width: `${modelSum > 0 ? Math.round((otherTokens / modelSum) * 100) : 0}%` }}
                    />
                  </span>
                </div>
              ) : null}
            </>
          )}
        </section>
      </div>

      {tip && tip.snapshot === snapshot ? (
        <div
          className="settings-usage-tip"
          role="tooltip"
          style={{ left: tip.x, top: tip.y }}
        >
          <b>{formatDayHuman(tip.date)}</b>
          <span>
            {tip.day
              ? tpl`${formatTokenCount(tip.day.tokens.total)} Tokens · ${formatCount(tip.day.messages.user)} messages · ${formatCount(tip.day.sessions)} sessions`
              : t("No data")}
          </span>
        </div>
      ) : null}
    </div>
  )
}
