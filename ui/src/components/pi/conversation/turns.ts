/**
 * Split the conversation stream into turns (used by PiTranscript; pure functions loaded directly by node --test, hence relative imports + .ts extensions).
 * - Turn = one user message + subsequent replies; replies before the first user message form a turn with no user card.
 * - Retry collapse: "Regenerate" = pi re-sends the previous user message verbatim as a new trailing turn without replacing or forking (data-interface regenerate).
 *   An errored turn later re-sent verbatim by the next turn collapses into the next turn ("Last attempt failed, retried"); manually re-sending the same text also counts as a retry.
 */
import { turnErrorOf } from "../../../pi/model/turnError.ts"
import type { PiAssistantItem, PiItem, PiUserItem } from "../shared/types.ts"

export type Turn = { user?: PiUserItem; rest: PiItem[] }

/** Split turns by user message */
export function splitTurns(items: readonly PiItem[]): Turn[] {
  const turns: Turn[] = []
  for (const item of items) {
    if (item.kind === "user") turns.push({ user: item, rest: [] })
    else {
      if (turns.length === 0) turns.push({ rest: [] })
      turns[turns.length - 1].rest.push(item)
    }
  }
  return turns
}

export function lastAssistantOf(turn: Turn): PiAssistantItem | undefined {
  for (let i = turn.rest.length - 1; i >= 0; i--) {
    const it = turn.rest[i]
    if (it.kind === "assistant") return it
  }
  return undefined
}

/** An errored turn was retried by the next turn: next user message matches verbatim and was handed off to pi (failed sends, queued, or waiting-for-reconnect don't count) */
export function retriedBy(turn: Turn, next: Turn | undefined): boolean {
  const text = turn.user?.text.trim()
  const again = next?.user
  if (!text || !again || again.text.trim() !== text || again.failed || again.outbox || again.queued) return false
  const last = lastAssistantOf(turn)
  return !!last && turnErrorOf(last.stopReason, last.errorMessage)?.error === true
}

/** Render unit: one turn (index = its position in splitTurns) + turns collapsed into it (earlier errored turns it retried, in order) */
export type TurnView = { turn: Turn; index: number; attempts: Turn[] }
export function turnViewsOf(turns: readonly Turn[]): TurnView[] {
  const views: TurnView[] = []
  let attempts: Turn[] = []
  turns.forEach((turn, index) => {
    if (retriedBy(turn, turns[index + 1])) attempts.push(turn)
    else {
      views.push({ turn, index, attempts })
      attempts = []
    }
  })
  return views
}

/** User card not yet handed to pi (queued for injection, waiting to reconnect, send failed): neither a running turn in pi nor closing the previous turn */
export function notYetWithPi(user: PiUserItem): boolean {
  return !!(user.queued || user.outbox || user.awaiting || user.failed) || user.status === "awaiting"
}

/**
 * Currently running turn (-1 = none): last turn whose user message pi has accepted. Skip trailing user cards not handed to pi and without replies yet --
 * queued messages wait until the previous turn's tools finish, so until then pi is still in the previous turn (no duration or action row; thinking timer and subagent rows stay attached).
 */
export function runningTurnOf(turns: readonly Turn[], running: boolean, newer = 0): number {
  // Working and Regenerate belong to the actual tail, never to a page
  // which has more recent messages outside this reading window.
  if (!running || newer > 0) return -1
  let t = turns.length - 1
  for (; t > 0; t--) {
    const { user, rest } = turns[t]
    if (rest.length > 0 || !user || !notYetWithPi(user)) break
  }
  return t
}

/** Entry end timestamp: assistant message = end time (or start + duration); others = timestamp */
export function itemEndOf(item: PiItem): number | undefined {
  if (item.kind === "assistant") {
    if (item.endedAt != null) return item.endedAt
    if (item.startedAt != null && item.durationMs != null) return item.startedAt + item.durationMs
  }
  return item.timestamp
}

const SETTLED_TOOL = new Set<string>(["output-available", "output-error", "denied", "cancelled"])

/**
 * Turn duration (§1.9, ms; null if missing either end or no reply yet): user message timestamp -> last finished message in the turn.
 * Turns normally end with an assistant message after all tools finish. Exception: turns stopping on a tool-calling assistant message (stopReason toolUse),
 * where tool execution time isn't inside any message's start/end (tool results fold into tool blocks, transcript omits their timestamps), so end must be inferred from the next message.
 * - Message injected into a running turn (queued steer): pi injects it when tools finish (turn_end), taking its timestamp as the previous turn's end (within 1-2 ms of last tool result in session files);
 * - If uninferrable, omit duration rather than showing a short number and correcting later: tools haven't returned, next message not handed to pi, pi exited midway,
 *   and the stop edge (once local user clicks stop it's no longer running; tool results and stop finalization arrive later). Mid-stopped turns end with the stop-finalizing message and use that.
 */
export function turnDurationOf(turns: readonly Turn[], index: number): number | null {
  const turn = turns[index]
  const start = turn?.user?.timestamp
  if (start == null || !turn.rest.some((r) => r.kind === "assistant")) return null
  let end: number | undefined
  for (const item of turn.rest) {
    const e = itemEndOf(item)
    if (e != null && (end == null || e > end)) end = e
  }
  const last = lastAssistantOf(turn)
  if (last?.stopReason === "toolUse") {
    const next = turns[index + 1]?.user
    const handoff = next && !notYetWithPi(next) ? next.timestamp : undefined
    if (handoff == null || !last.blocks.every((b) => b.kind !== "tool" || SETTLED_TOOL.has(b.state))) return null
    if (end == null || handoff > end) end = handoff
  }
  return end == null ? null : end - start
}

/**
 * Which turn owns "Regenerate" (-1 = none): it re-sends the last user message pi received, so pick the latest turn with a reply
 * (trailing unsent / failed user cards don't count); omit while pi is running (regenerate is rejected while busy).
 */
export function retryTurnOf(turns: readonly Turn[], running: boolean, newer = 0): number {
  if (running || newer > 0) return -1
  for (let t = turns.length - 1; t >= 0; t--) if (turns[t].rest.some((r) => r.kind === "assistant")) return t
  return -1
}
