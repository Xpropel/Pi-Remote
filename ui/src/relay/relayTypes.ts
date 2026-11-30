/**
 * Shared types, interfaces, and protocol/timing constants for the relay client
 * (`useRelay` and its supporting modules). Pure TypeScript with zero React
 * runtime dependencies so Node unit tests can import directly.
 */
import type { TOOL_END_META_MAX } from "../chat/capsules/terminalModel.ts"
import type { LazySend } from "./lazySession.ts"
import type { AgentMessage, SendImage } from "./transcript.ts"

/** 提示的稳定类别：清提示按 category 判断，不把文案正则当唯一判据（文案会改，错误文本也可能碰巧命中）。 */
export type NoticeCode = "connectivity" | "progress" | "truncated" | "compaction" | "summarization" | "lazy-send"

export type Notice = {
  text: string
  tone: "warn" | "bad"
  codes?: NoticeCode[]
  scope?: string
  context?: string
} | null

export type Queue = { steering: AgentMessage[]; followUp: AgentMessage[] }

/** 一次助手回合的完成信号：seq 单调递增供 UI 只消费一次；error 区分成功/错误角标。 */
export type TurnEnd = { seq: number; at: number; roomId: string; error: boolean }

/** lazySession.ts 的 LazySend 只声明了单图字段；多图作为附加字段随对象原样传递。 */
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

/** usage_state 帧载荷（契约 §4.7.1）：pi 终端 footer 的实时数据。
 *  contextUsage.percent 是百分点（100 = 满）；usageByKind 如 cache_warm（非消息用量）；
 *  costByModel 按 provider/model 拆分费用（虚拟模型路由时看物理模型花费）。 */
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

/** 回放时这些失败码表示帧没送到 pi（连接断了 / 本机未连接）：cid 没上过线，原样再排，不算失败 */
export const OUTBOX_REQUEUE_CODES = new Set(["offline", "room_offline", "device_offline"])

export const SWITCH_COMMANDS = new Set(["new_session", "switch_session", "fork", "clone"])

/** 缺口补齐的最小间隔：一次重订阅在飞时，后续缺口帧都会被它的回复覆盖 */
export const RESYNC_GAP_MS = 1500
/** 心跳间隔；页面在前台时整整一轮连 pong 都没收到，就当死连接换一条 */
export const PING_INTERVAL_MS = 25000
/** 切回前台 / 网络恢复时验活：发 ping 后这么久什么都没收到就换连接 */
export const PROBE_TIMEOUT_MS = 8000
/** 建连加鉴权的上限：手机网络下 TCP 握手可能挂一分多钟，超时就关掉走正常的退避重连 */
export const CONNECT_TIMEOUT_MS = 12000
/** 流式 delta 的提交间隔：50ms 内的事件合成一次 reducer 调用（20fps），避免每个 delta 复制整段 items */
export const TRANSCRIPT_DELTA_FLUSH_MS = 50
/** 后台标签页的定时器会被节流：队列超过这个数就立刻提交，避免事件在内存里无限堆积 */
export const TRANSCRIPT_DELTA_MAX_PENDING = 512

export const KNOWN_ROOM_IDS_MAX = 4096
export const SUPPRESSED_STARTED_ROOMS_MAX = 512
export const LOCAL_ECHO_CIDS_MAX = 200

/**
 * B-3/E2 confirm-sweep failure copy: one wording for every surface the
 * sweep settles (outbox entry and direct-send bubble alike) -- the
 * device never confirmed pi consumed the message within the bound.
 */
export const DELIVERY_CONFIRM_TIMEOUT_COPY = "设备长时间没有确认收到这条消息（可能仍堵在设备队列里，或已经丢失）"
/** E1/E2: failure copy for a terminal outcome the relay re-sent on a
 *  snapshot (finalFrames); the frame carries no error text of its own. */
export const FINAL_FRAME_FAILED_COPY = "设备报告这条消息注入失败"

/** 同一条 assistant 消息的起始帧重复到达（重连 / 重复订阅）的去重窗口 */
export const MESSAGE_START_DEDUPE_MS = 60_000

/** Cap on held room events per room while a grant is pending (drop policy in deferEventInEntry). */
export const DEFERRED_EVENT_CAP = 1000

/** Upper bound a live event may wait for its room's keyInfo before degrading to placeholders. */
export const ROOM_KEY_WAIT_MS = 15000

/** relay 地址兜底（无 VITE_RELAY_URL 且非 http(s) 源时使用）。 */
export const DEFAULT_RELAY = "ws://127.0.0.1:7002"

export type TerminalHistoryCap = typeof TOOL_END_META_MAX
