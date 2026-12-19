/** Context meter display rules. No React dependency; safe to import directly in tests.
 * pi's contextUsage.percent is in percentage points (100 = full), not a 0..1 ratio.
 * For 1561 tokens / 1M window it is 0.1561 (= 0.16%); multiplying by 100 again would show 15.6%.
 * Prefer tokens / contextWindow when both exist; omit percentages when window is missing or implausibly small.
 */

/** contextWindow values below this are not treated as real capacity (common misconfigs are well under 8k). */
import { t, tpl, getLanguage } from "../i18n/index.ts"
export const MIN_CONTEXT_WINDOW = 8192

export type ContextUsageLike = {
  tokens?: unknown
  contextWindow?: unknown
  percent?: unknown
}

export type ContextReadout = {
  /** none: no usage; untrusted: window missing or too small; ok: trusted window, percent follows readout rules */
  state: "none" | "untrusted" | "ok"
  /** Occupancy ratio 0..1 for progress bars (>1 means over window); null when untrusted. */
  percent: number | null
  /** Short copy; empty when there is no usage. */
  label: string
  /** Structured split of label (R4-3): invariant label === before + (percent ?? "") + after.
   * Non-null only for ok with a trusted ratio (raw percentText), allowing the UI to render
   * the key percentage at weight 700 (DESIGN-V3 typography rule); otherwise percent is null and before holds full label. */
  labelParts: { before: string; percent: string | null; after: string }
  title: string
}

export function formatCount(value: number): string {
  const abs = Math.abs(value)
  const sign = value < 0 ? "-" : ""
  if (abs >= 1_000_000) {
    const n = abs / 1_000_000
    const text = n >= 10 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, "")
    return `${sign}${text}M`
  }
  if (abs >= 1000) {
    const n = abs / 1000
    const text = n >= 10 ? n.toFixed(0) : n.toFixed(1).replace(/\.0$/, "")
    return `${sign}${text}k`
  }
  return value.toLocaleString(getLanguage())
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function percentText(fraction: number): string {
  const pct = fraction * 100
  const digits = pct !== 0 && Math.abs(pct) < 1 ? 2 : 1
  const text = pct.toFixed(digits).replace(/\.0+$/, "").replace(/(\.\d)0$/, "$1")
  return `${text}%`
}

/** Untrusted when window is missing or < 8192. Otherwise usage = tokens / contextWindow, or pi percentPoints / 100. */
export function contextReadout(ctx: ContextUsageLike | null | undefined): ContextReadout {
  const tokens = finite(ctx?.tokens) ? ctx.tokens : null
  const window = finite(ctx?.contextWindow) ? ctx.contextWindow : null
  const percentPoints = finite(ctx?.percent) ? ctx.percent : null
  if (tokens == null && window == null && percentPoints == null) {
    return { state: "none", percent: null, label: "", labelParts: { before: "", percent: null, after: "" }, title: t("No context usage yet") }
  }
  if (window == null || window < MIN_CONTEXT_WINDOW) {
    const label = tokens == null ? t("Window unknown") : tpl`Context ${tokens.toLocaleString(getLanguage())} · window unknown`
    const title = tokens == null ? t("Window unknown") : tpl`${tokens.toLocaleString(getLanguage())} tokens · window unknown`
    return { state: "untrusted", percent: null, label, labelParts: { before: label, percent: null, after: "" }, title }
  }
  const fraction = tokens != null ? tokens / window : percentPoints != null ? percentPoints / 100 : null
  if (fraction == null) {
    const shown = tpl`Window ${window.toLocaleString(getLanguage())}`
    return { state: "ok", percent: null, label: shown, labelParts: { before: shown, percent: null, after: "" }, title: shown }
  }
  const shown = percentText(fraction)
  const ratio = tokens != null
    ? `${tokens.toLocaleString(getLanguage())} / ${window.toLocaleString(getLanguage())}`
    : tpl`Window ${window.toLocaleString(getLanguage())}`
  return { state: "ok", percent: fraction, label: tpl`Context ${shown}`, labelParts: { before: t("Context "), percent: shown, after: "" }, title: tpl`Context ${shown} · ${ratio}` }
}

export type ContextRingSpec = {
  /** Ratio clamped to 0..1: >100% fills the ring (true percentage stays in readout label). */
  fraction: number
  tone: "ok" | "warn" | "bad"
}

/** Ring presentation decision for the status row (R3-6): returns null when no trusted ratio exists
 * (none / untrusted / trusted window with no usage), so the status row shows honest text without inventing a ring.
 * Tone thresholds: >=70% warn, >=90% bad. */
export function contextRingOf(percent: number | null | undefined): ContextRingSpec | null {
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null
  const fraction = Math.max(0, Math.min(1, percent))
  const tone = fraction >= 0.9 ? "bad" : fraction >= 0.7 ? "warn" : "ok"
  return { fraction, tone }
}
