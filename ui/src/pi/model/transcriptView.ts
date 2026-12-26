/**
 * Pure helpers for TranscriptContainer (PLAN 5.4 / §7.2): relay transcript -> PiTranscript props.
 * Pure functions loaded directly by node --test (relative imports include .ts). Rules:
 * - Honest data (design §1.9): omit duration when timestamps are missing; thinking duration exists only when start/end were observed live (observedMs), else restored snapshots show "Thought".
 * - Promoted patch on tool blocks (G5) passes to the diff card (PiToolBlock.details.patch); write has no patch and uses input.content.
 * - Default expansion (inferred, matching replica screens): while a turn runs with no pending approval and right pane closed, expand this turn's thinking blocks and running terminal cards
 *   (when pane is open, terminal output expands in the terminal view, §1.8 one place per command); failed terminal cards expand only when stderr still matters:
 *   turn ended with error, or it is the last command in the turn (earlier failures bypassed by the agent stay collapsed; see liveExpandedOf).
 */
import { isLiveThinking, toolDisplayState, type Block, type Item } from "../../relay/transcript.ts"
import { incompleteHistoryText } from "../../relay/flowNotice.ts"
import { turnErrorOf } from "./turnError.ts"
import { agentIsActive, type AgentEntry } from "../../chat/capsules/workingModel.ts"
import { abortedToolResult } from "../../chat/capsules/terminalModel.ts"
import { assistantMarkdown } from "../../conversation/messageActionsModel.ts"
import type { PiItem, PiSubagent, PiUserItem } from "../../components/pi/shared/types.ts"
import type { OutboxEntry } from "./outbox.ts"
import { translate as __piT, tpl } from "../../i18n/index.ts"

type ToolBlock = Extract<Block, { kind: "tool" }>

const TERMINAL_TOOLS = new Set(["bash", "powershell", "shell"])

function isTerminalTool(block: Block): block is ToolBlock {
  return block.kind === "tool" && TERMINAL_TOOLS.has(block.name.trim().toLowerCase())
}

/** Key for a thinking block (used by PiTranscript expanded / observed): "<item.key>:<blockIndex>" */
export function thinkingKey(itemKey: string, index: number): string {
  return `${itemKey}:${index}`
}

/**
 * relay items -> PiTranscript items: copy tool patch into details.patch; attach observed thinking duration.
 * Unchanged items keep their original reference for cheap equality checks.
 */
export function piItemsOf(items: readonly Item[], observedMs?: ReadonlyMap<string, number> | null): PiItem[] {
  return items.map((item): PiItem => {
    // Compaction summary receipt uses design D19 "Context compacted" (relay transcript keeps legacy "Earlier conversation collapsed"; branch summaries unchanged)
    if (item.kind === "summary") return item.title === __piT("Earlier conversation collapsed") ? { ...item, title: __piT("Context compacted") } : item
    if (item.kind !== "assistant") return item
    let changed = false
    const blocks = item.blocks.map((block, index) => {
      if (block.kind === "tool" && typeof block.patch === "string" && block.patch) {
        changed = true
        return { ...block, details: { patch: block.patch } }
      }
      if (block.kind === "thinking") {
        const ms = observedMs?.get(thinkingKey(item.key, index))
        if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) {
          changed = true
          return { ...block, observedMs: ms }
        }
      }
      return block
    })
    return changed ? { ...item, blocks } : item
  })
}

/** Subset of OutboxEntry fields needed at the tail of the stream */
export type PiOutboxStreamEntry = Pick<OutboxEntry, "cid" | "text" | "status" | "at">

/**
 * Local outbox (P5.6, design §1.12 / A07) -> trailing user cards marked outbox (PiUserItem.outbox).
 * - Renders only unsent entries (queued, plus replaying briefly before echo); skips any cid already echoed in transcript
 *   (useRelay echoes the bubble with the same cid first and owns sending/delivered/failed afterward).
 * - Skips failed: replay failures live in the transcript ("Send failed · Retry"); post-reload unknown outcomes stay in the queue panel only
 *   to avoid showing duplicate cards in the stream.
 * Matches gallery screen a/reconnecting (from "remote" = sent from web; key uses cid so retry rebuilds the row).
 */
export function outboxItemsOf(outbox: readonly PiOutboxStreamEntry[], items: readonly Item[]): PiUserItem[] {
  if (outbox.length === 0) return []
  const shown = new Set<string>()
  for (const item of items) if (item.kind === "user" && item.cid) shown.add(item.cid)
  const out: PiUserItem[] = []
  for (const entry of outbox) {
    if (entry.status === "failed" || shown.has(entry.cid)) continue
    out.push({ kind: "user", key: `outbox-${entry.cid}`, text: entry.text, images: [], timestamp: entry.at, from: "remote", cid: entry.cid, outbox: true, ...(entry.status === "awaiting" ? { awaiting: true } : {}) })
  }
  return out
}

/** Split items into turns by user message: returns [start, end) ranges; items before the first user message form their own turn */
function turnRanges(items: readonly Item[]): [number, number][] {
  const out: [number, number][] = []
  let start = 0
  for (let i = 1; i <= items.length; i++) {
    if (i === items.length || items[i].kind === "user") {
      if (i > start) out.push([start, i])
      start = i
    }
  }
  return out
}

/**
 * [start, end) range of the active pi turn: the last turn, skipping trailing turns containing only an undelivered user message (awaiting or failed) --
 * queued messages inject only after the prior turn's tool finishes, so pi is still in the previous turn (matches PiTranscript runningTurnOf).
 */
function activeRangeOf(items: readonly Item[]): [number, number] | undefined {
  const ranges = turnRanges(items)
  let t = ranges.length - 1
  for (; t > 0; t--) {
    const [from, to] = ranges[t]
    const first = items[from]
    if (to - from > 1 || first.kind !== "user" || (first.status !== "awaiting" && !first.failed)) break
  }
  return ranges[t]
}

function stamp(n: unknown): number | null {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : null
}

/** Start timestamp of the running turn: its user message timestamp, else first assistant startedAt/timestamp, else null (never fabricated) */
export function turnStartOf(items: readonly Item[]): number | null {
  const last = activeRangeOf(items)
  if (!last) return null
  const first = items[last[0]]
  if (first.kind === "user" && stamp(first.timestamp) !== null) return stamp(first.timestamp)
  for (let i = last[0]; i < last[1]; i++) {
    const it = items[i]
    if (it.kind === "assistant") return stamp(it.startedAt) ?? stamp(it.timestamp)
  }
  return null
}

/**
 * Running row (PiTranscript running): shown only while turn is busy. waiting = approval card pending (approval/answer state lives on the card, not in a trailing running row, §5).
 * When since is null, the row omits elapsed time.
 */
export function runningOf(items: readonly Item[], busy: boolean, waiting: boolean): { since: number | null; line: boolean } | null {
  if (!busy) return null
  return { since: turnStartOf(items), line: !waiting }
}

export type PiExpandInput = {
  /** Turn is running (relay.busy) */
  running: boolean
  /** Approval card pending: skip auto-expand (terminal card is paused at confirmation, G6) */
  waiting: boolean
  /** Right pane open (desktop): narrow main column suppresses auto-expand; terminal output expands in the terminal view (§1.8) */
  paneOpen: boolean
}

/** Failed terminal card (denied / timeout / aborted render as muted one-line text, excluded) */
function isFailedCard(block: Block): block is ToolBlock {
  return isTerminalTool(block) && toolDisplayState(block) === "failed" && block.outcome !== "timeout" && !abortedToolResult(block.outputText)
}

/** Last terminal command in the turn regardless of outcome; null if none */
function lastCommandOf(turn: readonly Item[]): Block | null {
  for (let i = turn.length - 1; i >= 0; i--) {
    const it = turn[i]
    if (it.kind !== "assistant") continue
    for (let k = it.blocks.length - 1; k >= 0; k--) if (isTerminalTool(it.blocks[k])) return it.blocks[k]
  }
  return null
}

/** Turn ended in error: last assistant message ends with a red error line (aborted/truncated excluded) */
function endedWithError(turn: readonly Item[]): boolean {
  for (let i = turn.length - 1; i >= 0; i--) {
    const it = turn[i]
    if (it.kind === "assistant") return turnErrorOf(it.stopReason, it.errorMessage)?.error === true
  }
  return false
}

/**
 * Blocks expanded by default (tool block ids, thinking keys); see file header. Failed terminal cards:
 * - While running: expand only if still the last command in the turn; collapse once the agent runs another command after it.
 * - After turn ends (latest turn with an assistant reply): expand all failed cards if ended in error; else expand only a failed last command.
 */
export function liveExpandedOf(items: readonly Item[], input: PiExpandInput): string[] {
  const out: string[] = []
  if (input.running) {
    const last = activeRangeOf(items)
    if (input.waiting || input.paneOpen || !last) return out
    const lastCommand = lastCommandOf(items.slice(last[0], last[1]))
    for (let i = last[0]; i < last[1]; i++) {
      const it = items[i]
      if (it.kind !== "assistant") continue
      it.blocks.forEach((block, index) => {
        if (block.kind === "thinking" && block.text.trim()) out.push(thinkingKey(it.key, index))
        else if (isTerminalTool(block) && toolDisplayState(block) === "running") out.push(block.id)
        else if (block === lastCommand && isFailedCard(block)) out.push(block.id)
      })
    }
    return out
  }
  const turns = turnRanges(items)
  for (let t = turns.length - 1; t >= 0; t--) {
    const [from, to] = turns[t]
    const turn = items.slice(from, to)
    if (!turn.some((it) => it.kind === "assistant")) continue
    const allFailed = endedWithError(turn)
    const lastCommand = lastCommandOf(turn)
    for (const it of turn) {
      if (it.kind !== "assistant") continue
      for (const block of it.blocks) {
        if (isFailedCard(block) && (allFailed || block === lastCommand)) out.push(block.id)
      }
    }
    break
  }
  return out
}

/** agent_state -> subagent rows: only queued / running entries with a startedAt (empty when unreported, D13) */
export function subagentsOf(agents: readonly AgentEntry[] | null | undefined): PiSubagent[] {
  if (!agents) return []
  const out: PiSubagent[] = []
  for (const a of agents) {
    const startedAt = stamp(a.startedAt)
    if (!agentIsActive(a) || startedAt === null) continue
    out.push({ name: a.name || "subagent", task: a.task || a.description || "", startedAt })
  }
  return out
}

/* ---------------- Live thinking-duration observation (observedMs, design §1.9, §7.2 conversation-streaming) ---------------- */

/**
 * open: active thinking block -> start time; done: finished block -> observed duration; skip: blocks already thinking on first observation
 * (start unseen, so duration would be too short; keep showing "Thought"). started = observed at least once in this session.
 */
export type PiThinkingClock = {
  readonly open: ReadonlyMap<string, number>
  readonly done: ReadonlyMap<string, number>
  readonly skip: ReadonlySet<string>
  readonly started: boolean
}

export const EMPTY_THINKING_CLOCK: PiThinkingClock = Object.freeze({
  open: new Map<string, number>(),
  done: new Map<string, number>(),
  skip: new Set<string>(),
  started: false,
})

function liveThinkingKeys(items: readonly Item[]): Set<string> {
  const live = new Set<string>()
  for (const item of items) {
    if (item.kind !== "assistant" || !item.live) continue
    item.blocks.forEach((block, index) => {
      if (block.kind === "thinking" && isLiveThinking(item.blocks, index, item.live)) live.add(thinkingKey(item.key, index))
    })
  }
  return live
}

/**
 * Call on every transcript change (after initial snapshot lands): an active tail thinking block appearing marks start, leaving marks end,
 * and duration = delta between calls. Returns the same reference when unchanged.
 */
export function observeThinking(clock: PiThinkingClock, items: readonly Item[], now: number): PiThinkingClock {
  const live = liveThinkingKeys(items)
  if (!clock.started) return { open: new Map(), done: new Map(), skip: live, started: true }
  let open: Map<string, number> | null = null
  let done: Map<string, number> | null = null
  const edit = () => {
    open ??= new Map(clock.open)
    done ??= new Map(clock.done)
  }
  for (const key of live) {
    if (clock.open.has(key) || clock.done.has(key) || clock.skip.has(key)) continue
    edit()
    open!.set(key, now)
  }
  for (const [key, start] of clock.open) {
    if (live.has(key)) continue
    edit()
    open!.delete(key)
    // Clock ticks every 1s (useNow(1000)): sub-second thoughts starting and ending in the same tick yield 0.
    // Record at least 1ms since both boundaries were observed, so piItemsOf (ms > 0) does not downgrade it to "Thought" (design §1.9)
    done!.set(key, Math.max(1, now - start))
  }
  return open && done ? { ...clock, open, done } : clock
}

/* ---------------- Top-of-stream row (D02 backfill, local record for unloaded sessions) ---------------- */

/** Shape of relay.history (history state in useRelay) */
export type HistoryLike = { room: string; status: "more" | "loading" | "error" | "done"; error?: string; truncated: boolean; limit?: "recent" | "empty" | "window" | "stale" }

export type PiTopLine = { text: string; action?: "load-earlier" | "enable-identity" | "retry-preview"; actionText?: string; tone?: "muted" | "error"; spinner?: boolean }

/**
 * History backfill top row (D02, driven by relay.history, unchanged backfill rules [test history-backfill]):
 * more = earlier messages remain on device; loading = fetching; error = retryable failure; done & truncated = reached start. Hidden for other rooms.
 */
export function historyTopLineOf(history: HistoryLike | null | undefined, roomId: string | null | undefined): PiTopLine | null {
  if (!history || !roomId || history.room !== roomId) return null
  if (history.limit === "empty") return { text: incompleteHistoryText({ transportLimited: true }, 0), tone: "error" }
  if (history.limit === "stale") return {
    text: __piT("Earlier messages no longer match this session. Refresh the session to continue."),
    action: "load-earlier", actionText: __piT("Refresh"), tone: "error",
  }
  if (history.limit === "window") return { text: __piT("This view has reached its size limit. Open the session in Pi to read earlier messages.") }
  switch (history.status) {
    case "more":
      return { text: history.limit === "recent" ? incompleteHistoryText({ transportLimited: true }, 1) : __piT("Earlier messages haven't loaded yet"), action: "load-earlier", actionText: __piT("Load") }
    case "loading":
      return { text: __piT("Loading earlier messages…"), spinner: true }
    case "error":
      return { text: __piT("Failed to load earlier messages"), action: "load-earlier", actionText: __piT("Retry") }
    case "done":
      return history.truncated ? { text: __piT("Reached the beginning of the session") } : null
    default:
      return null
  }
}

/**
 * The crypto-required top line (the relay refused this viewer the room's
 * content: no usable viewer identity / content key on this end). The
 * line always carries the one actionable next step -- enabling the
 * viewer identity. A-4 first added the action for rooms with a dialog
 * waiting; D-1 generalized it: without identity the room stays an empty
 * shell forever, so the way out must be reachable from the room itself
 * even when nothing is pending.
 */
export function cryptoRequiredTopLineOf(): PiTopLine {
  return { text: __piT("This room is encrypted; the current viewer can't read the encrypted content"), tone: "error", action: "enable-identity", actionText: __piT("Enable viewer identity") }
}

/** Preview reads only. A retry must never send a prompt or start Pi. */
export function previewTopLineOf(status: { state: "loading" | "unavailable"; code?: string }, cached: boolean): PiTopLine {
  if (status.state === "loading") return { text: __piT("Loading session preview…"), spinner: true }
  if (status.code === "crypto_required") return cryptoRequiredTopLineOf()
  let text: string
  switch (status.code) {
    case "device_offline":
    case "no_device":
      text = __piT("The device is offline. Reconnect it to load the preview.")
      break
    case "not_found":
      text = __piT("The device could not find this session file.")
      break
    case "payload_too_large":
      text = __piT("This preview is too large for the connection. Open the session on the device.")
      break
    case "unsupported":
      text = __piT("Update the device software to load session previews.")
      break
    default:
      text = __piT("Could not read the session preview.")
  }
  if (cached) text += " " + __piT("The saved preview may be out of date.")
  return { text, tone: "muted", action: "retry-preview", actionText: __piT("Retry preview") }
}

export type PiArchiveLike = { truncated: boolean; omitted: number }

/** Top note for unloaded sessions (session-archived): with local record vs. none (first message only) */
export function archiveTopLinesOf(archive: PiArchiveLike | null, deviceName: string | null | undefined): PiTopLine[] {
  const where = deviceName ? tpl`On ${deviceName}` : ""
  if (!archive) return [{ text: tpl`This session hasn't been loaded; it will be loaded ${where} when you send the first message` }]
  const lines: PiTopLine[] = [{ text: tpl`This is a record saved on the computer; it will be loaded ${where} when you send the first message` }]
  if (archive.truncated && archive.omitted > 0) lines.push({ text: tpl`The ${archive.omitted} earlier messages aren't included on this page` })
  return lines
}

/** Copy reply (PiReplyActions): full Markdown text of the assistant message's turn (messageActionsModel, joined by blank lines) */
export function turnTextOf(items: readonly Item[], itemKey: string): string {
  const at = items.findIndex((it) => it.key === itemKey)
  if (at < 0) return ""
  const range = turnRanges(items).find(([from, to]) => at >= from && at < to)
  if (!range) return ""
  const parts: string[] = []
  for (let i = range[0]; i < range[1]; i++) {
    const it = items[i]
    if (it.kind !== "assistant") continue
    if (it.truncated) return ""
    const text = assistantMarkdown(it.blocks)
    if (text.trim()) parts.push(text.trim())
  }
  return parts.join("\n\n")
}

export type PiForkTurnTarget = {
  /** Committed turn index from the end (0 = latest committed turn). */
  fromEnd: number
  /** True if this turn is the latest committed turn in items. */
  isLatest: boolean
  /** Trimmed user prompt text for sanity-matching tree turns if counts diverge. */
  userText: string
}

export type PiTreeEntryLike = {
  id?: unknown
  parentId?: unknown
  type?: unknown
  role?: unknown
  preview?: unknown
}

export type PiTreeNodeLike = {
  entry?: PiTreeEntryLike | null
  onPath?: unknown
  children?: unknown
}

export type PiTreeLike = {
  tree?: unknown
  leafId?: unknown
  path?: unknown
}

/** Identify which committed turn owns `itemKey`, indexed from the tail so truncated histories still align with `get_tree`. */
export function forkTurnOf(items: readonly Item[], itemKey: string): PiForkTurnTarget | null {
  const committed = items.filter(
    (it) => !(it.kind === "user" && (it.queued || it.status === "sending" || it.status === "awaiting" || it.failed)),
  )
  const at = committed.findIndex((it) => it.key === itemKey)
  if (at < 0) return null
  const ranges = turnRanges(committed)
  const turnIndex = ranges.findIndex(([from, to]) => at >= from && at < to)
  if (turnIndex < 0) return null
  const first = committed[ranges[turnIndex][0]]
  const userText = first?.kind === "user" ? first.text.trim() : ""
  return {
    fromEnd: ranges.length - 1 - turnIndex,
    isLatest: turnIndex === ranges.length - 1,
    userText,
  }
}

function activeTreeEntries(treeData: PiTreeLike | null | undefined): PiTreeEntryLike[] {
  if (!treeData || !Array.isArray(treeData.tree)) return []
  const byId = new Map<string, PiTreeEntryLike>()
  const onPathList: PiTreeEntryLike[] = []
  const stack: PiTreeNodeLike[] = []
  for (let i = treeData.tree.length - 1; i >= 0; i--) {
    const n = treeData.tree[i]
    if (n && typeof n === "object") stack.push(n as PiTreeNodeLike)
  }
  while (stack.length) {
    const node = stack.pop()!
    const entry = node.entry
    if (entry && typeof entry === "object" && typeof entry.id === "string" && entry.id) {
      byId.set(entry.id, entry)
      if (node.onPath) onPathList.push(entry)
    }
    if (Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        const c = node.children[i]
        if (c && typeof c === "object") stack.push(c as PiTreeNodeLike)
      }
    }
  }
  if (Array.isArray(treeData.path) && treeData.path.length > 0) {
    const out: PiTreeEntryLike[] = []
    for (const id of treeData.path) {
      if (typeof id === "string") {
        const e = byId.get(id)
        if (e) out.push(e)
      }
    }
    if (out.length > 0) return out
  }
  if (onPathList.length > 0) return onPathList
  const leafId = typeof treeData.leafId === "string" ? treeData.leafId : ""
  const reversed: PiTreeEntryLike[] = []
  let cur = leafId ? byId.get(leafId) : undefined
  const seen = new Set<string>()
  while (cur && typeof cur.id === "string" && !seen.has(cur.id)) {
    seen.add(cur.id)
    reversed.push(cur)
    cur = typeof cur.parentId === "string" ? byId.get(cur.parentId) : undefined
  }
  reversed.reverse()
  return reversed
}

function isRenderableTurnEntry(entry: PiTreeEntryLike): boolean {
  if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "custom_message") return true
  if (entry.type === "message") {
    return entry.role === "assistant" || entry.role === "bashExecution" || entry.role === "user"
  }
  return false
}

const FORK_MESSAGE_ROLES = new Set(["assistant", "toolResult", "bashExecution", "user"])

/** Resolve the session entry ID to branch from for a turn targeted by `forkTurnOf`. */
export function forkEntryIdForTurn(treeData: PiTreeLike | null | undefined, target: PiForkTurnTarget): string | null {
  const entries = activeTreeEntries(treeData)
  if (entries.length === 0) return null
  const turns: PiTreeEntryLike[][] = []
  let cur: PiTreeEntryLike[] = []
  let seenUser = false
  for (const e of entries) {
    const isUser = e.type === "message" && e.role === "user"
    if (isUser) {
      if (seenUser || cur.some(isRenderableTurnEntry)) turns.push(cur)
      cur = [e]
      seenUser = true
    } else {
      cur.push(e)
    }
  }
  if (seenUser || cur.some(isRenderableTurnEntry)) turns.push(cur)
  if (turns.length === 0) return null

  const byOffset = turns.length - 1 - target.fromEnd
  let chosen = byOffset >= 0 && byOffset < turns.length ? turns[byOffset] : null
  const u = target.userText.trim()
  const previewOf = (t: PiTreeEntryLike[]) => (typeof t[0]?.preview === "string" ? t[0].preview.trim() : "")
  const matches = (t: PiTreeEntryLike[] | null) => {
    if (!t) return false
    const p = previewOf(t)
    if (!p) return u.length === 0
    return u.length > 0 && (u.startsWith(p) || p.startsWith(u))
  }
  if (!matches(chosen)) {
    // History may have changed while get_tree was in flight. Only a unique
    // match can replace the requested offset without picking an unrelated turn.
    const candidates = turns.filter(matches)
    chosen = candidates.length === 1 ? candidates[0] : null
  }
  if (!chosen) return null
  for (let i = chosen.length - 1; i >= 0; i--) {
    const e = chosen[i]
    if (e.type === "message" && typeof e.role === "string" && FORK_MESSAGE_ROLES.has(e.role) && typeof e.id === "string" && e.id) {
      return e.id
    }
  }
  for (let i = chosen.length - 1; i >= 0; i--) {
    if (typeof chosen[i].id === "string" && chosen[i].id) return chosen[i].id as string
  }
  return null
}
