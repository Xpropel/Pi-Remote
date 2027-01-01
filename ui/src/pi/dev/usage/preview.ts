import type { UsageActivityPageProps } from "../../usage/UsageActivityPage.tsx"
import { formatTokenCount } from "../../usage/format.ts"
import { PI_UI_USAGE_FIXTURES, piUiUsageFixtureMeta, type PiUiUsageFixtureId } from "./index.ts"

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
  const modeRaw = params.get("usage") ?? ""
  const mode = Object.hasOwn(MODE_ALIASES, modeRaw) ? MODE_ALIASES[modeRaw] : "normal"
  const fixtureRaw = params.get("fixture") ?? ""
  const fallbackFixture: PiUiUsageFixtureId = mode === "short" ? "short" : mode === "empty" ? "empty" : "design"
  const fixture = Object.hasOwn(FIXTURE_ALIASES, fixtureRaw) ? FIXTURE_ALIASES[fixtureRaw] : fallbackFixture
  const theme = params.get("theme") === "light" ? "light" : "dark"
  const metric = (METRICS as readonly string[]).includes(params.get("metric") ?? "") ? (params.get("metric") as UsagePreviewMetric) : "tokens"
  const view = (VIEWS as readonly string[]).includes(params.get("view") ?? "") ? (params.get("view") as UsagePreviewView) : "daily"
  const vp = /^[1-9]\d{2,3}x[1-9]\d{2,3}$/.test(params.get("vp") ?? "") ? (params.get("vp") as string) : "1440x900"
  const reason = (REASONS as readonly string[]).includes(params.get("reason") ?? "") ? (params.get("reason") as UsagePreviewReason) : "unsupported"
  return { fixture, mode, theme, metric, view, vp, overrides: params.get("overrides") !== "0", reason }
}

/** Presentation overrides for the design fixture; undefined for all other fixtures */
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

export function sizeOfVp(vp: string): { width: number; height: number } {
  const [width, height] = vp.split("x").map(Number)
  return { width: Number.isFinite(width) && width > 0 ? width : 1440, height: Number.isFinite(height) && height > 0 ? height : 900 }
}
