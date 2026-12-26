/**
 * One-shot relay requests. They have no command_accepted or reconnect
 * replay. A reply must match both the wire id and the request's contract.
 */
import { RequestReaders } from "./requestReaders.ts"
import { payloadLimitMessage, type CommandChannel, type SocketLike } from "./commands.ts"
import { COPY, GET_SESSIONS_TIMEOUT_MS, RelayError } from "./devices.ts"
import type { ScheduleCreateInput } from "./schedule.ts"
import { USAGE_VIEWER_TIMEOUT_MS, type UsageSnapshotFrame } from "../pi/usage/types.ts"
import { t } from "../i18n/index.ts"

export type SessionListRequest = {
  type: "get_sessions"
  deviceId: string
  limit?: number
} & ({ cursor?: string; ifRevision?: never; loaded?: never } | { cursor?: never; ifRevision: string; loaded?: number })
export type SessionListReply = {
  type: "session_list"
  deviceId?: string
  sessions?: unknown[]
  truncated?: boolean
  revision?: string
  total?: number
  nextCursor?: string | null
  nextReadAfterMs?: number
  unchanged?: true
  changes?: unknown
}
export type SessionSearchRequest = {
  type: "search_sessions"; deviceId: string; query: string; cursor?: string
}
export type SessionMatchesReply = {
  type: "session_matches"; deviceId: string; revision: string; sessions: unknown[]
  nextCursor: string | null; truncated: boolean
}
export type UsageRequest = { type: "usage_get"; deviceId: string; force?: boolean }

type RelayQuery =
  | SessionListRequest
  | SessionSearchRequest
  | UsageRequest
  | { type: "pair_lookup"; code: string }
  | { type: "dialog_answer"; room: string; dialogId: string; action: string }
  | { type: "inbox_dismiss"; key: string; expectedAt: number; seenIn?: string }
  | (ScheduleCreateInput & {
      type: "schedule_create"; roomId: string
      expectedAccountId?: string; expectedDeviceId?: string; expectedClearedAt?: number
    })
  | { type: "schedule_cancel" | "schedule_text"; scheduleId: string }

type Reply<F extends RelayQuery> =
  F extends SessionListRequest ? SessionListReply :
  F extends SessionSearchRequest ? SessionMatchesReply :
  F extends UsageRequest ? UsageSnapshotFrame :
  F extends { type: "pair_lookup" } ? { type: "pair_lookup_result" } :
  { type: "ack"; ok: true; data?: unknown }

export type SendRelayQuery = <F extends RelayQuery>(frame: F, signal?: AbortSignal) => Promise<Reply<F>>

type Pending = {
  socket: SocketLike
  type: RelayQuery["type"]
  deviceId?: string
  allowChanges: boolean
  room?: string
  readers: RequestReaders<Record<string, unknown>>
}

function matchesDevice(id: unknown, target: string | undefined): boolean {
  // Older relays omitted the device id on correlated replies.
  return id == null || (typeof id === "string" && (!id.trim() || id.trim() === target))
}

function validReply(p: Pending, msg: Record<string, unknown>): boolean {
  switch (p.type) {
    case "get_sessions":
      return msg.type === "session_list" && matchesDevice(msg.deviceId, p.deviceId) &&
        (msg.truncated === undefined || typeof msg.truncated === "boolean") &&
        (msg.changes !== undefined ? p.allowChanges && msg.sessions === undefined && msg.unchanged === undefined :
          msg.unchanged === true ? msg.sessions === undefined :
          Array.isArray(msg.sessions) && msg.sessions.every(row =>
            row && typeof row.id === "string" && row.id && matchesDevice(row.deviceId, p.deviceId)))
    case "search_sessions":
      return msg.type === "session_matches" && msg.deviceId === p.deviceId &&
        typeof msg.revision === "string" && !!msg.revision &&
        (msg.nextCursor === null || (typeof msg.nextCursor === "string" && !!msg.nextCursor)) &&
        msg.truncated === (msg.nextCursor !== null) && msg.changes === undefined && msg.unchanged === undefined &&
        Array.isArray(msg.sessions) && msg.sessions.length <= 40 && msg.sessions.every(row =>
          row && typeof row.id === "string" && row.id.trim() && (row.deviceId === undefined || row.deviceId === p.deviceId))
    case "usage_get": {
      if (msg.type !== "usage_snapshot" || !matchesDevice(msg.deviceId, p.deviceId) ||
          (msg.stale !== undefined && typeof msg.stale !== "boolean") ||
          (msg.receivedAt !== undefined && (typeof msg.receivedAt !== "number" || !Number.isFinite(msg.receivedAt)))) return false
      if (msg.available === false) return msg.snapshot == null && (msg.reason == null || (typeof msg.reason === "string" &&
        ["no_data", "device_offline", "unsupported", "timeout", "stale"].includes(msg.reason)))
      // The activity hook also validates the complete snapshot, including
      // individual daily rows and its privacy policy, before displaying it.
      return msg.available === true && !!msg.snapshot && typeof msg.snapshot === "object" &&
        !Array.isArray(msg.snapshot) && matchesDevice((msg.snapshot as Record<string, unknown>).deviceId, p.deviceId)
    }
    case "pair_lookup":
      return msg.type === "pair_lookup_result" // Pairing also verifies expiry and check digits.
    default:
      return msg.type === "ack" && msg.ok === true && (!p.room || msg.room == null || msg.room === p.room)
  }
}

function readOnly(p: Pending): boolean {
  return p.type === "get_sessions" || p.type === "search_sessions" || p.type === "usage_get" || p.type === "pair_lookup" || p.type === "schedule_text"
}

function invalidReply(p: Pending): RelayError {
  return readOnly(p)
    ? new RelayError("invalid_response", t("Incomplete server response. Please try again."))
    : new RelayError("result_unknown", t("No response received; result unknown. Please check again later"))
}

export class RelayQueries {
  private seq = 0
  private pending = new Map<string, Pending>()
  private shared = new Map<string, string>()
  private cancellable = new WeakSet<SocketLike>()

  enableUsageCancel(ws: SocketLike) { this.cancellable.add(ws) }

  get size(): number { return this.pending.size }
  has(id: string): boolean { return this.pending.has(id) }
  kind(id: string) { return this.pending.get(id)?.type }

  // Errors arriving after cancellation belong to the former caller. They
  // must not turn into a global notice or clear the current room.
  retired(id: string): boolean {
    return /^[qu][0-9]+_[a-z0-9]{0,6}$/.test(id) && !this.pending.has(id)
  }

  send<F extends RelayQuery>(
    ws: SocketLike | null,
    channel: Pick<CommandChannel, "acceptsFrame">,
    frame: F,
    signal?: AbortSignal,
  ): Promise<Reply<F>> {
    if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
    if (!ws || ws.readyState !== 1) return Promise.reject(new RelayError("offline", t("Connection unavailable")))
    const usage = frame.type === "usage_get"
    // Never combine writes, distinct device reads, or a forced refresh with
    // a cacheable read. The session index has its own invalidation policy.
    const key = usage ? JSON.stringify([frame.deviceId, frame.force === true]) : undefined
    const sharedId = key && this.shared.get(key)
    const existing = sharedId && this.pending.get(sharedId)
    if (existing) {
      if (existing.socket === ws) return existing.readers.join(signal) as Promise<Reply<F>>
      existing.readers.reject(new RelayError("offline", t("Connection disconnected")))
    }

    const id = (usage ? "u" : "q") + (++this.seq) + "_" + Math.random().toString(36).slice(2, 8)
    let data: string
    try {
      // usage_snapshot echoes requestId. A relay-level refusal echoes id.
      data = JSON.stringify(usage ? { ...frame, requestId: id, id } : { ...frame, id })
    } catch {
      return Promise.reject(new RelayError("bad_args", t("Request failed")))
    }
    if (!channel.acceptsFrame(data)) return Promise.reject(new RelayError("payload_too_large", payloadLimitMessage()))
    const timer = setTimeout(() => {
      const p = this.pending.get(id)
      if (p) this.settle(id, null, readOnly(p) ? new RelayError("timeout", COPY.requestTimeout) : invalidReply(p))
    }, usage ? USAGE_VIEWER_TIMEOUT_MS : GET_SESSIONS_TIMEOUT_MS)
    const pending: Pending = {
      socket: ws, type: frame.type,
      allowChanges: frame.type === "get_sessions" && !!frame.ifRevision && !!frame.loaded,
      deviceId: "deviceId" in frame ? frame.deviceId : undefined,
      room: frame.type === "dialog_answer" ? frame.room : frame.type === "schedule_create" ? frame.roomId : undefined,
      readers: new RequestReaders((abandoned) => {
        clearTimeout(timer)
        this.pending.delete(id)
        if (key) this.shared.delete(key)
        if (abandoned && usage && ws.readyState === 1 && this.cancellable.has(ws)) {
          const cancel = JSON.stringify({ type: "usage_cancel", deviceId: frame.deviceId, requestId: id, id })
          try { if (channel.acceptsFrame(cancel)) ws.send(cancel) } catch { /* disconnect also releases the reader */ }
        }
      }),
    }
    this.pending.set(id, pending)
    if (key) this.shared.set(key, id)
    // settle() checks the response envelope for the original request type.
    const result = pending.readers.join(signal) as Promise<Reply<F>>
    try {
      ws.send(data)
    } catch {
      this.settle(id, null, new RelayError("offline", t("Send failed")))
    }
    return result
  }

  settle(id: string, msg: Record<string, unknown> | null, error: Error | null): void {
    const p = this.pending.get(id)
    if (!p) return
    if (msg && p.deviceId && !matchesDevice(msg.deviceId, p.deviceId)) p.readers.reject(invalidReply(p))
    else if (error) p.readers.reject(error)
    else if (!msg || (msg.type === "usage_snapshot" ? msg.requestId : msg.id) !== id || !validReply(p, msg)) p.readers.reject(invalidReply(p))
    else if (p.type === "usage_get") p.readers.resolve({ ...msg, deviceId: p.deviceId })
    else p.readers.resolve(msg)
  }

  reject(error: Error, onlyId?: string): void {
    if (onlyId) return this.settle(onlyId, null, error)
    for (const [id, p] of this.pending) {
      const disconnectedWrite = !readOnly(p) && error instanceof RelayError && error.code === "offline"
      this.settle(id, null, disconnectedWrite ? invalidReply(p) : error)
    }
  }
}
