/**
 * Derived layer for the terminal capsule (pure functions, no React / DOM).
 *
 * Data rules (aligned with Terminal Capsule Spec §3 / §4):
 *  - Only recognize bash / powershell tools; each toolCall maps to one independent terminal window;
 *  - id is toolCallId, deduplicated by id; status is monotonic, finished items ignore late running updates;
 *  - Fallback estimation after settled is marked inferredEnd; a late authoritative end may override it (sole exception);
 *  - Timeout/cancel only reads the end frame termStatus enum; exit code/duration only reads exitCode / wall_time_seconds,
 *    never parsed from output text;
 *  - ANSI and `\r` are handled only in the display derivation layer without altering forwarded payloads; keep only last 200 lines;
 *    stderr only accepts explicitly separated data-layer fields; merged text is neither guessed nor colored.
 */

export const TERMINAL_TAIL_LINES = 200
/** Output tail defaults to showing the last 10 lines (top fade); expands up to 200 lines. */
export const TERMINAL_PREVIEW_LINES = 10
/** Max total entries; running entries are never evicted. */
export const TERMINAL_MAX_ITEMS = 20
/** Coalescing flush interval for intermediate tool output: one frame per 250ms. */
export const TERMINAL_UPDATE_FLUSH_MS = 250
/** Retention per finished window: 30s for done/cancelled, 60s for failed/timed out. */
export const TERMINAL_DONE_MS = 30_000
export const TERMINAL_FAILED_DONE_MS = 60_000
/** Relay `tool_end_meta` frame type (full entries on subscribe/replay, single entry after live end). */
export const TOOL_END_META_TYPE = "tool_end_meta"
/** Cap on buffered metadata entries: aligned with relay 2000-entry retention so the browser does not drop history early. */
export const TOOL_END_META_MAX = 2_000

export type TerminalEntryState = "running" | "succeeded" | "failed" | "timed_out" | "aborted"
export type TerminalDisplayState = TerminalEntryState | "unknown"

export type TerminalItem = {
  id: string
  toolName: string
  command: string
  /** startedAt from start event (relay patch 1) or frame receipt time; null for end-only. */
  startedAt: number | null
  endedAt: number | null
  /** wall_time_seconds from end (s → ms) or endedAt - startedAt; null if unknown. */
  durationMs: number | null
  state: TerminalEntryState
  exitCode?: number
  /** Normalized output tail (ANSI stripped, `\r` overwrites current line, max 200 lines). */
  output: string
  /** Output was truncated: upstream truncation or over 200 lines. */
  outputTruncated: boolean
  /** Explicitly separated stderr from the data layer (ANSI stripped, max 200 lines); merged text is never guessed or colored. */
  stderr?: string
  /** Inferred end from settled fallback; overridden when a late end arrives. */
  inferredEnd: boolean
  /** Ended early by tool_end_meta: a subsequent live end may still fill command/result/output. */
  metaEnded?: boolean
}

export type TerminalEvent = {
  type?: unknown
  toolCallId?: unknown
  toolName?: unknown
  args?: unknown
  partialResult?: unknown
  result?: unknown
  isError?: unknown
  startedAt?: unknown
  endedAt?: unknown
  /** Frame emit time (relay clock): used on the first frame for one-time clock offset correction. */
  at?: unknown
  exitCode?: unknown
  exit_code?: unknown
  termStatus?: unknown
  wall_time_seconds?: unknown
  wallTimeSeconds?: unknown
  /** Wall-clock ms carried by metadata-synthesized event (already ms, do not multiply by 1000). */
  durationMs?: unknown
  /** Authoritative end frame synthesized from `tool_end_meta`: allowed to fill/override finished entry metadata. */
  meta?: unknown
  truncated?: unknown
}

/**
 * Single relay `tool_end_meta` metadata entry:
 * `{toolCallId, exitCode?, wallTimeSeconds?, termStatus?, endedAt?, isError?}`.
 * Never carries command/output/tool name; historical entries can only be merged with transcript tool blocks, never fabricated.
 */
export type ToolEndMeta = {
  toolCallId: string
  exitCode?: number
  /** Primary relay field (seconds), compatible with `wall_time_seconds`. */
  wallTimeSeconds?: number
  termStatus?: "timeout" | "aborted" | null
  endedAt?: number
  isError?: boolean
  /** Not required by contract; used only if present in the frame, never guessed. */
  startedAt?: number
}

export type TerminalCapsuleView =
  | {
      kind: "running"
      /** All visible windows in the dock (running + finished windows within retention). */
      count: number
      /** Failed entries within retention: while running, only used to append a quiet ✕ hint. */
      failed: number
      aborted: number
      /** Room offline: do not pretend still running; freeze elapsed time and dim text to tertiary. */
      unknown: boolean
    }
  | {
      kind: "done"
      count: number
      failed: number
      aborted: number
      glyph: "success" | "failure" | "cancel"
      expiresAt: number
    }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  if (!Array.isArray(value)) return ""
  const parts: string[] = []
  for (const block of value) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") parts.push(block.text)
  }
  return parts.join("\n")
}

/** Body of partialResult / result: string, content array, or { content } object. */
function resultTextOf(result: unknown): string {
  if (typeof result === "string") return result
  if (Array.isArray(result)) return textOf(result)
  if (isRecord(result) && "content" in result) return textOf(result.content)
  return ""
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function textField(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

/** First-frame anchor: prefer frame emit time `at`, otherwise event startedAt. */
export function terminalClockStamp(event: TerminalEvent): number | null {
  return finiteNumber(event.at) ?? finiteNumber(event.startedAt)
}

/**
 * First-frame clock offset: local now - relay event time.
 * Should be called only once per room on the first frame; adding the return value converts timestamps to local clock.
 */
export function terminalClockOffset(event: TerminalEvent, now: number): number | null {
  const stamp = terminalClockStamp(event)
  return stamp === null ? null : now - stamp
}

/** Shift relay timestamps (startedAt / endedAt / at) to local clock; preserve reference when unchanged. */
export function shiftTerminalEvent(event: TerminalEvent, offset: number): TerminalEvent {
  if (!offset) return event
  const next = { ...event }
  let changed = false
  for (const key of ["startedAt", "endedAt", "at"] as const) {
    const value = finiteNumber(event[key])
    if (value !== null) {
      next[key] = value + offset
      changed = true
    }
  }
  return changed ? next : event
}

/** Shift relay timestamps within a single metadata entry (endedAt / startedAt). */
export function shiftToolEndMeta(meta: ToolEndMeta, offset: number): ToolEndMeta {
  if (!offset) return meta
  const next = { ...meta }
  if (typeof meta.endedAt === "number") next.endedAt = meta.endedAt + offset
  if (typeof meta.startedAt === "number") next.startedAt = meta.startedAt + offset
  return next
}

/** Capsule counts only bash-like executions started directly by the parent session; powershell is equivalent on Windows. */
export function isTerminalToolName(value: unknown): boolean {
  const name = textField(value).toLowerCase()
  return name === "bash" || name === "powershell"
}

// Terminal control sequences are intentional protocol markers. Keep the
// control bytes named so the terminators and printable parameters are distinct.
const ESC = "\x1b"
const BEL = "\x07"
const CSI = "\x9b"
const ST = ESC + "\\"
const ANSI_OSC = new RegExp(String.raw`${ESC}\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\)`, "g")
const stringStart = new RegExp(`${ESC}[P^_]`, "g")
const bellCommand = String.raw`[a-zA-Z\d]*(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*${BEL}`
const parameters = String.raw`(?:\d{1,4}(?:[;:]\d{0,4})*)?`
const finalByte = String.raw`[\dA-PR-TZcf-nq-uy=><~]`
const ANSI_CSI = new RegExp(String.raw`[${ESC}${CSI}][[\]()#;?]*(?:${bellCommand}|${parameters}${finalByte})`, "g")

// DCS, PM and APC terminate at ST. A partial output chunk can contain many
// starts and no terminator. Stop after one failed search of the remaining text.
function stripControlStrings(text: string): string {
  let from = 0
  let out = ""
  for (const match of text.matchAll(stringStart)) {
    if (match.index < from) continue
    const end = text.indexOf(ST, match.index + 2)
    if (end < 0) break
    out += text.slice(from, match.index)
    from = end + ST.length
  }
  return from ? out + text.slice(from) : text
}

/** Strip ANSI escapes (CSI / OSC / DCS); applied only to capsule display text. */
export function stripAnsi(text: string): string {
  if (!text) return ""
  if (!text.includes(ESC)) return text.includes(CSI) ? text.replace(ANSI_CSI, "") : text
  return stripControlStrings(text.replace(ANSI_OSC, "")).replace(ANSI_CSI, "")
}

/** `\r` line overwrite: keep only the last non-empty segment per physical line (progress-bar output). */
export function applyCarriageReturns(text: string): string {
  if (!text || !text.includes("\r")) return text
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line
      const parts = line.split("\r")
      for (let index = parts.length - 1; index >= 0; index -= 1) {
        if (parts[index] !== "") return parts[index]
      }
      return ""
    })
    .join("\n")
}

export function normalizeTerminalOutput(text: string): string {
  return applyCarriageReturns(stripAnsi(typeof text === "string" ? text : ""))
}

export type TerminalTail = { text: string; lines: string[]; truncated: boolean }

/** Display tail: max 200 lines; returns retained lines and truncation flag. */
export function tailTerminalOutput(text: string, limit = TERMINAL_TAIL_LINES): TerminalTail {
  const normalized = normalizeTerminalOutput(text)
  // Find the visible window from the end before allocating an array. A
  // multi-megabyte command result should not create one string per old line.
  let end = normalized.length
  while (end > 0 && normalized[end - 1] === "\n") end--
  if (!end || limit < 1) return { text: "", lines: [], truncated: end > 0 }
  let boundary = end
  for (let n = 0; n < limit; n++) {
    boundary = boundary > 0 ? normalized.lastIndexOf("\n", boundary - 1) : -1
    if (boundary < 0) break
  }
  const tail = normalized.slice(boundary + 1, end)
  return { text: tail, lines: tail.split("\n"), truncated: boundary >= 0 }
}

/** Command from tool args: command for bash, also accepts cmd/script; non-empty string only. */
function commandFromInput(input: unknown): string {
  if (!isRecord(input)) return ""
  for (const key of ["command", "cmd", "script"]) {
    const value = input[key]
    if (typeof value === "string" && value.trim()) return value
  }
  return ""
}

function argsCommandOf(event: TerminalEvent): string {
  return commandFromInput(event.args)
}

/** pi result template when a tool is aborted (result isError): bash appends to output ("...\n\nCommand aborted"), other tools return "Operation aborted". */
const ABORTED_RESULT_SUFFIX = /(?:Command|Operation) aborted\s*$/

/** Tool result was interrupted by stop, not a command failure: transcript tool blocks only carry raw result text, without live frame termStatus. */
export function abortedToolResult(text: string | null | undefined): boolean {
  return !!text && ABORTED_RESULT_SUFFIX.test(text)
}

function termStatusOf(value: unknown): "timeout" | "aborted" | null {
  const status = textField(value).toLowerCase()
  if (status === "timeout" || status === "timed_out" || status === "timedout") return "timeout"
  if (status === "aborted" || status === "abort" || status === "cancelled" || status === "canceled") return "aborted"
  return null
}

function exitCodeOf(event: TerminalEvent): number | undefined {
  const code = finiteNumber(event.exitCode) ?? finiteNumber(event.exit_code)
  return code === null ? undefined : code
}

function wallTimeMsOf(event: TerminalEvent): number | null {
  const explicit = finiteNumber(event.durationMs)
  if (explicit !== null) return explicit < 0 ? null : Math.round(explicit)
  const seconds = finiteNumber(event.wall_time_seconds) ?? finiteNumber(event.wallTimeSeconds)
  if (seconds === null || seconds < 0) return null
  return Math.round(seconds * 1000)
}

/** Hardcoded end status mapping: prefer termStatus, then isError / non-zero exit code. */
export function terminalStateForEnd(input: {
  isError?: boolean
  termStatus?: "timeout" | "aborted" | null
  exitCode?: number
}): TerminalEntryState {
  if (input.termStatus === "timeout") return "timed_out"
  if (input.termStatus === "aborted") return "aborted"
  if (!input.isError) {
    return typeof input.exitCode === "number" && input.exitCode !== 0 ? "failed" : "succeeded"
  }
  return "failed"
}

function truncatedFlagOf(result: unknown): boolean {
  if (!isRecord(result)) return false
  return result.truncated === true || result.truncatedHead === true || result.truncated_head === true
}

function outputState(text: string, upstreamTruncated: boolean): { output: string; outputTruncated: boolean } {
  const tail = tailTerminalOutput(text)
  return { output: tail.text, outputTruncated: upstreamTruncated || tail.truncated }
}

/**
 * Explicitly separated stderr from tool result: same rule as transcript tool cards, only read
 * `details` / `structuredContent`; never guess or color merged output. Return empty string if missing.
 */
function stderrTextOf(result: unknown): string {
  if (!isRecord(result)) return ""
  const candidates: Record<string, unknown>[] = []
  if (isRecord(result.details)) candidates.push(result.details)
  if (isRecord(result.structuredContent)) candidates.push(result.structuredContent)
  if (isRecord(result.details) && isRecord(result.details.structuredContent)) {
    candidates.push(result.details.structuredContent)
  }
  for (const value of candidates) {
    for (const key of ["stderr", "standardError"]) {
      const text = value[key]
      if (typeof text === "string" && text.length) return tailTerminalOutput(text).text
    }
  }
  return ""
}

/** Visible window of output tail: defaults to last 10 lines; returns full derived tail when expanded (already <= 200 lines). */
export function terminalOutputWindow(
  lines: readonly string[],
  expanded: boolean,
  limit = TERMINAL_PREVIEW_LINES,
): string[] {
  if (expanded || lines.length <= limit) return lines.slice()
  return lines.slice(-limit)
}

/** While running, tick from adjusted startedAt; once finished, freeze at durationMs. */
export function terminalElapsedMs(item: TerminalItem, now: number): number | null {
  if (item.state === "running") {
    if (item.startedAt === null) return null
    return Math.max(0, now - item.startedAt)
  }
  return item.durationMs
}

/** Check for `tool_end_meta` frame: only match the contract type, never guess from text. */
export function isToolEndMetaEvent(value: unknown): boolean {
  return isRecord(value) && textField(value.type) === TOOL_END_META_TYPE
}

/**
 * Parse `{type:"tool_end_meta", entries:[...]}`.
 *  - Only accept `entries` array; skip malformed entries / duplicate ids;
 *  - Primary fields: exitCode / wallTimeSeconds / termStatus / endedAt / isError,
 *    compatible with legacy exit_code / wall_time_seconds;
 *  - Skip entries with no end evidence at all; never treat "id only" as success.
 * Returns null = not this frame; [] = valid frame with no usable entries.
 */
export function parseToolEndMetaFrame(event: unknown): ToolEndMeta[] | null {
  if (!isRecord(event) || textField(event.type) !== TOOL_END_META_TYPE) return null
  if (!Array.isArray(event.entries)) return []
  const result: ToolEndMeta[] = []
  const seen = new Set<string>()
  for (const raw of event.entries) {
    if (!isRecord(raw)) continue
    const toolCallId = textField(raw.toolCallId)
    if (!toolCallId || seen.has(toolCallId)) continue
    const exitCode = finiteNumber(raw.exitCode) ?? finiteNumber(raw.exit_code)
    const seconds = finiteNumber(raw.wallTimeSeconds) ?? finiteNumber(raw.wall_time_seconds)
    const endedAt = finiteNumber(raw.endedAt)
    const termStatus = termStatusOf(raw.termStatus)
    const isError = typeof raw.isError === "boolean" ? raw.isError : undefined
    const startedAt = finiteNumber(raw.startedAt)
    if (exitCode === null && seconds === null && endedAt === null && termStatus === null && isError === undefined) {
      continue
    }
    seen.add(toolCallId)
    const meta: ToolEndMeta = { toolCallId }
    if (exitCode !== null) meta.exitCode = exitCode
    if (seconds !== null && seconds >= 0) meta.wallTimeSeconds = seconds
    if (termStatus !== null) meta.termStatus = termStatus
    if (endedAt !== null) meta.endedAt = endedAt
    if (isError !== undefined) meta.isError = isError
    if (startedAt !== null) meta.startedAt = startedAt
    result.push(meta)
  }
  return result
}

/** Require sufficient end evidence before updating entry status: metadata lacking status is only buffered, never faked as success. */
export function toolEndMetaHasStatus(meta: ToolEndMeta): boolean {
  return meta.exitCode !== undefined || meta.termStatus != null || typeof meta.isError === "boolean"
}

/** Metadata → authoritative end frame; intentionally omits result/command to avoid overwriting live output. */
export function toolEndMetaEvent(meta: ToolEndMeta): TerminalEvent {
  const event: TerminalEvent = {
    type: "tool_execution_end",
    toolCallId: meta.toolCallId,
    meta: true,
  }
  if (meta.exitCode !== undefined) event.exitCode = meta.exitCode
  if (meta.wallTimeSeconds !== undefined) {
    event.wall_time_seconds = meta.wallTimeSeconds
    event.durationMs = Math.round(meta.wallTimeSeconds * 1000)
  }
  if (meta.termStatus != null) event.termStatus = meta.termStatus
  if (meta.isError !== undefined) event.isError = meta.isError
  if (meta.endedAt !== undefined) event.endedAt = meta.endedAt
  if (meta.startedAt !== undefined) event.startedAt = meta.startedAt
  return event
}

/**
 * Merge metadata into an existing entry. Do nothing if no entry exists (no toolName/command,
 * cannot fabricate a terminal entry); caller buffers and retries when start/end arrives later.
 */
export function applyToolEndMeta(
  items: TerminalItem[],
  metas: readonly ToolEndMeta[],
  now: number,
): TerminalItem[] {
  let next = items
  for (const meta of metas) {
    if (!toolEndMetaHasStatus(meta)) continue
    next = reduceTerminalEvent(next, toolEndMetaEvent(meta), now)
  }
  return next
}

export type TerminalHistoryToolBlock = {
  id: string
  toolName: string
  command: string
  outputText: string
  stderr?: string
  /** Tool block state / outcome / exitCode passed through verbatim (history judges outcome from it; exitCode only reads data-layer field). */
  state?: string
  outcome?: string
  exitCode?: number
}

function toolBlockOf(raw: Record<string, unknown>, id: string, toolName: string): TerminalHistoryToolBlock {
  const block: TerminalHistoryToolBlock = {
    id,
    toolName,
    command: commandFromInput(raw.input),
    outputText: typeof raw.outputText === "string" ? raw.outputText : "",
    stderr: typeof raw.stderr === "string" ? raw.stderr : undefined,
  }
  const state = textField(raw.state)
  if (state) block.state = state
  const outcome = textField(raw.outcome)
  if (outcome) block.outcome = outcome
  const exitCode = finiteNumber(raw.exitCode)
  if (exitCode !== null) block.exitCode = exitCode
  return block
}

/** Raw tool block → finished entry in session history (reused while the tool block object is unchanged so streaming batches do not recompute output). */
const sessionItemCache = new WeakMap<object, TerminalItem | null>()

/** Extract bash/powershell tool blocks from transcript entries (read-only, does not mutate text). */
export function terminalToolBlocks(items: readonly unknown[]): TerminalHistoryToolBlock[] {
  return terminalToolBlockEntries(items).map((entry) => entry.block)
}

function terminalToolBlockEntries(items: readonly unknown[]): { raw: Record<string, unknown>; block: TerminalHistoryToolBlock }[] {
  const result: { raw: Record<string, unknown>; block: TerminalHistoryToolBlock }[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (!isRecord(item) || item.kind !== "assistant" || !Array.isArray(item.blocks)) continue
    for (const raw of item.blocks) {
      if (!isRecord(raw) || raw.kind !== "tool") continue
      const id = textField(raw.id)
      const toolName = textField(raw.name)
      if (!id || seen.has(id) || !isTerminalToolName(toolName)) continue
      seen.add(id)
      result.push({ raw, block: toolBlockOf(raw, id, toolName) })
    }
  }
  return result
}

/** Tool block result → terminal entry status (same rule as transcript tool cards); returns null if pending / denied / waiting for approval or queued (never ran). */
function blockEndState(block: TerminalHistoryToolBlock): TerminalEntryState | null {
  if (block.state === "denied" || block.outcome === "denied") return null
  if (block.state === "output-error" && block.outcome === "timeout") return "timed_out"
  switch (block.state) {
    case "output-available":
      return typeof block.exitCode === "number" && block.exitCode !== 0 ? "failed" : "succeeded"
    case "output-error":
      return abortedToolResult(block.outputText) ? "aborted" : "failed"
    case "cancelled":
      return "aborted"
    default:
      return null
  }
}

function historyItemOf(block: TerminalHistoryToolBlock, state: TerminalEntryState): TerminalItem {
  const output = outputState(block.outputText, false)
  const stderr = block.stderr ? tailTerminalOutput(block.stderr).text : ""
  return {
    id: block.id,
    toolName: block.toolName,
    command: block.command,
    startedAt: null,
    endedAt: null,
    durationMs: null,
    state,
    exitCode: block.exitCode,
    output: output.output,
    outputTruncated: output.outputTruncated,
    stderr: stderr || undefined,
    inferredEnd: false,
  }
}

/**
 * Session history for the terminal view: command cards in conversation (bash / powershell tool blocks) in conversation order -- commands past retention remain after reload,
 * leaving the empty state only for sessions that truly ran no commands.
 *  - Entries with a live record (run after opening this page, or rebuilt from relay metadata) use the live record for timestamps, duration, exit code, and live output;
 *  - Transcript-only entries: result reads only the tool block (done / failed / timed out / cancelled; exit code only from exitCode field), no duration when timestamps are absent;
 *    denied, awaiting approval, or queued commands never ran and are omitted; pending ones show as running only while the turn is busy (live frame has not arrived after reload).
 *  - Live entries without a transcript card yet (tool block not arrived) are appended at the end, sorted by start time.
 * Not subject to the 20-entry cap or retention window: this is the session command log; the capsule "Terminal N" still counts by retention.
 */
export function terminalSessionItems(transcript: readonly unknown[], live: readonly TerminalItem[], busy = false): TerminalItem[] {
  const byId = new Map(live.map((item) => [item.id, item]))
  const out: TerminalItem[] = []
  for (const { raw, block } of terminalToolBlockEntries(transcript)) {
    const current = byId.get(block.id)
    if (current) {
      out.push(current)
      byId.delete(block.id)
      continue
    }
    let item = sessionItemCache.get(raw)
    if (item === undefined) {
      const state = blockEndState(block)
      item = state ? historyItemOf(block, state) : null
      if (state) sessionItemCache.set(raw, item)
    }
    if (item) out.push(item)
    else if (busy && block.state === "input-available") out.push(historyItemOf(block, "running"))
  }
  return byId.size ? [...out, ...sortTerminalItems([...byId.values()])] : out
}

/**
 * History rebuild: existing transcript tool blocks + relay metadata → terminal entries.
 *  - Missing metadata / insufficient end status: do not generate or fabricate;
 *  - Entries without endedAt are skipped (cannot enter retention window and would linger forever);
 *  - Old history past failure retention (60s) is skipped to avoid flooding the capsule with old commands.
 */
export function terminalHistoryItems(
  items: readonly unknown[],
  metas: ReadonlyMap<string, ToolEndMeta>,
  now: number,
  maxAgeMs = TERMINAL_FAILED_DONE_MS,
): TerminalItem[] {
  if (!metas.size) return []
  const result: TerminalItem[] = []
  for (const block of terminalToolBlocks(items)) {
    const meta = metas.get(block.id)
    if (!meta || !toolEndMetaHasStatus(meta)) continue
    if (meta.endedAt === undefined) continue
    const state = terminalStateForEnd({
      isError: meta.isError,
      termStatus: meta.termStatus ?? null,
      exitCode: meta.exitCode,
    })
    // Keep each history entry per its own terminal state: 30s done, 60s failed/timed out; do not flood the dock with expired entries.
    const retention = state === "failed" || state === "timed_out" ? TERMINAL_FAILED_DONE_MS : TERMINAL_DONE_MS
    if (now - meta.endedAt > Math.min(maxAgeMs, retention)) continue
    const wallMs = meta.wallTimeSeconds === undefined ? null : Math.round(meta.wallTimeSeconds * 1000)
    const startedAt =
      meta.startedAt ?? (wallMs !== null ? Math.max(0, meta.endedAt - wallMs) : null)
    const output = outputState(block.outputText, false)
    const stderr = block.stderr ? tailTerminalOutput(block.stderr).text : ""
    result.push({
      id: block.id,
      toolName: block.toolName,
      command: block.command,
      startedAt,
      endedAt: meta.endedAt,
      durationMs: wallMs,
      state,
      exitCode: meta.exitCode,
      output: output.output,
      outputTruncated: output.outputTruncated,
      stderr: stderr || undefined,
      inferredEnd: false,
    })
  }
  return result
}

/** Merge history entries back into the list: idempotent by id, sorted by time, still subject to the 20-entry cap (running never evicted). */
export function mergeTerminalHistoryItems(
  current: TerminalItem[],
  history: readonly TerminalItem[],
  now: number,
): TerminalItem[] {
  if (!history.length) return current
  const have = new Set(current.map((item) => item.id))
  const fresh = history.filter((item) => {
    if (have.has(item.id)) return false
    if (item.endedAt === null) return false
    return now - item.endedAt <= terminalRetentionMs(item)
  })
  if (!fresh.length) return current
  const merged = [...fresh, ...current].sort((a, b) => {
    const left = a.startedAt ?? a.endedAt ?? Number.POSITIVE_INFINITY
    const right = b.startedAt ?? b.endedAt ?? Number.POSITIVE_INFINITY
    return left === right ? 0 : left - right
  })
  return pruneItems(merged)
}

/**
 * Data-level retention while the panel is open: starting a new terminal triggers cleanup of expired finished batches,
 * but the user is reading older entries so they must not vanish in place. Restore missing finished ids from
 * the open-time snapshot; never restore running entries (they must track live state); current data always wins.
 */
export function holdTerminalItems(current: readonly TerminalItem[], snapshot: readonly TerminalItem[]): readonly TerminalItem[] {
  if (!snapshot.length) return current
  const have = new Set(current.map((item) => item.id))
  const missing = snapshot.filter((item) => !have.has(item.id) && item.state !== "running")
  return missing.length ? [...current, ...missing] : current
}

function pruneItems(items: TerminalItem[]): TerminalItem[] {
  if (items.length <= TERMINAL_MAX_ITEMS) return items
  let remove = items.length - TERMINAL_MAX_ITEMS
  const drop = new Set<string>()
  // Evict oldest finished entries first; running entries are never evicted.
  for (const item of items) {
    if (remove <= 0) break
    if (item.state === "running") continue
    drop.add(item.id)
    remove -= 1
  }
  return remove > 0 ? items : items.filter((item) => !drop.has(item.id))
}

function replaceAt(items: TerminalItem[], index: number, next: TerminalItem): TerminalItem[] {
  const copy = items.slice()
  copy[index] = next
  return copy
}

/**
 * Idempotent enrichment for finished entries:
 *  - Normal late end: only fill empty fields, do not change status;
 *  - Authoritative frame synthesized from `tool_end_meta`: may override exitCode / durationMs / endedAt / status,
 *    reapplying identical metadata must return the original reference.
 */
function enrichEndedTerminalItem(
  items: TerminalItem[],
  index: number,
  existing: TerminalItem,
  event: TerminalEvent,
): TerminalItem[] {
  const authoritative = event.meta === true
  const exitCode = exitCodeOf(event)
  const endedAt = finiteNumber(event.endedAt)
  const wallMs = wallTimeMsOf(event)
  const patch: Partial<TerminalItem> = {}
  if (exitCode !== undefined && (existing.exitCode === undefined || (authoritative && existing.exitCode !== exitCode))) {
    patch.exitCode = exitCode
  }
  if (endedAt !== null && (existing.endedAt === null || (authoritative && existing.endedAt !== endedAt))) {
    patch.endedAt = endedAt
  }
  if (existing.durationMs === null) {
    const anchor = endedAt ?? existing.endedAt
    const computed = wallMs ?? (existing.startedAt !== null && anchor !== null ? Math.max(0, anchor - existing.startedAt) : null)
    if (computed !== null) patch.durationMs = computed
  } else if (authoritative && wallMs !== null && existing.durationMs !== wallMs) {
    patch.durationMs = wallMs
  }
  if (authoritative) {
    const state = terminalStateForEnd({
      isError: event.isError === true,
      termStatus: termStatusOf(event.termStatus),
      exitCode,
    })
    if (state !== existing.state) patch.state = state
  }
  // Metadata ended first, live end arrived later: live result remains authoritative output (overrides intermediate partialResult).
  const resultText = resultTextOf(event.result)
  if (resultText && (existing.metaEnded === true || !existing.output)) {
    const nextOutput = outputState(resultText, truncatedFlagOf(event.result))
    patch.output = nextOutput.output
    patch.outputTruncated = nextOutput.outputTruncated
  }
  if (existing.stderr === undefined) {
    const stderr = stderrTextOf(event.result)
    if (stderr) patch.stderr = stderr
  }
  if (!authoritative) {
    // Real live end has arrived: subsequent duplicate ends must not touch output.
    if (existing.metaEnded === true) patch.metaEnded = false
    const command = argsCommandOf(event)
    if (command && !existing.command) patch.command = command
    if (existing.startedAt === null) {
      const startedAt = finiteNumber(event.startedAt)
      if (startedAt !== null) patch.startedAt = startedAt
    }
  }
  if (!Object.keys(patch).length) return items
  return replaceAt(items, index, { ...existing, ...patch })
}

/**
 * Per-window retention: 30s for done/cancelled, 60s for failed/timed out.
 * Retention is calculated from each window own end time, not a shared batch countdown.
 */
export function terminalRetentionMs(item: Pick<TerminalItem, "state">): number {
  return item.state === "failed" || item.state === "timed_out" ? TERMINAL_FAILED_DONE_MS : TERMINAL_DONE_MS
}

/** Expiry timestamp for a window; running / unanchored windows return null (no guessed countdown). */
export function terminalWindowExpiresAt(item: TerminalItem): number | null {
  if (item.state === "running" || item.endedAt === null) return null
  return item.endedAt + terminalRetentionMs(item)
}

function terminalWindowVisible(item: TerminalItem, now: number, holdExpired: boolean): boolean {
  if (item.state === "running") return true
  if (holdExpired) return true
  const expiresAt = terminalWindowExpiresAt(item)
  return expiresAt === null || now <= expiresAt
}

/**
 * Drop already-expired finished windows when a new terminal starts: expired windows must not revive just because
 * another running entry arrived; keep running and still-retained windows verbatim. Decide per entry, never clear in bulk.
 */
export function pruneExpiredTerminalItems(items: readonly TerminalItem[], now: number): TerminalItem[] {
  const list = items as TerminalItem[]
  if (!list.length) return list
  const kept = list.filter((item) => terminalWindowVisible(item, now, false))
  return kept.length === list.length ? list : kept
}

/**
 * Single-frame reducer. start / end / settle are applied immediately by useRelay; update is batched after 250ms coalescing.
 * Invalid frames, non-terminal tools, and frames missing id return the existing list unchanged.
 */
export function reduceTerminalEvent(items: TerminalItem[], event: TerminalEvent, now: number): TerminalItem[] {
  if (!event || typeof event !== "object") return items
  const type = textField(event.type)
  if (type !== "tool_execution_start" && type !== "tool_execution_update" && type !== "tool_execution_end") return items
  const id = textField(event.toolCallId)
  if (!id) return items
  const toolName = textField(event.toolName)
  const index = items.findIndex((item) => item.id === id)
  const existing = index >= 0 ? items[index] : null

  if (type === "tool_execution_start") {
    if (toolName && !isTerminalToolName(toolName)) return items
    if (existing) {
      // Deduplicate + monotonic status: finished entries ignore late start; running only fills info without resetting anchor.
      if (existing.state !== "running") return items
      const nextStartedAt =
        typeof finiteNumber(event.startedAt) === "number"
          ? Math.min(existing.startedAt ?? Number.POSITIVE_INFINITY, finiteNumber(event.startedAt) as number)
          : existing.startedAt
      const command = argsCommandOf(event) || existing.command
      if (nextStartedAt === existing.startedAt && command === existing.command && (!toolName || toolName === existing.toolName)) {
        return items
      }
      return replaceAt(items, index, {
        ...existing,
        toolName: toolName || existing.toolName,
        command,
        startedAt: nextStartedAt,
      })
    }
    if (!isTerminalToolName(toolName)) return items
    const startedAt = finiteNumber(event.startedAt) ?? now
    return pruneItems([
      ...pruneExpiredTerminalItems(items, now),
      {
        id,
        toolName,
        command: argsCommandOf(event),
        startedAt,
        endedAt: null,
        durationMs: null,
        state: "running",
        output: "",
        outputTruncated: false,
        inferredEnd: false,
      },
    ])
  }

  if (type === "tool_execution_update") {
    if (!existing) {
      if (!isTerminalToolName(toolName)) return items
      const hasPartial = Object.prototype.hasOwnProperty.call(event, "partialResult")
      const next = outputState(hasPartial ? resultTextOf(event.partialResult) : "", truncatedFlagOf(event.partialResult))
      return pruneItems([
        ...pruneExpiredTerminalItems(items, now),
        {
          id,
          toolName,
          command: argsCommandOf(event),
          startedAt: finiteNumber(event.startedAt) ?? now,
          endedAt: null,
          durationMs: null,
          state: "running",
          output: next.output,
          outputTruncated: next.outputTruncated,
          inferredEnd: false,
        },
      ])
    }
    // Finished (including inferred-end) entries ignore late update frames.
    if (existing.state !== "running") return items
    if (!Object.prototype.hasOwnProperty.call(event, "partialResult")) return items
    const next = outputState(resultTextOf(event.partialResult), truncatedFlagOf(event.partialResult))
    return replaceAt(items, index, {
      ...existing,
      toolName: isTerminalToolName(toolName) ? toolName : existing.toolName,
      output: next.output,
      outputTruncated: existing.outputTruncated || next.outputTruncated,
    })
  }

  // tool_execution_end
  if (existing && existing.state !== "running" && !existing.inferredEnd) {
    return enrichEndedTerminalItem(items, index, existing, event)
  }
  if (!existing && !isTerminalToolName(toolName)) return items
  if (!existing && !toolName) return items

  const isError = event.isError === true
  const exitCode = exitCodeOf(event)
  const state = terminalStateForEnd({ isError, termStatus: termStatusOf(event.termStatus), exitCode })
  const endedAt = finiteNumber(event.endedAt) ?? now
  const startedAt = existing
    ? existing.startedAt
    : typeof finiteNumber(event.startedAt) === "number"
      ? (finiteNumber(event.startedAt) as number)
      : null
  const wallMs = wallTimeMsOf(event)
  const durationMs =
    wallMs ?? (startedAt !== null ? Math.max(0, endedAt - startedAt) : null)
  const resultText = resultTextOf(event.result)
  const nextOutput = resultText
    ? outputState(resultText, truncatedFlagOf(event.result))
    : { output: existing?.output ?? "", outputTruncated: existing?.outputTruncated ?? false }
  const nextStderr = stderrTextOf(event.result)
  const next: TerminalItem = {
    id,
    toolName: toolName || existing?.toolName || "bash",
    command: argsCommandOf(event) || existing?.command || "",
    startedAt,
    endedAt,
    durationMs,
    state,
    exitCode,
    output: nextOutput.output,
    outputTruncated: nextOutput.outputTruncated,
    stderr: nextStderr || existing?.stderr,
    inferredEnd: false,
    metaEnded: event.meta === true ? true : undefined,
  }
  if (existing) return replaceAt(items, index, next)
  return pruneItems([...pruneExpiredTerminalItems(items, now), next])
}

/** Reduce multiple frames at once: keep order when update batches flush so later snapshots overwrite earlier ones. */
export function reduceTerminalEvents(items: TerminalItem[], events: readonly TerminalEvent[], now: number): TerminalItem[] {
  let next = items
  for (const event of events) next = reduceTerminalEvent(next, event, now)
  return next
}

/**
 * Turn settled fallback: entries still running are inferred as ended (cancelled).
 * A late authoritative end overrides it in reduceTerminalEvent; never fabricate an exit code.
 */
export function settleTerminalItems(items: TerminalItem[], now: number): TerminalItem[] {
  if (!items.some((item) => item.state === "running")) return items
  return items.map((item) => {
    if (item.state !== "running") return item
    return {
      ...item,
      state: "aborted",
      endedAt: now,
      durationMs: item.startedAt !== null ? Math.max(0, now - item.startedAt) : null,
      inferredEnd: true,
    }
  })
}

/** When offline, running renders as unknown (hollow dot, elapsed frozen), while underlying data remains running. */
export function terminalDisplayState(item: TerminalItem, offline: boolean): TerminalDisplayState {
  return offline && item.state === "running" ? "unknown" : item.state
}

function isFailure(item: TerminalItem): boolean {
  return item.state === "failed" || item.state === "timed_out"
}

/**
 * Visible windows: each finished window retains 30s on success / 60s on failure from its own end time; running never disappears.
 *
 * holdExpired: true while the terminal dock is open -- do not pull windows out while the user is looking; cleared on the next
 * state change after closing. Status transitions themselves (running → done) are not delayed.
 */
export function visibleTerminalItems(items: readonly TerminalItem[], now: number, holdExpired = false): TerminalItem[] {
  const list = items as TerminalItem[]
  if (!list.length) return list
  const kept = list.filter((item) => terminalWindowVisible(item, now, holdExpired))
  return kept.length === list.length ? list : kept
}

/** Capsule summary: running count or terminal-state summary; null when nothing to show (never show "0 terminals"). */
export function terminalCapsuleView(
  items: readonly TerminalItem[],
  now: number,
  offline = false,
  holdExpired = false,
): TerminalCapsuleView | null {
  const visible = visibleTerminalItems(items, now, holdExpired)
  if (!visible.length) return null
  const running = visible.filter((item) => item.state === "running")
  const ended = visible.filter((item) => item.state !== "running")
  const failed = ended.filter(isFailure).length
  const aborted = ended.filter((item) => item.state === "aborted").length
  if (running.length) {
    // Both running and retained finished windows in the dock count as "N terminals"; capsule summarizes without hiding windows.
    return { kind: "running", count: visible.length, failed, aborted, unknown: offline }
  }
  if (!ended.length) return null
  let expiresAt = 0
  for (const item of ended) {
    const at = terminalWindowExpiresAt(item)
    if (at !== null && at > expiresAt) expiresAt = at
  }
  return {
    kind: "done",
    count: ended.length,
    failed,
    aborted,
    glyph: failed ? "failure" : aborted ? "cancel" : "success",
    expiresAt,
  }
}

/** Panel entry order: ascending by start time (never reorder on finish); entries without startedAt trail at the end. */
export function sortTerminalItems(items: readonly TerminalItem[]): TerminalItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const left = a.item.startedAt ?? Number.POSITIVE_INFINITY
      const right = b.item.startedAt ?? Number.POSITIVE_INFINITY
      return left === right ? a.index - b.index : left - right
    })
    .map(({ item }) => item)
}
