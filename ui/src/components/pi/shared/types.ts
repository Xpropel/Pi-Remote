/**
 * Pi-Remote data types: mirrored from ui/src types (without importing legacy ui/ modules), preserving field names and optionality.
 * Sources:
 * - relay/devices.ts: Device, RoomInfo, ListedSession
 * - relay/presence.ts: LinkView
 * - relay/attention.ts: AttentionKind, AttentionItem
 * - relay/useRelay.ts: UsageState
 * - relay/transcript.ts: ImagePart, ToolState, ToolOutcome, ToolTaskEntry, ToolDetailEntry, Block, Usage, SendStatus, UserItem, Item
 * - relay/remoteQueue.ts: RemoteQueueItem, RemoteQueueState
 * - chat/capsules/terminalModel.ts: TerminalItem
 * - chat/composer/PromptWaiting.tsx: DialogCard
 * - chat/composer/TaskListCard.tsx: TaskListItem
 * - chat/composerTools.ts: ModelMeta
 * At the end are Pi design presentation types (PiSessionGroup, PiSessionRowData, PiLinkSummary, PiDensity...).
 * The transcript section also includes several display-only optional fields and receipt entries (sources noted). P3.2: section b's original b/types.ts was merged in (PiTerminalState,
 * PiEditRecord, PiSubagent, PiFileResult at the end); section b imports them from here.
 */

/* ---------------- relay/devices.ts ---------------- */

export type PiRoom = {
  id: string
  label: string | null
  /** Custom session name (session_info.name), null if unset */
  name?: string | null
  /** First user message of the session; default title for unnamed pi sessions */
  firstMessage?: string | null
  cwd: string | null
  online: boolean
  busy: boolean
  viewers: number
  /** Latest room activity timestamp (relay in-memory state); 0 if older relay omits it */
  lastActivity: number
  accountId?: string
  deviceId?: string
}

export type PiDevice = {
  id: string
  accountId: string
  name: string
  platform: string
  online: boolean
  projects: string[]
  lastAttachAt: number | null
  /** Initial registration timestamp; null on older relays */
  firstSeenAt: number | null
  /** Connection window expiry timestamp (sent while window is online; null when offline or on older relays) */
  windowExpiresAt: number | null
  /** Auth mode of current online connection: token = device token, legacy = shared localToken; null when offline or on older relays */
  auth: "token" | "key" | "shared" | null
  pairRef?: string
  /** Device identity key fingerprint (when registered with crypto.auth) */
  keyFp?: string | null
  /** Whether a valid device token exists (paired and not revoked) */
  paired: boolean
}

export type PiListedSession = {
  id: string
  title: string
  firstMessage?: string
  path?: string
  cwd: string
  online: boolean
  busy: boolean
  viewers: number
  messageCount: number
  updatedAt: number
  /** Can only subscribe and open transcript when device is connected and this is the active session */
  openable: boolean
  /** Fork lineage: "From <parent session current name>"; omitted for non-fork rows */
  parentLabel?: string
}

/* ---------------- relay/presence.ts ---------------- */

/** ok = connected; first = initial connect; waiting = disconnected, awaiting next reconnect; reconnecting = disconnected, actively reconnecting */
export type PiLinkView =
  | { kind: "ok" }
  | { kind: "first" }
  | { kind: "waiting"; seconds: number; first: boolean }
  | { kind: "reconnecting" }

/* ---------------- relay/attention.ts ---------------- */

export type PiAttentionKind = "waiting" | "error" | "done" | "device-offline"

export type PiAttentionItem = {
  /** Stable key: dialog:<id> / prompt:<roomId> / turn:<roomId>:<seq> / device:<id> */
  key: string
  kind: PiAttentionKind
  /** Target room when clicked; "" if not scoped to a room */
  roomId: string
  deviceId: string | null
  dialogId: string | null
  /** Single-line title: session name or device name */
  title: string
  /** Single-line detail: what is waiting / what happened */
  detail: string
  /** Signal timestamp; always 0 for device entries */
  at: number
  /** P9 A: whether this web client can answer this waiting item directly; false = desktop only, missing = older relay / unknown */
  answerable?: boolean
}

/* ---------------- relay/useRelay.ts ---------------- */

export interface PiUsageState {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }
  cost?: number
  usageByKind?: Record<
    string,
    {
      count?: number
      tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }
      cost?: number
    }
  >
  costByModel?: Record<string, number>
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null
}

/* ---------------- relay/transcript.ts ---------------- */

/** Addressable image location ({entryId, blockIndex} for get_image) */
export type PiImageAddress = { entryId: string; blockIndex: number }

export type PiImagePart = {
  data: string
  mimeType: string
  omitted?: boolean
  bytes?: number
  /** Display only: thumbnail aspect ratio (width / height). Real data reads image dimensions; mocks pass directly */
  aspect?: number
} & Partial<PiImageAddress>

export type PiToolState =
  | "input-streaming"
  | "input-available"
  | "output-available"
  | "output-error"
  | "queued"
  | "waiting_approval"
  | "denied"
  | "cancelled"

export type PiToolTaskEntry = { id: string; content: string; status: "pending" | "in_progress" | "completed" }
export type PiToolDetailEntry = { key: string; value: string }
export type PiToolOutcome = "denied" | "timeout"

/**
 * Display only (from b/types.ts): replica skips Markdown parsing, writing text block `prose` as nodes (design §3.4); product renders via react-markdown into the same components.
 * Inline: string, { code } (CodeChip), { file } (blue FileChip, opens file pane), { link } (InlineLink), { b } (bold).
 */
export type PiInline = string | { code: string } | { file: string; label?: string } | { link: string } | { b: string }

export type PiProseNode =
  | { p: PiInline[] }
  /** Subheading (14/600, e.g. "Changes", "Tests") */
  | { h: PiInline[] }
  | { ul: PiInline[][] }
  | { ol: PiInline[][] }
  | { task: { done: boolean; text: PiInline[] }[] }
  /** Table: one inline node per cell */
  | { table: { head: string[]; rows: PiInline[][] } }
  /** Fenced code block; lang = fence language name (kit's 6 use kit highlighter, rest use shiki, P4.4); "plain" / omitted = unhighlighted (P5.4 widened to string) */
  | { code: string; lang?: string }
  | { quote: PiInline[] }

export type PiToolBlock = {
  kind: "tool"
  truncated?: true
  id: string
  name: string
  argsText: string
  input?: Record<string, unknown>
  outputText: string
  images?: PiImagePart[]
  state: PiToolState
  errorText?: string
  exitCode?: number
  stderr?: string
  tasks?: PiToolTaskEntry[]
  detailEntries?: PiToolDetailEntry[]
  outcome?: PiToolOutcome
  /** Tool result details: edit's `details.patch` (unified diff) exists in protocol but legacy projection omitted it from DiffView (K10); write has no patch */
  details?: { patch?: string }
}

export type PiBlock =
  | {
      kind: "text"
      text: string
      /** Display only: prose nodes (see PiProseNode) */
      prose?: PiProseNode[]
    }
  | {
      kind: "thinking"
      text: string
      /** Live-observed thinking start-to-end duration in UI layer (§1.9); absent in snapshot history, which shows "Thought" */
      observedMs?: number
    }
  | PiToolBlock

export type PiUsage = { totalTokens?: number; cost?: { total?: number } }

/** Optimistic bubble delivery progress: sending -> echoed -> delivered. Check failed for failures.
 *  awaiting = device accepted and queued ahead of pi (card footer shows "On device · waiting for pi"). */
export type PiSendStatus = "sending" | "awaiting" | "echoed" | "delivered"

export type PiUserItem = {
  kind: "user"
  truncated?: true
  key: string
  text: string
  images: PiImagePart[]
  timestamp?: number
  echo?: string
  remote?: boolean
  deliveryUnknown?: boolean
  outboxOrigin?: boolean
  failed?: string
  from?: "local" | "remote"
  cid?: string
  intent?: import("../../../relay/initialPrompt.ts").PromptIntent
  expectedSelection?: import("../../../relay/initialPrompt.ts").PromptSelection
  status?: PiSendStatus
  /** Display only: queued in local outbox while offline (§1.12); gray text below card reads "Waiting to reconnect" */
  outbox?: boolean
  /** Outbox item delivered to device, waiting for pi acknowledgment (B-3); gray footer changes to "On device · waiting" */
  awaiting?: boolean
  /** View-layer mark (F4): this bubble is a remote-queue entry still waiting
   *  to be injected; queueId is that entry's id (set together). */
  queued?: boolean
  queueId?: string
}

export type PiAssistantItem = {
  kind: "assistant"
  truncated?: true
  key: string
  blocks: PiBlock[]
  model?: string
  usage?: PiUsage
  stopReason?: string
  errorMessage?: string
  live?: boolean
  startedAt?: number
  endedAt?: number
  durationMs?: number
  timestamp?: number
}

export type PiItem =
  | PiUserItem
  | PiAssistantItem
  | {
      kind: "summary"
      truncated?: true
      key: string
      title: string
      text: string
      timestamp?: number
      /** Display only: context tokens before/after compaction ("Compacted context · 132k -> 18k"); source unverified */
      tokensBefore?: number
      tokensAfter?: number
    }
  | { kind: "bash"; key: string; command: string; output: string; label: string; timestamp?: number; truncated?: true }
  | { kind: "custom"; key: string; label: string; text: string; timestamp?: number; truncated?: true }
  /**
   * Display only (from b/types.ts): in-stream status receipt, not a protocol entry; target for UI-layer events (compacting, auto-retry, rejected receipt, etc.).
   * Red text when tone=error; small leading Spinner when spinner=true.
   */
  | { kind: "receipt"; key: string; text: string; tone?: "muted" | "error"; spinner?: boolean; action?: string; timestamp?: number }

/* ---------------- relay/remoteQueue.ts ---------------- */

export type PiRemoteQueueSegment = "steer" | "follow_up"
export type PiRemoteQueueStatus = "pending" | "injected" | "failed"
export type PiRemoteQueueImage = { mimeType: string; bytes: number }
export type PiRemoteQueueItem = {
  id: string
  segment: PiRemoteQueueSegment
  source: string
  text: string
  truncated?: boolean
  textLen?: number
  textHash?: string
  images: PiRemoteQueueImage[]
  status: PiRemoteQueueStatus
  at: number
  cid?: string
  updatedAt?: number
  injectedAt?: number
  error?: string
  code?: string
}
export type PiRemoteQueueState = { rev: number; items: PiRemoteQueueItem[] }

/* ---------------- chat/capsules/terminalModel.ts ---------------- */

export type PiTerminalEntryState = "running" | "succeeded" | "failed" | "timed_out" | "aborted"
export type PiTerminalItem = {
  id: string
  toolName: string
  command: string
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  state: PiTerminalEntryState
  exitCode?: number
  /** Output tail (ANSI stripped, max 200 lines) */
  output: string
  outputTruncated: boolean
  stderr?: string
  inferredEnd: boolean
  metaEnded?: boolean
}

/* ---------------- chat/composer/PromptWaiting.tsx ---------------- */

export type PiDialogCard = {
  dialogId: string
  /** select / confirm / input / editor / multiselect */
  kind: string
  title?: string
  options?: string[]
  optionsTotal?: number
  /** Minimum selections for multi-select (defaults to 1) */
  minSelect?: number
  /** Maximum selections for multi-select (defaults to option count) */
  maxSelect?: number
  message?: string
  placeholder?: string
  prefill?: string
  /** Timeout supplied by host (ms) */
  timeout?: number
  /** Timestamp captured by extension */
  startedAt: number
  /** Web client can reply directly; undefined = read-only observer */
  answerable?: boolean
  /** (b+) sealed on the wire but unreadable on this end ("waiting" = no
   *  content key yet, "failed" = keys here never open it); the read-only
   *  line shows the sealed copy instead of the observe copy. */
  sealedBlocked?: "waiting" | "failed"
}

/* ---------------- chat/composer/TaskListCard.tsx ---------------- */

export type PiTaskStatus = "pending" | "in_progress" | "completed"
export type PiTaskListItem = { id: string; content: string; status: PiTaskStatus; activeForm?: string }

/* ---------------- chat/composerTools.ts ---------------- */

export type PiModelMeta = { provider?: string; modelId?: string; name?: string }

/* ================= Pi design presentation types ================= */

/** Tool display density: compact / balanced (default) / detailed */
export type PiDensity = "compact" | "balanced" | "detailed"

/** Leading marker on session rows (design §6.3 PiRowMarker) */
export type PiRowMarkerKind = "waiting" | "error" | "unread" | "running" | "idle" | "unloaded"

/** Single session row (shared by list, needs-attention group, and search results) */
export interface PiSessionRowData {
  /** Room / session id */
  id: string
  title: string
  marker: PiRowMarkerKind
  /** Trailing relative time (computed by piRelativeTime: "Just now" / "5m" / "1d"); omitted if absent */
  time?: string
  /**
   * Full label for the same time (computed by piAgo: "Just now" / "38 min ago" / "Oct 21"), for screen readers only in aria-label
   * (design §4.7, v1.3 §12.3-3: row name = title, marker label, full time; SR must not read "38m"). Omitted if absent
   */
  timeLabel?: string
  deviceId?: string
  /** Device offline: dim row */
  dimmed?: boolean
  /** Second-line gray text (search snippet, note); mobile row height is 64 when present */
  subtitle?: string
  /** Trailing gray text replacing time (search "2 hits", "Needs reply") */
  trailingText?: string
  /** Tone of trailing text (P9 A): attention = colored with --cw-pi-attention */
  trailingTone?: "attention"
  /** Replace leading marker with device icon ("Device disconnected" entries in needs-attention group); value = Device.platform */
  platform?: string
  /** Title substrings to bold (search hits) */
  highlight?: string
}

/** One (device, directory) group */
export interface PiSessionGroup {
  key: string
  /** Group header: "MacBook Pro/pi-remote"; directory name only when there is one device or filtered to one */
  label: string
  deviceId: string
  cwd: string
  /** Device disconnected: dim whole group, append gray "Disconnected" at header end */
  offline?: boolean
  rows: PiSessionRowData[]
  /** Number of collapsed rows ("... 7 more") */
  more?: number
  /** Directory has no sessions: render as folder row (click to start one) */
  folderOnly?: boolean
  /** v1.2 (M-08): "More N" expanded in place: rows holds all group rows, last row becomes "Collapse" */
  expanded?: boolean
  /** v1.2 (D-07): ungrouped flat list (no headers, no folding, rows show subtitle "device/dir") */
  flat?: boolean
}

/** Session with owning device (one row after cross-device merge in sidebar; input to adapters.ts, attached by mergeDeviceSessions in product) */
export type PiDeviceSession = PiListedSession & { deviceId: string }
/** List grouping mode (v1.2, D-07): device = by device & directory (default); flat = ungrouped (by recent activity) */
export type PiGrouping = "device" | "flat"

/** Link summary for account area / list status */
export interface PiLinkSummary {
  /** Link kind (PiLinkView.kind) */
  kind: PiLinkView["kind"]
  /** Account area second line: "Connected · 2 devices online" / "Disconnected from server" / "Connecting..." */
  text: string
}
/* ---------------- Section b (merged from b/types.ts, P3.2) ---------------- */
/** Terminal entry state (original b/types.ts name, matches PiTerminalEntryState) */
export type PiTerminalState = PiTerminalEntryState
/** Single edit / write record (aggregated from tool blocks in session, not git status) */
export type PiEditRecord = {
  toolCallId: string
  tool: "edit" | "write"
  path: string
  patch: string
  /** Edit failed (tool output-error): trailing red text "Not applied" */
  failed?: boolean
}
/** Subagent report (agent_state; shown only when actually reported) */
export type PiSubagent = { name: string; task: string; startedAt: number }
/** File contents (result of get_file) */
export type PiFileResult = {
  path: string
  size: number
  mime: string
  encoding: "utf-8" | "base64"
  truncated: boolean
  text: string
}
