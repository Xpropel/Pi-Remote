/**
 * viewer → relay command channel (no React, easily unit-testable).
 *
 * Timeout coordination: after send, wait for relay command_accepted (ACCEPT_TIMEOUT_MS), then reset timer
 * to relay authoritative timeoutMs + margin so frontend stops guessing each command timeout.
 *
 * Read-only commands can run again. Automated write retries can only look
 * up a previous result or join an in-flight command on the same relay.
 * Without safe lookup, or across a relay restart, surface an unknown result.
 */

import { localizeServerMessage } from "../i18n/serverMessages.ts"
import { t } from "../i18n/index.ts"

export type SocketLike = { readyState: number; send(data: string): void }

type Address = { room?: string; deviceId?: string }
type ReplyTarget = { room?: unknown; deviceId?: unknown }

function targetMatches(target: Address, reply: ReplyTarget) {
  return (!target.room || reply.room == null || reply.room === target.room) &&
    (!target.deviceId || reply.deviceId == null || reply.deviceId === target.deviceId)
}

type Pending = Address & {
  id: string
  command: string
  frame: string
  resolve: (data?: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout> | null
  boot: string
  sent: boolean
  acceptedUntil: number | null
  reconnectUntil: number | null
  lookup: boolean
  sends: number
  retry: boolean
  parked: boolean
  checkingUnsent?: boolean
  lostMessage: string
  /** Wait deadline for device-level commands: frontend cap before accept; relay timeoutMs + margin after command_accepted */
  deadlineAt: number | null
}

type RoomTarget = { deviceId: string; accountId: string; clearedAt?: number }

export type CommandChannelOptions = {
  acceptTimeoutMs?: number
  /** Extra margin waited beyond relay timeout after command_accepted */
  slackMs?: number
  /** Max wait for reconnect after disconnect before failing */
  graceMs?: number
  /** Optional admin token getter; attached on ADMIN_ONLY_COMMANDS when configured (relay enforces only when requireAdminForCommands is true). */
  getAdminToken?: () => string | null | undefined
}

/** Mirrors relay/commands.js ADMIN_ONLY_COMMANDS. */
export const ADMIN_ONLY_COMMANDS: ReadonlySet<string> = new Set([
  "settings_set",
  "upsert_model_provider",
  "delete_model_provider",
  "upsert_provider_model",
  "upsert_provider_models",
  "delete_provider_model",
  "upsert_mcp_server",
  "toggle_mcp_server",
  "delete_mcp_server",
  "set_prevent_sleep",
  "harness_restart",
  "update_pi",
  "restart_host",
  "update_components",
])

/** The inbound WebSocket limit is on the entire serialized UTF-8 payload.
 * JSON escaping, CJK text and image bytes all count. */
const DEFAULT_PAYLOAD_BYTES = 256 * 1024
const utf8 = new TextEncoder()
export function payloadLimitMessage(): string {
  return t("Message too large for this relay. Shorten the text or remove an attachment.")
}

function roomFrame(id: string, room: string, command: string, args?: Record<string, unknown>, key?: string, target?: RoomTarget | null, adminToken?: string) {
  return JSON.stringify({
    type: "command", id, room, command, args: args ?? {}, dedupeKey: key || id,
    expectedClearedAt: target ? target.clearedAt || 0 : undefined,
    expectedDeviceId: target?.deviceId, expectedAccountId: target?.accountId,
    ...(adminToken ? { adminToken } : {}),
  })
}

const OPEN = 1

export type CodedError = Error & { code: string; retryable?: boolean; data?: unknown; notForwarded?: boolean }

/** Channel-originated failures also carry codes (DOC/71 §2): missing response or unrecoverable disconnect → result_unknown (may have run); send failure → offline */
function coded(code: string, message: string, retryable?: unknown): CodedError {
  const error = new Error(message) as CodedError
  error.code = code
  if (typeof retryable === "boolean") error.retryable = retryable
  return error
}

export function isReadOnlyCommand(command: string): boolean {
  return /^(get_|list_)/.test(command)
}

export class CommandChannel {
  private pending = new Map<string, Pending>()
  private seq = 0
  private maxPayloadBytes = DEFAULT_PAYLOAD_BYTES
  private supportsLookup = false
  private boot = ""
  private ws: SocketLike | null = null
  private roomTarget?: (room: string) => RoomTarget | null
  private readonly acceptTimeoutMs: number
  private readonly slackMs: number
  private readonly graceMs: number
  private readonly getAdminToken?: () => string | null | undefined

  constructor(opts: CommandChannelOptions = {}) {
    this.acceptTimeoutMs = opts.acceptTimeoutMs ?? 10000
    this.slackMs = opts.slackMs ?? 5000
    this.graceMs = opts.graceMs ?? 20000
    this.getAdminToken = opts.getAdminToken
  }

  private adminTokenOf(command: string): string | undefined {
    if (!ADMIN_ONLY_COMMANDS.has(command)) return undefined
    const admin = String(this.getAdminToken?.() ?? "").trim()
    return admin || undefined
  }

  get size(): number {
    return this.pending.size
  }

  /** Current connection (swapped on new socket; in-flight commands still resend accept only on originating connection) */
  attach(ws: SocketLike | null, roomTarget?: (room: string) => RoomTarget | null): void {
    this.ws = ws
    if (roomTarget) this.roomTarget = roomTarget
  }

  acceptsFrame(frame: string): boolean {
    if (frame.length > this.maxPayloadBytes) return false
    return frame.length * 3 <= this.maxPayloadBytes || utf8.encode(frame).byteLength <= this.maxPayloadBytes
  }

  /** Check before clearing a draft, starting a session or persisting a queued message. */
  acceptsMessage(room: string, command: string, message: string, cid: string, images?: readonly unknown[], key?: string): boolean {
    const args = { message, ...(cid ? { cid } : {}), ...(images ? { images } : {}) }
    return this.acceptsFrame(roomFrame("c" + (this.seq + 1) + "_000000", room, command, args, key, this.roomTarget?.(room)))
  }

  /** Generic command (with dedupeKey, safe to resend). dedupeKey defaults to frame id; outbox replay passes item key */
  command(room: string, command: string, args?: Record<string, unknown>, lostMessage = t("Command did not respond"), dedupeKey?: string): Promise<unknown> {
    const id = this.nextId("c")
    const target = this.roomTarget?.(room)
    return this.start(id, command, { room, deviceId: target?.deviceId },
      () => roomFrame(id, room, command, args, dedupeKey, target, this.adminTokenOf(command)), true, lostMessage, null)
  }

  /**
   * Device-level command: addressed by deviceId, never auto-resent.
   * deadlineMs caps waiting for accept ack; after command_accepted, reset to relay timeoutMs (single source of truth) + margin,
   * so frontend will not time out earlier than relay if harnessStartTimeoutMs changes.
   */
  deviceCommand(deviceId: string, command: string, args: Record<string, unknown> | undefined, deadlineMs: number, lostMessage: string): Promise<unknown> {
    const id = this.nextId("c")
    const adminToken = this.adminTokenOf(command)
    return this.start(id, command, { deviceId },
      () => JSON.stringify({ type: "command", id, deviceId, command, args: args ?? {}, dedupeKey: id, ...(adminToken ? { adminToken } : {}) }),
      false, lostMessage, Date.now() + Math.max(0, deadlineMs))
  }

  /** Non-command frame (relay acks directly without dedupe): send once, never resend */
  raw(frame: Record<string, unknown>, lostMessage = t("No response received")): Promise<unknown> {
    const id = this.nextId("r")
    return this.start(id, String(frame.type || ""), {}, () => JSON.stringify({ ...frame, id }), false, lostMessage, null)
  }

  /** Handle command_accepted; return whether it belonged to this channel */
  accepted(id: unknown, timeoutMs: unknown, reply: ReplyTarget = {}): boolean {
    const p = typeof id === "string" ? this.pending.get(id) : undefined
    if (!p || p.parked || p.id.startsWith("r") || !targetMatches(p, reply)) return false
    const ms = typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 && timeoutMs < 2 ** 31 - this.slackMs
      ? timeoutMs : 60000
    // A repeated acceptance confirms the same work, not a fresh timeout.
    p.reconnectUntil = null
    p.acceptedUntil ??= Date.now() + ms + this.slackMs
    const want = Math.max(0, p.acceptedUntil - Date.now())
    this.arm(p, want, () => this.fail(p, coded("result_unknown", p.lostMessage)))
    return true
  }

  /** Handle ack; return whether it belonged to this channel. v4 failures always carry code (legacy relay may omit it, empty string) */
  ack(msg: ReplyTarget & { id?: unknown; ok?: unknown; data?: unknown; error?: unknown; code?: unknown; retryable?: unknown; dedup?: unknown; notForwarded?: unknown }): boolean {
    const p = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined
    if (!p || p.parked) return false
    // A string "false", a contradictory success or a wrong device cannot
    // prove delivery. Keep a write out of the automatic resend path.
    if (typeof msg.ok !== "boolean" || !targetMatches(p, msg) || (msg.ok && msg.notForwarded === true)) {
      this.fail(p, isReadOnlyCommand(p.command)
        ? coded("invalid_response", t("Incomplete server response. Please try again."))
        : coded("result_unknown", p.lostMessage))
      return true
    }
    if (!msg.ok && p.lookup && msg.notForwarded !== true &&
        (msg.code === "offline" || msg.code === "room_offline" || msg.code === "device_offline")) {
      this.fail(p, coded("result_unknown", p.lostMessage))
      return true
    }
    this.clear(p)
    this.pending.delete(p.id)
    if (msg.ok) p.resolve(msg.data)
    else {
      const rawError = String(msg.error || t("Failed"))
      const error = coded(typeof msg.code === "string" ? msg.code : "", localizeServerMessage(rawError), msg.retryable)
      if (msg.notForwarded === true) {
        // An accepted command, ordinary failure or unsolicited hint can
        // never authorize a second attempt at a write.
        if (!p.checkingUnsent || p.acceptedUntil !== null || msg.dedup !== true || msg.code !== "offline") {
          p.reject(coded("result_unknown", p.lostMessage))
          return true
        }
        error.notForwarded = true
      }
      ;(error as Error & { rawMessage?: string }).rawMessage = rawError
      // Keep the ack's structured detail on the rejection: the code alone
      // cannot always say WHY a command was refused (an encrypted room and
      // an old extension both surface as "unsupported"; only data.reason
      // tells them apart), and per-target merge layers need the distinction
      // to report honestly instead of blaming the extension version.
      if (msg.data !== undefined) error.data = msg.data
      p.reject(error)
    }
    return true
  }

  /**
   * Relay returned an error frame carrying id (rate_limited / no_device, etc.): fail that command immediately instead of waiting for timeout.
   * Return whether it belonged to this channel.
   */
  error(msg: { id?: unknown; code?: unknown; message?: unknown; retryable?: unknown }): boolean {
    const p = typeof msg.id === "string" ? this.pending.get(msg.id) : undefined
    if (!p || p.parked) return false
    // A refusal of the lookup itself cannot settle the original write.
    if (p.lookup) {
      this.fail(p, coded("result_unknown", p.lostMessage))
      return true
    }
    const rawError = String(msg.message || msg.code || t("Failed"))
    const error = coded(typeof msg.code === "string" ? msg.code : "", localizeServerMessage(rawError), msg.retryable)
    ;(error as Error & { rawMessage?: string }).rawMessage = rawError
    this.fail(p, error)
    return true
  }

  /** Connection dropped: park retryable commands for reconnect; fail all others immediately */
  disconnected(): void {
    this.ws = null
    for (const p of [...this.pending.values()]) {
      if (!p.retry) {
        this.fail(p, p.sent && !isReadOnlyCommand(p.command)
          ? coded("result_unknown", t("Connection disconnected; command result unknown"))
          : coded("offline", t("Connection disconnected")))
        continue
      }
      if (p.parked) continue
      p.parked = true
      // Repeated short-lived handshakes must not restart the grace period
      // of a write that still has no acceptance or final result.
      p.reconnectUntil ??= Date.now() + this.graceMs
      const remaining = Math.max(0, Math.min(p.reconnectUntil, p.acceptedUntil ?? Infinity) - Date.now())
      this.arm(p, remaining, () => this.fail(p, coded("result_unknown", t("Connection disconnected; command result unknown"))))
    }
  }

  /** Re-auth succeeded (boot = relay process instance id) */
  connected(boot: string, supportsLookup = false, maxPayloadBytes?: unknown): void {
    this.maxPayloadBytes = typeof maxPayloadBytes === "number" && Number.isSafeInteger(maxPayloadBytes) && maxPayloadBytes > 0
      ? maxPayloadBytes : DEFAULT_PAYLOAD_BYTES
    this.supportsLookup = supportsLookup
    const previous = this.boot
    this.boot = boot || ""
    for (const p of [...this.pending.values()]) {
      if (!p.parked) continue
      const sameRelay = !!this.boot && this.boot === p.boot
      if (sameRelay || isReadOnlyCommand(p.command)) {
        p.boot = this.boot
        p.sends = 0
        this.transmit(p)
      } else {
        this.fail(p, coded("result_unknown", previous && this.boot !== previous ? t("Relay restarted; command result unknown. Please verify before proceeding") : t("Connection disconnected; command result unknown")))
      }
    }
  }

  /** Unmount / token change: fail all pending */
  dispose(reason = t("Connection closed")): void {
    this.ws = null
    for (const p of [...this.pending.values()]) this.fail(p, coded("closed", reason))
  }

  private nextId(prefix: string): string {
    this.seq += 1
    return prefix + this.seq + "_" + Math.random().toString(36).slice(2, 8)
  }

  private start(id: string, command: string, target: Address, encode: () => string, retry: boolean, lostMessage: string, deadlineAt: number | null): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      let frame: string
      try {
        frame = encode()
      } catch {
        reject(coded("bad_args", t("Request failed")))
        return
      }
      const p: Pending = {
        ...target, id, command, frame, resolve, reject, timer: null, boot: this.boot, sent: false,
        acceptedUntil: null, reconnectUntil: null, lookup: false, sends: 0, retry, parked: false, lostMessage, deadlineAt,
      }
      this.pending.set(id, p)
      this.transmit(p)
    })
  }

  private transmit(p: Pending): void {
    const ws = this.ws
    const lookup = p.sent && !isReadOnlyCommand(p.command)
    if (lookup && !this.supportsLookup) {
      this.fail(p, coded("result_unknown", p.lostMessage))
      return
    }
    const remaining = Math.min(p.acceptedUntil ?? Infinity, p.reconnectUntil ?? Infinity) - Date.now()
    if (remaining <= 0) {
      this.fail(p, coded("result_unknown", p.lostMessage))
      return
    }
    // A local failure during a second attempt says nothing about the first.
    // Reporting offline here used to put an already submitted message back in the outbox.
    const unsent = (reason: string) => lookup ? coded("result_unknown", p.lostMessage) : coded("offline", reason)
    if (!ws || ws.readyState !== OPEN) {
      this.fail(p, unsent(t("Connection unavailable")))
      return
    }
    p.lookup = lookup
    p.checkingUnsent = lookup && p.parked && p.acceptedUntil === null &&
      (p.command === "prompt" || p.command === "steer" || p.command === "follow_up")
    p.parked = false
    p.sends += 1
    try {
      const frame = lookup ? JSON.stringify({ ...JSON.parse(p.frame), lookupOnly: true, checkUnsent: p.checkingUnsent || undefined }) : p.frame
      if (!this.acceptsFrame(frame)) {
        this.fail(p, lookup ? coded("result_unknown", p.lostMessage) : coded("payload_too_large", payloadLimitMessage(), false))
        return
      }
      ws.send(frame)
      p.sent = true
    } catch {
      this.fail(p, unsent(t("Send failed")))
      return
    }
    if (this.pending.get(p.id) !== p || p.parked) return
    const initial = Math.min(remaining, p.deadlineAt != null ? Math.max(0, p.deadlineAt - Date.now()) : this.acceptTimeoutMs)
    this.arm(p, initial, () => {
      if (p.retry && p.sends < 2 && this.ws === ws && ws.readyState === OPEN) this.transmit(p)
      else this.fail(p, coded("result_unknown", p.lostMessage))
    })
  }

  private arm(p: Pending, ms: number, fire: () => void): void {
    this.clear(p)
    p.timer = setTimeout(() => {
      p.timer = null
      if (this.pending.get(p.id) === p) fire()
    }, ms)
  }

  private clear(p: Pending): void {
    if (p.timer !== null) clearTimeout(p.timer)
    p.timer = null
  }

  private fail(p: Pending, error: Error): void {
    this.clear(p)
    if (this.pending.get(p.id) !== p) return
    this.pending.delete(p.id)
    p.reject(error)
  }
}
