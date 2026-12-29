/**
 * Offline outbox (design §1.12, §9.1, decision 5): sends while disconnected or device offline enter this page's outbox
 * and flush in order on reconnect; replay failures stay marked failed for retry or cancel.
 *
 * Pure logic with no React dependency (imported directly by node --test): .ts imports with explicit extensions.
 *
 * Client-side ordering complements relay command deduplication and short-lived delivery receipts.
 *  - An entry is claimed once on queued -> replaying; replaying entries are never auto-sent again;
 *  - B-3: command_result only confirms the device accepted the call, so entries move to awaiting (reached device, awaiting pi confirmation);
 *    only remote_message_delivered removes them; remote_message_failed or exceeding OUTBOX_DELIVERY_CONFIRM_MS -> failed (keeps text for retry);
 *  - Fresh flights may belong to another tab. Only expired ones recover as failed (outcome unknown).
 *  - Retry assigns a fresh cid + dedupeKey so the old cid never hits the wire twice.
 */
import type { SendMode } from "../../chat/composerTools.ts"
import { sameOwner, sameSession, sameTarget, type SessionTarget } from "../../relay/sessionTarget.ts"
import { isCid } from "../../relay/protocol.ts"
import { t } from "../../i18n/index.ts"

export const OUTBOX_STORAGE_KEY = "pi_remote_outbox_v1"
export const OUTBOX_DISCARD_KEY = "pi_remote_outbox_discard_v1"
// Local recovery handles deliberately cannot be mistaken for a server
// receipt id. They are stable across tabs and may only be canceled or
// reviewed and replaced with a fresh wire id.
function storageId(value: unknown): value is string {
  return isCid(value) || typeof value === "string" && /^unconfirmed:[A-Za-z0-9_-]{1,128}$/.test(value)
}

const CANCEL_INTENTS_KEY = "pi_remote_outbox_cancels_v1"

/**
 * If the main queue cannot be changed, keep the cancel intent in memory
 * and, when available, in this tab's sessionStorage. No text or tokens.
 * The safe storage adapter catches blocked-storage and quota errors.
 */
export function createOutboxCancellationGuard(store: {
  get(key: string): string | null
  set(key: string, value: string): boolean
  remove(key: string): void
}, shared?: { prefix: string; open: () => StorageLike | null }) {
  const pending = new Set<string>()
  try {
    const raw: unknown = JSON.parse(store.get(CANCEL_INTENTS_KEY) ?? "[]")
    if (Array.isArray(raw)) for (const cid of raw) if (storageId(cid)) pending.add(cid)
  } catch { /* Ignore a corrupt tab-local marker. */ }
  const persist = () => {
    if (pending.size) store.set(CANCEL_INTENTS_KEY, JSON.stringify([...pending]))
    else store.remove(CANCEL_INTENTS_KEY)
  }
  return {
    has(cid: string) {
      if (pending.has(cid)) return true
      try { return !!shared && shared.open()?.getItem(shared.prefix + cid) === "1" }
      catch { return false }
    },
    add(cid: string) {
      if (!storageId(cid)) return
      try { shared?.open()?.setItem(shared.prefix + cid, "1") } catch { /* Retain the tab-local intent. */ }
      pending.add(cid)
      persist()
    },
    delete(cid: string) {
      try { shared?.open()?.removeItem(shared.prefix + cid) } catch { /* Inert after cancellation. */ }
      if (pending.delete(cid)) persist()
    },
    clear() {
      pending.clear()
      persist()
    },
  }
}

/** Reject excess messages before writing to IndexedDB and keep the text in the composer. */
export const OUTBOX_ROOM_MAX = 50
/**
 * B-3: after the command result comes back the message is only known to have
 * reached the device-side extension (it may still sit in the device queue,
 * waiting for the current turn to end). The entry leaves the outbox only when
 * the device confirms pi actually consumed the message
 * (remote_message_delivered). If neither delivered nor failed arrives within
 * this bound, the entry surfaces as failed with unknown=true instead of
 * pretending it was sent. The bound matches the extension's own idle
 * delivery-watch cap (DELIVERY_MAX_WAIT_MS) so both ends give up at roughly
 * the same horizon.
 */
export const OUTBOX_DELIVERY_CONFIRM_MS = 10 * 60 * 1000
/** Covers the command acceptance retry, response deadline and reconnect grace. */
export const OUTBOX_CLAIM_MS = 90_000
/** Max single message length, matching composer COMPOSER_TEXT_MAX */
export const OUTBOX_TEXT_MAX = 100_000
const DEDUPE_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/

export type OutboxStatus = "queued" | "replaying" | "awaiting" | "failed"

/** Structurally compatible with P5.1 PiOutboxItemView (cid / text / status) */
export type OutboxEntry = Partial<SessionTarget> & {
  cid: string
  /** Command frame dedupeKey: relay merges/replays duplicates on channel resend without double execution */
  dedupeKey: string
  roomId: string
  /** Wire payload text (quoted lines already expanded) */
  text: string
  /** Preserve the user’s choice even if another tab replays the item. */
  mode?: SendMode
  /** Enqueue timestamp (ms) */
  at: number
  status: OutboxStatus
  /** Start of a replay attempt. Enqueue time may be hours earlier. */
  claimedAt?: number
  /** Handoff timestamp (ms) while awaiting: command accepted by device, waiting for pi receipt confirmation */
  handedAt?: number
  /** Failure reason */
  error?: string
  /** failed and command may already have executed (no result received): advise checking the session before retrying */
  unknown?: boolean
  /**
   * Replay claimant (per-tab random id; low-risk UI guard for cross-tab claims).
   * Stored in the replay transaction so other tabs'
   * sent/fail/requeue with a different owner cannot clobber it; cleared on recover at load.
   */
  claim?: string
}

export type OutboxState = { readonly byRoom: Readonly<Record<string, readonly OutboxEntry[]>> }

export type OutboxAction =
  /** Enqueue; no-op if cid/dedupeKey already exists in any room or room is full */
  | { type: "enqueue"; target?: SessionTarget; mode?: SendMode; roomId: string; cid: string; dedupeKey: string; text: string; at: number }
  /** Claim for replay: queued -> replaying (at most one in flight per room to preserve order). owner = claiming tab id */
  | { type: "replay"; target?: SessionTarget; roomId: string; cid: string; owner?: string; at?: number }
  /**
   * B-3: command accepted by device (command_result ok) while pi has not yet confirmed receipt: replaying -> awaiting.
   * Entry stays until delivered / delivery-failed / confirm timeout resolves it.
   */
  | { type: "handoff"; roomId: string; cid: string; at: number; owner?: string }
  /**
   * B-3: device confirmed pi consumed the message (remote_message_delivered matched by cid): remove from outbox.
   * Device-side fact so any tab may settle it without checking owner; also accepts failed (late confirmation after sweep timeout).
   */
  | { type: "canceled"; roomId: string; cid: string }
  | { type: "delivered"; roomId: string; cid: string }
  /** B-3: device explicitly reported injection failure (remote_message_failed matched by cid): awaiting / replaying -> failed, keeps text */
  | { type: "delivery-failed"; roomId: string; cid: string; error: string }
  | { type: "delivery-unknown"; roomId: string; cid: string }
  /** B-3: no confirmation within OUTBOX_DELIVERY_CONFIRM_MS after handoff: awaiting -> failed (unknown outcome, keeps text) */
  | { type: "confirm-timeout"; roomId: string; cid: string; error: string }
  /** Replay failed: replaying -> failed in place (only the claimant may release it) */
  | { type: "fail"; roomId: string; cid: string; error: string; unknown?: boolean; owner?: string }
  /** Frame never left the client (disconnected / host offline): replaying -> queued with same cid */
  | { type: "requeue"; roomId: string; cid: string; owner?: string }
  /** User retry: failed -> queued with fresh cid + dedupeKey */
  | { type: "retry"; reviewed?: boolean; target?: SessionTarget; roomId: string; cid: string; nextCid: string; nextDedupeKey: string }
  /** Device-confirmed session deletion invalidates every local attempt for those sessions. */
  | { type: "purge"; roomIds: ReadonlySet<string>; target?: SessionTarget; legacyIds?: ReadonlySet<string>; retainFrom?: ReadonlyMap<string, number> }
  /** User cancel: remove queued / failed; replaying is already in flight and cannot be cancelled */
  | { type: "cancel"; target?: SessionTarget; roomId: string; cid: string }
  /** Load / periodic sweep. Fresh claims and handoffs must continue to block the next send. */
  | { type: "recover"; error: string; now: number }

export const EMPTY_OUTBOX: OutboxState = { byRoom: {} }

/**
 * E1/E2: one terminal delivery outcome as re-sent by the relay on room
 * snapshots (additive `finalFrames` field). A viewer that was not
 * subscribed when the delivered / failed frame first went out settles
 * its pending entries from these instead of waiting for the confirm
 * sweep: same cids and dispositions as the live frames.
 */
export type FinalFrame = { cid: string; disposition: "delivered" | "failed" | "canceled" | "unknown"; at: number }

/**
 * Validate a snapshot's `finalFrames` field. Anything malformed is
 * dropped item by item (never guessed); a missing field (old relay)
 * yields an empty list, so behavior is exactly the pre-E1 behavior.
 */
export function finalFramesOf(raw: unknown): FinalFrame[] {
  if (!Array.isArray(raw)) return []
  const out: FinalFrame[] = []
  for (const item of raw) {
    if (!isRecord(item)) continue
    const { cid, disposition, at } = item
    if (!isCid(cid)) continue
    if (disposition !== "delivered" && disposition !== "failed" && disposition !== "canceled" && disposition !== "unknown") continue
    out.push({ cid, disposition, at: typeof at === "number" && Number.isFinite(at) ? at : 0 })
  }
  return out
}

export function outboxOf(state: OutboxState, roomId: string | null | undefined, target?: SessionTarget | null): readonly OutboxEntry[] {
  if (!roomId || !Object.hasOwn(state.byRoom, roomId) || target === null) return []
  const rows = state.byRoom[roomId] ?? []
  if (!target) return rows
  return rows.flatMap(row => {
    // An old unbound entry has no verified computer. Keep it on disk,
    // but never project its text or replay it into an arbitrary copy.
    if (!row.deviceId) return "accessRevision" in target ? [] : [row]
    if (!sameSession(row, target)) return []
    if (row.enc && target.enc !== true && (row.status === "queued" || row.status === "failed")) {
      return [{ ...row, status: "failed" as const, unknown: true,
        error: t("This message was queued for an encrypted session. Reopen that session to send it.") }]
    }
    if ((target.accessRevision === null || row.accessRevision !== target.accessRevision) &&
        (row.status === "queued" || row.status === "failed")) {
      return [{ ...row, status: "failed" as const, unknown: true,
        error: t("Session access changed. Review this message before sending again.") }]
    }
    return [row]
  })
}

export function outboxSize(state: OutboxState): number {
  let n = 0
  for (const list of Object.values(state.byRoom)) n += list.length
  return n
}

/** Per-tab replay claim id (random + timestamp; stores no token or session content). */
export function newOutboxOwner(): string {
  return `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
}

/** Use the row returned by the committed transaction. Another tab may
 * have saved an edit while this page was waiting for write access. */
export function claimedOutboxEntry(
  state: OutboxState, roomId: string, cid: string, owner: string, target?: SessionTarget,
): OutboxEntry | null {
  const entry = outboxOf(state, roomId).find(item => item.cid === cid)
  return entry?.status === "replaying" && entry.claim === owner && (!target || sameTarget(entry, target)) ? entry : null
}

export function outboxClaimedBy(state: OutboxState, roomId: string, cid: string, owner: string): boolean {
  return claimedOutboxEntry(state, roomId, cid, owner) !== null
}

export function outboxFlightExpired(entry: OutboxEntry, now: number): boolean {
  if (entry.status !== "replaying" && entry.status !== "awaiting") return false
  const since = entry.status === "replaying" ? entry.claimedAt : (entry.handedAt ?? entry.at)
  const limit = entry.status === "replaying" ? OUTBOX_CLAIM_MS : OUTBOX_DELIVERY_CONFIRM_MS
  // Legacy claims have no start time. An invalid future timestamp cannot block a room indefinitely.
  return since === undefined || since > now + limit || now - since >= limit
}

/** Next entry to replay: first queued entry in the room, or null if one is already in flight (replaying / awaiting) to preserve strict order. */
export function nextReplay(state: OutboxState, roomId: string | null | undefined, target?: SessionTarget | null): OutboxEntry | null {
  const list = outboxOf(state, roomId, target)
  if (list.some((entry) => entry.status === "replaying" || entry.status === "awaiting")) return null
  return list.find((entry) => entry.status === "queued") ?? null
}

function hasId(state: OutboxState, cid: string, dedupeKey: string): boolean {
  for (const list of Object.values(state.byRoom)) {
    for (const entry of list) if (entry.cid === cid || entry.dedupeKey === dedupeKey) return true
  }
  return false
}

function withRoom(state: OutboxState, roomId: string, list: readonly OutboxEntry[]): OutboxState {
  const byRoom = { ...state.byRoom }
  if (list.length) Object.defineProperty(byRoom, roomId, { value: list, enumerable: true, configurable: true })
  else delete byRoom[roomId]
  return { byRoom }
}

function patchEntry(
  state: OutboxState,
  roomId: string,
  cid: string,
  from: readonly OutboxStatus[],
  patch: (entry: OutboxEntry) => OutboxEntry | null,
  owner?: string,
): OutboxState {
  const list = outboxOf(state, roomId)
  const at = list.findIndex((entry) => entry.cid === cid)
  if (at < 0 || !from.includes(list[at].status)) return state
  // Ownership check: do not mutate when another tab has overwritten the claim
  if (owner && list[at].claim && list[at].claim !== owner) return state
  const next = patch(list[at])
  if (next === list[at]) return state
  const copy = [...list]
  if (next) copy[at] = next
  else copy.splice(at, 1)
  return withRoom(state, roomId, copy)
}

function settled(entry: OutboxEntry, status: OutboxStatus): OutboxEntry {
  // handedAt only means something while awaiting; every transition out of a
  // handoff (or into a fresh attempt) drops it along with error/unknown/claim.
  const { error: _error, unknown: _unknown, claim: _claim, claimedAt: _claimedAt, handedAt: _handedAt, ...rest } = entry
  return { ...rest, status }
}

function uncertainEntry(entry: OutboxEntry): OutboxEntry {
  return { ...settled(entry, "failed"), unknown: true,
    error: t("Delivery unconfirmed. Check the session before sending again.") }
}

export function outboxReducer(state: OutboxState, action: OutboxAction): OutboxState {
  switch (action.type) {
    case "enqueue": {
      const text = action.text.trim()
      if (!action.roomId || !text || text.length > OUTBOX_TEXT_MAX) return state
      if (!isCid(action.cid) || !DEDUPE_KEY_RE.test(action.dedupeKey)) return state
      if (hasId(state, action.cid, action.dedupeKey)) return state
      const list = outboxOf(state, action.roomId)
      if (outboxOf(state, action.roomId, action.target).length >= OUTBOX_ROOM_MAX) return state
      const entry: OutboxEntry = { ...action.target, ...(action.mode ? { mode: action.mode } : {}), cid: action.cid, dedupeKey: action.dedupeKey, roomId: action.roomId, text, at: action.at, status: "queued" }
      return withRoom(state, action.roomId, [...list, entry])
    }
    case "replay": {
      // Claim only the next entry: never skip ahead while an earlier queued or in-flight entry exists (enforces order + single flight)
      const next = nextReplay(state, action.roomId, action.target)
      if (!next || next.cid !== action.cid) return state
      const owner = action.owner ? action.owner.trim().slice(0, 128) : ""
      return patchEntry(state, action.roomId, action.cid, ["queued"], (entry) => ({
        ...settled(entry, "replaying"),
        ...action.target,
        ...(owner ? { claim: owner } : {}),
        ...(action.at !== undefined ? { claimedAt: action.at } : {}),
      }))
    }
    case "handoff":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["replaying"],
        (entry) => ({ ...settled(entry, "awaiting"), handedAt: action.at }),
        action.owner,
      )
    case "canceled":
    case "delivered":
      // Device-side fact, no owner check: handles race before handoff settles and late confirmation after sweep timeout
      return patchEntry(state, action.roomId, action.cid, ["replaying", "awaiting", "failed"], () => null)
    case "delivery-unknown":
      return patchEntry(state, action.roomId, action.cid, ["replaying", "awaiting"], uncertainEntry)
    case "delivery-failed":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["replaying", "awaiting", "failed"],
        (entry) => entry.status === "failed" && !entry.unknown ? entry :
          { ...settled(entry, "failed"), error: action.error || t("Send failed") },
      )
    case "confirm-timeout":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["awaiting"],
        (entry) => ({ ...settled(entry, "failed"), error: action.error || t("Device hasn’t acknowledged receipt for a long time"), unknown: true }),
      )
    case "fail":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["replaying"],
        (entry) => ({
          ...settled(entry, "failed"),
          error: action.error || t("Send failed"),
          ...(action.unknown ? { unknown: true } : {}),
        }),
        action.owner,
      )
    case "requeue":
      return patchEntry(state, action.roomId, action.cid, ["replaying"], (entry) => settled(entry, "queued"), action.owner)
    case "retry": {
      const failed = outboxOf(state, action.roomId, action.target).find(entry => entry.cid === action.cid)
      if (!failed || failed.status !== "failed" || (failed.unknown && !action.reviewed) || action.target?.accessRevision === null) return state
      if (failed.enc && !action.target?.enc) return state
      if (!isCid(action.nextCid) || !DEDUPE_KEY_RE.test(action.nextDedupeKey)) return state
      if (hasId(state, action.nextCid, action.nextDedupeKey)) return state
      return patchEntry(state, action.roomId, action.cid, ["failed", "queued"], (entry) => ({
        ...settled(entry, "queued"),
        ...action.target,
        cid: action.nextCid,
        dedupeKey: action.nextDedupeKey,
      }))
    }
    case "purge": {
      let next = state
      for (const id of action.roomIds) {
        const entries = outboxOf(state, id)
        const keep = entries.filter(entry => {
          if (!action.target) return false
          if (!entry.deviceId) return action.legacyIds ? !action.legacyIds.has(id) : false
          const keep = action.retainFrom?.get(id)
          return !sameOwner(entry, action.target) || (keep !== undefined && (entry.clearedAt || 0) >= keep)
        })
        if (keep.length !== entries.length) next = withRoom(next, id, keep)
      }
      return next
    }
    case "cancel":
      if (!outboxOf(state, action.roomId, action.target).some(entry => entry.cid === action.cid)) return state
      return patchEntry(state, action.roomId, action.cid, ["queued", "failed"], () => null)
    case "recover": {
      let changed = false
      const byRoom: Record<string, readonly OutboxEntry[]> = { ...state.byRoom }
      for (const [roomId, list] of Object.entries(state.byRoom)) {
        byRoom[roomId] = list.map((entry) => {
          if (!outboxFlightExpired(entry, action.now)) return entry
          changed = true
          return { ...settled(entry, "failed"), error: action.error, unknown: true }
        })
      }
      return changed ? { byRoom } : state
    }
  }
}

// -- Queue serialization shared by IndexedDB and legacy localStorage imports --

export type StorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function parseEntry(raw: unknown, roomId: string): OutboxEntry | null {
  if (!isRecord(raw)) return null
  const { cid, dedupeKey, text, at, status, error, unknown } = raw
  if (typeof dedupeKey !== "string" || !DEDUPE_KEY_RE.test(dedupeKey)) return null
  if (typeof text !== "string" || !text.trim() || text.length > OUTBOX_TEXT_MAX) return null
  if (typeof at !== "number" || !Number.isFinite(at)) return null
  if (status !== "queued" && status !== "replaying" && status !== "awaiting" && status !== "failed") return null
  const entry: OutboxEntry = { cid: isCid(cid) ? cid : "unconfirmed:" + dedupeKey, dedupeKey, roomId, text, at, status }
  if ("mode" in raw) {
    if (raw.mode !== "auto" && raw.mode !== "steer" && raw.mode !== "follow_up") return null
    entry.mode = raw.mode
  }
  // A partially corrupted binding must never become an unbound, sendable legacy row.
  if ("deviceId" in raw || "accountId" in raw || "relayId" in raw) {
    if (typeof raw.deviceId !== "string" || !raw.deviceId || typeof raw.accountId !== "string" || !raw.accountId || typeof raw.relayId !== "string") return null
    entry.deviceId = raw.deviceId
    entry.accountId = raw.accountId
    if (raw.enc !== undefined) {
      if (typeof raw.enc !== "boolean") return null
      entry.enc = raw.enc
    }
    if (raw.clearedAt !== undefined) {
      if (typeof raw.clearedAt !== "number" || !Number.isSafeInteger(raw.clearedAt) || raw.clearedAt <= 0) return null
      entry.clearedAt = raw.clearedAt
    }
    if (raw.accessRevision !== undefined) {
      if (raw.accessRevision !== null && (typeof raw.accessRevision !== "string" || !/^[a-f0-9]{32}$/.test(raw.accessRevision))) return null
      entry.accessRevision = raw.accessRevision
    }
    entry.relayId = raw.relayId
  }
  if (!isCid(cid)) {
    return { ...entry, status: "failed", unknown: true,
      error: t("This saved message has no receipt ID. Check the conversation before sending it again.") }
  }
  if (status === "replaying" && typeof raw.claimedAt === "number" && Number.isFinite(raw.claimedAt)) {
    entry.claimedAt = raw.claimedAt
  }
  if (status === "replaying" || status === "awaiting") {
    const claim = (raw as { claim?: unknown }).claim
    if (typeof claim === "string" && claim && claim.length <= 128) entry.claim = claim
  }
  if (status === "awaiting") {
    const handedAt = (raw as { handedAt?: unknown }).handedAt
    entry.handedAt = typeof handedAt === "number" && Number.isFinite(handedAt) ? handedAt : at
  }
  if (status === "failed") {
    entry.error = typeof error === "string" && error ? error : t("Send failed")
    if (unknown === true) entry.unknown = true
  }
  return entry
}

/** Tolerant parse: drop corrupt JSON, wrong types, and invalid entries without throwing; keep first duplicate cid / dedupeKey */
export function parseOutbox(raw: string | null | undefined): OutboxState {
  if (!raw) return EMPTY_OUTBOX
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    return EMPTY_OUTBOX
  }
  return parseOutboxData(data)
}

/** Validate decoded data once for both tolerant display and strict storage reads. */
export function parseOutboxData(data: unknown): OutboxState {
  if (!isRecord(data) || data.v !== 1 || !isRecord(data.rooms)) return EMPTY_OUTBOX
  const cids = new Set<string>()
  const keys = new Set<string>()
  const byRoom: Record<string, readonly OutboxEntry[]> = {}
  for (const [roomId, list] of Object.entries(data.rooms)) {
    if (!roomId || !Array.isArray(list)) continue
    const entries: OutboxEntry[] = []
    const copies = new Map<string, number>()
    for (const item of list) {
      const entry = parseEntry(item, roomId)
      if (!entry || cids.has(entry.cid) || keys.has(entry.dedupeKey)) continue
      const destination = JSON.stringify([entry.relayId, entry.accountId, entry.deviceId, entry.clearedAt])
      const count = copies.get(destination) ?? 0
      if (count >= OUTBOX_ROOM_MAX) continue
      copies.set(destination, count + 1)
      cids.add(entry.cid)
      keys.add(entry.dedupeKey)
      entries.push(entry)
    }
    if (entries.length) Object.defineProperty(byRoom, roomId, { value: entries, enumerable: true, configurable: true })
  }
  return { byRoom }
}

/** Peer notifications can describe a version this tab has already read.
 * Compare the ordered rows and every stored field, including ownership
 * and target revisions. Do not keep another serialized copy of the text. */
export function sameOutbox(previous: OutboxState, next: OutboxState): boolean {
  if (previous === next) return true
  const rooms = Object.keys(previous.byRoom)
  if (rooms.length !== Object.keys(next.byRoom).length) return false
  for (const room of rooms) {
    if (!Object.hasOwn(next.byRoom, room)) return false
    const before = previous.byRoom[room], after = next.byRoom[room]
    if (before.length !== after.length) return false
    for (let index = 0; index < before.length; index++) {
      const a = before[index], b = after[index]
      if (a === b) continue
      const fields = Object.keys(a) as (keyof OutboxEntry)[]
      if (fields.length !== Object.keys(b).length ||
          fields.some(key => !Object.hasOwn(b, key) || a[key] !== b[key])) return false
    }
  }
  return true
}

export function serializeOutbox(state: OutboxState): string {
  const rooms: Record<string, unknown[]> = Object.create(null)
  for (const [roomId, list] of Object.entries(state.byRoom)) {
    // roomId is the grouping key; omit from each serialized entry
    if (list.length) rooms[roomId] = list.map(({ roomId: _roomId, ...rest }) => rest)
  }
  return JSON.stringify({ v: 1, rooms })
}

/** A failed read must never be mistaken for an empty queue during a mutation. */
export function readStoredOutbox(storage: StorageLike | null | undefined): OutboxState | null {
  if (!storage) return null
  try {
    return parseOutbox(storage.getItem(OUTBOX_STORAGE_KEY))
  } catch {
    return null
  }
}

export function loadOutbox(storage: StorageLike | null | undefined): OutboxState {
  return readStoredOutbox(storage) ?? EMPTY_OUTBOX
}

/** Persist outbox; returns false on quota/storage failure (caller rejects enqueue and leaves text in composer) */
export function saveOutbox(storage: StorageLike | null | undefined, state: OutboxState): boolean {
  if (!storage) return false
  try {
    if (outboxSize(state) === 0) storage.removeItem(OUTBOX_STORAGE_KEY)
    else storage.setItem(OUTBOX_STORAGE_KEY, serializeOutbox(state))
    return true
  } catch {
    return false
  }
}

/**
 * A failed logout delete must not make a previous login's queue sendable.
 * Persist only ids, never messages or credentials. Retry the delete before
 * any read or mutation, preserving newer messages added by another tab.
 */
export function createOutboxLoginGuard(getStorage: () => StorageLike | null, session: {
  get(key: string): string | null
  set(key: string, value: string): boolean
  remove(key: string): void
}) {
  let pending: string | null = null
  const forget = (storage: StorageLike) => {
    pending = null
    session.remove(OUTBOX_DISCARD_KEY)
    if (session.get(OUTBOX_DISCARD_KEY)) session.set(OUTBOX_DISCARD_KEY, "")
    try { storage.removeItem(OUTBOX_DISCARD_KEY) } catch {
      // Some private modes allow replacing a value but reject removal.
      try { storage.setItem(OUTBOX_DISCARD_KEY, "") } catch { /* Retain the guard. */ }
    }
  }
  return {
    logout(): boolean {
      const storage = getStorage()
      if (storage && saveOutbox(storage, EMPTY_OUTBOX)) {
        forget(storage)
        return true
      }
      const previous = readStoredOutbox(storage)
      pending = previous ? JSON.stringify(Object.values(previous.byRoom).flat().map(entry => entry.cid)) : "*"
      session.set(OUTBOX_DISCARD_KEY, pending)
      try { storage?.setItem(OUTBOX_DISCARD_KEY, pending) } catch { /* Session and memory guards remain. */ }
      return false
    },
    open(): StorageLike | null {
      const storage = getStorage()
      if (!storage) return null
      try {
        const markers = [pending, session.get(OUTBOX_DISCARD_KEY), storage.getItem(OUTBOX_DISCARD_KEY)]
        if (!markers.some(Boolean)) return storage
        const current = readStoredOutbox(storage)
        if (!current) return null
        const removeAll = markers.includes("*")
        const discarded = new Set<string>()
        for (const raw of markers) {
          if (raw && raw !== "*") {
            const ids: unknown = JSON.parse(raw)
            if (!Array.isArray(ids)) return null
            for (const cid of ids) if (storageId(cid)) discarded.add(cid)
          }
        }
        let next = current
        for (const [room, rows] of Object.entries(current.byRoom)) {
          const keep = rows.filter(entry => !removeAll && !discarded.has(entry.cid))
          if (keep.length !== rows.length) next = withRoom(next, room, keep)
        }
        if (next !== current && !saveOutbox(storage, next)) return null
        forget(storage)
        // An unresolved whole-queue clear would also erase new work. Keep
        // storage unavailable until that marker can actually be removed.
        if (removeAll && (session.get(OUTBOX_DISCARD_KEY) === "*" || storage.getItem(OUTBOX_DISCARD_KEY) === "*")) return null
        return storage
      } catch {
        return null
      }
    },
  }
}

type ReceiptAction = Extract<OutboxAction, { type: "delivered" | "canceled" | "delivery-failed" | "delivery-unknown" }>

function isReceipt(action: OutboxAction): action is ReceiptAction {
  return action.type === "delivered" || action.type === "canceled" || action.type === "delivery-failed" || action.type === "delivery-unknown"
}

/**
 * localStorage read-modify-write is not atomic across browser processes.
 * A stale handoff, claim or storage event cannot overturn a terminal receipt
 * already seen by this tab. Retain no message text or failure details.
 */
export function createOutboxReceipts(now = Date.now) {
  type Result = FinalFrame & { roomId: string }
  type Reference = Pick<OutboxEntry, "roomId" | "cid"> & Partial<SessionTarget>
  const known = new Map<string, Result>()
  const latest = new Map<string, Result>()
  const keyOf = (cid: string, room: string, target: Partial<SessionTarget> | null) =>
    JSON.stringify([cid, room, target?.deviceId, target?.accountId, target?.relayId, target?.clearedAt])
  function remember(cid: string, roomId: string, target: SessionTarget | null, disposition: FinalFrame["disposition"]) {
    const key = keyOf(cid, roomId, target)
    const previous = known.get(key)
    // An uncertain replay cannot overturn an authoritative later receipt.
    if (previous && disposition === "unknown" && previous.disposition !== "unknown") return
    const record = { cid, roomId, disposition, at: now() }
    known.delete(key)
    known.set(key, record)
    latest.set(cid, record)
    if (known.size > 512) {
      const [oldKey, old] = known.entries().next().value!
      known.delete(oldKey)
      if (latest.get(old.cid) === old) latest.delete(old.cid)
    }
  }
  function receiptFor(entry: Reference): Result | null {
    // Legacy entries have no target until their first successful claim.
    const result = entry.deviceId ? known.get(keyOf(entry.cid, entry.roomId, entry)) : latest.get(entry.cid)
    if (!result || entry.roomId !== result.roomId || now() - result.at >= OUTBOX_DELIVERY_CONFIRM_MS) return null
    return result
  }
  return {
    clear() { known.clear(); latest.clear() },
    has(entry: Reference) { return !!receiptFor(entry) },
    note(action: OutboxAction, target: SessionTarget | null) {
      if (isReceipt(action)) remember(action.cid, action.roomId, target,
        action.type === "delivery-failed" ? "failed" : action.type === "delivery-unknown" ? "unknown" : action.type)
    },
    noteFrames(roomId: string, target: SessionTarget | null, frames: readonly FinalFrame[]) {
      for (const frame of frames) remember(frame.cid, roomId, target, frame.disposition)
    },
    reconcile(state: OutboxState, action?: OutboxAction | null): OutboxState {
      if (!known.size) return state
      let next = state
      for (const [roomId, entries] of Object.entries(state.byRoom)) {
        if (!entries.some(entry => receiptFor(entry))) continue
        const keep: OutboxEntry[] = []
        let changed = false
        for (const entry of entries) {
          const receipt = receiptFor(entry)
          if (!receipt || (entry.status === "failed" &&
              (receipt.disposition === "unknown" || (receipt.disposition === "failed" && !entry.unknown)))) {
            keep.push(entry)
            continue
          }
          changed = true
          if (receipt.disposition === "unknown") {
            keep.push(uncertainEntry(entry))
          } else if (receipt.disposition === "failed") {
            const error = action?.type === "delivery-failed" && action.cid === entry.cid ? action.error : ""
            keep.push({ ...settled(entry, "failed"), error: error || t("Device reported that injection of this message failed") })
          }
        }
        if (changed) next = withRoom(next, roomId, keep)
      }
      return next
    },
  }
}

export function reconcileOutbox(base: OutboxState, action: OutboxAction | null, receipts?: ReturnType<typeof createOutboxReceipts>) {
  const current = receipts ? receipts.reconcile(base, action) : base
  // A recorded receipt was already applied above with the original target.
  // Applying it again by room and cid alone could settle a different device.
  return action && !(receipts && isReceipt(action)) ? outboxReducer(current, action) : current
}

/** Only publish a durable change to a user command or replay claim. A failed
 * cancel must leave a visible, retryable row, and a failed claim must not send. */
export function commitStoredOutbox(
  storage: StorageLike | null,
  action: OutboxAction | null,
  receipts?: ReturnType<typeof createOutboxReceipts>,
): OutboxState | null {
  const base = readStoredOutbox(storage)
  if (!base) return null
  const next = reconcileOutbox(base, action, receipts)
  if (next === base) return base
  return saveOutbox(storage, next) ? next : null
}
