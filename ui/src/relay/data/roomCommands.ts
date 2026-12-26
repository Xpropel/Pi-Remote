import { t } from "../../i18n/index.ts"
import { openSealed, sealCtText } from "../contentDecrypt.ts"
import { RelayError } from "../devices.ts"
import { validPromptArgs } from "../promptArgs.generated.ts"
import { expectedSession, type ExpectedSession } from "../sessionTarget.ts"
import { randomBinding } from "./binding.ts"
import { DATA_LIMITS, SEALED_ROOM_COMMANDS } from "./contract.generated.ts"

const commands = new Set<string>(SEALED_ROOM_COMMANDS)
export const protectsArguments = (command: string) => commands.has(command)
export const isMessage = (command: string) => command === "prompt" || command === "follow_up" || command === "steer"

export type RoomTarget = {
  deviceId: string
  accountId: string
  clearedAt?: number
  accessRevision?: string | null
  enc?: boolean
}

/** The captured room key is valid for the original reply even after
 * navigation. Identity and access checks still apply before publishing. */
export type RoomCommandKey = { key: CryptoKey; current: () => boolean }
export type RoomCommandKeyOf = (room: string) => Promise<RoomCommandKey | null>

type Body = ExpectedSession & {
  type: "room.command"
  room: string
  command: string
  binding: string
  dedupeKey: string
  args: Record<string, unknown>
}
type Request = Pick<Body, "room" | "command" | "dedupeKey" | "args"> & { target: RoomTarget }

const encoder = new TextEncoder()
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value)

export const keyUnavailable = () => new RelayError("crypto_required", t("Waiting for this session’s encryption key. Reconnect or check your identity in Settings."))

function contentOf(input: Request, binding: string) {
  const { room, command, target, dedupeKey, args } = input
  const body: Body = { type: "room.command", room, command, binding, dedupeKey, ...expectedSession(target), args }
  return JSON.stringify(body)
}

function envelope(command: string, args: Record<string, unknown>, binding: string, ct: string) {
  return { enc: 1, binding, ct, ...(isMessage(command) && { cid: args.cid }) }
}

/** Exact UTF-8 size without allocating a second copy of a large image.
 * The encrypted bytes include a 12-byte nonce and a 16-byte GCM tag. */
export function sealedFrameBytes(input: Request, frame: (args: Record<string, unknown>) => string) {
  const binding = "0".repeat(32)
  const plain = encoder.encode(contentOf(input, binding)).length
  const ct = 4 * Math.ceil((plain + 28) / 3)
  if (plain > DATA_LIMITS.roomCommandBytes || ct > DATA_LIMITS.roomCommandCtMax) return Infinity
  return encoder.encode(frame(envelope(input.command, input.args, binding, ""))).length + ct
}

export async function protectRoomCommand(input: Request, keyOf: RoomCommandKeyOf) {
  const binding = randomBinding()
  const { command, room, args } = input
  if (isMessage(command) && !validPromptArgs(command, args)) {
    throw new RelayError("bad_args", t("Message not sent. Review the draft and settings before sending."))
  }
  // Serialize before the first await so an editor changing in flight cannot
  // modify either the sealed contents or the correlation identifier.
  let body: string
  try { body = contentOf(input, binding) } catch { throw new RelayError("bad_args", t("Request failed")) }
  if (encoder.encode(body).length > DATA_LIMITS.roomCommandBytes) throw new RelayError("payload_too_large", t("This change is too large."))
  const header = envelope(command, args, binding, "")
  const owner = await keyOf(room)
  if (!owner?.current()) throw keyUnavailable()
  const ct = await sealCtText(owner.key, body)
  if (!ct || !owner.current()) throw keyUnavailable()
  const open = async (reply: unknown): Promise<{ data: unknown } | null> => {
    if (!owner.current() || !record(reply) || reply.enc !== 1 || reply.binding !== binding ||
        Object.keys(reply).length !== 3 || typeof reply.ct !== "string" || !reply.ct ||
        reply.ct.length > DATA_LIMITS.roomCommandCtMax) return null
    const bytes = await openSealed(owner.key, reply.ct)
    if (!bytes || bytes.length > DATA_LIMITS.roomCommandBytes || !owner.current()) return null
    let result: unknown
    try { result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) } catch { return null }
    if (!record(result) || Object.keys(result).length !== 5 || result.type !== "room.result" ||
        result.room !== room || result.command !== command || result.binding !== binding ||
        !Object.hasOwn(result, "data")) return null
    return { data: result.data }
  }
  return { args: { ...header, ct }, current: owner.current, open }
}
