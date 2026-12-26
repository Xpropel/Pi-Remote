/**
 * Settings > Usage activity (design spec §12 / source settings-set-usage.html).
 *
 * Data: reuses the live ui/src/pi/usage pipeline (useUsageActivity -> relay.getUsage -> usage.activity.v1),
 * Source time and incomplete coverage remain visible while a refresh is pending.
 * Definitions: tokens count API processing volume, bucketed by device local date, deduplicated per session record; **no cost shown**.
 * Layout: SETTINGS_PAGE_META.usage.wide = true gives an 880px column (other pages use 692px).
 * Color: data accents use --st-accent; today border and daily peak highlights use terracotta.
 */
import type { ReactNode } from "react"
import { UsageHeatmap } from "../../usage/UsageHeatmap.tsx"
import { usageValue as metricValueOf, weeklyUsage } from "../../usage/calendar.ts"
import {
  addDaysToDayKey,
  formatCount,
  formatPercent,
  formatTokenCount,
  MONTHLY_BUDGET_PRESETS,
  monthlyBudgetPresetLabel,
  monthlyQuotaSummaryOf,
  usageDeltaOf,
  usageTodayDayKey,
  useUsageActivity,
  weekdayOfDayKey,
  type UsageSnapshotV1,
} from "@/pi/usage"
import { usageStatus } from "../../usage/activityStatus.ts"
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

export function UsagePage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const metric = prefs.usageMetric
  const view = prefs.usageRange
  const deviceId = relay.selectedDeviceId ?? relay.selectedDevice?.id ?? undefined
  const usage = useUsageActivity(relay, { deviceId })
  const snapshot: UsageSnapshotV1 | null = usage.snapshot
  const status = usageStatus(usage, deviceId, settingsDeviceOfflineOf(relay))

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
            onChange={(value) => act.setPref("usageMetric", value)}
          />
        </div>
        <div className="settings-usage-control">
          <span className="settings-usage-control-label">{t("View")}</span>
          <SettingsSegmented
            label={t("View")}
            value={view}
            options={VIEW_OPTIONS}
            onChange={(value) => act.setPref("usageRange", value)}
          />
        </div>
      </div>
    </header>
  )

  if (!snapshot?.days.length) {
    const loading = usage.loading
    const copy = status.unavailable
    return (
      <div className="settings-page settings-usage" data-settings-page="usage">
        {header}
        <section className="settings-usage-card settings-usage-state" aria-live="polite">
          <h2 className="settings-usage-state-title">{loading ? t("Reading local usage data…") : copy.title}</h2>
          <p className="settings-usage-state-body">
            {loading ? t("Reading aggregated usage activity from the device; demo data will not be shown.") : copy.body}
          </p>
          {status.coverage && <p className="settings-usage-state-body">{status.coverage}</p>}
          {status.warning && <p role="status">{status.warning}</p>}
          {!loading && status.detail ? (
            <p className="settings-usage-state-error">{status.detail}</p>
          ) : null}
          {status.canRefresh ? (
            <button type="button" className="settings-usage-retry" onClick={usage.refresh}>{snapshot ? t("Refresh") : t("Retry")}</button>
          ) : null}
        </section>
      </div>
    )
  }

  const days = snapshot.days
  const todayKey = usageTodayDayKey(snapshot)
  const quotaSummary = monthlyQuotaSummaryOf(snapshot, todayKey, prefs.monthlyTokenBudget)
  // days is sparse (only recorded dates): measure history span from the first recorded day, not array length.
  const short = days[0].date > addDaysToDayKey(todayKey, -29)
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
    if (short) return t("Accumulating data")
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
      sub: short ? (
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

  const weekBuckets = view === "weekly" ? weeklyUsage(days, todayKey, metric, 14) : []
  const peakWeek = weekBuckets.reduce((best, week) => !best.recorded || week.value > best.value ? week : best, weekBuckets[0])
  const latestWeek = weekBuckets.at(-1)

  const cumulativePoints = view === "cumulative" ? days.reduce<number[]>((points, day) => {
    const previous = points.length > 0 ? points[points.length - 1] : 0
    points.push(previous + metricValueOf(day, metric))
    return points
  }, []) : []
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
      <div className="settings-usage-source" aria-live="polite" aria-busy={usage.loading}>
        <span className="settings-usage-coverage">{status.coverage}</span>
        <button type="button" className="settings-usage-retry" onClick={usage.refresh} disabled={!status.canRefresh}>
          {status.refreshLabel}
        </button>
      </div>
      {status.warning || status.detail ? (
        <p className="settings-usage-stale" role="status" data-settings-usage-offline={status.offline ? "device" : "cache"}>
          {[status.warning, status.detail].filter(Boolean).join(" · ")}
        </p>
      ) : null}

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
          <div>
            <p className="settings-usage-quota-sub">{t("Provider share · last 30 days")}</p>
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
          <UsageHeatmap snapshot={snapshot} metric={metric} weeks={52} key={deviceId} />
        ) : view === "weekly" && latestWeek ? (
          <div className="settings-usage-week">
            <div className="settings-usage-bars">
              {weekBuckets.map(week => {
                const value = week.recorded ? metricTextOf(week.value, metric) : t("No data")
                const title = `${week.start} – ${week.end} · ${value}`
                return (
                  <div key={week.start} className="settings-usage-bar-col" title={title} data-usage-week={week.start}>
                    <span className="sr-only">{title}</span>
                    <span
                      className="settings-usage-bar"
                      data-peak={week.start === peakWeek.start ? "" : undefined}
                      style={{ height: week.value ? `${Math.max(2, Math.round(week.value / peakWeek.value * 100))}%` : 0 }}
                    />
                  </div>
                )
              })}
            </div>
            <p className="settings-usage-chart-note">
              {peakWeek.recorded ? (
                <>
                  {t("Last 14 weeks (weeks start on Monday); peak week ")}{formatDayHuman(peakWeek.start)} ~ {formatDayHuman(peakWeek.end)}
                  {t(":")} {metricTextOf(peakWeek.value, metric)} {METRIC_UNIT[metric]}
                  {t("; this week ")}{formatDayHuman(latestWeek.start)}{t(" to date:")} {latestWeek.recorded ? metricTextOf(latestWeek.value, metric) : t("No data")}
                </>
              ) : t("No data")}
            </p>
          </div>
        ) : (
          <div className="settings-usage-cumulative">
            <svg viewBox="0 0 100 40" preserveAspectRatio="none" className="settings-usage-area" role="img" aria-label={t("Cumulative total area chart")}>
              <path d={cumulativeArea} className="settings-usage-area-fill" />
              <path d={cumulativeLine} className="settings-usage-area-line" />
            </svg>
            <p className="settings-usage-chart-note">
              {days[0]?.date ?? "—"}{t(" to ")}{todayKey}{t(" Total ")}{metricTextOf(cumulativeValue, metric)} {METRIC_UNIT[metric]}
              {short ? t("(accumulating data)") : ""}
            </p>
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

    </div>
  )
}
