import { randomBinding } from "./binding.ts"
import type { WithdrawHistory } from "./sessionAccess.ts"
import { t } from "../../i18n/index.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { payloadLimitMessage, type CommandChannel, type SocketLike } from "../commands.ts"
import { RelayError } from "../devices.ts"
import {
  isInboxMutation, isMutationFrame, isMutationResult, type MutationFrame, type MutationMap, type MutationOp, type QueryFrame,
} from "./contract.generated.ts"

type ReusableIntent = "schedules.create" | "pairings.create" | "pairings.cancel" | "pairings.approve"
export type Mutate = <O extends MutationOp>(op: O, params: MutationMap[O]["params"], current?: () => boolean, key?: O extends ReusableIntent ? string : never) => Promise<MutationMap[O]["data"]>
export type AuthorizeOperation = <T extends MutationFrame | QueryFrame<"viewers.list">>(frame: T) => Promise<T>
type Connection = {
  socket: SocketLike
  channel: Pick<CommandChannel, "acceptsFrame">
  authorize?: AuthorizeOperation
  withdraw?: WithdrawHistory
}
type Pending = {
  op: MutationOp
  scope?: { deviceId: string; accessRevision: string | null }
  sent: boolean
  timer: ReturnType<typeof setTimeout>
  resolve: (data: MutationMap[MutationOp]["data"]) => void
  reject: (error: unknown) => void
}

const MAX_WRITES = 16
const PROFILE_WRITE_MS = 20_000
const SESSION_WRITE_MS = 32_000

export function resultUnknown() {
  return new RelayError("result_unknown", t("Save result could not be confirmed"))
}
function disconnected() { return new RelayError("offline", t("Connection disconnected")) }
function badRequest() { return new RelayError("bad_args", t("Request failed")) }

/** One intent, one idempotency key, one send. Never let a signer resolving
 * after logout transmit to a new account. A lost response after dispatch
 * is never retried automatically. Schedule and pairing forms can reconcile an
 * explicit retry with its original key and coordinates. */
export class MutationClient {
  private serial = 0
  private pending = new Map<string, Pending>()
  private connection: Connection | null = null

  connect(link: Connection) {
    this.disconnect()
    this.connection = link
  }

  disconnect() {
    this.connection = null
    for (const [id, write] of this.pending) {
      this.take(id)?.reject(write.sent ? resultUnknown() : disconnected())
    }
  }

  readonly mutate: Mutate = (op, params, current, key) => this.submit(op, params, current, key)

  // A first registration can have a one-use proof. It must never become a
  // tab credential, a request-sharing key, or authority for another write.
  readonly registerViewer = (params: MutationMap["viewers.register"]["params"], current: () => boolean, proof?: string) =>
    this.submit("viewers.register", params, current, undefined, proof)

  private submit<O extends MutationOp>(op: O, params: MutationMap[O]["params"], current?: () => boolean, key?: string, proof?: string) {
    const link = this.connection
    if (!link || link.socket.readyState !== 1) return Promise.reject(disconnected())
    if (this.pending.size >= MAX_WRITES) return Promise.reject(new RelayError("busy", t("Too many requests")))
    const id = "write-" + ++this.serial
    const frame = { type: "mutation", id, op, params, idempotencyKey: (op === "schedules.create" || op === "pairings.create" || op === "pairings.cancel" || op === "pairings.approve") && key ? key : randomBinding() }
    if (!isMutationFrame(frame)) return Promise.reject(badRequest())
    // Capture the validated document before awaiting the admin signature.
    const intent = structuredClone(frame)
    return new Promise<MutationMap[O]["data"]>((resolve, reject) => {
      const timer = setTimeout(() => {
        const write = this.take(id)
        if (write) write.reject(write.sent ? resultUnknown() : disconnected())
      }, op === "profile.update" || op === "models.update" || op === "mcp.update" ? PROFILE_WRITE_MS : SESSION_WRITE_MS)
      const scope = "accessRevision" in params ? { deviceId: params.deviceId, accessRevision: params.accessRevision } : undefined
      this.pending.set(id, { op, scope, sent: false, timer, resolve: data => resolve(data as MutationMap[O]["data"]), reject })
      void this.send(link, intent, current, proof).catch(error => this.take(id)?.reject(error))
    })
  }

  private async send(link: Connection, intent: MutationFrame, current?: () => boolean, proof?: string) {
    const { id } = intent
    // Inbox receipts are account-local and never carry host credentials.
    const authorized = proof && intent.op === "viewers.register" ? { ...intent, adminToken: proof }
      : link.authorize && !isInboxMutation(intent.op) ? await link.authorize(intent) : intent
    const write = this.pending.get(id)
    if (!write || this.connection !== link) return
    if (current && !current()) throw new RelayError("session_switched", t("The selected computer changed. Review the target before continuing."))
    if (!isMutationFrame(authorized) || authorized.id !== id || authorized.op !== intent.op) throw badRequest()
    if (link.socket.readyState !== 1) throw disconnected()
    const wire = JSON.stringify(authorized)
    if (!link.channel.acceptsFrame(wire)) throw new RelayError("payload_too_large", payloadLimitMessage())
    write.sent = true
    try { link.socket.send(wire) }
    catch { throw resultUnknown() }
  }

  private take(id: string) {
    const write = this.pending.get(id)
    if (!write) return
    this.pending.delete(id)
    clearTimeout(write.timer)
    return write
  }

  receive(socket: SocketLike, frame: Record<string, unknown>): boolean {
    if (frame.type !== "result" || typeof frame.id !== "string" || !frame.id.startsWith("write-")) return false
    if (this.connection?.socket !== socket || !this.pending.get(frame.id)?.sent) return true
    const write = this.take(frame.id)!
    if (!isMutationResult(frame) || frame.op !== write.op) write.reject(resultUnknown())
    else if (frame.ok) write.resolve(frame.data)
    else {
      const { code, message, retryable, retryAfterMs } = frame.error
      if (code === "access_changed" && write.scope) this.connection.withdraw?.(write.scope.deviceId, write.scope.accessRevision ?? undefined)
      write.reject(Object.assign(new RelayError(code, localizeServerMessage(message), retryAfterMs), { retryable }))
    }
    return true
  }
}
