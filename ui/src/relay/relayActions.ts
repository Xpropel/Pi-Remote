/**
 * Single-use management and mutation requests have no command_accepted
 * phase. Never coalesce or reissue a submitted action on reconnect.
 */
import { RequestReaders } from "./requestReaders.ts"
import { payloadLimitMessage, type CommandChannel, type SocketLike } from "./commands.ts"
import { COPY, RelayError } from "./devices.ts"
import type { ExpectedSession } from "./sessionTarget.ts"
import type { ScheduleCreateInput } from "./schedule.ts"
import { t } from "../i18n/index.ts"

export type SwitchAction =
  | { type: "dialog_answer_switch" | "ask_user_switch"; enabled: boolean }
  | { type: "approval_gate_switch"; enabled: boolean; tier: string }

type RelayAction =
  | { type: "pair_lookup"; code: string }
  | (ExpectedSession & { type: "dialog_answer"; room: string; dialogId: string; action: string })
  | (ExpectedSession & SwitchAction & { room: string })
  | { type: "inbox_dismiss"; key: string; expectedAt: number; seenIn?: string }
  | (ScheduleCreateInput & ExpectedSession & { type: "schedule_create"; roomId: string })
  | { type: "schedule_cancel" | "schedule_text"; scheduleId: string }

type Reply<F extends RelayAction> = F extends { type: "pair_lookup" }
  ? { type: "pair_lookup_result" }
  : { type: "ack"; ok: true; data?: unknown }

export type SendRelayAction = <F extends RelayAction>(frame: F, signal?: AbortSignal) => Promise<Reply<F>>

type Pending = {
  type: RelayAction["type"]
  room?: string
  readers: RequestReaders<Record<string, unknown>>
}

function readOnly(p: Pending): boolean {
  return p.type === "pair_lookup" || p.type === "schedule_text"
}

function invalidReply(p: Pending): RelayError {
  return readOnly(p)
    ? new RelayError("invalid_response", t("Incomplete server response. Please try again."))
    : new RelayError("result_unknown", t("No response received; result unknown. Please check again later"))
}

export class RelayActions {
  private seq = 0
  private pending = new Map<string, Pending>()

  get size(): number { return this.pending.size }
  has(id: string): boolean { return this.pending.has(id) }

  // A late error cannot dismiss the active conversation.
  retired(id: string): boolean {
    return /^action-[0-9]+$/.test(id) && !this.pending.has(id)
  }

  send<F extends RelayAction>(
    ws: SocketLike | null,
    channel: Pick<CommandChannel, "acceptsFrame" | "authorizeGate">,
    frame: F,
    signal?: AbortSignal,
  ): Promise<Reply<F>> {
    if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
    if (!ws || ws.readyState !== 1) return Promise.reject(new RelayError("offline", t("Connection unavailable")))
    const id = "action-" + ++this.seq
    const request = { ...frame, id }
    const send = (approved: unknown): Promise<Reply<F>> => {
      if (signal?.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"))
      let data: string
      try { data = JSON.stringify(approved) }
      catch { return Promise.reject(new RelayError("bad_args", t("Request failed"))) }
      if (!channel.acceptsFrame(data)) return Promise.reject(new RelayError("payload_too_large", payloadLimitMessage()))
      const timer = setTimeout(() => {
        const p = this.pending.get(id)
        if (p) this.settle(id, null, readOnly(p) ? new RelayError("timeout", COPY.requestTimeout) : invalidReply(p))
      }, 10_000)
      const pending: Pending = {
        type: frame.type,
        room: "room" in frame ? frame.room : frame.type === "schedule_create" ? frame.roomId : undefined,
        readers: new RequestReaders(() => {
          clearTimeout(timer)
          this.pending.delete(id)
        }),
      }
      this.pending.set(id, pending)
      const result = pending.readers.join(signal) as Promise<Reply<F>>
      try { ws.send(data) }
      catch { this.settle(id, null, new RelayError("offline", t("Send failed"))) }
      return result
    }
    return request.type === "approval_gate_switch" ? channel.authorizeGate(ws, request, send) : send(request)
  }

  settle(id: string, msg: Record<string, unknown> | null, error: Error | null): void {
    const p = this.pending.get(id)
    if (!p) return
    if (error) return p.readers.reject(error)
    if (!msg || msg.id !== id) return p.readers.reject(invalidReply(p))
    const valid = p.type === "pair_lookup"
      ? msg.type === "pair_lookup_result"
      : msg.type === "ack" && msg.ok === true && (!p.room || msg.room == null || msg.room === p.room)
    if (valid) p.readers.resolve(msg)
    else p.readers.reject(invalidReply(p))
  }

  reject(error: Error): void {
    for (const [id, p] of this.pending) this.settle(id, null, readOnly(p) ? error : invalidReply(p))
  }
}
