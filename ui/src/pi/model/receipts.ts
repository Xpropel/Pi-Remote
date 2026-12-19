/**
 * Turn receipt row (design §1.9 honest data, §1.10 copy, §10). Pure functions, loaded directly by node --test.
 * Container formats duration via piDuration(workedMs) from components/pi/shared/format.ts (e.g. "Worked 2m 14s"); this module returns milliseconds only.
 */
import type { Item } from "../../relay/transcript.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiTurnInput = {
  /** Entries in one turn: first is the user message, followed by resulting assistant replies */
  items: readonly Item[]
  /** Live thinking duration observed by UI (observedMs); absent for snapshot-restored history */
  thinkingObservedMs?: number | null
}

export type PiTurnReceipts = {
  /** Turn duration = last message timestamp - first user message timestamp; null if either is missing */
  workedMs: number | null
  /** "Thought 6s" (start/end observed) / "Thought" (thinking block without duration); null if no thinking */
  thinking: { text: string; ms: number | null } | null
}

function stamp(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null
}

function endOf(item: Item): number | null {
  if (item.kind === "assistant") return stamp(item.endedAt) ?? stamp(item.timestamp)
  return stamp(item.timestamp)
}

/** Turn -> receipt. Returns null when both fields are absent (row stays hidden). */
export function turnReceipts(turn: PiTurnInput | null | undefined): PiTurnReceipts | null {
  if (!turn || turn.items.length === 0) return null
  const first = turn.items[0]
  const last = turn.items[turn.items.length - 1]
  const start = first.kind === "user" ? stamp(first.timestamp) : null
  const end = turn.items.length > 1 ? endOf(last) : null
  const workedMs = start !== null && end !== null && end >= start ? end - start : null

  const thought = turn.items.some((item) => item.kind === "assistant" && item.blocks.some((b) => b.kind === "thinking"))
  let thinking: PiTurnReceipts["thinking"] = null
  if (thought) {
    const ms = stamp(turn.thinkingObservedMs)
    thinking = ms !== null ? { text: tpl`Thought for ${Math.max(1, Math.round(ms / 1000))} seconds`, ms } : { text: t("Thought"), ms: null }
  }
  if (workedMs === null && thinking === null) return null
  return { workedMs, thinking }
}
