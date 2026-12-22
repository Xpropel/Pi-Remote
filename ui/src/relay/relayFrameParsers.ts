/**
 * Pure frame & payload normalizers extracted from `useRelay.ts`.
 * Zero React dependencies so Node unit tests can exercise every parser directly.
 */
import {
  UNDECRYPTABLE_LABEL,
  UNDECRYPTABLE_TEXT,
  decryptCtText,
  envelopeFromTextField,
  isContentEnvelope,
} from "./contentDecrypt.ts"
import {
  PAIR_CODE_TTL_MS,
  devicePlatformOf,
  firstMessageEncOf,
  parseRooms,
  roomDeviceId,
  samePath,
  type Device,
  type RoomInfo,
  type SessionEntry,
} from "./devices.ts"
import { dialogEventHasSealedFields } from "./dialogCrypto.ts"
import type { InboxEntry } from "./inbox.ts"
import { isRecord, resultText, sessionFileRow } from "./relayHelpers.ts"
import { DEFERRED_EVENT_CAP, type RoomCryptoEntry } from "./relayTypes.ts"
import type { ArchiveMessage, ArchiveSession } from "./sessionArchive.ts"
import { imagesOf } from "./transcript.ts"
import { isEncryptedShellOutputEvent } from "./shellCrypto.ts"

/** Does this streaming event carry a sealed CONTENT envelope (message body material)?
 *  Only these prove the room body itself is encrypted. */
export function eventHasContentEnvelope(event: Record<string, unknown>): boolean {
  if (isContentEnvelope(event.message) || isContentEnvelope(event.text)) return true
  if (isContentEnvelope(event.args) || isContentEnvelope(event.result) || isContentEnvelope(event.partialResult)) return true
  if (isEncryptedShellOutputEvent(event)) return true
  const inner = event.assistantMessageEvent
  if (isRecord(inner)) {
    if (typeof inner.ct === "string") return true
    if (envelopeFromTextField(inner.delta) || envelopeFromTextField(inner.content)) return true
  }
  return false
}

/** Does this streaming event carry any sealed field? (detection only; decryption happens in the chain) */
export function eventHasSealedFields(event: Record<string, unknown>): boolean {
  if (eventHasContentEnvelope(event)) return true
  if (dialogEventHasSealedFields(event)) return true
  return false
}

/** Whether a `session_archive` payload contains any sealed blob / per-message ct / envelope firstMessage. */
export function isSealedArchiveSession(session: ArchiveSession): boolean {
  return (
    (session.enc === 1 && typeof session.ct === "string") ||
    session.messages.some((m) => m.enc === 1 && typeof m.ct === "string") ||
    firstMessageEncOf(session.firstMessage) !== null
  )
}

/**
 * Decrypt a `session_archive` payload under the account ACK.
 * Handles whole-body sealed `session.ct`, per-message `message.ct`, and an
 * encrypted `firstMessage` preview. Failed opens substitute the standard
 * undecryptable placeholder so ciphertext never leaks into archive views.
 */
export async function decryptArchiveSessionPayload(
  session: ArchiveSession,
  ackKey: CryptoKey | null,
  subtle?: SubtleCrypto,
): Promise<ArchiveSession> {
  let messages: ArchiveMessage[] | null = null
  if (session.enc === 1 && typeof session.ct === "string") {
    const text = ackKey ? await decryptCtText(ackKey, session.ct, subtle) : null
    if (text !== null) {
      try {
        const parsed: unknown = JSON.parse(text)
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as { messages?: unknown }).messages)
            ? (parsed as { messages: unknown[] }).messages
            : null
        if (list) {
          messages = list.filter(
            (m): m is ArchiveMessage => !!m && typeof m === "object" && typeof (m as ArchiveMessage).text === "string",
          )
        }
      } catch {
        messages = null
      }
    }
    if (!messages) {
      messages = [{ id: "undecryptable", role: "assistant", text: UNDECRYPTABLE_TEXT }]
    }
  } else {
    messages = []
    for (const message of session.messages) {
      if (message.enc === 1 && typeof message.ct === "string") {
        const text = ackKey ? await decryptCtText(ackKey, message.ct, subtle) : null
        messages.push({ id: message.id, role: message.role, text: text ?? UNDECRYPTABLE_TEXT, timestamp: message.timestamp })
      } else {
        messages.push(message)
      }
    }
  }
  let firstMessage = session.firstMessage ?? null
  const firstEnc = firstMessageEncOf(session.firstMessage)
  if (firstEnc) {
    const text = ackKey ? await decryptCtText(ackKey, firstEnc, subtle) : null
    firstMessage = text ?? UNDECRYPTABLE_LABEL
  }
  return { ...session, messages, firstMessage, enc: undefined, ct: undefined }
}

/** Normalize an incoming `content_key_grant` wire frame for `ViewerIdentityCore.acceptAckGrant`. */
export function parseContentKeyGrantMsg(msg: Record<string, unknown>) {
  const blob =
    msg.blob && typeof msg.blob === "object" && !Array.isArray(msg.blob)
      ? (msg.blob as { nonce?: unknown; ct?: unknown })
      : { nonce: msg.nonce, ct: msg.ct }
  return {
    to: typeof msg.to === "string" ? msg.to : undefined,
    from: typeof msg.from === "string" ? msg.from : "",
    fromBoxPub:
      typeof msg.fromBoxPub === "string"
        ? msg.fromBoxPub
        : typeof msg.boxPub === "string"
          ? msg.boxPub
          : "",
    accountId: typeof msg.accountId === "string" ? msg.accountId : undefined,
    blob,
  }
}

/** Normalize an incoming `content_key_request` wire frame. */
export function parseContentKeyRequestMsg(msg: Record<string, unknown>, fallbackAccountId: string) {
  return {
    fromFp: typeof msg.from === "string" ? msg.from : "",
    fromBoxPub: typeof msg.fromBoxPub === "string" ? msg.fromBoxPub : "",
    account: typeof msg.accountId === "string" && msg.accountId ? msg.accountId : fallbackAccountId,
  }
}

/** Extract conflicting ACK fingerprints from a `key_mismatch` error frame. */
export function parseKeyMismatchFps(raw: unknown): string[] | null {
  const fps = Array.isArray(raw) ? raw.filter((fp): fp is string => typeof fp === "string") : []
  return fps.length > 1 ? fps : null
}

/** Substitute decrypted firstMessage previews & sealed waiting/prompt titles into room rows. */
export function applyDecryptedPreviewsToRooms(
  rooms: RoomInfo[],
  decryptedPreviews: ReadonlyMap<string, string>,
): RoomInfo[] {
  if (!decryptedPreviews.size) return rooms
  return rooms.map((room) => {
    let next = room
    if (room.firstMessageEnc && decryptedPreviews.has(room.firstMessageEnc)) {
      next = { ...next, firstMessage: decryptedPreviews.get(room.firstMessageEnc) ?? room.firstMessage }
    }
    if (room.waiting?.some((waiting) => waiting.titleEnc && decryptedPreviews.has(waiting.titleEnc))) {
      next = {
        ...next,
        waiting: room.waiting.map((waiting) =>
          waiting.titleEnc && decryptedPreviews.has(waiting.titleEnc)
            ? { ...waiting, title: decryptedPreviews.get(waiting.titleEnc) ?? waiting.title }
            : waiting,
        ),
      }
    }
    if (room.waitingPrompt?.titleEnc && decryptedPreviews.has(room.waitingPrompt.titleEnc)) {
      next = {
        ...next,
        waitingPrompt: { ...room.waitingPrompt, title: decryptedPreviews.get(room.waitingPrompt.titleEnc) ?? room.waitingPrompt.title },
      }
    }
    return next
  })
}

/** Substitute decrypted sealed titles into inbox entries. */
export function applyDecryptedPreviewsToInbox(
  inbox: InboxEntry[],
  decryptedPreviews: ReadonlyMap<string, string>,
): InboxEntry[] {
  if (!decryptedPreviews.size) return inbox
  return inbox.map((entry) =>
    entry.titleEnc && decryptedPreviews.has(entry.titleEnc)
      ? { ...entry, title: decryptedPreviews.get(entry.titleEnc) ?? entry.title }
      : entry,
  )
}

/** Substitute decrypted firstMessage previews into per-device session manifests. */
export function applyDecryptedPreviewsToSessions(
  sessionsByDevice: Record<string, SessionEntry[]>,
  decryptedPreviews: ReadonlyMap<string, string>,
): Record<string, SessionEntry[]> {
  if (!decryptedPreviews.size) return sessionsByDevice
  let changed = false
  const next: Record<string, SessionEntry[]> = {}
  for (const [deviceId, list] of Object.entries(sessionsByDevice)) {
    next[deviceId] = list.map((session) => {
      if (session.firstMessageEnc && decryptedPreviews.has(session.firstMessageEnc)) {
        changed = true
        return { ...session, firstMessage: decryptedPreviews.get(session.firstMessageEnc) ?? session.firstMessage }
      }
      return session
    })
  }
  return changed ? next : sessionsByDevice
}

/** Apply a `room_waiting` frame to the current room roster. */
export function patchRoomWaiting(
  rooms: RoomInfo[],
  waitingRoom: string,
  waiting: unknown,
  waitingPrompt: unknown,
): RoomInfo[] {
  const [patched] = parseRooms([{ id: waitingRoom, online: true, waiting, waitingPrompt }])
  return rooms.map((room) =>
    room.id === waitingRoom
      ? { ...room, waiting: patched?.waiting ?? [], waitingPrompt: patched?.waitingPrompt ?? null }
      : room,
  )
}

/** Mark one room offline & idle inside the room roster. */
export function patchRoomOffline(rooms: RoomInfo[], offlineId: string): RoomInfo[] {
  return rooms.map((room) => (room.id === offlineId ? { ...room, online: false, busy: false } : room))
}

/** Parse `"turn:<roomId>:<at>"` keys from `inbox_update.removed`. */
export function parseRemovedTurnKeys(removed: readonly string[]): Array<{ roomId: string; at: number }> {
  const out: Array<{ roomId: string; at: number }> = []
  for (const key of removed) {
    if (!key.startsWith("turn:")) continue
    const cut = key.lastIndexOf(":")
    const at = cut > 0 ? Number(key.slice(cut + 1)) : NaN
    const roomId = cut > 0 ? key.slice("turn:".length, cut) : ""
    if (!roomId || !Number.isFinite(at)) continue
    out.push({ roomId, at })
  }
  return out
}

/** Hold a snapshot frame on a waiting-ack room crypto entry without letting an empty frame displace a populated one. */
export function deferSnapshotInEntry(entry: RoomCryptoEntry, msg: Record<string, unknown>): void {
  const held = entry.deferred
  const heldCount = held?.snapshot && Array.isArray(held.snapshot.messages) ? held.snapshot.messages.length : -1
  const thisCount = Array.isArray(msg.messages) ? msg.messages.length : 0
  if (held?.snapshot && thisCount < heldCount) return
  entry.deferred = { snapshot: msg, events: held?.events ?? [] }
}

/** Hold one room_event behind a pending ACK grant with bounded cap (evicting oldest streaming delta first). */
export function deferEventInEntry(entry: RoomCryptoEntry, msg: Record<string, unknown>, cap = DEFERRED_EVENT_CAP): void {
  if (!entry.deferred) entry.deferred = { snapshot: null, events: [] }
  const events = entry.deferred.events
  if (events.length >= cap) {
    const deltaAt = events.findIndex((frame) => isRecord(frame.event) && frame.event.type === "message_update")
    if (deltaAt < 0) return
    events.splice(deltaAt, 1)
  }
  events.push(msg)
}

export type AutoSwitchDecision =
  | { kind: "wait-offline" }
  | { kind: "ambiguous" }
  | { kind: "switch"; room: RoomInfo }
  | { kind: "none" }

/**
 * Decide whether an offline current room should auto-follow a same-cwd online
 * replacement room in `room_list` (handles session switches, forks, clones, and
 * multiple concurrent pi processes in the same directory).
 */
export function pickAutoSwitchRoom(input: {
  list: readonly RoomInfo[]
  devices: readonly Device[]
  deviceId?: string | null
  currentRoomId: string
  cwd: string | null | undefined
  pendingSwitch: boolean
  expectedRoomId: string | null
  expectedSessionFile: string | null
  knownRoomIds: ReadonlySet<string>
}): AutoSwitchDecision {
  const { list, devices, currentRoomId, cwd, pendingSwitch, expectedRoomId, expectedSessionFile, knownRoomIds } = input
  if (pendingSwitch && expectedRoomId) return { kind: "wait-offline" }
  const candidates = list.filter(
    (room) =>
      room.online &&
      !!cwd &&
      (!input.deviceId || roomDeviceId(room) === input.deviceId) &&
      samePath(room.cwd, cwd, devicePlatformOf(devices, roomDeviceId(room))) &&
      room.id !== currentRoomId,
  )
  const allowKnownSole = !pendingSwitch || !!expectedSessionFile
  const expected = expectedRoomId ? candidates.find((room) => room.id === expectedRoomId) : undefined
  const sole = allowKnownSole && candidates.length === 1 ? candidates[0] : undefined
  const fresh = candidates.find((room) => !knownRoomIds.has(room.id))
  if (pendingSwitch && !expected && !fresh && !sole) return { kind: "wait-offline" }
  const switched = expected || sole || fresh || (expectedSessionFile ? candidates.find((room) => room.id !== currentRoomId) : undefined)
  if (!switched) return { kind: "none" }
  if (candidates.length > 1 && !expected && !fresh && !sole) return { kind: "ambiguous" }
  return { kind: "switch", room: switched }
}

/** Extract normalized session switch metadata from `new_session` / `switch_session` / `fork` / `clone` replies. */
export function parseSwitchCommandReply(data: unknown): {
  cancelled: boolean
  nextFile: string
  nextRoomId: string
} | null {
  if (!isRecord(data)) return null
  if (data.cancelled === true) return { cancelled: true, nextFile: "", nextRoomId: "" }
  const nextFile = typeof data.sessionFile === "string" && data.sessionFile ? data.sessionFile.replace(/\\/g, "/") : ""
  const nextRoomId = typeof data.sessionId === "string" && data.sessionId ? data.sessionId.trim() : ""
  return { cancelled: false, nextFile, nextRoomId }
}

/** Extract normalized metadata from `rename_session_file` replies. */
export function parseRenameFileReply(data: unknown, fallbackName: string) {
  const rec = isRecord(data) ? data : {}
  return {
    actual: typeof rec.name === "string" && rec.name ? rec.name : fallbackName,
    changedId: typeof rec.id === "string" ? rec.id : "",
    row: sessionFileRow(rec.session),
  }
}

/** Extract normalized metadata from `pair_create` replies. */
export function parsePairCreateReply(data: unknown, now = Date.now()): { code: string; expiresAt: number; pairRef?: string } | null {
  const rec = isRecord(data) ? data : {}
  if (typeof rec.code !== "string" || !rec.code) return null
  return {
    ...(typeof rec.pairRef === "string" && /^[0-9a-f-]{36}$/.test(rec.pairRef) ? { pairRef: rec.pairRef } : {}),
    code: rec.code,
    expiresAt: typeof rec.expiresAt === "number" ? rec.expiresAt : now + PAIR_CODE_TTL_MS,
  }
}

/** Extract readable error detail from an assistant `message_update` error payload. */
export function extractStreamErrorDetail(failure: unknown): string {
  if (typeof failure === "string") return failure
  if (isRecord(failure) && typeof failure.errorMessage === "string") return failure.errorMessage
  return ""
}

/** Map `ext_notify.level` to the notice stack level. */
export function normalizeExtNotifyLevel(level: unknown): "warning" | "error" | "info" {
  if (level === "warning") return "warning"
  if (level === "error") return "error"
  return "info"
}

/** Build the transcript patch for a `tool_execution_end` event. */
export function toolExecutionEndPatch(event: Record<string, unknown>) {
  return {
    name: String(event.toolName || ""),
    outputText: resultText(event.result),
    state: (event.isError ? "output-error" : "output-available") as "output-error" | "output-available",
    images: imagesOf(isRecord(event.result) ? event.result.content : undefined),
    errorText: event.isError ? resultText(event.result) : undefined,
  }
}
