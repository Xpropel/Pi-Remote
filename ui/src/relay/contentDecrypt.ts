/**
 * Content decryption for crypto Phase 3 (design 4.1, tier b): the viewer
 * side of the shared envelope. Pure WebCrypto, no React; the subtle handle
 * is injectable so node --test can drive it with the platform WebCrypto
 * and cross-check it against a node:crypto counterpart.
 *
 * Pinned constructions (shared with the extension and the relay store):
 *   envelope = { enc: 1, role?, h?, ct }
 *   ct       = base64( nonce(12) || AES-256-GCM(key, plaintext) || tag(16) )
 * Message envelopes are keyed by the per-room RCK. The RCK itself travels
 * as rckWrap = base64( nonce(12) || AES-256-GCM(ACK, RCK) || tag(16) ),
 * delivered in the snapshot frame's keyInfo. Session firstMessage
 * previews and sessionArchive payloads use the same ct construction keyed
 * by the ACK directly, with UTF-8 text as the plaintext.
 *
 * Raw key bytes never leave this module's unwrap call: the ACK arrives as
 * a non-extractable CryptoKey (viewerIdentity.ackCryptoKey) and RCKs are
 * imported non-extractable and held in memory only.
 */
import { isCid } from "./protocol.ts"
import { DATA_LIMITS } from "./data/contract.generated.ts"
import { base64ToBytes, bytesToBase64 } from "./viewerIdentity.ts"
import type { AgentMessage, AssistantEvent } from "./transcript.ts"
import { t } from "../i18n/index.ts"

export interface ContentEnvelope {
  enc: 1
  ct: string
  role?: string
  h?: string
  [key: string]: unknown
}

/** A value is a content envelope when it carries enc:1 and a string ct. */
export function isContentEnvelope(value: unknown): value is ContentEnvelope {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { enc?: unknown }).enc === 1 &&
    typeof (value as { ct?: unknown }).ct === "string"
  )
}

const GCM_NONCE_BYTES = 12
const GCM_TAG_BYTES = 16
/** Room content keys are 32-byte AES-256 keys (design 2.2). */
export const ROOM_KEY_BYTES = 32

function defaultSubtle(subtle?: SubtleCrypto): SubtleCrypto {
  return subtle ?? globalThis.crypto.subtle
}

function splitSealed(ctB64: string): { iv: Uint8Array; data: Uint8Array } | null {
  const bytes = base64ToBytes(ctB64)
  // Image-only prompts echo an authenticated empty string: nonce plus
  // tag, with no payload bytes. Still authenticate the tag in openSealed.
  if (!bytes || bytes.length < GCM_NONCE_BYTES + GCM_TAG_BYTES) return null
  return { iv: bytes.subarray(0, GCM_NONCE_BYTES), data: bytes.subarray(GCM_NONCE_BYTES) }
}

/** AES-GCM open of one sealed blob under key; null on any failure (never throws). */
export async function openSealed(key: CryptoKey, ctB64: string, subtle?: SubtleCrypto): Promise<Uint8Array | null> {
  const sealed = splitSealed(ctB64)
  if (!sealed) return null
  try {
    const plain = await defaultSubtle(subtle).decrypt(
      { name: "AES-GCM", iv: sealed.iv as BufferSource },
      key,
      sealed.data as BufferSource,
    )
    return new Uint8Array(plain)
  } catch {
    return null
  }
}

/** Decrypt an envelope whose plaintext is a JSON object (a message). */
export async function decryptEnvelopeJson(
  key: CryptoKey,
  ctB64: string,
  subtle?: SubtleCrypto,
): Promise<Record<string, unknown> | null> {
  const plain = await openSealed(key, ctB64, subtle)
  if (!plain) return null
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Decrypt a ct whose plaintext is UTF-8 text (streaming deltas, ACK-level text envelopes). */
export async function decryptCtText(key: CryptoKey, ctB64: string, subtle?: SubtleCrypto): Promise<string | null> {
  const plain = await openSealed(key, ctB64, subtle)
  return plain ? new TextDecoder().decode(plain) : null
}

/**
 * Seal UTF-8 text into a bare ct (base64( nonce(12) || AES-256-GCM(key,
 * text) || tag(16) )) -- the exact counterpart of decryptCtText and of
 * the device bridge's encryptTextCt. Used for dialog answers under the
 * room RCK (crypto.dialog): the wire fields valueEnc / valuesEnc /
 * noteEnc are bare ct strings, not envelope objects. Null on failure.
 */
export async function sealCtText(key: CryptoKey, text: string, subtle?: SubtleCrypto): Promise<string | null> {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(GCM_NONCE_BYTES))
  try {
    const ct = new Uint8Array(
      await defaultSubtle(subtle).encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, key, new TextEncoder().encode(text) as BufferSource),
    )
    const blob = new Uint8Array(nonce.length + ct.length)
    blob.set(nonce, 0)
    blob.set(ct, nonce.length)
    return bytesToBase64(blob)
  } catch {
    return null
  }
}

/** A snapshot frame's keyInfo: the room's RCK wrap + the ACK fingerprint it belongs to. */
export interface SnapshotKeyInfo {
  ackFp: string
  rckWrap: string
}

/**
 * Extract the keyInfo a snapshot frame carries, or null when it carries
 * no usable one (missing, not an object, mistyped fields, empty wrap).
 * A pure function of the frame alone: it deliberately never consults
 * per-room state, so callers can -- and must -- run it before any
 * state-based shortcut (a room pre-flagged enc by a roster has no keyInfo
 * yet, but its snapshots are exactly where the keyInfo arrives).
 */
export function snapshotKeyInfoOf(frame: unknown): SnapshotKeyInfo | null {
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) return null
  const keyInfo = (frame as { keyInfo?: unknown }).keyInfo
  if (!keyInfo || typeof keyInfo !== "object" || Array.isArray(keyInfo)) return null
  const { ackFp, rckWrap } = keyInfo as { ackFp?: unknown; rckWrap?: unknown }
  if (typeof ackFp !== "string" || typeof rckWrap !== "string" || !rckWrap) return null
  return { ackFp, rckWrap }
}

/**
 * Unwrap a room key: rckWrap is the raw RCK sealed under the account ACK.
 * The result is a non-extractable CryptoKey. Usages include "encrypt"
 * because the viewer is a legitimate sealer under the room key too:
 * dialog answers (crypto.dialog, (b+)) are sealed with it, the mirror of
 * the bridge opening them on the device. Decrypt-only would make the
 * first viewer-side seal under an RCK impossible.
 */
export async function unwrapRoomKey(ackKey: CryptoKey, rckWrapB64: string, subtle?: SubtleCrypto): Promise<CryptoKey | null> {
  const raw = await openSealed(ackKey, rckWrapB64, subtle)
  if (!raw || raw.length !== ROOM_KEY_BYTES) return null
  try {
    return await defaultSubtle(subtle).importKey("raw", raw as BufferSource, { name: "AES-GCM" }, false, ["decrypt", "encrypt"])
  } catch {
    return null
  }
}

/**
 * Seal raw room-key bytes under an ACK key -- the symmetric counterpart
 * of unwrapRoomKey (Phase 4 slice R-1; the web side previously had
 * unwrap only). Produces the same rckWrap shape the extension's
 * wrapRoomKey produces: base64( nonce(12) || AES-256-GCM(ACK, RCK) ||
 * tag(16) ). Only exactly-32-byte input seals; anything else returns
 * null rather than a wrap no peer could ever open.
 */
export async function sealRoomKey(ackKey: CryptoKey, rckRaw: Uint8Array, subtle?: SubtleCrypto): Promise<string | null> {
  if (!rckRaw || rckRaw.length !== ROOM_KEY_BYTES) return null
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(GCM_NONCE_BYTES))
  try {
    const ct = new Uint8Array(
      await defaultSubtle(subtle).encrypt({ name: "AES-GCM", iv: nonce as BufferSource }, ackKey, rckRaw as BufferSource),
    )
    const blob = new Uint8Array(nonce.length + ct.length)
    blob.set(nonce, 0)
    blob.set(ct, nonce.length)
    return bytesToBase64(blob)
  } catch {
    return null
  }
}

/** Bound the single-key and rotation caches independently. A changed
 * wrapper or fingerprint uses a new entry, while concurrent requests
 * for the same room reuse the pending promise. */
const ROOM_KEY_CACHE_LIMIT = 128
type KeyResult = Promise<CryptoKey | null>

function rememberKey(cache: Map<string, KeyResult>, id: string, value: KeyResult) {
  cache.delete(id)
  cache.set(id, value)
  if (cache.size > ROOM_KEY_CACHE_LIMIT) cache.delete(cache.keys().next().value!)
}

export class RoomKeyCache {
  private readonly entries = new Map<string, Promise<CryptoKey | null>>()
  private readonly candidateEntries = new Map<string, Promise<CryptoKey | null>>()

  roomKey(roomId: string, ackFp: string, rckWrap: string, ackKey: CryptoKey, subtle?: SubtleCrypto): Promise<CryptoKey | null> {
    const cacheKey = `${roomId}\n${ackFp}\n${rckWrap}`
    let pending = this.entries.get(cacheKey)
    if (!pending) {
      pending = unwrapRoomKey(ackKey, rckWrap, subtle)
    }
    rememberKey(this.entries, cacheKey, pending)
    return pending
  }

  /**
   * Resolve a room key by trying ACK candidates in order (Phase 4 slice
   * R-1 dual-key selection): during a rotation window a wrap may still
   * be sealed under the previous ACK, so the caller passes the ordered
   * candidates (fingerprint-matched first, then current, then previous
   * -- see ViewerIdentityCore.ackKeyCandidates) and the first one that
   * opens the wrap wins. The outcome is a fact about (roomId, rckWrap)
   * alone -- the RCK is the same whichever candidate opened it -- so it
   * is cached under that pair, independently of the per-key cache.
   */
  roomKeyFromCandidates(
    roomId: string,
    rckWrap: string,
    ackKeys: readonly CryptoKey[],
    subtle?: SubtleCrypto,
  ): Promise<CryptoKey | null> {
    const cacheKey = `${roomId}\n${rckWrap}`
    let pending = this.candidateEntries.get(cacheKey)
    if (!pending) {
      pending = (async () => {
        for (const ackKey of ackKeys) {
          const key = await unwrapRoomKey(ackKey, rckWrap, subtle)
          if (key) return key
        }
        return null
      })()
      // Missing candidates are temporary. A later grant can make a
      // previous miss usable. Never keep a negative result across grants.
      const request = pending
      void request.then(result => {
        if (!result && this.candidateEntries.get(cacheKey) === request) this.candidateEntries.delete(cacheKey)
      }, () => {
        if (this.candidateEntries.get(cacheKey) === request) this.candidateEntries.delete(cacheKey)
      })
    }
    rememberKey(this.candidateEntries, cacheKey, pending)
    return pending
  }

  forget(rooms: ReadonlySet<string>) {
    for (const cache of [this.entries, this.candidateEntries]) {
      for (const key of cache.keys()) {
        if (rooms.has(key.slice(0, key.indexOf("\n")))) cache.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
    this.candidateEntries.clear()
  }
}

/** Placeholder copy for an entry that cannot be decrypted (design 4.1). */
export const UNDECRYPTABLE_LABEL = t("Unable to decrypt")
export const UNDECRYPTABLE_TEXT = t("This message couldn't be decrypted (content key mismatch or ciphertext corrupted)")

/**
 * Placeholder copy for an entry that was never even attempted: the room
 * key itself is missing on this viewer (no ACK held, or the snapshot's
 * wrap would not open under it), so nothing about this ciphertext is
 * known to be wrong. The corruption wording above is reserved for
 * entries that fail to open while the room key IS present; a missing
 * key must read as "locked, waiting for a key", never as damage.
 */
export const KEY_MISSING_LABEL = t("Encrypted")
export const KEY_MISSING_TEXT = t("This message is encrypted; this device doesn't have a content key to open it yet")

/** The message a not-yet-keyed envelope degrades to (same shapes as undecryptableMessage). */
export function keyMissingMessage(role?: string): AgentMessage {
  if (role === "assistant") return { role: "assistant", content: [{ type: "text", text: KEY_MISSING_TEXT }] }
  if (role === "user") return { role: "user", content: KEY_MISSING_TEXT }
  return { role: "custom", customType: KEY_MISSING_LABEL, content: KEY_MISSING_TEXT }
}

/**
 * The message a failed envelope degrades to. user/assistant keep their
 * role so live-bubble replacement and grouping behave as with a real
 * message; every other role becomes a custom note in the same slot. The
 * entry is never dropped and the room never blanks (design 4.1).
 */
export function undecryptableMessage(role?: string): AgentMessage {
  if (role === "assistant") return { role: "assistant", content: [{ type: "text", text: UNDECRYPTABLE_TEXT }] }
  if (role === "user") return { role: "user", content: UNDECRYPTABLE_TEXT }
  return { role: "custom", customType: UNDECRYPTABLE_LABEL, content: UNDECRYPTABLE_TEXT }
}

export interface DecryptBatchResult {
  messages: AgentMessage[]
  failures: number
  cancelled?: true
}

// Open each item exactly once. Remote echoes contain the prompt verbatim,
// including when the prompt itself is a JSON object. Only a stored message
// has a serialized AgentMessage as its body.
async function decryptSnapshotEntry(
  key: CryptoKey,
  item: ContentEnvelope,
  decoder: TextDecoder,
  subtle?: SubtleCrypto,
): Promise<AgentMessage | null> {
  const plain = await openSealed(key, item.ct, subtle)
  if (!plain) return null
  const text = decoder.decode(plain)
  if (item.remote === true) {
    if (item.role !== "user") return null
    return {
      role: "user", remote: true, content: [{ type: "text", text }],
      ...(typeof item.timestamp === "number" && Number.isFinite(item.timestamp) && { timestamp: item.timestamp }),
      ...(typeof item.cid === "string" && item.cid && { cid: item.cid }),
    }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const message = parsed as AgentMessage
    if (!message.role || typeof message.role !== "string" || (item.role && item.role !== message.role)) return null
    return message
  } catch {
    return null
  }
}

/** Decrypt a snapshot in order. Stop between records as soon as its
 * connection, room or selected editor becomes obsolete. Never publish a
 * partially decoded batch. Missing keys and unreadable records have
 * different placeholders, each occupying the original entry's slot. */
export async function decryptSnapshotMessages(
  key: CryptoKey | null,
  messages: readonly unknown[],
  subtle?: SubtleCrypto,
  current?: () => boolean,
): Promise<DecryptBatchResult> {
  const out: AgentMessage[] = []
  const decoder = new TextDecoder()
  let failures = 0
  for (const item of messages) {
    if (current && !current()) return { messages: [], failures: 0, cancelled: true }
    if (!isContentEnvelope(item)) {
      out.push(item as AgentMessage)
      continue
    }
    const message = key ? await decryptSnapshotEntry(key, item, decoder, subtle) : null
    if (message) out.push(message)
    else {
      failures++
      out.push(key ? undecryptableMessage(item.role) : keyMissingMessage(item.role))
    }
  }
  if (current && !current()) return { messages: [], failures: 0, cancelled: true }
  return { messages: out, failures }
}

/**
 * Decrypt the sealed text of one streaming assistant event (message_update
 * payload). Returns the event with plaintext restored, or null when a
 * sealed field cannot be opened: a delta that cannot be decrypted must
 * not reach the live bubble (the authoritative message_end envelope
 * settles the message instead). Events without sealed fields pass
 * through by reference, so plaintext streaming is untouched.
 */
export async function decryptAssistantEvent(
  key: CryptoKey,
  event: AssistantEvent & Record<string, unknown>,
  subtle?: SubtleCrypto,
): Promise<(AssistantEvent & Record<string, unknown>) | null> {
  // v5 carries live text/thinking fragments directly in delta and
  // authoritative end values in ct. Never interpret arbitrary text that
  // happens to look like a JSON envelope as a protocol field.
  if (event.enc !== 1) return null
  const live = event.type === "text_delta" || event.type === "thinking_delta"
  const ct = live ? event.delta : event.ct
  if (typeof ct !== "string" || (live ? event.ct !== undefined : event.delta !== undefined)) return null
  const text = await decryptCtText(key, ct, subtle)
  if (text === null) return null
  const out = { ...event }
  delete out.ct
  delete out.enc
  if (event.type === "toolcall_end") {
    try {
      const parsed: unknown = JSON.parse(text)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
      out.toolCall = parsed as AssistantEvent["toolCall"]
    } catch { return null }
  } else if (event.type === "text_end" || event.type === "thinking_end") {
    out.content = text
  } else {
    out.delta = text
  }
  return out
}

export interface RoomEventDecryptResult {
  /** The event with plaintext restored; envelope slots that failed hold placeholders. */
  event: Record<string, unknown>
  /** Sealed fields that failed to open (message/delta/tool payloads). */
  failures: number
  /** True when the whole event must be dropped (an undecryptable streaming delta). */
  drop: boolean
}

/** Bind the short-lived receipt to this exact room, client id and
 * ciphertext. A corrupted tag must never settle a same-text prompt. */
async function verifiedDelivery(key: CryptoKey, room: string, envelope: ContentEnvelope, cid: unknown,
  delivery: unknown, subtle?: SubtleCrypto) {
  if (!room || !isCid(cid) || envelope.role !== "user" || !isContentEnvelope(delivery) ||
      Object.keys(delivery).length !== 2 || !delivery.ct.length || delivery.ct.length > DATA_LIMITS.messageDeliveryCtMax ||
      /[^A-Za-z0-9+/=]/.test(delivery.ct)) return false
  const bytes = await openSealed(key, delivery.ct, subtle)
  if (!bytes || bytes.length > DATA_LIMITS.messageDeliveryBytes) return false
  try {
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    if (!body || Object.keys(body).length !== 4 || body.type !== "message.delivery" ||
        body.room !== room || body.cid !== cid || typeof body.bodyHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(body.bodyHash)) return false
    const digest = await defaultSubtle(subtle).digest("SHA-256", new TextEncoder().encode(envelope.ct))
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") === body.bodyHash
  } catch { return false }
}

/**
 * Decrypt one room_event payload for an enc room before it reaches the
 * transcript reducer: message_start / message_end envelopes become real
 * messages (or in-place placeholders), streaming deltas are decrypted,
 * remote_message text envelopes become text, and tool_execution payloads
 * (args / result / partialResult) decrypt when they arrive as envelopes.
 * Fields that are not envelopes pass through untouched.
 */
export async function decryptRoomEvent(
  key: CryptoKey | null,
  event: Record<string, unknown>,
  subtle?: SubtleCrypto,
  owner?: { room: string; encrypted: boolean },
): Promise<RoomEventDecryptResult> {
  // Remote queue content, edits and the revision they describe must
  // travel together. A malformed update cannot clear a local edit.
  const invalid = (): RoomEventDecryptResult => ({ event: { type: event.type }, failures: 1, drop: true })
  // Resuming an authorized live reply is different from repairing an
  // existing plaintext bubble. Only the sealed path may start one.
  if (event.type === "live_preview" && event.resume === true) {
    const pack = event.message
    if (!owner?.encrypted || !owner.room || !key || !isContentEnvelope(pack) ||
        pack.role !== "assistant" || pack.ct.length > DATA_LIMITS.livePreviewCtMax) return invalid()
    const message = await decryptEnvelopeJson(key, pack.ct, subtle)
    if (!message || message.role !== "assistant" || message.stopReason !== "pending" ||
        !Number.isSafeInteger(message.timestamp) || Number(message.timestamp) <= 0 ||
        !Array.isArray(message.content) || !message.content.length) return invalid()
    return { event: { type: event.type, resume: true, message, ...(event.partial === true && { partial: true }) },
      failures: 0, drop: false }
  }
  if (event.type === "ext_status" && (event.textEnc !== undefined || owner?.encrypted)) {
    const safe = { type: event.type, at: event.at, tap: event.tap, switches: event.switches, statuses: {}, widgets: [] }
    // Switches are public state. Never apply cleartext substitutes for
    // a protected widget, including when an extension status is clipped.
    const sealed = event.textEnc
    const privateStatus = owner?.room && key && isContentEnvelope(sealed) && sealed.ct.length <= 256 * 1024
      ? await decryptEnvelopeJson(key, sealed.ct, subtle) : null
    if (!privateStatus || privateStatus.type !== event.type || privateStatus.room !== owner?.room ||
        !privateStatus.statuses || typeof privateStatus.statuses !== "object" || Array.isArray(privateStatus.statuses) ||
        !Array.isArray(privateStatus.widgets)) {
      return { event: safe, failures: sealed === undefined ? 0 : 1, drop: false }
    }
    if (privateStatus.truncated === true) return { event: { ...safe, truncated: true }, failures: 0, drop: false }
    const { statuses, widgets, title, working } = privateStatus
    return { event: { ...safe, statuses, widgets, title, working }, failures: 0, drop: false }
  }
  if (event.enc === 1 || owner?.encrypted) {
    if (event.type === "remote_queue_state") {
      if (event.enc !== 1 && Array.isArray(event.items) && !event.items.length) return { event, failures: 0, drop: false }
      if (!owner?.room || !key || !isContentEnvelope(event) || event.ct.length > 256 * 1024 ||
          !Number.isSafeInteger(event.rev) || Number(event.rev) < 0) return invalid()
      const queue = await decryptEnvelopeJson(key, event.ct, subtle)
      if (!queue || queue.type !== event.type || queue.room !== owner.room || queue.rev !== event.rev ||
          !Array.isArray(queue.items)) return invalid()
      return { event: { type: event.type, rev: queue.rev, items: queue.items }, failures: 0, drop: false }
    }
    if (event.type === "remote_message") {
      if (!key || !isContentEnvelope(event)) return invalid()
      const text = await decryptCtText(key, event.ct, subtle)
      if (text === null) return invalid()
      return { event: { type: event.type, text, cid: event.cid, at: event.at }, failures: 0, drop: false }
    }
    if (event.type === "bash_execution_update") {
      if (!key || event.enc !== 1 || typeof event.delta !== "string") return invalid()
      const delta = await decryptCtText(key, event.delta, subtle)
      if (delta === null) return invalid()
      return { event: { type: event.type, id: event.id, delta }, failures: 0, drop: false }
    }
  }
  let out: Record<string, unknown> | null = null
  const editable = (): Record<string, unknown> => {
    if (!out) out = { ...event }
    return out
  }
  let failures = 0

  const message = event.message
  if (event.type === "message_end" && owner?.encrypted && !isContentEnvelope(message)) return invalid()
  if (isContentEnvelope(message)) {
    const plain = key ? await decryptEnvelopeJson(key, message.ct, subtle) : null
    if (plain) editable().message = plain
    else {
      failures += 1
      editable().message = key ? undecryptableMessage(message.role) : keyMissingMessage(message.role)
    }
    if (event.type === "message_end" && (event.cid !== undefined || event.delivery !== undefined)) {
      delete editable().delivery
      if (!key || !owner?.encrypted || plain?.role !== "user" ||
          !await verifiedDelivery(key, owner.room, message, event.cid, event.delivery, subtle)) {
        // The body can still be genuine. Render it independently, without
        // clearing a pending message or retry by text or by unbound id.
        delete editable().cid
        if (plain) failures++
      }
    }
  }

  const assistantEvent = event.assistantMessageEvent
  if (assistantEvent && typeof assistantEvent === "object" && !Array.isArray(assistantEvent)) {
    const inner = assistantEvent as AssistantEvent & Record<string, unknown>
    const sealed = inner.enc === 1 || inner.ct !== undefined ||
      (owner?.encrypted && (inner.delta !== undefined || inner.content !== undefined))
    if (sealed) {
      const plain = key ? await decryptAssistantEvent(key, inner, subtle) : null
      if (plain) editable().assistantMessageEvent = plain
      else {
        failures += 1
        return { event: out ?? event, failures, drop: true }
      }
    }
  }

  const text = event.text
  if (isContentEnvelope(text)) {
    const plain = key ? await decryptCtText(key, text.ct, subtle) : null
    if (plain !== null) editable().text = plain
    else {
      failures += 1
      editable().text = key ? UNDECRYPTABLE_TEXT : KEY_MISSING_TEXT
    }
  }

  for (const field of ["args", "result", "partialResult"] as const) {
    const value = event[field]
    if (!isContentEnvelope(value)) continue
    const plain = key ? await decryptEnvelopeJson(key, value.ct, subtle) : null
    if (plain) editable()[field] = plain
    else {
      failures += 1
      editable()[field] = undefined
    }
  }

  return { event: out ?? event, failures, drop: false }
}

/**
 * B-2: is this room event a delivery receipt that may be applied even
 * while the room key is still waiting on a grant? remote_message_delivered
 * and the matching failure/cancellation events settle optimistic bubbles by
 * cid -- they are the ONLY signal that moves a bubble out of "sending".
 * Their enc forms carry no content the room key could open (delivered is
 * {cid, at}; a failure is {cid, h, code, error} -- h is a keyed hash, not
 * an envelope), and the relay assigns them no seq, so applying one early
 * can neither expose plaintext nor disturb the sync chain. Holding them
 * behind a pending grant instead leaves every message this viewer sends
 * into a keyless encrypted room stuck at "sending" forever, even though
 * the device confirmed delivery (and the transcript shows the reply).
 * The check is deliberately narrow and paranoid: the type must be a
 * receipt AND no sealed field may ride along in any slot the decrypt
 * pass would otherwise open -- anything else still waits for the key.
 */
export function isKeylessDeliveryReceipt(event: Record<string, unknown>): boolean {
  if (event.type === "remote_message_unknown") {
    return Object.keys(event).length === 3 && isCid(event.cid) && Number.isSafeInteger(event.at) && Number(event.at) >= 0
  }
  if (event.type !== "remote_message_delivered" && event.type !== "remote_message_failed" && event.type !== "remote_message_canceled") return false
  if (isContentEnvelope(event) || event.delivery !== undefined) return false
  if (isContentEnvelope(event.message) || isContentEnvelope(event.text)) return false
  if (isContentEnvelope(event.args) || isContentEnvelope(event.result) || isContentEnvelope(event.partialResult)) return false
  const inner = event.assistantMessageEvent
  if (inner && typeof inner === "object") return false
  // (b+) dialog-family sealed slots, named explicitly so this module does
  // not have to import dialogCrypto (which imports this module).
  if (event.textEnc !== undefined || event.titleEnc !== undefined || event.messageEnc !== undefined) return false
  if (typeof event.noteEnc === "string" && event.noteEnc) return false
  return true
}
