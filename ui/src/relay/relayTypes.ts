/**
 * Shared types, interfaces, and protocol/timing constants for the relay client
 * (`useRelay` and its supporting modules). Pure TypeScript with zero React
 * runtime dependencies so Node unit tests can import directly.
 */
import type { TOOL_END_META_MAX } from "../chat/capsules/terminalModel.ts"
import type { LazySend } from "./lazySession.ts"
import type { AgentMessage, SendImage } from "./transcript.ts"
import { t } from "../i18n/index.ts"

/** Stable notice category: clear notices by category rather than relying solely on message regexes (copy changes and errors may coincidentally match). */
export type NoticeCode = "connectivity" | "progress" | "truncated" | "compaction" | "summarization" | "lazy-send"

export type Notice = {
  text: string
  tone: "warn" | "bad"
  codes?: NoticeCode[]
  scope?: string
  context?: string
} | null

export type Queue = { steering: AgentMessage[]; followUp: AgentMessage[] }

/** Assistant turn completion signal: monotonic seq consumed once by UI; error distinguishes success/error badge. */
export type TurnEnd = { seq: number; at: number; roomId: string; error: boolean }

/** LazySend in lazySession.ts declares only the single-image field; extra images pass through as additional properties. */
export type LazySendWithImages = LazySend & { images?: SendImage[] }

/**
 * Per-room content-crypto status surfaced to the UI (crypto Phase 3,
 * design 4.1): ready = the room key is unwrapped and envelopes decrypt;
 * waiting-ack = the room is encrypted but this viewer holds no ACK yet
 * (a content_key_request is in flight); mismatch = the snapshot's keyInfo
 * ackFp disagrees with the held ACK; crypto-required = the relay refused
 * this viewer access to the enc room; failed = the keyInfo arrived but
 * the RCK would not unwrap under the held ACK.
 */
export type RoomCryptoStatus = "ready" | "waiting-ack" | "mismatch" | "crypto-required" | "failed"

export type RoomCryptoEntry = {
  /** The relay stated (room_list / snapshot header) that this room is body-encrypted. */
  enc: boolean
  /** Snapshot keyInfo for this room: the RCK wrap + the ACK fingerprint it belongs to. */
  keyInfo: { ackFp: string; rckWrap: string } | null
  status: RoomCryptoStatus | null
  /** Resolvers parked until keyInfo lands (live events ahead of the first snapshot). */
  keyWaiters: Array<() => void>
  /** A content_key_request was already sent for this room since it was last opened. */
  ackRequested: boolean
  /** Frames held back while the room key is missing but an ACK grant is still pending. */
  deferred: { snapshot: Record<string, unknown> | null; events: Array<Record<string, unknown>> } | null
  /** A deferred-drain task is already queued/running for this room. */
  drainingDeferred: boolean
}

export type SessionRecordInput = {
  id: string
  deviceId?: string
  path?: string
  cwd?: string
  name?: string | null
  firstMessage?: string | null
  messageCount?: number
  sizeBytes?: number
  updatedAt?: number
}

export type ShellStreamEvent =
  | { type: "shell_output"; roomId: string; shellId: string; data: string; seq?: number }
  | { type: "shell_exit"; roomId: string; shellId: string; code: number | null; signal: string | null }

/** usage_state frame payload (contract §4.7.1): live data from pi terminal footer.
 *  contextUsage.percent is percentage points (100 = full); usageByKind e.g. cache_warm (non-message usage);
 *  costByModel breaks down cost by provider/model (shows physical model spend under virtual routing). */
export interface UsageState {
  tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }
  cost?: number
  usageByKind?: Record<string, { count?: number; tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }; cost?: number }>
  costByModel?: Record<string, number>
  contextUsage?: { tokens?: number | null; contextWindow?: number; percent?: number | null } | null
}

export interface HistoryState {
  room: string
  status: "more" | "loading" | "error" | "done"
  error: string
  truncated: boolean
  historyIncomplete?: boolean
  limit?: "recent" | "empty"
  loads: number
  lastAdded: number
}

export interface PendingBackfill {
  text: string
  notice: string
  targetRoomId?: string
}

export interface ViewerListWaiter {
  resolve: (value: unknown) => void
  reject: (error: Error) => void
  timer: number
}

export interface RelayQueryWaiter {
  resolve: (msg: Record<string, unknown>) => void
  reject: (error: Error) => void
  timer: number
}

export type LastCompaction = {
  tokensBefore?: number
  estimatedTokensAfter?: number
  at: number
} | null

/** Replay failure codes indicating frame never reached pi (disconnected / device offline): cid never went on the wire, re-queue as-is */
export const OUTBOX_REQUEUE_CODES = new Set(["offline", "room_offline", "device_offline"])

export const SWITCH_COMMANDS = new Set(["new_session", "switch_session", "fork", "clone"])

/** Minimum gap-backfill interval: while a resubscribe is in flight, its reply covers subsequent gaps */
export const RESYNC_GAP_MS = 1500
/** Heartbeat interval; treat socket as dead and reconnect if no pong arrives over a full foreground cycle */
export const PING_INTERVAL_MS = 25000
/** Liveness probe timeout on foreground resume / network recovery: replace socket if silent after ping */
export const PROBE_TIMEOUT_MS = 8000
/** Connect + auth timeout: TCP handshake can hang over a minute on mobile networks; close and back off normally */
export const CONNECT_TIMEOUT_MS = 12000
/** Streaming delta flush interval: batch events within 50ms into one reducer pass (20fps) to avoid copying items on every delta */
export const TRANSCRIPT_DELTA_FLUSH_MS = 50
/** Background tabs throttle timers: flush immediately past this queue size to prevent unbounded memory growth */
export const TRANSCRIPT_DELTA_MAX_PENDING = 512

export const KNOWN_ROOM_IDS_MAX = 4096
export const SUPPRESSED_STARTED_ROOMS_MAX = 512
export const LOCAL_ECHO_CIDS_MAX = 200

/**
 * B-3/E2 confirm-sweep failure copy: one wording for every surface the
 * sweep settles (outbox entry and direct-send bubble alike) -- the
 * device never confirmed pi consumed the message within the bound.
 */
export const DELIVERY_CONFIRM_TIMEOUT_COPY = t("Device hasn't acknowledged this message for a long time (it may still be stuck in the device queue or may have been lost)")
/** E1/E2: failure copy for a terminal outcome the relay re-sent on a
 *  snapshot (finalFrames); the frame carries no error text of its own. */
export const FINAL_FRAME_FAILED_COPY = t("Device reported that injection of this message failed")

/** Dedup window for duplicate start frames of the same assistant message (reconnect / duplicate subscribe) */
export const MESSAGE_START_DEDUPE_MS = 60_000

/** Cap on held room events per room while a grant is pending (drop policy in deferEventInEntry). */
export const DEFERRED_EVENT_CAP = 1000

/** Upper bound a live event may wait for its room's keyInfo before degrading to placeholders. */
export const ROOM_KEY_WAIT_MS = 15000

/** Fallback relay URL (used when VITE_RELAY_URL is unset and origin is not http(s)). */
export const DEFAULT_RELAY = "ws://127.0.0.1:7002"

export type TerminalHistoryCap = typeof TOOL_END_META_MAX
