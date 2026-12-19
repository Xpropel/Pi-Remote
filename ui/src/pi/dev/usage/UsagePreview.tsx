/**
 * P10 dev-only "Usage activity" preview shell (excluded from production builds).
 *
 * URL params (search or gallery hash):
 * - `fixture=design|realistic|short|empty|longtail` (data source; group A screenshot diff uses design, B–F use realistic)
 * - `usage=normal|short|empty|error|unavailable|loading` (page state; `normal/short/empty` map to snapshots;
 *   `error/unavailable/loading` use `previewState` prop)
 * - `theme=light|dark`, `vp=1440x900|420x844`
 * - `metric=tokens|messages|sessions`, `view=daily|weekly|cumulative` (internal page useState; clicked by label after mount)
 * - `overrides=0`: disable displayOverrides (compare production path vs diff path; enabled by default for design)
 *
 * **design -> displayOverrides mapping** (dev diff only; omitted in production):
 * Page overrides replace the entire label string; include suffixes here to match the hybrid mockup verbatim:
 * - `tokenDeltaText`: "↑38% vs prev 30d" (page normally appends "vs prev 30d")
 * - `yearTokensText`: "18.9M" (page renders "Local total 18.9M")
 * - `monthShareText`: "67%"
 * - `peakTokensText`: "214K · 10/19 · Mon" (page normally renders "value · date")
 */
import { useEffect, useMemo, type CSSProperties } from "react"
import { UsageActivityPage, formatTokenCount, type UsageActivityPageProps } from "@/pi/usage"
import { PI_UI_USAGE_FIXTURES, PI_UI_USAGE_FIXTURE_IDS, piUiUsageFixtureMeta, type PiUiUsageFixtureId } from "./index.ts"

export type UsagePreviewMode = "normal" | "short" | "empty" | "error" | "unavailable" | "loading"
export type UsagePreviewReason = "no_data" | "device_offline" | "unsupported" | "timeout" | "stale"
export type UsagePreviewMetric = "tokens" | "messages" | "sessions"
export type UsagePreviewView = "daily" | "weekly" | "cumulative"

export interface UsagePreviewParams {
  fixture: PiUiUsageFixtureId
  mode: UsagePreviewMode
  theme: "light" | "dark"
  metric: UsagePreviewMetric
  view: UsagePreviewView
  vp: string
  overrides: boolean
  /** Three-state reason (used when previewState=unavailable; defaults to unsupported) */
  reason: UsagePreviewReason
}

const FIXTURE_ALIASES: Record<string, PiUiUsageFixtureId> = {
  design: "design",
  realistic: "realistic",
  normal: "realistic",
  short: "short",
  sparse: "short",
  empty: "empty",
  longtail: "longtail",
}
const MODE_ALIASES: Record<string, UsagePreviewMode> = {
  normal: "normal",
  short: "short",
  empty: "empty",
  error: "error",
  unavailable: "unavailable",
  loading: "loading",
}
const REASONS = ["no_data", "device_offline", "unsupported", "timeout", "stale"] as const
const METRICS = ["tokens", "messages", "sessions"] as const
const VIEWS = ["daily", "weekly", "cumulative"] as const

export function usagePreviewParamsOf(params: URLSearchParams): UsagePreviewParams {
  const mode = MODE_ALIASES[params.get("usage") ?? ""] ?? "normal"
  const fixtureRaw = params.get("fixture") ?? ""
  const fallbackFixture: PiUiUsageFixtureId = mode === "short" ? "short" : mode === "empty" ? "empty" : "design"
  const fixture = FIXTURE_ALIASES[fixtureRaw] ?? fallbackFixture
  const theme = params.get("theme") === "light" ? "light" : "dark"
  const metric = (METRICS as readonly string[]).includes(params.get("metric") ?? "") ? (params.get("metric") as UsagePreviewMetric) : "tokens"
  const view = (VIEWS as readonly string[]).includes(params.get("view") ?? "") ? (params.get("view") as UsagePreviewView) : "daily"
  const vp = /^\d{3,4}x\d{3,4}$/.test(params.get("vp") ?? "") ? (params.get("vp") as string) : "1440x900"
  const reason = (REASONS as readonly string[]).includes(params.get("reason") ?? "") ? (params.get("reason") as UsagePreviewReason) : "unsupported"
  return { fixture, mode, theme, metric, view, vp, overrides: params.get("overrides") !== "0", reason }
}

/** Presentation overrides for the design fixture (see file header); undefined for all other fixtures */
export function usagePreviewOverridesOf(params: UsagePreviewParams): UsageActivityPageProps["displayOverrides"] {
  if (params.fixture !== "design") return undefined
  const targets = piUiUsageFixtureMeta().design.designTargets
  if (!targets) return undefined
  return {
    tokenDeltaText: `${targets.tokenDeltaText} vs prev 30d`,
    yearTokensText: formatTokenCount(targets.yearTokens),
    monthShareText: targets.monthShareText,
    peakTokensText: `${targets.peakTokensText} · 10/19 · Mon`,
  }
}

export interface UsagePreviewPageInput {
  snapshot?: UsageActivityPageProps["snapshot"]
  displayOverrides?: UsageActivityPageProps["displayOverrides"]
  previewState?: UsageActivityPageProps["previewState"]
  previewReason?: UsageActivityPageProps["previewReason"]
}

export function usagePreviewPageInputOf(params: UsagePreviewParams): UsagePreviewPageInput {
  if (params.mode === "loading") return { previewState: "loading" }
  if (params.mode === "error") return { previewState: "error", previewReason: params.reason === "unsupported" ? "timeout" : params.reason }
  if (params.mode === "unavailable") return { previewState: "unavailable", previewReason: params.reason }
  return {
    snapshot: PI_UI_USAGE_FIXTURES[params.fixture],
    displayOverrides: params.overrides ? usagePreviewOverridesOf(params) : undefined,
  }
}

const METRIC_LABEL: Record<UsagePreviewMetric, string> = { tokens: "Token", messages: "Message", sessions: "Sessions" }
const VIEW_LABEL: Record<UsagePreviewView, string> = { daily: "Daily", weekly: "Weekly", cumulative: "Total" }

/** Click metric/view buttons by label after mount (dev preview; page owns these in useState without props) */
function useAutoSwitch(params: UsagePreviewParams): void {
  useEffect(() => {
    if (typeof document === "undefined") return
    const timers: number[] = []
    let tries = 0
    const clickByText = (groupIndex: number, label: string): boolean => {
      const groups = document.querySelectorAll(".pi-usage-seg")
      const group = groups[groupIndex]
      if (!group) return false
      for (const button of [...group.querySelectorAll("button")]) {
        if ((button.textContent ?? "").trim() === label) {
          if (!button.hasAttribute("data-active")) (button as HTMLButtonElement).click()
          return true
        }
      }
      return false
    }
    const apply = (): void => {
      tries += 1
      const metricOk = params.metric === "tokens" || clickByText(0, METRIC_LABEL[params.metric])
      const viewOk = params.view === "daily" || clickByText(1, VIEW_LABEL[params.view])
      if (metricOk && viewOk) return
      if (tries < 20) timers.push(window.setTimeout(apply, 60))
    }
    const raf = window.requestAnimationFrame(apply)
    return () => {
      window.cancelAnimationFrame(raf)
      for (const timer of timers) window.clearTimeout(timer)
    }
  }, [params.metric, params.view, params.mode, params.fixture])
}

export function sizeOfVp(vp: string): { width: number; height: number } {
  const [width, height] = vp.split("x").map(Number)
  return { width: Number.isFinite(width) && width > 0 ? width : 1440, height: Number.isFinite(height) && height > 0 ? height : 900 }
}

export interface UsagePreviewProps {
  params: UsagePreviewParams
  fill?: boolean
}

/** Dev preview body (shared by devPreview.tsx and PiStage usage route) */
export function UsagePreview({ params, fill = true }: UsagePreviewProps) {
  const input = useMemo(() => usagePreviewPageInputOf(params), [params])
  const size = sizeOfVp(params.vp)
  useAutoSwitch(params)
  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.dataset.piTheme = params.theme
  }, [params.theme])
  const outerStyle: CSSProperties = fill
    ? { width: size.width, height: size.height, overflow: "hidden", background: params.theme === "light" ? "#f6f4f1" : "#0e0e10" }
    : { width: "100%", height: "100%", overflow: "auto" }
  return (
    <div
      className="pi-usage-preview"
      data-pi-usage="preview"
      data-pi-usage-fixture={params.fixture}
      data-pi-usage-mode={params.mode}
      data-pi-usage-metric={params.metric}
      data-pi-usage-view={params.view}
      data-pi-usage-preview=""
      data-pi-ready=""
      style={outerStyle}
    >
      <UsageActivityPage theme={params.theme} snapshot={input.snapshot} displayOverrides={input.displayOverrides} previewState={input.previewState} previewReason={input.previewReason} />
    </div>
  )
}

export { PI_UI_USAGE_FIXTURES, PI_UI_USAGE_FIXTURE_IDS }
