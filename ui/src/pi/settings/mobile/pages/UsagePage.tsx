/**
 * Mobile settings · Usage activity (compact mobile edition).
 *
 * Data source: `useUsageActivity` -> relay `usage_get` / `usage_snapshot` (usage.activity.v1),
 * never fabricated locally; empty / offline / legacy / timeout show honest empty states.
 *
 * Metric / view follow local settings prefs.
 * Heatmap shows the last 26 weeks (design spec mobile section);
 * provider quota card has no data source -> design placeholder.
 */
import { useMemo, useState } from "react"
import {
  addDaysToDayKey,
  formatCount,
  formatPercent,
  formatTokenCount,
  heatmapScaleOf,
  usageDeltaOf,
  usageTodayDayKey,
  weekdayOfDayKey,
} from "@/pi/usage/format"
import { MONTHLY_BUDGET_PRESETS, monthlyBudgetPresetLabel, monthlyQuotaSummaryOf } from "@/pi/usage/monthlyQuota"
import { useUsageActivity } from "@/pi/usage/useUsage"
import type { UsageDay, UsageSnapshotV1 } from "@/pi/usage/types"
import { settingsDeviceOfflineOf } from "../../model.ts"
import { useSettings } from "../../SettingsContext.tsx"
import { heatmapWeekDates } from "../model.ts"
import {
  MobileActionRow,
  MobileCard,
  MobileEmpty,
  MobileGroup,
  MobileNote,
  MobilePageBody,
  MobileRow,
  MobileSegmented,
  MobileStatCard,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

const METRIC_OPTIONS = [
  { value: "messages", label: t("Message count") },
  { value: "tokens", label: "Token" },
  { value: "sessions", label: t("Session count") },
] as const

const RANGE_OPTIONS = [
  { value: "daily", label: t("Daily") },
  { value: "weekly", label: t("Weekly") },
  { value: "cumulative", label: t("Total") },
] as const

const ACTIVITY_LABEL: Record<string, string> = { tokens: t("Token activity"), messages: t("Message activity"), sessions: t("Session activity") }
const WEEKDAY_LABEL = [t("Sunday"), t("Monday"), t("Tuesday"), t("Wednesday"), t("Thursday"), t("Friday"), t("Saturday")]

const REASON_COPY: Record<string, { title: string; body: string }> = {
  unsupported: { title: t("Usage activity data unavailable"), body: t("The current pi extension / relay version doesn't support usage activity data. Upgrade to view it.") },
  no_data: { title: t("No usage activity yet"), body: t("Your usage activity will appear here once you start chatting with pi.") },
  device_offline: { title: t("Device offline; no data to display"), body: t("The device is currently offline, and no cached data is available. It will update automatically when the connection is restored.") },
  timeout: { title: t("Read timed out"), body: t("Timed out reading local usage data. Please try again later.") },
  stale: { title: t("Data may not be up to date"), body: t("Showing relay cached data. It will update automatically when the device reconnects.") },
  invalid: { title: t("Failed to read usage activity data"), body: t("The aggregated data reported by the device failed validation and was not displayed.") },
}

function metricValueOf(day: UsageDay, metric: string): number {
  if (metric === "messages") return day.messages.user
  if (metric === "sessions") return day.sessions
  return day.tokens.total
}

function formatDayHuman(dayKey: string): string {
  const parts = dayKey.split("-").map(Number)
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return dayKey
  const weekday = WEEKDAY_LABEL[weekdayOfDayKey(dayKey)]
  return tpl`${parts[1]}/${parts[2]} · ${weekday}`
}

function sumDays(days: readonly UsageDay[], metric: string): number {
  return days.reduce((total, day) => total + metricValueOf(day, metric), 0)
}

function previousWindow(days: readonly UsageDay[], todayKey: string): UsageDay[] {
  const start = addDaysToDayKey(todayKey, -59)
  const end = addDaysToDayKey(todayKey, -30)
  return days.filter((day) => day.date >= start && day.date <= end)
}

/** Weekly aggregation: 8 weeks back from the Sunday of today's week. */
function weeklyBuckets(days: readonly UsageDay[], todayKey: string, metric: string): { label: string; value: number }[] {
  const currentSunday = addDaysToDayKey(todayKey, -weekdayOfDayKey(todayKey))
  const buckets: { label: string; value: number }[] = []
  for (let index = 7; index >= 0; index -= 1) {
    const start = addDaysToDayKey(currentSunday, -index * 7)
    const end = addDaysToDayKey(start, 6)
    const subset = days.filter((day) => day.date >= start && day.date <= end)
    const parts = start.split("-").map(Number)
    buckets.push({ label: `${parts[1]}/${parts[2]}`, value: sumDays(subset, metric) })
  }
  return buckets
}

function Heatmap({ snapshot, metric }: { snapshot: UsageSnapshotV1; metric: string }) {
  const todayKey = usageTodayDayKey(snapshot)
  const columns = useMemo(() => heatmapWeekDates(todayKey, 26), [todayKey])
  const byDate = useMemo(() => new Map(snapshot.days.map((day) => [day.date, metricValueOf(day, metric)])), [snapshot.days, metric])
  const scale = useMemo(() => heatmapScaleOf([...byDate.values()]), [byDate])
  const max = Math.max(0, ...byDate.values())
  return (
    <div className="sm-heat">
      <div className="sm-heat-body">
        {columns.map((week, weekIndex) => (
          <div className="sm-heat-week" key={`${week[0]}-${weekIndex}`}>
            {week.map((date) => {
              const value = byDate.get(date) ?? 0
              const future = date > todayKey
              const level = future ? 0 : scale.bucketOf(value)
              const label = future
                ? tpl`${date} · not reached`
                : `${formatDayHuman(date)} · ${metric === "messages" ? tpl`${formatCount(value)} items` : metric === "sessions" ? tpl`${formatCount(value)} times` : formatTokenCount(value)}`
              return (
                <span
                  key={date}
                  className="sm-heat-cell"
                  data-level={value > 0 ? level : 0}
                  data-empty={value <= 0 && !future ? "" : undefined}
                  data-future={future ? "" : undefined}
                  data-today={date === todayKey ? "" : undefined}
                  data-hot={value > 0 && value >= max ? "" : undefined}
                  title={label}
                  aria-label={label}
                />
              )
            })}
          </div>
        ))}
      </div>
    </div>
  )
}

function WeeklyBars({ days, todayKey, metric }: { days: readonly UsageDay[]; todayKey: string; metric: string }) {
  const buckets = weeklyBuckets(days, todayKey, metric)
  const max = Math.max(0, ...buckets.map((bucket) => bucket.value))
  return (
    <div className="sm-week-bars">
      {buckets.map((bucket) => (
        <div className="sm-week-row" key={bucket.label}>
          <span className="sm-week-label">{bucket.label}</span>
          <span className="sm-week-track">
            <span className="sm-week-fill" style={{ width: `${max > 0 ? Math.max(2, (bucket.value / max) * 100) : 0}%` }} />
          </span>
          <span className="sm-week-value">{metric === "tokens" ? formatTokenCount(bucket.value) : formatCount(bucket.value)}</span>
        </div>
      ))}
    </div>
  )
}

/** 14-day smooth area sparkline (zero axes/gridlines, clay dot marking today). */
function UsageSparkline({ days, todayKey, metric }: { days: readonly UsageDay[]; todayKey: string; metric: string }) {
  const series = useMemo(() => {
    const byDate = new Map(days.map((d) => [d.date, metricValueOf(d, metric)]))
    const pts: number[] = []
    for (let i = 13; i >= 0; i -= 1) {
      pts.push(byDate.get(addDaysToDayKey(todayKey, -i)) ?? 0)
    }
    const max = Math.max(1, ...pts)
    const w = 112
    const h = 34
    const step = w / Math.max(1, pts.length - 1)
    const coords = pts.map((v, idx) => ({
      x: Number((idx * step).toFixed(1)),
      y: Number((h - 3 - (v / max) * (h - 7)).toFixed(1)),
    }))
    const line = coords.map((p, idx) => `${idx === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ")
    const area = `${line} L${w},${h} L0,${h} Z`
    const last = coords[coords.length - 1] ?? { x: w, y: h - 3 }
    return { line, area, last, hasAny: pts.some((v) => v > 0) }
  }, [days, todayKey, metric])
  if (!series.hasAny) return null
  return (
    <svg className="sm-stat-sparkline" viewBox="0 0 112 36" aria-hidden="true">
      <path className="sm-stat-sparkline-area" d={series.area} />
      <path className="sm-stat-sparkline-line" d={series.line} />
      <circle className="sm-stat-sparkline-dot" cx={series.last.x} cy={series.last.y} r="2.75" />
    </svg>
  )
}

export function UsagePage() {
  const { p, prefs, act } = useSettings()
  const relay = p.relay
  const usage = useUsageActivity(relay, { deviceId: relay.selectedDevice?.id ?? relay.selectedDeviceId ?? undefined })
  const snapshot = usage.snapshot
  const metric = prefs.usageMetric
  const range = prefs.usageRange
  const [retrying, setRetrying] = useState(false)
  const todayKey = snapshot ? usageTodayDayKey(snapshot) : usageTodayDayKey(null)
  const quotaSummary = monthlyQuotaSummaryOf(snapshot, todayKey, prefs.monthlyTokenBudget)
  const totals = snapshot?.summary.totals
  const activeDays = totals?.activeDays ?? 0
  const activeRatio = Math.min(100, Math.round((activeDays / 30) * 100))
  const previous = snapshot ? previousWindow(snapshot.days, todayKey) : []
  const tokenDelta = snapshot ? usageDeltaOf(totals?.tokens ?? 0, previous.reduce((sum, day) => sum + day.tokens.total, 0)) : null
  const messageDelta = snapshot ? usageDeltaOf(totals?.messagesUser ?? 0, previous.reduce((sum, day) => sum + day.messages.user, 0)) : null
  const models = snapshot?.summary.models ?? []
  const modelTotal = models.reduce((sum, row) => sum + row.tokens, 0)
  const topModels = models.slice(0, 3)
  const otherTokens = models.slice(3).reduce((sum, row) => sum + row.tokens, 0)
  const cumulative = snapshot ? sumDays(snapshot.days, metric) : 0
  const reason = usage.reason ? REASON_COPY[usage.reason] : null
  // When device is offline or showing relay cache, mark cached state and lock segments so stale data isn't mistaken for live.
  const deviceOffline = settingsDeviceOfflineOf(relay)
  const offlineCache = deviceOffline || usage.stale || usage.reason === "device_offline"
  const offlineText = deviceOffline
    ? t("Device offline; showing the last cached data (may not be up to date). Metrics / view options are locked and will update automatically when the connection is restored.")
    : t("Data may not be up to date (relay cache); metrics / view options are locked and will update automatically when the device reconnects.")

  const retry = () => {
    setRetrying(true)
    usage.refresh()
    window.setTimeout(() => setRetrying(false), 600)
  }

  return (
    <MobilePageBody page="usage">
      <MobileCard className="sm-usage-controls">
        <MobileSegmented
          label={t("Metric")}
          value={metric}
          options={METRIC_OPTIONS}
          disabled={offlineCache}
          onChange={(value) => act.setPref("usageMetric", value)}
        />
        <MobileSegmented
          label={t("View")}
          value={range}
          options={RANGE_OPTIONS}
          disabled={offlineCache}
          onChange={(value) => act.setPref("usageRange", value)}
        />
      </MobileCard>
      {offlineCache ? <MobileNote>{offlineText}</MobileNote> : null}

      {snapshot ? (
        <>
          <div className="sm-stats sm-stats--bento">
            <div className="sm-stat sm-stat--hero">
              <div className="sm-stat-head">
                <span className="sm-stat-label">{t("Total tokens")}</span>
                {tokenDelta?.show ? (
                  <span className={`sm-delta sm-delta--${tokenDelta.dir}`}>{tokenDelta.text}</span>
                ) : null}
              </div>
              <div className="sm-stat-hero-body">
                <div>
                  <div className="sm-stat-number">{formatTokenCount(totals?.tokens ?? 0)}</div>
                  <div className="sm-stat-aside">{t("Compared with the previous 30 days")}</div>
                </div>
                <UsageSparkline days={snapshot.days} todayKey={todayKey} metric={metric} />
              </div>
            </div>
            <MobileStatCard
              label={t("Messages sent")}
              value={formatCount(totals?.messagesUser ?? 0)}
              unit={t("items")}
              delta={messageDelta?.show ? { text: messageDelta.text, dir: messageDelta.dir } : undefined}
              aside={t("Compared with the previous 30 days")}
            />
            <MobileStatCard label={t("Active days")} value={activeDays} unit={t("/ 30 days")} aside={tpl`${activeRatio}%`} />
            <MobileStatCard
              label={t("Longest streak")}
              value={snapshot.summary.streaks.longest}
              unit={t("days")}
              aside={tpl`${snapshot.summary.streaks.current}-day streak`}
            />
          </div>

          <MobileGroup
            label={t("Monthly usage · provider")}
            tooltip={t("Local monthly token alert threshold, stored only in the current browser. It does not limit actual model calls.")}
            stacked
          >
            <MobileCard>
              <MobileRow
                title={tpl`${quotaSummary.monthLabel} used · ${formatTokenCount(quotaSummary.monthTokens)} tokens`}
                description={
                  quotaSummary.budgetTokens > 0
                    ? tpl`Budget: ${formatTokenCount(quotaSummary.budgetTokens)} tokens (${formatPercent(quotaSummary.usageRatio ?? 0)}) · ${quotaSummary.resetLabel}`
                    : tpl`${quotaSummary.activeDays} active days · ${quotaSummary.resetLabel}`
                }
              >
                <span className="sm-value">
                  {quotaSummary.budgetTokens > 0 ? formatPercent(quotaSummary.usageRatio ?? 0) : t("No limit set")}
                </span>
              </MobileRow>
              <div className="sm-models">
                <div className="sm-model-row">
                  <span className="sm-week-track">
                    <span
                      className="sm-week-fill"
                      style={{
                        width: `${
                          quotaSummary.budgetTokens > 0
                            ? Math.min(100, Math.round((quotaSummary.usageRatio ?? 0) * 100))
                            : quotaSummary.monthTokens > 0
                              ? 100
                              : 0
                        }%`,
                      }}
                    />
                  </span>
                  <span className="sm-model-percent">
                    {quotaSummary.budgetTokens > 0 ? formatPercent(quotaSummary.usageRatio ?? 0) : formatTokenCount(quotaSummary.monthTokens)}
                  </span>
                </div>
                <MobileSegmented
                  label={t("Monthly token budget")}
                  value={String(prefs.monthlyTokenBudget)}
                  options={MONTHLY_BUDGET_PRESETS.map((preset) => ({
                    value: String(preset),
                    label: monthlyBudgetPresetLabel(preset),
                  }))}
                  onChange={(value) => act.setPref("monthlyTokenBudget", Number(value))}
                />
                {quotaSummary.topProviders.map((row) => (
                  <div className="sm-model-row" key={row.provider}>
                    <span className="sm-model-name">{row.provider}</span>
                    <span className="sm-model-track">
                      <span className="sm-model-fill" style={{ width: `${Math.max(2, row.share * 100)}%` }} />
                    </span>
                    <span className="sm-model-percent">{formatPercent(row.share)}</span>
                  </div>
                ))}
              </div>
            </MobileCard>
          </MobileGroup>

          <MobileGroup label={ACTIVITY_LABEL[metric] ?? t("Token activity")} stacked>
            <MobileCard>
              {range === "daily" ? (
                <Heatmap snapshot={snapshot} metric={metric} />
              ) : range === "weekly" ? (
                <WeeklyBars days={snapshot.days} todayKey={todayKey} metric={metric} />
              ) : (
                <div className="sm-cumulative">
                  <div className="sm-cumulative-label">{t("Total")}</div>
                  <div className="sm-cumulative-value">
                    {metric === "tokens" ? formatTokenCount(cumulative) : formatCount(cumulative)}
                  </div>
                  <div className="sm-cumulative-aside">
                    {snapshot.range.firstDay ?? snapshot.days[0]?.date ?? "—"}{t(" to ")}{snapshot.range.lastDay ?? todayKey}
                  </div>
                </div>
              )}
            </MobileCard>
          </MobileGroup>

          <MobileGroup label={t("Details")}>
            <MobileRow title={t("Most active day")}>
              <span className="sm-value">
                {snapshot.summary.peaks.messages
                  ? tpl`${formatDayHuman(snapshot.summary.peaks.messages.date)} · ${formatCount(snapshot.summary.peaks.messages.value)} messages`
                  : "—"}
              </span>
            </MobileRow>
            <MobileRow title={t("Daily token peak")}>
              <span className="sm-value">
                {snapshot.summary.peaks.tokens ? (
                  <>
                    <b className="sm-peak">{formatTokenCount(snapshot.summary.peaks.tokens.value)}</b>
                    <span> · {formatDayHuman(snapshot.summary.peaks.tokens.date)}</span>
                  </>
                ) : (
                  "—"
                )}
              </span>
            </MobileRow>
            <MobileRow
              title={t("Average daily messages")}
              tooltip={t("Average calculated only across active days with messages in the last 30 days.")}
            >
              <span className="sm-value">
                {activeDays > 0 ? tpl`${formatCount((totals?.messagesUser ?? 0) / activeDays)} messages · last 30 days` : "—"}
              </span>
            </MobileRow>
            {models.length > 0 ? (
              <div className="sm-models">
                <div className="sm-models-title">{t("By model · last 30 days")}</div>
                {modelTotal > 0 ? (
                  <div className="sm-segbar" data-pi-segmented-bar="">
                    <div className="sm-segbar-track">
                      {topModels.map((row, idx) => (
                        <span
                          key={`${row.provider}/${row.model}`}
                          className="sm-segbar-seg"
                          data-rank={String(idx)}
                          style={{ width: `${Math.max(2, (row.tokens / modelTotal) * 100)}%` }}
                        />
                      ))}
                      {otherTokens > 0 ? (
                        <span
                          className="sm-segbar-seg"
                          data-rank="other"
                          style={{ width: `${Math.max(2, (otherTokens / modelTotal) * 100)}%` }}
                        />
                      ) : null}
                    </div>
                    <div className="sm-segbar-legend">
                      {topModels.map((row, idx) => (
                        <span key={`${row.provider}/${row.model}`} className="sm-segbar-item">
                          <span className="sm-segbar-dot" data-rank={String(idx)} />
                          <span>{row.model}</span>
                          <span>{`${Math.round((row.tokens / modelTotal) * 100)}%`}</span>
                        </span>
                      ))}
                      {otherTokens > 0 ? (
                        <span className="sm-segbar-item">
                          <span className="sm-segbar-dot" data-rank="other" />
                          <span>{t("Other models")}</span>
                          <span>{`${Math.round((otherTokens / modelTotal) * 100)}%`}</span>
                        </span>
                      ) : null}
                    </div>
                  </div>
                ) : null}
                {topModels.map((row) => (
                  <div className="sm-model-row" key={`${row.provider}/${row.model}`}>
                    <span className="sm-model-name">{row.model}</span>
                    <span className="sm-model-track">
                      <span
                        className="sm-model-fill"
                        style={{ width: `${modelTotal > 0 ? Math.max(2, (row.tokens / modelTotal) * 100) : 0}%` }}
                      />
                    </span>
                    <span className="sm-model-percent">{modelTotal > 0 ? `${Math.round((row.tokens / modelTotal) * 100)}%` : "—"}</span>
                  </div>
                ))}
                {otherTokens > 0 || models.length > 3 ? (
                  <div className="sm-model-row">
                    <span className="sm-model-name">{t("Other models")}</span>
                    <span className="sm-model-track">
                      <span
                        className="sm-model-fill"
                        style={{ width: `${modelTotal > 0 ? Math.max(2, (otherTokens / modelTotal) * 100) : 0}%` }}
                      />
                    </span>
                    <span className="sm-model-percent">{modelTotal > 0 ? `${Math.round((otherTokens / modelTotal) * 100)}%` : "—"}</span>
                  </div>
                ) : null}
              </div>
            ) : null}
          </MobileGroup>

        </>
      ) : (
        <MobileGroup stacked>
          <MobileCard>
            <MobileEmpty
              title={usage.loading ? t("Reading usage activity…") : reason?.title ?? t("Reading usage activity…")}
              body={usage.loading ? t("Aggregating from pi session records on the device. Please wait.") : reason?.body ?? t("Aggregated from pi session records on the device.")}
            />
            {!usage.loading ? (
              <MobileActionRow title={retrying ? t("Retrying…") : t("Read again")} onClick={retry} />
            ) : null}
          </MobileCard>
        </MobileGroup>
      )}

      {usage.error && !usage.loading ? <MobileNote>{t("Reading tips:")}{usage.error}</MobileNote> : null}
    </MobilePageBody>
  )
}
