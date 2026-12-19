/**
 * Model cost note (G12, protocol-followups §8; orange line on Gemini row in replica c/model-menu and cost line on explainer card). Pure function tested with node --test.
 * Data comes from pi's forwarded ModelCost in get_available_models: { input, output, cacheRead, cacheWrite, tiers?[]{ input, ..., inputTokensAbove } }.
 * pi provides no prose description, so it is derived from numbers: ratio = tier.input / cost.input. Legacy pi lacks tiers, so no note appears.
 */

import { translate as __piT, tpl } from "../../i18n/index.ts"
function positive(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null
}

/** Threshold token count: "200k" / "128k" / "1M" / "1.05M" / "800" */
function tokensLabel(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round((n / 1000) * 10) / 10}k`
  return `${Math.round((n / 1_000_000) * 100) / 100}M`
}

/**
 * cost -> "Input over 200k is priced at Double per unit" / "Input over 128k is priced at x1.5 per unit".
 * - Uses only the first tier (lowest threshold) when multiple tiers exist;
 * - Rounds ratio to 2 decimals; renders 2 as "Double" and omits note when ratio is 1 (unchanged);
 * - Returns null when tiers are missing, base price is non-positive, or tier lacks threshold/price.
 */
export function costNoteOf(cost: unknown): string | null {
  if (!cost || typeof cost !== "object") return null
  const { input, tiers } = cost as { input?: unknown; tiers?: unknown }
  const base = positive(input)
  if (base === null || !Array.isArray(tiers)) return null
  let first: { above: number; input: number } | null = null
  for (const raw of tiers) {
    if (!raw || typeof raw !== "object") continue
    const t = raw as { inputTokensAbove?: unknown; input?: unknown }
    const above = positive(t.inputTokensAbove)
    const price = positive(t.input)
    if (above === null || price === null) continue
    if (!first || above < first.above) first = { above, input: price }
  }
  if (!first) return null
  const r = Math.round((first.input / base) * 100) / 100
  if (r === 1) return null
  return tpl`Input over ${tokensLabel(first.above)} is priced at ${r === 2 ? __piT("Double") : ` ×${r}`} per unit`
}
