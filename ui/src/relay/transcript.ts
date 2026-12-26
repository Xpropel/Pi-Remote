import type { PromptSelection } from "./initialPrompt.ts"
import { previewHistoryMessage } from "./messagePreview.generated.ts"
import type { RemoteQueueItem } from "./remoteQueue"
import { toolRenderConfigFor } from "../chat/tools/toolConfigs.ts"
import { t, tpl } from "../i18n/index.ts"

/** Addressable image coordinates matching get_image {entryId, blockIndex}, where blockIndex is the raw content index. */
export type ImageAddress = { entryId: string; blockIndex: number }

/** Image block. omitted = extension/relay withheld the full image due to size, keeping only mime and byte count.
 *  Includes entryId + blockIndex when projection/history can genuinely locate the entry (for on-demand fetch);
 *  omitted when incomplete so the UI never guesses. */
export type ImagePart = {
  data: string
  mimeType: string
  omitted?: boolean
  bytes?: number
} & Partial<ImageAddress>

/** Max base64 length for desktop attached images, matching the 128KB extension/relay downgrade threshold. Larger images are rejected. */
export const SEND_IMAGE_MAX_CHARS = 131072

const SEND_IMAGE_MIME: Record<string, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/jpg": "image/jpeg",
  "image/gif": "image/gif",
  "image/webp": "image/webp",
}

/** Accepts only png, jpeg, gif, and webp (image/jpg normalizes to jpeg). */
export function normalizeSendImageMime(type: string): string | null {
  return SEND_IMAGE_MIME[type.toLowerCase()] ?? null
}

export type SendImage = { data: string; mimeType: string }

/** Validate whether an attached image can be sent with prompt/steer; sets reason on rejection while leaving the image in the composer. */
export function prepareSendImage(image: SendImage | null | undefined): { image: SendImage | null; reason: string } {
  if (!image) return { image: null, reason: "" }
  if (!image.data) return { image: null, reason: t("This image is empty and was not sent") }
  const mimeType = normalizeSendImageMime(image.mimeType)
  if (!mimeType) return { image: null, reason: t("Only png, jpeg, gif, and webp are accepted") }
  if (image.data.length > SEND_IMAGE_MAX_CHARS) {
    return {
      image: null,
      reason: tpl`This image's base64 data is ${image.data.length} characters, exceeding the limit of ${SEND_IMAGE_MAX_CHARS}. Not sent`,
    }
  }
  return { image: { data: image.data, mimeType }, reason: "" }
}

export type ToolState =
  | "input-streaming"
  | "input-available"
  | "output-available"
  | "output-error"
  /** The four states below are reserved for future data sources; mapped only when genuinely present, never inferred. */
  | "queued"
  | "waiting_approval"
  | "denied"
  | "cancelled"

/** First-class display fields promoted from tool results (driven by toolConfigs `fields`). */
export type ToolTaskEntry = {
  id: string
  content: string
  status: "pending" | "in_progress" | "completed"
}

/** Generic key-value entry for unpromoted details keys: short summary only, never raw large objects. */
export type ToolDetailEntry = { key: string; value: string }

/**
 * Tool outcome inference (matches pi boilerplate only, on failed results only):
 * denied = starts with "Tool execution was blocked" (extension block / user denial);
 * timeout = ends with "Command timed out after N seconds" (matches extension termStatus).
 * All other failures stay unlabeled as plain failed.
 */
export type ToolOutcome = "denied" | "timeout"

export type Block =
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool"
      /** Remote preview. Never interpret clipped arguments as a complete command. */
      truncated?: true
      id: string
      name: string
      argsText: string
      input?: Record<string, unknown>
      outputText: string
      images?: ImagePart[]
      state: ToolState
      errorText?: string
      /** Display field: present only when the message includes an exit code (never guessed). */
      exitCode?: number
      /** Display field: present only when stderr is separated at the data layer; merged output is never guessed or tinted. */
      stderr?: string
      /** Display field: promoted task list for tools declaring `tasks` (todo tools). */
      tasks?: ToolTaskEntry[]
      /** Display field: raw unified diff promoted from details for tools declaring `patch` (edit, G5); truncated on line boundaries above limit. */
      patch?: string
      /** Display field: line number of the first change in the new file (pi EditToolDetails.firstChangedLine). */
      firstChangedLine?: number
      /** Present only when patch exceeded TOOL_PATCH_MAX_CHARS and was truncated; counts are a lower bound. */
      patchTruncated?: true
      /** Display field: generic key-value summary of unpromoted details keys (bounded count and value length). */
      detailEntries?: ToolDetailEntry[]
      /** Display field: outcome kind (denied/timeout), set only when boilerplate matches. */
      outcome?: ToolOutcome
    }

/**
 * Tool card display state. Data layer may carry 8 states:
 *   input-streaming / input-available / output-available / output-error
 *   queued / waiting_approval / denied / cancelled
 *
 * The first 4 map existing data as before (preparing / running / succeeded / failed). The last 4 have
 * no protocol source yet and are mapped 1:1 without ever inferring them from missing fields.
 *
 * During input-streaming, args may not have arrived yet (empty argsText, undefined input) -> "preparing";
 * once input arrives (toolcall_end or tool_execution_start input), display as "running". input-available means ready/executing.
 */
export type ToolDisplayState =
  | "preparing"
  | "running"
  | "succeeded"
  | "failed"
  | "queued"
  | "waiting_approval"
  | "denied"
  | "cancelled"

export function toolDisplayState(tool: Extract<Block, { kind: "tool" }>): ToolDisplayState {
  // Two sources for denied: explicit denied state (switch below), or failed output matching
  // pi's block boilerplate (derived outcome). Never inferred from missing fields.
  if (tool.outcome === "denied" && tool.state === "output-error") return "denied"
  switch (tool.state) {
    case "output-error":
      return "failed"
    case "output-available":
      return "succeeded"
    case "queued":
      return "queued"
    case "waiting_approval":
      return "waiting_approval"
    case "denied":
      return "denied"
    case "cancelled":
      return "cancelled"
    case "input-available":
      return "running"
    case "input-streaming":
      return tool.input ? "running" : "preparing"
    default:
      // Older relays may emit empty / unknown state: preserve existing fallback without guessing.
      return tool.input ? "running" : "preparing"
  }
}

/** Whether a thinking block is still at the active tail of a live message.
 *  Historical thinking blocks stay inert; only the last non-empty block of a streaming message is live. */
export function isLiveThinking(blocks: Block[], index: number, live: boolean | undefined): boolean {
  if (!live) return false
  for (let k = index + 1; k < blocks.length; k += 1) {
    const block = blocks[k]
    if (!block) continue
    if (block.kind === "text" && !block.text.trim()) continue
    if (block.kind === "thinking" && !block.text.trim()) continue
    return false
  }
  const current = blocks[index]
  return !!current && current.kind === "thinking" && !!current.text.trim()
}

/** Whether the message tail is actively streaming text: show cursor only when the last non-empty block is text. */
export function isLiveText(blocks: Block[], index: number, live: boolean | undefined): boolean {
  if (!live) return false
  for (let k = index + 1; k < blocks.length; k += 1) {
    const block = blocks[k]
    if (!block) continue
    if (block.kind === "text" && !block.text.trim()) continue
    if (block.kind === "thinking" && !block.text.trim()) continue
    return false
  }
  const current = blocks[index]
  return !!current && current.kind === "text" && !!current.text.trim()
}

export type Usage = {
  totalTokens?: number
  cost?: { total?: number }
}

/** Delivery progress of an optimistic bubble (v4 keyed by cid, DOC/71 §3): sending -> echoed (extension received) -> delivered (entered pi). Errors set `failed`.
 *  awaiting (B-3/B-2 round 2): device accepted the message, still queued ahead of pi
 *  (command reply disposition=queued, or viewer in a crypto-required room with no event channel) -- never pretend it is still "sending". */
export type SendStatus = "sending" | "awaiting" | "echoed" | "delivered"

export type UserItem = {
  kind: "user"
  truncated?: true
  key: string
  text: string
  images: ImagePart[]
  /** Millisecond timestamp from relay/extension; omitted when absent so TimeDivider never fabricates one */
  timestamp?: number
  echo?: string
  remote?: boolean
  deliveryUnknown?: boolean
  outboxOrigin?: boolean
  failed?: string
  from?: "local" | "remote"
  cid?: string
  expectedSelection?: PromptSelection
  status?: SendStatus
  /** View-layer mark (F4): this bubble is a remote-queue entry still waiting
   *  to be injected; queueId is that entry's id. The reducer never sets
   *  these -- thread views derive them from relay.remoteQueue by cid. */
  queued?: boolean
  queueId?: string
}

export type Item =
  | UserItem
  | {
      kind: "assistant"
      truncated?: true
      /** A result arrived before its assistant message. Merge by id within this turn. */
      standaloneTool?: true
      key: string
      blocks: Block[]
      model?: string
      usage?: Usage
      stopReason?: string
      errorMessage?: string
      live?: boolean
      /** Message start time (message.timestamp: request start time recorded by pi). */
      startedAt?: number
      /** Message end time: computed as startedAt + durationMs only when a real durationMs exists. */
      endedAt?: number
      /** pi's AssistantMessage.durationMs; undefined when absent on historical messages. */
      durationMs?: number
      timestamp?: number
    }
  | { kind: "summary"; key: string; title: string; text: string; timestamp?: number; truncated?: true }
  | { kind: "bash"; key: string; command: string; output: string; label: string; timestamp?: number; truncated?: true }
  | { kind: "custom"; key: string; label: string; text: string; timestamp?: number; truncated?: true }

export type ItemGroupRole = "user" | "assistant" | "system"

/** Message group unit for spacing and TimeDivider; preserves item order inside each group. */
export type ItemGroup = {
  key: string
  role: ItemGroupRole
  items: Item[]
}

/**
 * Group consecutive messages of the same role. `summary` is a system footnote that always stands alone;
 * `bash`/`custom` belong to tool/custom output and merge with `assistant`.
 */
export function groupItems(items: Item[]): ItemGroup[] {
  const groups: ItemGroup[] = []
  for (const item of items) {
    const role: ItemGroupRole = item.kind === "user" ? "user" : item.kind === "summary" ? "system" : "assistant"
    if (item.kind === "summary") {
      groups.push({ key: `g-${item.key}`, role, items: [item] })
      continue
    }
    const last = groups[groups.length - 1]
    if (last && last.role === role && last.items[last.items.length - 1]?.kind !== "summary") {
      last.items.push(item)
    } else {
      groups.push({ key: `g-${item.key}`, role, items: [item] })
    }
  }
  return groups
}

/** First timestamped message in group; undefined if missing in history. */
export function groupStartAt(group: ItemGroup): number | undefined {
  for (const item of group.items) if (typeof item.timestamp === "number" && Number.isFinite(item.timestamp)) return item.timestamp
  return undefined
}

/** Last timestamped message in group; used for 30-min / cross-day dividers. */
export function groupEndAt(group: ItemGroup): number | undefined {
  for (let k = group.items.length - 1; k >= 0; k -= 1) {
    const item = group.items[k]
    if (typeof item.timestamp === "number" && Number.isFinite(item.timestamp)) return item.timestamp
  }
  return undefined
}

export type DividerKind = "time" | "day" | "resume" | null

export const DIVIDER_GAP_MS = 30 * 60 * 1000

function localDayKey(value: number): string {
  const date = new Date(value)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/**
 * Whether to insert a time divider between adjacent groups:
 *   - Next group lacks timestamp: none (never fabricate "today");
 *   - Previous group lacks timestamp (session start / resume): resume divider;
 *   - Different calendar day prefers `day`; same day gap >= 30 min emits `time`.
 */
export function dividerFor(previous: number | undefined, next: number | undefined): DividerKind {
  if (typeof next !== "number" || !Number.isFinite(next)) return null
  if (typeof previous !== "number" || !Number.isFinite(previous)) return "resume"
  if (previous === next) return null
  if (localDayKey(previous) !== localDayKey(next)) return "day"
  if (next - previous >= DIVIDER_GAP_MS) return "time"
  return null
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value)
}

/**
 * Time divider copy: Today HH:mm / Yesterday HH:mm / M/D HH:mm / YYYY-M-D HH:mm.
 * Displays clock timestamps only, never relative strings like "30 min ago".
 */
export function formatDivider(timestamp: number, now = Date.now()): string {
  const date = new Date(timestamp)
  const current = new Date(now)
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
  const dayKey = localDayKey(timestamp)
  if (dayKey === localDayKey(now)) return tpl`Today ${time}`
  const yesterday = new Date(now)
  yesterday.setHours(0, 0, 0, 0)
  yesterday.setDate(yesterday.getDate() - 1)
  if (dayKey === localDayKey(yesterday.getTime())) return tpl`Yesterday ${time}`
  if (date.getFullYear() === current.getFullYear()) return tpl`${date.getMonth() + 1}/${date.getDate()} ${time}`
  return tpl`${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()} ${time}`
}

export type AgentMessage = {
  role?: string
  /** Individual message preview, independent of history pagination. */
  truncated?: boolean
  content?: unknown
  model?: string
  usage?: Usage
  stopReason?: string
  errorMessage?: string
  toolCallId?: string
  toolName?: string
  isError?: boolean
  display?: boolean
  summary?: string
  command?: string
  output?: string
  exitCode?: number
  cancelled?: boolean
  customType?: string
  /** assistant only: request duration recorded by pi; undefined for older messages. */
  durationMs?: number
  [key: string]: unknown
}

type ToolPatch = {
  truncated?: true
  name?: string
  input?: Record<string, unknown>
  argsText?: string
  outputText?: string
  state?: ToolState
  images?: ImagePart[]
  errorText?: string
  exitCode?: number
  stderr?: string
  tasks?: ToolTaskEntry[]
  patch?: string
  firstChangedLine?: number
  patchTruncated?: true
  detailEntries?: ToolDetailEntry[]
  outcome?: ToolOutcome
}

export type Transcript = {
  items: Item[]
  liveKey: string | null
  seq: number
  bashKey: string | null
  pendingTools: Record<string, ToolPatch>
}

/** Track estimated byte size alongside the state object without adding fields to the public Transcript shape (fixtures use old literals). */
const stateBytes = new WeakMap<Transcript, number>()

/*
 * Backfill ledger (R2-5 / round 2 review B-6): attached to state via WeakMap like byte accounting.
 * head = how many leading items came from prepended backfill pages; trimmed = cumulative prepended items dropped
 * from the head by trimTranscript. prepend increments head, trim decreases head and increases trimmed;
 * useRelay watches trimmed growth to invalidate the cursor past that segment and re-fetch cleanly without silent gaps.
 */
type BackfillMark = { head: number; trimmed: number; dropped: number }
const stateBackfill = new WeakMap<Transcript, BackfillMark>()

function backfillOf(state: Transcript): BackfillMark {
  return stateBackfill.get(state) ?? { head: 0, trimmed: 0, dropped: 0 }
}

function setBackfill(state: Transcript, mark: BackfillMark): void {
  stateBackfill.set(state, mark)
}

/** Read-only backfill ledger accessor (for useRelay trim seam and tests): head = current leading backfilled count, trimmed = cumulative trimmed count. */
export function backfillInfoOf(state: Transcript): Pick<BackfillMark, "head" | "trimmed"> {
  const { head, trimmed } = backfillOf(state)
  return { head, trimmed }
}

/** Includes entries evicted on the initial snapshot and during ordinary appends. */
export function historyDroppedOf(state: Transcript): number {
  return backfillOf(state).dropped
}

export const emptyTranscript = (): Transcript => {
  const state: Transcript = {
    items: [],
    liveKey: null,
    seq: 0,
    bashKey: null,
    pendingTools: {},
  }
  stateBytes.set(state, 0)
  setBackfill(state, { head: 0, trimmed: 0, dropped: 0 })
  return state
}

export type AssistantEvent = {
  type?: string
  contentIndex?: number
  delta?: string
  content?: string
  id?: string
  /** Some relay/event sources put the tool id in toolCallId (toolcall_delta often carries only contentIndex) */
  toolCallId?: string
  toolName?: string
  toolCall?: { id?: string; name?: string; arguments?: unknown; truncated?: boolean }
  error?: string
  reason?: string
}

export type TranscriptAction =
  | { type: "reset" }
  | { type: "snapshot"; messages: AgentMessage[] }
  /** Incremental snapshot (reconnect / extension tail catch-up): append settled messages in order */
  | { type: "append"; messages: AgentMessage[] }
  /** History backfill (R2-5): prepend an older slice of settled messages; cursor/anchor defined in relay/branchPages.ts */
  | { type: "prepend"; messages: AgentMessage[] }
  | { type: "message-preview"; message: AgentMessage; resume?: true }
  | { type: "message-start"; message: AgentMessage }
  | { type: "message-update"; event: AssistantEvent }
  /** useRelay batches streaming events within 50ms so items is copied once instead of per delta */
  | { type: "message-update-batch"; events: AssistantEvent[] }
  | { type: "message-end"; message: AgentMessage }
  | { type: "tool"; id: string; patch: ToolPatch }
  | { type: "bash-delta"; delta: string }
  /**
   * useRelay batches bash output deltas within 50ms (UI perf M-3): copies items and concatenates once per batch,
   * equivalent to applying individual bash-delta actions in order.
   */
  | { type: "bash-delta-batch"; deltas: string[] }
  /** Match by cid when relay supports msg.cid; else fall back to text matching. images only appear on local optimistic bubbles */
  | { type: "echo"; outboxOrigin?: boolean; text: string; cid?: string; images?: ImagePart[]; expectedSelection?: PromptSelection }
  | { type: "remote"; text: string; cid?: string }
  | { type: "remote-failed"; text: string; error: string; cid?: string }
  /** Extension confirmed this message actually entered pi */
  | { type: "delivered"; cid: string }
  /** Device reply reported queued (disposition=queued), or this viewer has no event channel (crypto-required room):
   *  advance from "sending" to awaiting (accepted by device, waiting for pi). Applies only to sending bubbles so late replies never regress echo/delivered. */
  | { type: "send-queued"; cid: string }
  /** Local send command failed: remove sending bubble if drop=true (draft restored), else mark failed; echoed bubbles already reached the device and stay untouched */
  | { type: "outbox-settled"; ids: ReadonlySet<string> }
  | { type: "send-failed"; unknown?: boolean; cid: string; error: string; drop: boolean }
  /** Drop previous failed bubble before resending */
  | { type: "drop"; key: string }
  /** Full remote pending-queue frame: sync edited text / failure state onto matching local optimistic bubbles by cid */
  | { type: "queue-sync"; items: RemoteQueueItem[] }
  /** Remote pending item cancelled: remove uninjected local optimistic bubble (never delete delivered ones) */
  | { type: "queue-drop"; cid: string }
  | { type: "settle" }

/** Optimistic bubbles (echo / remote) are always replaced near the tail; scan only this window to keep processing O(1) */
const ECHO_WINDOW = 50

/*
 * Long-session state caps. Renderer mounts 300 items at a time (TRANSCRIPT_PAGE in parts.tsx);
 * 10k items ~= 33 screens, with full older history still in pi's local session file.
 * Kept at 10k to stay compatible with the existing 10k-message snapshot contract test.
 * Byte cap prevents huge tool output / images from exhausting browser memory (~2 bytes/char for UTF-16 base64).
 */
export const TRANSCRIPT_MAX_ITEMS = 10_000
export const TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024

// message_end is authoritative. One long draft must never evict the rest
// of the conversation before the computer can send that final message.
export const LIVE_TEXT_MAX_CHARS = 512 * 1024
const LIVE_HEAD = 192 * 1024
const LIVE_TAIL = 64 * 1024
/*
 * Extra headroom for backfill (prepend) (UI perf M-4): each "Load earlier" click prepends a page,
 * and prepend skips the normal trim (which would immediately drop what was just loaded). Without a hard ceiling,
 * repeated clicks could grow memory unboundedly. Above TRANSCRIPT_BACKFILL_MAX_*, trimTranscript evicts from the head
 * while recording trimmed count so useRelay invalidates the cursor and evicted pages remain re-fetchable.
 */
export const TRANSCRIPT_BACKFILL_MAX_ITEMS = TRANSCRIPT_MAX_ITEMS + 3_000
export const TRANSCRIPT_BACKFILL_MAX_BYTES = TRANSCRIPT_MAX_BYTES + 4 * 1024 * 1024
/**
 * Per-item cap for live bash output (chars, keeping tail = newest output, UI perf M-3).
 * bash items are protected as "live" in trimTranscript, so an uncapped bash output would bypass the global byte cap forever.
 */
export const BASH_OUTPUT_MAX_CHARS = 200_000

/** Keep only the tail (newest lines) of bash output, bounded to BASH_OUTPUT_MAX_CHARS */
export function bashOutputTail(output: string): string {
  return output.length > BASH_OUTPUT_MAX_CHARS ? output.slice(output.length - BASH_OUTPUT_MAX_CHARS) : output
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

const EXIT_CODE_KEYS = ["exitCode", "exit_code", "code"] as const
const STDERR_KEYS = ["stderr", "standardError"] as const
const TASK_LIST_KEYS = ["tasks", "todos"] as const
/** Per-entry char cap for edit details.patch: truncates on line boundary and sets patchTruncated (G5, protocol-followups §3). */
export const TOOL_PATCH_MAX_CHARS = 200_000
/** Count / value-length caps for generic details entries (overall size is also capped by TRANSCRIPT_MAX_BYTES). */
const DETAIL_ENTRY_LIMIT = 12
const DETAIL_VALUE_LIMIT = 160
/*
 * Snapshot parser item caps (UI low-18): textOf / imagesOf / blocksFromContent / toolTasksOf consume snapshot arrays directly
 * before trimTranscript runs; without caps, a malformed oversized message would consume unbounded memory and time.
 * Mirrors other repo caps (DIR_LIST_MAX, remoteQueue 200/16): keep the first N items and drop only the tail.
 */
export const SNAPSHOT_CONTENT_BLOCKS_MAX = 2_000
export const SNAPSHOT_IMAGES_MAX = 64
export const SNAPSHOT_TASKS_MAX = 500

/** Normalize task status to match extension taskListFromDetails (synonyms + done/completed booleans). */
function toolTaskStatusOf(raw: Record<string, unknown>): ToolTaskEntry["status"] {
  const value = raw.status
  if (typeof value === "string") {
    const s = value.trim().toLowerCase().replace(/[\s-]+/g, "_")
    if (s === "in_progress" || s === "inprogress" || s === "running" || s === "active") return "in_progress"
    if (s === "completed" || s === "complete" || s === "done") return "completed"
    if (s === "pending" || s === "todo" || s === "open" || s === "not_started") return "pending"
  }
  if (typeof raw.done === "boolean") return raw.done ? "completed" : "pending"
  if (typeof raw.completed === "boolean") return raw.completed ? "completed" : "pending"
  return "pending"
}

/** Promote task list from candidate records (tasks / todos arrays); treat empty unrecognized lists as absent.
 *  Capped at SNAPSHOT_TASKS_MAX so oversized lists never expand unboundedly into the task panel. */
function toolTasksOf(candidates: Record<string, unknown>[]): ToolTaskEntry[] | undefined {
  for (const record of candidates) {
    for (const key of TASK_LIST_KEYS) {
      const list = record[key]
      if (!Array.isArray(list)) continue
      const out: ToolTaskEntry[] = []
      const limit = Math.min(list.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
      for (let index = 0; index < limit; index += 1) {
        if (out.length >= SNAPSHOT_TASKS_MAX) break
        const raw = list[index]
        if (!isRecord(raw)) continue
        const content =
          typeof raw.content === "string" ? raw.content : typeof raw.text === "string" ? raw.text : typeof raw.title === "string" ? raw.title : ""
        if (!content.trim()) continue
        const id =
          typeof raw.id === "string" && raw.id
            ? raw.id
            : typeof raw.id === "number" && Number.isFinite(raw.id)
              ? String(raw.id)
              : typeof raw.step === "number" && Number.isFinite(raw.step)
                ? String(raw.step)
                : String(index + 1)
        out.push({ id, content, status: toolTaskStatusOf(raw) })
      }
      if (out.length || list.length === 0) return out
    }
  }
  return undefined
}

/** Short human-readable summary for generic details values; objects/arrays report size only without expanding. */
function detailValueSummary(value: unknown): string {
  if (typeof value === "string") return value.length > DETAIL_VALUE_LIMIT ? `${value.slice(0, DETAIL_VALUE_LIMIT)}…` : value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (value === null) return "null"
  if (Array.isArray(value)) return tpl`${value.length} items total`
  if (isRecord(value)) return tpl`${Object.keys(value).length} fields total`
  return ""
}

/**
 * Unpromoted details keys -> generic key-value entries. Scans all candidate records in priority order:
 * details -> structuredContent -> details.structuredContent (first seen wins) so unique keys on later records are kept.
 * Promoted keys are skipped; count and value caps still apply.
 */
function toolDetailEntriesOf(records: readonly (Record<string, unknown> | undefined)[], lifted: ReadonlySet<string>): ToolDetailEntry[] | undefined {
  const entries: ToolDetailEntry[] = []
  const seen = new Set<string>()
  for (const record of records) {
    if (!record) continue
    for (const key of Object.keys(record)) {
      if (entries.length >= DETAIL_ENTRY_LIMIT) break
      if (lifted.has(key) || key === "structuredContent" || seen.has(key)) continue
      const value = record[key]
      if (value === undefined) continue
      const summary = detailValueSummary(value)
      if (!summary && typeof value !== "string") continue
      seen.add(key)
      entries.push({ key, value: summary })
    }
    if (entries.length >= DETAIL_ENTRY_LIMIT) break
  }
  return entries.length ? entries : undefined
}

/** pi's own boilerplate (anchored at start/end only, no substring guessing): denied at start, timeout at end. */
const DENIED_RESULT_PREFIX = /^\s*Tool execution was blocked\b/
const TIMEOUT_RESULT_SUFFIX = /Command timed out after \d+(?:\.\d+)? seconds\s*$/

function toolOutcomeOf(message: AgentMessage, outputText: string): ToolOutcome | undefined {
  if (message.isError !== true || !outputText) return undefined
  if (DENIED_RESULT_PREFIX.test(outputText)) return "denied"
  if (TIMEOUT_RESULT_SUFFIX.test(outputText)) return "timeout"
  return undefined
}

export type ToolDisplayFields = {
  exitCode?: number
  stderr?: string
  tasks?: ToolTaskEntry[]
  patch?: string
  firstChangedLine?: number
  patchTruncated?: true
  detailEntries?: ToolDetailEntry[]
  outcome?: ToolOutcome
}

/**
 * Table-driven display-field producer for tool results: which structured fields to extract comes from
 * `fields` in chat/tools/toolConfigs.ts (exitCode/stderr default; tasks/patch only where declared);
 * unpromoted details keys fall back to genericDetails key-value summaries. Never guesses or tints missing data.
 */
function toolDisplayFieldsOf(message: AgentMessage, outputText: string): ToolDisplayFields {
  const candidates: Record<string, unknown>[] = []
  if (isRecord(message.details)) candidates.push(message.details)
  if (isRecord(message.structuredContent)) candidates.push(message.structuredContent)
  if (isRecord(message.details) && isRecord(message.details.structuredContent)) candidates.push(message.details.structuredContent)
  const config = toolRenderConfigFor(typeof message.toolName === "string" ? message.toolName : "")
  const fields: ToolDisplayFields = {}
  const lifted = new Set<string>()
  if (config.fields.includes("exitCode")) {
    for (const value of candidates) {
      for (const key of EXIT_CODE_KEYS) {
        const code = value[key]
        if (typeof code === "number" && Number.isFinite(code)) {
          fields.exitCode = code
          break
        }
      }
      if (fields.exitCode !== undefined) break
    }
    EXIT_CODE_KEYS.forEach((key) => lifted.add(key))
  }
  if (config.fields.includes("stderr")) {
    for (const value of candidates) {
      for (const key of STDERR_KEYS) {
        const text = value[key]
        if (typeof text === "string" && text.length) {
          fields.stderr = text
          break
        }
      }
      if (fields.stderr !== undefined) break
    }
    STDERR_KEYS.forEach((key) => lifted.add(key))
  }
  if (config.fields.includes("tasks")) {
    const tasks = toolTasksOf(candidates)
    if (tasks !== undefined) {
      fields.tasks = tasks
      TASK_LIST_KEYS.forEach((key) => lifted.add(key))
    }
  }
  if (config.fields.includes("patch")) {
    // pi EditToolDetails: patch (standard unified diff) + firstChangedLine; ignore non-string patch (falls through to generic details)
    for (const value of candidates) {
      const patch = value.patch
      if (typeof patch !== "string" || !patch) continue
      if (patch.length > TOOL_PATCH_MAX_CHARS) {
        // Cut after the last complete newline so no partial line renders as code
        const cut = patch.slice(0, TOOL_PATCH_MAX_CHARS)
        const end = cut.lastIndexOf("\n")
        fields.patch = end > 0 ? cut.slice(0, end + 1) : cut
        fields.patchTruncated = true
      } else {
        fields.patch = patch
      }
      lifted.add("patch")
      const line = value.firstChangedLine
      if (typeof line === "number" && Number.isInteger(line) && line > 0) {
        fields.firstChangedLine = line
        lifted.add("firstChangedLine")
      }
      break
    }
  }
  if (config.genericDetails) {
    const entries = toolDetailEntriesOf(candidates, lifted)
    if (entries) fields.detailEntries = entries
  }
  const outcome = toolOutcomeOf(message, outputText)
  if (outcome) fields.outcome = outcome
  return fields
}

/** Message timestamp: ms from relay/extension (or ISO string in legacy data); invalid values return undefined. */
function stampOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/** Assistant duration: positive finite ms only; 0 / negative / missing return undefined. */
export function durationOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Duration label for usage line (`5.3s`); null when missing so caller hides it. */
export function formatUsageDuration(durationMs: unknown): string | null {
  const value = durationOf(durationMs)
  if (value == null) return null
  // Tenths-of-a-second precision; drop trailing .0 for whole seconds (5s / 5.3s).
  const seconds = Math.round(value / 100) / 10
  return `${seconds}s`
}

/**
 * Read addressable coordinates from an image block. Accepts only real entryId + non-negative integer blockIndex (number or numeric string);
 * returns null if missing, mistyped, negative, or fractional -- never guesses from array index.
 */
export function imageAddressOf(value: unknown): ImageAddress | null {
  if (!isRecord(value)) return null
  const entryId = typeof value.entryId === "string" ? value.entryId.trim() : ""
  const raw = value.blockIndex
  const blockIndex =
    typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() !== "" ? Number(raw) : Number.NaN
  if (!entryId || !Number.isInteger(blockIndex) || blockIndex < 0) return null
  return { entryId, blockIndex }
}

/** Text blocks in message content -> text; scans at most SNAPSHOT_CONTENT_BLOCKS_MAX blocks. */
export function textOf(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const parts: string[] = []
  const limit = Math.min(content.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
  for (let index = 0; index < limit; index += 1) {
    const block = content[index]
    if (!isRecord(block)) continue
    if (block.type === "text" && typeof block.text === "string" && block.text) parts.push(block.text)
  }
  return parts.join("\n")
}

/** Image blocks in message content -> ImagePart[]; max SNAPSHOT_IMAGES_MAX images and SNAPSHOT_CONTENT_BLOCKS_MAX blocks scanned. */
export function imagesOf(content: unknown): ImagePart[] {
  if (!Array.isArray(content)) return []
  const images: ImagePart[] = []
  const limit = Math.min(content.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
  for (let index = 0; index < limit; index += 1) {
    if (images.length >= SNAPSHOT_IMAGES_MAX) break
    const block = content[index]
    if (!isRecord(block) || block.type !== "image") continue
    if (typeof block.mimeType !== "string") continue
    const address = imageAddressOf(block)
    if (block.omitted === true) {
      const bytes = typeof block.omittedBytes === "number" ? block.omittedBytes : undefined
      // Keep coordinates + mime/bytes on omitted placeholders so the UI can fetch if possible or show an honest placeholder.
      images.push({ data: "", mimeType: block.mimeType, omitted: true, bytes, ...(address ?? {}) })
      continue
    }
    if (typeof block.data !== "string") continue
    images.push({ data: block.data, mimeType: block.mimeType, ...(address ?? {}) })
  }
  return images
}

/*
 * Copy the items array (draft) once per action and mutate in place afterward.
 * Copying per message would make snapshot rebuild O(n^2) and lag on reconnect.
 *
 * Streaming deltas batch within 50ms in useRelay into message-update-batch, copying the array once
 * per batch (sharing unchanged item refs). Together with item/byte caps, copy cost stays bounded.
 */
type Draft = Transcript

const ITEM_OVERHEAD_BYTES = 64
const BLOCK_OVERHEAD_BYTES = 32

function stringBytes(value: unknown): number {
  return typeof value === "string" ? value.length * 2 : 0
}

/** Cache tool input size estimates per object to avoid re-walking unchanged args across streaming deltas */
const inputByteEstimates = new WeakMap<object, number>()

function estimateInputBytes(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length * 2
  if (typeof value === "number") return 8
  if (typeof value === "boolean") return 4
  if (!value || typeof value !== "object") return 0
  const cached = inputByteEstimates.get(value)
  if (cached !== undefined) return cached
  if (depth > 6) return BLOCK_OVERHEAD_BYTES
  let bytes = BLOCK_OVERHEAD_BYTES
  if (Array.isArray(value)) {
    for (const item of value) bytes += estimateInputBytes(item, depth + 1)
  } else {
    for (const [key, item] of Object.entries(value)) bytes += key.length * 2 + estimateInputBytes(item, depth + 1)
  }
  inputByteEstimates.set(value, bytes)
  return bytes
}

/** Roughly estimate resident bytes of an item using string lengths (O(1)) and block counts, without JSON.stringify. */
export function estimateItemBytes(item: Item): number {
  let bytes = ITEM_OVERHEAD_BYTES
  if (item.kind === "user") {
    bytes += stringBytes(item.key) + stringBytes(item.text) + stringBytes(item.echo) + stringBytes(item.failed) + stringBytes(item.cid)
    for (const image of item.images || []) bytes += BLOCK_OVERHEAD_BYTES + stringBytes(image.data) + stringBytes(image.mimeType)
    return bytes
  }
  if (item.kind === "assistant") {
    bytes += stringBytes(item.key) + stringBytes(item.model) + stringBytes(item.stopReason) + stringBytes(item.errorMessage)
    for (const block of item.blocks) {
      bytes += BLOCK_OVERHEAD_BYTES
      if (block.kind === "text" || block.kind === "thinking") {
        bytes += stringBytes(block.text)
        continue
      }
      bytes +=
        stringBytes(block.id) +
        stringBytes(block.name) +
        stringBytes(block.argsText) +
        stringBytes(block.outputText) +
        stringBytes(block.errorText) +
        stringBytes(block.patch)
      if (block.input) bytes += estimateInputBytes(block.input)
      for (const image of block.images || []) bytes += BLOCK_OVERHEAD_BYTES + stringBytes(image.data) + stringBytes(image.mimeType)
    }
    return bytes
  }
  if (item.kind === "summary") return bytes + stringBytes(item.key) + stringBytes(item.title) + stringBytes(item.text)
  if (item.kind === "bash") return bytes + stringBytes(item.key) + stringBytes(item.command) + stringBytes(item.output) + stringBytes(item.label)
  return bytes + stringBytes(item.key) + stringBytes(item.label) + stringBytes(item.text)
}

function estimatedBytesOf(state: Transcript): number {
  const cached = stateBytes.get(state)
  if (cached !== undefined) return cached
  // External fixtures constructed from legacy literals lack cached count: scan once and attach to state
  let bytes = 0
  for (const item of state.items) bytes += estimateItemBytes(item)
  stateBytes.set(state, bytes)
  return bytes
}

function setEstimatedBytes(state: Transcript, bytes: number): void {
  stateBytes.set(state, Math.max(0, bytes))
}

function draftOf(state: Transcript): Draft {
  const d: Draft = { ...state, items: state.items.slice() }
  setEstimatedBytes(d, estimatedBytesOf(state))
  setBackfill(d, { ...backfillOf(state) })
  return d
}

function textBoundary(text: string, index: number, direction: 1 | -1) {
  if (index <= 0) return 0
  if (index >= text.length) return text.length
  const code = text.charCodeAt(index)
  return code >= 0xdc00 && code <= 0xdfff ? index + direction : index
}

/** Preserve each slot, including empty ones, for later contentIndex updates.
 * Trim across the whole draft so many medium blocks cannot evade the cap. */
function boundDraft(item: Item): Item {
  if (item.kind !== "assistant" || !item.live) return item
  let size = 0
  for (const block of item.blocks) if (block.kind !== "tool") size += block.text.length
  if (size <= LIVE_TEXT_MAX_CHARS) return item
  const tail = size - LIVE_TAIL
  let offset = 0
  const blocks = item.blocks.map(block => {
    if (block.kind === "tool") return block
    const start = offset
    offset += block.text.length
    if (offset <= LIVE_HEAD || start >= tail) return block
    const first = textBoundary(block.text, LIVE_HEAD - start, -1)
    const last = textBoundary(block.text, tail - start, 1)
    const marker = start <= LIVE_HEAD ? "\n…\n" : ""
    return { ...block, text: block.text.slice(0, first) + marker + block.text.slice(last) }
  })
  return { ...item, blocks, truncated: true }
}

function addItem(d: Draft, item: Item): void {
  item = boundDraft(item)
  d.items.push(item)
  setEstimatedBytes(d, estimatedBytesOf(d) + estimateItemBytes(item))
}

function setItem(d: Draft, at: number, item: Item): void {
  item = boundDraft(item)
  const previous: Item | undefined = d.items[at]
  d.items[at] = item
  setEstimatedBytes(d, estimatedBytesOf(d) - (previous ? estimateItemBytes(previous) : 0) + estimateItemBytes(item))
}

function removeItemAt(d: Draft, at: number): Item | undefined {
  const removed = d.items.splice(at, 1)[0]
  if (removed) setEstimatedBytes(d, estimatedBytesOf(d) - estimateItemBytes(removed))
  return removed
}

function issueKey(d: Draft, prefix: string): string {
  d.seq += 1
  return `${prefix}${d.seq}`
}

function indexOfKey(items: Item[], key: string | null): number {
  if (!key) return -1
  for (let k = items.length - 1; k >= 0; k -= 1) if (items[k].key === key) return k
  return -1
}

/*
 * Trim from the head down to item/byte caps while preserving the tail (newest messages, live item, active bash output)
 * and dropping pendingTools for evicted tool cards so stale patches never resurrect.
 * Runs only at the end of an action; O(1) check during streaming deltas via incremental WeakMap totals.
 * Caps are configurable so prepend backfill can use a higher ceiling (UI perf M-4).
 */
function trimTranscript(d: Draft, itemsMax: number = TRANSCRIPT_MAX_ITEMS, bytesMax: number = TRANSCRIPT_MAX_BYTES): void {
  const items = d.items
  if (!items.length) return
  // Both the live bubble and active bash output may sit before the tail (e.g. !cmd before a streaming reply): protect the earlier one
  let protectedAt = Number.POSITIVE_INFINITY
  for (const at of [indexOfKey(items, d.liveKey), indexOfKey(items, d.bashKey)]) {
    if (at >= 0 && at < protectedAt) protectedAt = at
  }
  if (protectedAt === 0) return
  const total = estimatedBytesOf(d)
  let remove = Math.max(0, items.length - itemsMax)
  if (total > bytesMax) {
    let remaining = total
    let k = 0
    // Always keep at least the last item and never cross live/bash (no choice if a single image/output exceeds cap)
    while (k < items.length - 1 && k < protectedAt && remaining > bytesMax) {
      remaining -= estimateItemBytes(items[k])
      k += 1
    }
    if (k > remove) remove = k
  }
  if (remove > protectedAt) remove = protectedAt
  if (remove <= 0) return
  if (remove >= items.length) remove = items.length - 1

  let removedBytes = 0
  let pending: Record<string, ToolPatch> | null = null
  for (let k = 0; k < remove; k += 1) {
    const item = items[k]
    removedBytes += estimateItemBytes(item)
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) {
      if (block.kind !== "tool" || !block.id || !(block.id in d.pendingTools)) continue
      pending = pending || { ...d.pendingTools }
      delete pending[block.id]
    }
  }
  if (pending) d.pendingTools = pending
  items.splice(0, remove)
  setEstimatedBytes(d, total - removedBytes)
  // Backfill ledger: record how many removed leading items belonged to backfill pages (round 2 review B-6)
  // so useRelay invalidates the cursor past that segment and keeps it re-fetchable with no silent gap.
  const mark = backfillOf(d)
  const eaten = Math.min(remove, mark.head)
  setBackfill(d, { head: mark.head - eaten, trimmed: mark.trimmed + eaten, dropped: mark.dropped + remove })
}

/** Scan all items from the tail for a cid (long-queued messages may have been pushed behind dozens of tool cards) */
function indexOfCid(items: Item[], cid: string): number {
  for (let k = items.length - 1; k >= 0; k -= 1) {
    const item = items[k]
    if (item.kind === "user" && item.cid === cid) return k
  }
  return -1
}

function echoedStatus(item: UserItem): SendStatus {
  return item.status === "delivered" ? "delivered" : "echoed"
}

function liveBlock(block: unknown): boolean {
  if (!isRecord(block)) return false
  if (block.type === "text") return typeof block.text === "string"
  if (block.type === "thinking") return block.redacted === true || typeof block.thinking === "string"
  return block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string" &&
    (block.arguments === undefined || isRecord(block.arguments))
}

/** Assistant content -> renderable blocks; scans at most SNAPSHOT_CONTENT_BLOCKS_MAX blocks. */
function blocksFromContent(content: unknown, pending: Record<string, ToolPatch>): Block[] {
  const list = Array.isArray(content) ? content : typeof content === "string" ? [{ type: "text", text: content }] : []
  const blocks: Block[] = []
  const limit = Math.min(list.length, SNAPSHOT_CONTENT_BLOCKS_MAX)
  for (let index = 0; index < limit; index += 1) {
    const raw = list[index]
    if (!isRecord(raw)) continue
    if (raw.type === "text") blocks.push({ kind: "text", text: typeof raw.text === "string" ? raw.text : "" })
    else if (raw.type === "thinking") {
      blocks.push({ kind: "thinking", text: raw.redacted ? "" : typeof raw.thinking === "string" ? raw.thinking : "" })
    } else if (raw.type === "toolCall") {
      const id = typeof raw.id === "string" ? raw.id : ""
      const saved = id ? pending[id] : undefined
      const clipped = raw.truncated === true
      const input = clipped ? undefined : isRecord(raw.arguments) ? raw.arguments : saved?.input
      blocks.push({
        kind: "tool",
        ...((clipped || saved?.truncated) && { truncated: true }),
        id,
        name: (typeof raw.name === "string" && raw.name) || saved?.name || "",
        argsText: clipped ? "" : saved?.argsText || "",
        input,
        outputText: saved?.outputText || "",
        images: saved?.images,
        state: saved?.state || (input ? "input-available" : "input-streaming"),
        errorText: saved?.errorText,
        exitCode: saved?.exitCode,
        stderr: saved?.stderr,
        tasks: saved?.tasks,
        patch: saved?.patch,
        firstChangedLine: saved?.firstChangedLine,
        patchTruncated: saved?.patchTruncated,
        detailEntries: saved?.detailEntries,
        outcome: saved?.outcome,
      })
    }
  }
  return blocks
}

function previewOnly(message: AgentMessage) {
  if (message.truncated === true) return true
  const blocks = message.content
  if (!Array.isArray(blocks) || blocks.length <= SNAPSHOT_IMAGES_MAX) return false
  if (blocks.length > SNAPSHOT_CONTENT_BLOCKS_MAX) return true
  let images = 0
  return blocks.some(block => isRecord(block) && block.type === "image" && ++images > SNAPSHOT_IMAGES_MAX)
}

/** Tool execution and the assistant's committed message can arrive in either order. */
function takeStandaloneTools(d: Draft, content: unknown) {
  if (!Array.isArray(content)) return
  let ids: Set<string> | undefined
  for (let i = 0; i < Math.min(content.length, SNAPSHOT_CONTENT_BLOCKS_MAX); i++) {
    const block = content[i]
    if (isRecord(block) && block.type === "toolCall" && typeof block.id === "string" && block.id) {
      ids ??= new Set()
      ids.add(block.id)
    }
  }
  if (!ids) return
  const found: [string, ToolPatch][] = []
  const stop = Math.max(backfillOf(d).head, d.items.length - ECHO_WINDOW)
  for (let i = d.items.length - 1; i >= stop && ids.size; i--) {
    const item = d.items[i]
    if (item.kind === "user") break
    if (item.kind !== "assistant" || !item.standaloneTool) continue
    const block = item.blocks[0]
    if (block?.kind !== "tool" || !ids.delete(block.id)) continue
    found.push([block.id, block])
    removeItemAt(d, i)
  }
  if (found.length) d.pendingTools = { ...d.pendingTools, ...Object.fromEntries(found) }
}

function assistantItem(pending: Record<string, ToolPatch>, message: AgentMessage, key: string, live: boolean): Item {
  const timestamp = stampOf(message.timestamp)
  const durationMs = durationOf(message.durationMs)
  return {
    kind: "assistant",
    ...(previewOnly(message) && { truncated: true }),
    key,
    blocks: blocksFromContent(message.content, pending),
    model: typeof message.model === "string" ? message.model : undefined,
    usage: message.usage,
    stopReason: message.stopReason,
    errorMessage: message.errorMessage,
    live,
    // start/end are display fields: start is pi's request start time; end is added only when real durationMs exists.
    startedAt: timestamp,
    endedAt: timestamp != null && durationMs != null ? timestamp + durationMs : undefined,
    durationMs,
    timestamp,
  }
}

function appendSettled(d: Draft, source: AgentMessage): void {
  if (!source || source.role === "system") return
  if (source.role === "custom" && source.display === false) return
  // Stored records (including decrypted migrations) can contain the full
  // original. Project before adding their bytes to the reading window so
  // one oversized response cannot evict itself or its neighbors. Pending
  // drafts have their own slot-preserving limit for indexed live updates.
  const message: AgentMessage = source.role === "assistant" && source.stopReason === "pending"
    ? source : previewHistoryMessage(source)
  const items = d.items
  const preview = message.role !== "assistant" && previewOnly(message) ? { truncated: true as const } : undefined
  if (message.role === "user") {
    const raw = textOf(message.content)
    const text = raw.trim()
    const images = imagesOf(message.content)
    const timestamp = stampOf(message.timestamp)
    let remote = source.remote === true
    const cid = remote && typeof source.cid === "string" ? source.cid : ""
    if (cid) {
      // Unreplaced remote echo stored in relay (v4 with cid): merge into matching optimistic bubble,
      // or insert as echoed bubble until pi's user message replaces it
      const at = indexOfCid(items, cid)
      const item = at >= 0 ? items[at] : undefined
      if (item && item.kind === "user") {
        setItem(d, at, { ...item, remote: true, failed: undefined, deliveryUnknown: undefined, status: echoedStatus(item), timestamp: item.timestamp ?? timestamp })
        return
      }
      addItem(d, { kind: "user", key: issueKey(d, "r"), text: raw, images, echo: text, remote: true, from: "remote", cid, status: "echoed", timestamp, ...preview })
      return
    }
    // pi's user message replaces a matching optimistic bubble FIFO (excluding failed ones, DOC/71 §3).
    // Check `echo !== undefined` instead of truthiness: image-only bubbles have echo === "" and would otherwise never be replaced
    for (let k = Math.max(0, items.length - ECHO_WINDOW); k < items.length; k += 1) {
      const item = items[k]
      // An excerpt can resemble another user's complete prompt. Only an
      // explicit client id above may identify it with a local bubble.
      if (!preview && item.kind === "user" && !item.truncated && item.echo !== undefined && !item.failed && item.echo.trim() === text) {
        if (item.remote) remote = true
        removeItemAt(d, k)
        break
      }
    }
    const last = items[items.length - 1]
    // Merge only legacy snapshot remote records (no echo); never merge optimistic bubbles (failed or other cid)
    if (
      last &&
      last.kind === "user" &&
      !last.truncated && !preview &&
      !last.echo &&
      last.images.length === 0 &&
      images.length === 0 &&
      last.text.trim() === text &&
      !!last.remote !== remote
    ) {
      setItem(d, items.length - 1, { kind: "user", key: last.key, text: raw || last.text, images, remote: true, timestamp: timestamp ?? last.timestamp })
      return
    }
    addItem(d, { kind: "user", key: issueKey(d, "u"), text: raw, images, remote: remote || undefined, timestamp, ...preview })
    return
  }
  if (message.role === "assistant") {
    takeStandaloneTools(d, message.content)
    const at = indexOfKey(items, d.liveKey)
    d.liveKey = null
    if (at >= 0) {
      setItem(d, at, assistantItem(d.pendingTools, message, items[at].key, false))
      return
    }
    addItem(d, assistantItem(d.pendingTools, message, issueKey(d, "a"), false))
    return
  }
  if (message.role === "toolResult") {
    const outputText = textOf(message.content)
    const display = toolDisplayFieldsOf(message, outputText)
    patchTool(d, message.toolCallId || "", {
      ...preview,
      name: message.toolName,
      outputText,
      images: imagesOf(message.content),
      state: message.isError ? "output-error" : "output-available",
      errorText: message.isError ? outputText : undefined,
      exitCode: display.exitCode,
      stderr: display.stderr,
      tasks: display.tasks,
      patch: display.patch,
      firstChangedLine: display.firstChangedLine,
      patchTruncated: display.patchTruncated,
      detailEntries: display.detailEntries,
      outcome: display.outcome,
    })
    return
  }
  if (message.role === "bashExecution") {
    const failed = !!message.cancelled || (typeof message.exitCode === "number" && message.exitCode !== 0)
    const label = message.cancelled ? t("Canceled") : typeof message.exitCode === "number" ? tpl`Exited ${message.exitCode}` : failed ? t("Error") : t("Done")
    const command = message.command || ""
    // Cap settled output to tail too (UI perf M-3) so finalization doesn't re-introduce unbounded output
    const output = bashOutputTail(message.output || "")
    // Replace the streaming output bubble (bash-delta) in place so !cmd doesn't appear twice
    // and bashKey doesn't stay pointing at an old bubble for the next command
    const at = d.bashKey ? indexOfKey(items, d.bashKey) : -1
    d.bashKey = null
    if (at >= 0 && items[at].kind === "bash") {
      setItem(d, at, { kind: "bash", key: items[at].key, command, output, label, timestamp: items[at].timestamp ?? stampOf(message.timestamp), ...preview })
      return
    }
    addItem(d, { kind: "bash", key: issueKey(d, "b"), command, output, label, timestamp: stampOf(message.timestamp), ...preview })
    return
  }
  if (message.role === "branchSummary" || message.role === "compactionSummary") {
    addItem(d, {
      kind: "summary",
      ...preview,
      key: issueKey(d, "s"),
      title: message.role === "compactionSummary" ? t("Earlier conversation collapsed") : t("Branch summary"),
      text: message.summary || "",
      timestamp: stampOf(message.timestamp),
    })
    return
  }
  if (message.role === "custom") {
    addItem(d, {
      kind: "custom",
      ...preview,
      key: issueKey(d, "c"),
      label: message.customType === "remote-bash" ? t("Command output") : message.customType || "custom",
      text: textOf(message.content),
      timestamp: stampOf(message.timestamp),
    })
    return
  }
  const text = textOf(message.content) || message.summary || ""
  if (!text) return
  addItem(d, { kind: "custom", key: issueKey(d, "n"), label: message.role || t("Message"), text, timestamp: stampOf(message.timestamp), ...preview })
}

function patchTool(d: Draft, id: string, patch: ToolPatch): void {
  const items = d.items
  if (!id) {
    addItem(d, {
      kind: "assistant",
      key: issueKey(d, "t"),
      blocks: [
        {
          kind: "tool",
          ...(patch.truncated && { truncated: true }),
          id: "",
          name: patch.name || "",
          argsText: patch.argsText || "",
          input: patch.input,
          outputText: patch.outputText || "",
          images: patch.images,
          state: patch.state || "output-available",
          errorText: patch.errorText,
          exitCode: patch.exitCode,
          stderr: patch.stderr,
          tasks: patch.tasks,
          patch: patch.patch,
          firstChangedLine: patch.firstChangedLine,
          patchTruncated: patch.patchTruncated,
          detailEntries: patch.detailEntries,
          outcome: patch.outcome,
        },
      ],
    })
    return
  }
  // Cache patch: finalizing rebuilds blocks from message.content, so tool state must be restored from here.
  // Keep existing name if patch.name is empty (model hasn't reported the tool name yet)
  const known = d.pendingTools[id]
  d.pendingTools = { ...d.pendingTools, [id]: { ...known, ...patch, name: patch.name || known?.name || "" } }
  // Tool cards are almost always in the last 1-2 assistant messages: scan backward and stop on match
  for (let k = items.length - 1; k >= 0; k -= 1) {
    const item = items[k]
    if (item.kind !== "assistant") continue
    const b = item.blocks.findIndex((block) => block.kind === "tool" && block.id === id)
    if (b < 0) continue
    const block = item.blocks[b]
    if (block.kind !== "tool") return
    const blocks = item.blocks.slice()
    blocks[b] = {
      ...block,
      ...(patch.truncated && { truncated: true }),
      name: patch.name || block.name,
      argsText: patch.argsText ?? block.argsText,
      input: patch.input ?? block.input,
      outputText: patch.outputText ?? block.outputText,
      state: patch.state || block.state,
      images: patch.images ?? block.images,
      errorText: patch.errorText ?? block.errorText,
      exitCode: patch.exitCode ?? block.exitCode,
      stderr: patch.stderr ?? block.stderr,
      tasks: patch.tasks ?? block.tasks,
      patch: patch.patch ?? block.patch,
      firstChangedLine: patch.firstChangedLine ?? block.firstChangedLine,
      patchTruncated: patch.patchTruncated ?? block.patchTruncated,
      detailEntries: patch.detailEntries ?? block.detailEntries,
      outcome: patch.outcome ?? block.outcome,
    }
    setItem(d, k, { ...item, blocks })
    return
  }
  const saved = d.pendingTools[id]
  addItem(d, {
    kind: "assistant",
    standaloneTool: true,
    key: issueKey(d, "t"),
    blocks: [
      {
        kind: "tool",
        ...(saved.truncated && { truncated: true }),
        id,
        name: saved.name || "",
        argsText: saved.argsText || "",
        input: saved.input,
        outputText: saved.outputText || "",
        images: saved.images,
        state: saved.state || "input-streaming",
        errorText: saved.errorText,
        exitCode: saved.exitCode,
        stderr: saved.stderr,
        tasks: saved.tasks,
        patch: saved.patch,
        firstChangedLine: saved.firstChangedLine,
        patchTruncated: saved.patchTruncated,
        detailEntries: saved.detailEntries,
        outcome: saved.outcome,
      },
    ],
  })
}

/** Locate a tool block: contentIndex is the content slot (primary streaming key), id/toolCallId is the tool call id.
 *  When both exist they must agree (same tool or slot has no id yet); when only one exists, match by it.
 *  Return -1 if neither matches so caller ignores safely -- never fall back to the last tool block (would cross parallel calls). */
function toolBlockIndex(blocks: Block[], event: AssistantEvent): number {
  const id =
    typeof event.id === "string" && event.id
      ? event.id
      : typeof event.toolCallId === "string" && event.toolCallId
        ? event.toolCallId
        : ""
  const raw = event.contentIndex
  const idx = typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : -1
  if (idx >= 0) {
    const block = blocks[idx]
    if (block && block.kind === "tool" && (!id || !block.id || block.id === id)) return idx
  }
  // No contentIndex, or slot is not a tool / id conflicts: fall back to id scan only when id is explicit
  if (id) {
    for (let k = blocks.length - 1; k >= 0; k -= 1) {
      const block = blocks[k]
      if (block.kind === "tool" && block.id === id) return k
    }
  }
  return -1
}

/** Apply one streaming event to the live item in draft; returns false if the frame should be safely ignored. */
function applyLiveEvent(d: Draft, event: AssistantEvent): boolean {
  if (!d.liveKey || !event.type) return false
  const at = indexOfKey(d.items, d.liveKey)
  const item = at >= 0 ? d.items[at] : undefined
  if (!item || item.kind !== "assistant") return false
  const idx = typeof event.contentIndex === "number" ? event.contentIndex : 0
  if (!Number.isSafeInteger(idx) || idx < 0 || idx >= SNAPSHOT_CONTENT_BLOCKS_MAX) return false
  const blocks = item.blocks.slice()
  // A viewer may join after an earlier block was emitted. Never create a
  // sparse array of missing blocks that the renderer cannot traverse.
  while (blocks.length < idx) blocks.push({ kind: "text", text: "" })
  const current = blocks[idx]
  if (event.type === "text_start" || event.type === "text_delta" || event.type === "text_end") {
    const prev = current?.kind === "text" ? current.text : ""
    const text = event.type === "text_end" && typeof event.content === "string" ? event.content : event.type === "text_delta" ? prev + (event.delta || "") : prev
    blocks[idx] = { kind: "text", text }
  } else if (event.type === "thinking_start" || event.type === "thinking_delta" || event.type === "thinking_end") {
    const prev = current?.kind === "thinking" ? current.text : ""
    const text =
      event.type === "thinking_end" && typeof event.content === "string"
        ? event.content
        : event.type === "thinking_delta"
          ? prev + (event.delta || "")
          : ""
    blocks[idx] = { kind: "thinking", text }
  } else if (event.type === "toolcall_start") {
    const id = event.id || ""
    const saved = id ? d.pendingTools[id] : undefined
    blocks[idx] = {
      kind: "tool",
      ...(saved?.truncated && { truncated: true }),
      id,
      name: event.toolName || saved?.name || "",
      argsText: saved?.argsText || "",
      input: saved?.input,
      outputText: saved?.outputText || "",
      state: saved?.state || "input-streaming",
      errorText: saved?.errorText,
      exitCode: saved?.exitCode,
      stderr: saved?.stderr,
      tasks: saved?.tasks,
      patch: saved?.patch,
      firstChangedLine: saved?.firstChangedLine,
      patchTruncated: saved?.patchTruncated,
      detailEntries: saved?.detailEntries,
      outcome: saved?.outcome,
    }
  } else if (event.type === "toolcall_delta") {
    // Match strictly by contentIndex/id: parallel tool arg streams interleave, so "last tool block" would cross cards
    const index = toolBlockIndex(blocks, event)
    const tool = index >= 0 ? blocks[index] : undefined
    // No match (start not arrived / contentIndex mismatch / block finalized): drop this frame
    if (!tool || tool.kind !== "tool") return false
    if (tool.truncated) return false
    const argsText = tool.argsText + (event.delta || "")
    blocks[index] = argsText.length > LIVE_TEXT_MAX_CHARS
      ? { ...tool, truncated: true, argsText: "", input: undefined }
      : { ...tool, argsText, state: tool.state === "output-available" || tool.state === "output-error" ? tool.state : "input-streaming" }
  } else if (event.type === "toolcall_end" && event.toolCall) {
    const id = event.toolCall.id || ""
    const input = isRecord(event.toolCall.arguments) ? event.toolCall.arguments : undefined
    const index = blocks.findIndex((block) => block?.kind === "tool" && (block.id === id || !id))
    const target = index >= 0 ? blocks[index] : blocks[idx]
    if (target && target.kind === "tool") {
      blocks[index >= 0 ? index : idx] = {
        ...target,
        id: id || target.id,
        name: event.toolCall.name || target.name,
        input: event.toolCall.truncated ? undefined : input || target.input,
        ...(event.toolCall.truncated && { truncated: true, argsText: "" }),
        state: target.state === "output-available" || target.state === "output-error" ? target.state : "input-available",
      }
    }
  } else {
    return false
  }
  setItem(d, at, { ...item, blocks })
  return true
}

function updateLive(state: Transcript, event: AssistantEvent): Transcript {
  if (!state.liveKey || !event.type) return state
  const d = draftOf(state)
  if (!applyLiveEvent(d, event)) return state
  trimTranscript(d)
  return d
}

/** Create one draft and copy items once per streaming batch (items remain immutable for memoization). */
function updateLiveBatch(state: Transcript, events: AssistantEvent[]): Transcript {
  if (!state.liveKey || !events.length) return state
  const d = draftOf(state)
  let changed = false
  for (const event of events) if (applyLiveEvent(d, event)) changed = true
  if (!changed) return state
  trimTranscript(d)
  return d
}

/** After finalization, prune pendingTools already materialized into blocks (scan tail only) */
function prunePending(d: Draft): void {
  const ids = Object.keys(d.pendingTools)
  if (!ids.length) return
  const used = new Set<string>()
  for (let k = d.items.length - 1, stop = Math.max(0, d.items.length - ECHO_WINDOW); k >= stop; k -= 1) {
    const item = d.items[k]
    if (item.kind !== "assistant") continue
    for (const block of item.blocks) if (block.kind === "tool") used.add(block.id)
  }
  if (!ids.some((id) => used.has(id))) return
  const pending: Record<string, ToolPatch> = {}
  for (const id of ids) if (!used.has(id)) pending[id] = d.pendingTools[id]
  d.pendingTools = pending
}

/**
 * Append bash output delta to the live tail output bubble (same !cmd). Single deltas and batches share this path;
 * output is tail-capped (UI perf M-3) so long outputs stay within global limits.
 */
function appendBashOutput(state: Transcript, delta: string): Transcript {
  if (!delta) return state
  const at = state.bashKey ? indexOfKey(state.items, state.bashKey) : -1
  const d = draftOf(state)
  const item = at >= 0 ? d.items[at] : undefined
  if (item && item.kind === "bash") {
    setItem(d, at, { ...item, output: bashOutputTail(item.output + delta) })
    trimTranscript(d)
    return d
  }
  const key = issueKey(d, "sh")
  addItem(d, { kind: "bash", key, command: "", output: bashOutputTail(delta), label: t("Output") })
  d.bashKey = key
  trimTranscript(d)
  return d
}

export function reduceTranscript(state: Transcript, action: TranscriptAction): Transcript {
  switch (action.type) {
    case "reset":
      return emptyTranscript()
    case "snapshot": {
      const d = emptyTranscript()
      for (const message of action.messages) appendSettled(d, message)
      // Room switch / reconnect = fresh session: clear pendingTools so old entries never accumulate
      d.pendingTools = {}
      // Bound a pending draft before enforcing the history limit. A single
      // large in-progress reply must not discard the previous turns.
      // Subscribing/reconnecting mid-generation: pi's in-memory branch includes a stopReason:"pending" assistant message
      // (docs/message-types.md: partial streaming message not yet written to JSONL). Mark it live so subsequent
      // message_update deltas stream instead of dropping and message_end won't duplicate the bubble.
      const last = d.items[d.items.length - 1]
      if (last && last.kind === "assistant" && last.stopReason === "pending") {
        setItem(d, d.items.length - 1, { ...last, live: true })
        d.liveKey = last.key
      }
      trimTranscript(d)
      return d
    }
    case "append": {
      if (!action.messages.length) return state
      // An in-flight assistant reply that finalized while disconnected arrives as the first assistant item and replaces the live bubble
      const d = draftOf(state)
      for (const message of action.messages) appendSettled(d, message)
      prunePending(d)
      trimTranscript(d)
      return d
    }
    case "prepend": {
      if (!action.messages.length || !state.items.length) return state
      const d = draftOf(state)
      const mainItems = d.items
      const liveKey = d.liveKey
      const bashKey = d.bashKey
      // Build the prepended slice on an empty array via appendSettled, then prepend in one piece: shares d.seq to avoid key collisions;
      // detach and restore live/bash pointers so historical messages never clobber in-flight state.
      d.items = []
      d.liveKey = null
      d.bashKey = null
      for (const message of action.messages) appendSettled(d, message)
      const pageItems = d.items
      d.items = [...pageItems, ...mainItems]
      d.liveKey = liveKey
      d.bashKey = bashKey
      // Backfill ledger: record prepended items on head count for trim reconciliation (B-6)
      const mark = backfillOf(d)
      setBackfill(d, { ...mark, head: mark.head + pageItems.length })
      // Byte count updated incrementally during addItem/setItem (no full rescan needed, UI perf M-4).
      // Skip regular trim so explicitly loaded pages aren't dropped immediately, but enforce the higher backfill cap
      // (UI perf M-4) so repeated "Load earlier" clicks evict from head and invalidate cursors cleanly.
      trimTranscript(d, TRANSCRIPT_BACKFILL_MAX_ITEMS, TRANSCRIPT_BACKFILL_MAX_BYTES)
      return d
    }
    case "settle": {
      if (!state.liveKey) {
        // Stale pendingTools may remain even without an active bubble (interrupted tool call): clear them too
        if (!Object.keys(state.pendingTools).length) return state
        const next: Transcript = { ...state, pendingTools: {} }
        setBackfill(next, { ...backfillOf(state) })
        return next
      }
      const d = draftOf(state)
      const at = indexOfKey(d.items, d.liveKey)
      const item = at >= 0 ? d.items[at] : undefined
      if (item && item.kind === "assistant" && item.live) setItem(d, at, { ...item, live: false })
      d.liveKey = null
      d.pendingTools = {}
      trimTranscript(d)
      return d
    }
    case "message-preview": {
      const { message, resume } = action
      if (message.role !== "assistant") return state
      const timestamp = stampOf(message.timestamp)
      if (resume) {
        // Keep content indices stable across thinking, text and tool
        // deltas. Skipping an unknown slot would shift all later writes.
        if (message.stopReason !== "pending" || !timestamp || !Array.isArray(message.content) ||
            !message.content.length || message.content.length > SNAPSHOT_CONTENT_BLOCKS_MAX ||
            !message.content.every(liveBlock)) return state
        if (!state.liveKey) {
          // A final frame can arrive before a delayed preview. Include
          // tool-using replies and local stops in the completion fence.
          for (let i = state.items.length - 1; i >= 0; i--) {
            const item = state.items[i]
            if (item.kind === "assistant" && item.timestamp !== undefined && item.timestamp >= timestamp) return state
          }
          return reduceTranscript(state, { type: "message-start", message })
        }
      }
      if (!state.liveKey) return state
      const at = indexOfKey(state.items, state.liveKey)
      const item = state.items[at]
      if (item?.kind !== "assistant" || !item.live) return state
      if ((resume || (timestamp !== undefined && item.timestamp !== undefined)) && item.timestamp !== timestamp) return state
      const d = draftOf(state)
      setItem(d, at, { ...item, blocks: blocksFromContent(message.content, d.pendingTools) })
      trimTranscript(d)
      return d
    }
    case "message-start": {
      if (action.message.role !== "assistant") return state
      const d = draftOf(state)
      const last = d.items.at(-1)
      if (last?.kind === "assistant" && last.live && last.timestamp !== undefined && last.timestamp === action.message.timestamp && action.message.stopReason === "pending") {
        setItem(d, d.items.length - 1, assistantItem(d.pendingTools, action.message, last.key, true))
        return d
      }
      const key = issueKey(d, "a")
      addItem(d, assistantItem(d.pendingTools, action.message, key, true))
      d.liveKey = key
      trimTranscript(d)
      return d
    }
    case "message-update":
      return updateLive(state, action.event)
    case "message-update-batch":
      return updateLiveBatch(state, action.events)
    case "message-end": {
      const d = draftOf(state)
      appendSettled(d, action.message)
      prunePending(d)
      trimTranscript(d)
      return d
    }
    case "tool": {
      const d = draftOf(state)
      patchTool(d, action.id, action.patch)
      trimTranscript(d)
      return d
    }
    case "bash-delta":
      return appendBashOutput(state, action.delta)
    case "bash-delta-batch": {
      // Single draft and single concatenation per batch (equivalent to sequential bash-delta actions)
      let out = ""
      for (const delta of action.deltas) if (delta) out += delta
      return out ? appendBashOutput(state, out) : state
    }
    case "echo": {
      const text = action.text.trim()
      if (!text && !action.images?.length) return state
      const images = action.images?.length ? action.images : []
      if (action.cid) {
        // Match by cid: two consecutive sends with identical text produce two bubbles
        if (indexOfCid(state.items, action.cid) >= 0) return state
        const d = draftOf(state)
        addItem(d, { kind: "user", key: issueKey(d, "e"), text, images, echo: text, from: "local", cid: action.cid, status: "sending", ...(action.outboxOrigin ? { outboxOrigin: true } : {}), ...(action.expectedSelection ? { expectedSelection: action.expectedSelection } : {}) })
        trimTranscript(d)
        return d
      }
      for (let k = state.items.length - 1, stop = Math.max(0, state.items.length - ECHO_WINDOW); k >= stop; k -= 1) {
        const item = state.items[k]
        if (item.kind === "user" && item.echo?.trim() === text) return state
      }
      const d = draftOf(state)
      addItem(d, { kind: "user", key: issueKey(d, "e"), text, images, echo: text, from: "local" })
      trimTranscript(d)
      return d
    }
    case "remote": {
      const text = action.text.trim()
      if (action.cid) {
        const at = indexOfCid(state.items, action.cid)
        const item = at >= 0 ? state.items[at] : undefined
        if (item && item.kind === "user") {
          // When matched by cid, an empty-text frame is still valid: image-only bubbles carry images on the bubble,
          // so simply mark it echoed here
          const d = draftOf(state)
          setItem(d, at, { ...item, remote: true, from: item.from ?? "remote", failed: undefined, deliveryUnknown: undefined, status: echoedStatus(item) })
          trimTranscript(d)
          return d
        }
        // No matching bubble and frame has no text: frame carries no image bytes, so drop it and wait for pi's
        // settled message with images to avoid creating a blank ghost bubble
        if (!text) return state
        // Sent from another tab, or own optimistic bubble was wiped by a full snapshot
        const d = draftOf(state)
        addItem(d, { kind: "user", key: issueKey(d, "r"), text, images: [], echo: text, remote: true, from: "remote", cid: action.cid, status: "echoed" })
        trimTranscript(d)
        return d
      }
      if (!text) return state
      for (let k = state.items.length - 1, stop = Math.max(0, state.items.length - ECHO_WINDOW); k >= stop; k -= 1) {
        const item = state.items[k]
        if (item.kind === "user" && item.echo && item.text.trim() === text) {
          const d = draftOf(state)
          setItem(d, k, { ...item, remote: true, from: item.from ?? "remote", failed: undefined, deliveryUnknown: undefined })
          trimTranscript(d)
          return d
        }
      }
      const last = state.items[state.items.length - 1]
      if (last && last.kind === "user" && last.remote && last.text.trim() === text) return state
      const d = draftOf(state)
      addItem(d, { kind: "user", key: issueKey(d, "r"), text, images: [], echo: text, remote: true, from: "remote" })
      trimTranscript(d)
      return d
    }
    case "remote-failed": {
      const text = action.text.trim()
      const error = action.error || t("Send failed")
      if (action.cid) {
        const at = indexOfCid(state.items, action.cid)
        const item = at >= 0 ? state.items[at] : undefined
        if (item && item.kind === "user") {
          if (item.status === "delivered") return state
          const d = draftOf(state)
          setItem(d, at, { ...item, failed: error, deliveryUnknown: undefined, from: item.from ?? (item.remote ? "remote" : "local") })
          trimTranscript(d)
          return d
        }
        if (!text) return state
        const d = draftOf(state)
        addItem(d, { kind: "user", key: issueKey(d, "e"), text, images: [], echo: text, remote: true, from: "remote", failed: error, cid: action.cid })
        trimTranscript(d)
        return d
      }
      if (!text) return state
      for (let k = state.items.length - 1, stop = Math.max(0, state.items.length - ECHO_WINDOW); k >= stop; k -= 1) {
        const item = state.items[k]
        if (item.kind === "user" && (item.echo || item.remote) && item.text.trim() === text) {
          const d = draftOf(state)
          setItem(d, k, { ...item, failed: error, deliveryUnknown: undefined, from: item.from ?? (item.remote ? "remote" : "local") })
          trimTranscript(d)
          return d
        }
      }
      const d = draftOf(state)
      addItem(d, { kind: "user", key: issueKey(d, "e"), text, images: [], echo: text, remote: true, from: "remote", failed: error })
      trimTranscript(d)
      return d
    }
    case "delivered": {
      // Delivery confirmation may trail pi's user message: no-op if the bubble was already replaced
      const at = indexOfCid(state.items, action.cid)
      const item = at >= 0 ? state.items[at] : undefined
      if (!item || item.kind !== "user" || item.status === "delivered") return state
      const d = draftOf(state)
      setItem(d, at, { ...item, status: "delivered", failed: undefined, deliveryUnknown: undefined })
      trimTranscript(d)
      return d
    }
    case "send-queued": {
      // The device accepted the message but pi has not consumed it yet:
      // stop claiming "sending". Only a bubble still in flight may move --
      // an echo/delivered that already landed is a later truth than the
      // command result this action was built from.
      const at = indexOfCid(state.items, action.cid)
      const item = at >= 0 ? state.items[at] : undefined
      if (!item || item.kind !== "user" || item.status !== "sending") return state
      const d = draftOf(state)
      setItem(d, at, { ...item, status: "awaiting" })
      trimTranscript(d)
      return d
    }
    case "queue-sync": {
      // Update existing optimistic bubbles only: other clients' remote messages lack local cid and appear on remote echo at injection time.
      const byCid = new Map<string, RemoteQueueItem>()
      for (const item of action.items) if (item.cid) byCid.set(item.cid, item)
      if (!byCid.size) return state
      let d: Draft | null = null
      for (let k = 0; k < state.items.length; k += 1) {
        const item = state.items[k]
        if (item.kind !== "user" || !item.cid) continue
        const queued = byCid.get(item.cid)
        if (!queued) continue
        const failed = queued.status === "failed" ? queued.error || t("Injection failed") : undefined
        const text = queued.truncated ? item.text : queued.text || item.text
        // A pending entry holding this cid is the same fact the send
        // command reports as disposition=queued: advance the bubble to
        // awaiting here too, so send paths whose command result carries
        // no disposition (or whose queue frame lands first) converge on
        // the same state instead of sitting at "sending".
        const awaiting = queued.status === "pending" && item.status === "sending"
        if (text === item.text && failed === item.failed && !awaiting) continue
        if (!d) d = draftOf(state)
        setItem(d, k, { ...item, text, echo: text, ...(awaiting ? { status: "awaiting" as SendStatus } : {}), failed, deliveryUnknown: undefined })
      }
      if (!d) return state
      trimTranscript(d)
      return d
    }
    case "queue-drop": {
      const at = indexOfCid(state.items, action.cid)
      const item = at >= 0 ? state.items[at] : undefined
      // Delivered/injected bubbles belong to session history; never delete them on cancel.
      if (!item || item.kind !== "user" || item.status === "delivered") return state
      const d = draftOf(state)
      removeItemAt(d, at)
      trimTranscript(d)
      return d
    }
    case "send-failed": {
      const at = indexOfCid(state.items, action.cid)
      const item = at >= 0 ? state.items[at] : undefined
      // Also accept awaiting: if reply said queued and later timed out (result_unknown),
      // settle as failed (keeping text) instead of leaving it stuck on "accepted by device".
      if (!item || item.kind !== "user" || (item.status !== "sending" && item.status !== "awaiting")) return state
      const d = draftOf(state)
      if (action.drop) removeItemAt(d, at)
      else if (item.failed && !item.deliveryUnknown && action.unknown) return state
      else setItem(d, at, { ...item, failed: action.error || t("Send failed"), deliveryUnknown: action.unknown || undefined })
      trimTranscript(d)
      return d
    }
    case "outbox-settled": {
      const d = draftOf(state)
      for (let i = state.items.length - 1; i >= 0; i--) {
        const item = state.items[i]!
        if (item.kind === "user" && item.outboxOrigin && item.failed && item.cid && action.ids.has(item.cid)) removeItemAt(d, i)
      }
      if (d.items.length === state.items.length) return state
      trimTranscript(d)
      return d
    }
    case "drop": {
      const at = indexOfKey(state.items, action.key)
      if (at < 0) return state
      const d = draftOf(state)
      removeItemAt(d, at)
      trimTranscript(d)
      return d
    }
    default:
      return state
  }
}

/* ---------------- viewer transport race guards ----------------
 * Kept free of React/browser globals in this pure module (rather than useRelay.ts) so
 * node --test can import and cover them directly without pulling UI deps into transcript.ts.
 */

/** Socket generation guard: after connect() bumps generation, discard late frames from old sockets
 *  so stale room_event frames never double-dispatch or cross rooms (matches onclose guard). Text (JSON) frames only. */
export function acceptSocketFrame(frameGen: number, currentGen: number, data: unknown): data is string {
  return frameGen === currentGen && typeof data === "string"
}

/** Restore draft on normal send failure only if composer is empty or still holds the sent text;
 *  preserve anything the user typed while the failed send was in flight. */
export function draftAfterSendFailure(current: string, sent: string): string {
  if (!current.trim()) return sent
  if (current.trim() === sent.trim()) return sent
  return current
}

/** Per-device get_sessions request tickets: only the latest request per device may apply,
 *  without invalidating concurrent fetches for other devices (accepts only matching (deviceId, ticket)). */
export type DeviceRequestTickets = {
  issue(deviceId: string): number
  isCurrent(deviceId: string, ticket: number): boolean
}

export function createDeviceRequestTickets(): DeviceRequestTickets {
  const latest = new Map<string, number>()
  return {
    issue(deviceId) {
      const next = (latest.get(deviceId) || 0) + 1
      latest.set(deviceId, next)
      return next
    },
    isCurrent(deviceId, ticket) {
      return ticket > 0 && latest.get(deviceId) === ticket
    },
  }
}
