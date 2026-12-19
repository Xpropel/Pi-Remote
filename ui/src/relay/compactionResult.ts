/** Pure logic for quantitative compaction display (R3-3 item 2): extract tokensBefore / estimatedTokensAfter
 *  from compact command replies / compaction_end events and join into one quantitative line.
 *
 *  Honest convention: omit any missing segment; never fabricate or pass off current contextUsage as post-compaction value.
 */

import { tpl, getLanguage } from "../i18n/index.ts"
export type CompactionNumbers = {
  tokensBefore?: number
  estimatedTokensAfter?: number
}

function finiteCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Extract numeric values from any reply/event object; both missing -> null (nothing quantitative to show). */
export function compactionNumbersOf(data: unknown): CompactionNumbers | null {
  if (!data || typeof data !== "object") return null
  const rec = data as Record<string, unknown>
  // compaction_end puts the result under result; compact command reply is flat. Handle both.
  const nested = rec.result && typeof rec.result === "object" ? (rec.result as Record<string, unknown>) : null
  const before = finiteCount(rec.tokensBefore) ?? (nested ? finiteCount(nested.tokensBefore) : undefined)
  const after = finiteCount(rec.estimatedTokensAfter) ?? (nested ? finiteCount(nested.estimatedTokensAfter) : undefined)
  if (before == null && after == null) return null
  const out: CompactionNumbers = {}
  if (before != null) out.tokensBefore = before
  if (after != null) out.estimatedTokensAfter = after
  return out
}

export function formatTokenCount(value: number): string {
  return Math.round(value).toLocaleString(getLanguage())
}

/** Quantitative copy: both present -> "Compacted: ~X -> Y tokens, saved ~Z tokens (~P%)";
 *  only one present -> show that segment only; neither -> empty string (layer falls back to non-quantitative copy). */
export function compactionResultText(numbers: CompactionNumbers | null): string {
  if (!numbers) return ""
  const before = numbers.tokensBefore
  const after = numbers.estimatedTokensAfter
  if (before != null && after != null) {
    const saved = before - after
    if (saved > 0 && before > 0) {
      const pct = Math.round((saved / before) * 100)
      return tpl`Compacted: ~${formatTokenCount(before)} tokens → ${formatTokenCount(after)} tokens, saving ~${formatTokenCount(saved)} tokens (~${pct}%)`
    }
    return tpl`Compacted: ~${formatTokenCount(before)} tokens → ${formatTokenCount(after)} tokens`
  }
  if (before != null) return tpl`Compacted: ~${formatTokenCount(before)} tokens before compaction`
  if (after != null) return tpl`Compacted: ~${formatTokenCount(after)} tokens after compaction`
  return ""
}
