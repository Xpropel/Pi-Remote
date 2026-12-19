/**
 * Offline outbox (design §1.12, §9.1, decision 5): sends while disconnected or device offline enter this page's outbox
 * and flush in order on reconnect; replay failures stay marked failed for retry or cancel.
 *
 * Pure logic with no React dependency (imported directly by node --test): .ts imports with explicit extensions.
 *
 * Deduplication is enforced client-side (relay only dedupes (room, dedupeKey) in memory for 10 minutes, not by cid, lost on restart):
 *  - An entry is claimed once on queued -> replaying; replaying entries are never auto-sent again;
 *  - B-3: command_result only confirms the device accepted the call, so entries move to awaiting (reached device, awaiting pi confirmation);
 *    only remote_message_delivered removes them; remote_message_failed or exceeding OUTBOX_DELIVERY_CONFIRM_MS -> failed (keeps text for retry);
 *  - If the page closes during replaying/awaiting, recover turns entries into failed (outcome unknown) on next load;
 *  - Retry assigns a fresh cid + dedupeKey so the old cid never hits the wire twice.
 */
import { isCid } from "../../relay/protocol.ts"
import { t } from "../../i18n/index.ts"

export const OUTBOX_STORAGE_KEY = "pi_remote_outbox_v1"
/** Max queued entries per session: localStorage quota is finite; extra enqueues are rejected and text stays in composer */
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
/** Max single message length, matching composer COMPOSER_TEXT_MAX */
export const OUTBOX_TEXT_MAX = 100_000
const DEDUPE_KEY_RE = /^[A-Za-z0-9_-]{1,128}$/

export type OutboxStatus = "queued" | "replaying" | "awaiting" | "failed"

/** Structurally compatible with P5.1 PiOutboxItemView (cid / text / status) */
export type OutboxEntry = {
  cid: string
  /** Command frame dedupeKey: relay merges/replays duplicates on channel resend without double execution */
  dedupeKey: string
  roomId: string
  /** Wire payload text (quoted lines already expanded) */
  text: string
  /** Enqueue timestamp (ms) */
  at: number
  status: OutboxStatus
  /** Handoff timestamp (ms) while awaiting: command accepted by device, waiting for pi receipt confirmation */
  handedAt?: number
  /** Failure reason */
  error?: string
  /** failed and command may already have executed (no result received): advise checking the session before retrying */
  unknown?: boolean
  /**
   * Replay claimant (per-tab random id; low-risk UI guard for cross-tab claims).
   * Present only while replaying: written to localStorage when this tab claims an entry so other tabs'
   * sent/fail/requeue with a different owner cannot clobber it; cleared on recover at load.
   */
  claim?: string
}

export type OutboxState = { readonly byRoom: Readonly<Record<string, readonly OutboxEntry[]>> }

export type OutboxAction =
  /** Enqueue; no-op if cid/dedupeKey already exists in any room or room is full */
  | { type: "enqueue"; roomId: string; cid: string; dedupeKey: string; text: string; at: number }
  /** Claim for replay: queued -> replaying (at most one in flight per room to preserve order). owner = claiming tab id */
  | { type: "replay"; roomId: string; cid: string; owner?: string }
  /** Replay succeeded: remove from outbox (ignored if owner mismatches claimant to prevent cross-tab deletion) */
  | { type: "sent"; roomId: string; cid: string; owner?: string }
  /**
   * B-3: command accepted by device (command_result ok) while pi has not yet confirmed receipt: replaying -> awaiting.
   * Entry stays until delivered / delivery-failed / confirm timeout resolves it.
   */
  | { type: "handoff"; roomId: string; cid: string; at: number; owner?: string }
  /**
   * B-3: device confirmed pi consumed the message (remote_message_delivered matched by cid): remove from outbox.
   * Device-side fact so any tab may settle it without checking owner; also accepts failed (late confirmation after sweep timeout).
   */
  | { type: "delivered"; roomId: string; cid: string }
  /** B-3: device explicitly reported injection failure (remote_message_failed matched by cid): awaiting / replaying -> failed, keeps text */
  | { type: "delivery-failed"; roomId: string; cid: string; error: string }
  /** B-3: no confirmation within OUTBOX_DELIVERY_CONFIRM_MS after handoff: awaiting -> failed (unknown outcome, keeps text) */
  | { type: "confirm-timeout"; roomId: string; cid: string; error: string }
  /** Replay failed: replaying -> failed in place (owner check matches sent) */
  | { type: "fail"; roomId: string; cid: string; error: string; unknown?: boolean; owner?: string }
  /** Frame never left the client (disconnected / host offline): replaying -> queued with same cid */
  | { type: "requeue"; roomId: string; cid: string; owner?: string }
  /** User retry: failed -> queued with fresh cid + dedupeKey */
  | { type: "retry"; roomId: string; cid: string; nextCid: string; nextDedupeKey: string }
  /** User cancel: remove queued / failed; replaying is already in flight and cannot be cancelled */
  | { type: "cancel"; roomId: string; cid: string }
  /** Called once on load: move entries left in replaying / awaiting when the page closed to failed (unknown outcome) */
  | { type: "recover"; error: string }

export const EMPTY_OUTBOX: OutboxState = { byRoom: {} }

/**
 * E1/E2: one terminal delivery outcome as re-sent by the relay on room
 * snapshots (additive `finalFrames` field). A viewer that was not
 * subscribed when the delivered / failed frame first went out settles
 * its pending entries from these instead of waiting for the confirm
 * sweep: same cids, same two dispositions as the live frames.
 */
export type FinalFrame = { cid: string; disposition: "delivered" | "failed"; at: number }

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
    if (disposition !== "delivered" && disposition !== "failed") continue
    out.push({ cid, disposition, at: typeof at === "number" && Number.isFinite(at) ? at : 0 })
  }
  return out
}

export function outboxOf(state: OutboxState, roomId: string | null | undefined): readonly OutboxEntry[] {
  return (roomId && state.byRoom[roomId]) || []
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

/** Whether this replaying entry is currently claimed by owner (checked when re-reading shared storage; false if missing claim or not replaying). */
export function outboxClaimedBy(state: OutboxState, roomId: string, cid: string, owner: string): boolean {
  const entry = outboxOf(state, roomId).find((item) => item.cid === cid)
  return !!entry && entry.status === "replaying" && entry.claim === owner
}

/** Next entry to replay: first queued entry in the room, or null if one is already in flight (replaying / awaiting) to preserve strict order. */
export function nextReplay(state: OutboxState, roomId: string | null | undefined): OutboxEntry | null {
  const list = outboxOf(state, roomId)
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
  if (list.length) byRoom[roomId] = list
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
  const copy = [...list]
  if (next) copy[at] = next
  else copy.splice(at, 1)
  return withRoom(state, roomId, copy)
}

function settled(entry: OutboxEntry, status: OutboxStatus): OutboxEntry {
  // handedAt only means something while awaiting; every transition out of a
  // handoff (or into a fresh attempt) drops it along with error/unknown/claim.
  const { error: _error, unknown: _unknown, claim: _claim, handedAt: _handedAt, ...rest } = entry
  return { ...rest, status }
}

export function outboxReducer(state: OutboxState, action: OutboxAction): OutboxState {
  switch (action.type) {
    case "enqueue": {
      const text = action.text.trim()
      if (!action.roomId || !text || text.length > OUTBOX_TEXT_MAX) return state
      if (!isCid(action.cid) || !DEDUPE_KEY_RE.test(action.dedupeKey)) return state
      if (hasId(state, action.cid, action.dedupeKey)) return state
      const list = outboxOf(state, action.roomId)
      if (list.length >= OUTBOX_ROOM_MAX) return state
      const entry: OutboxEntry = { cid: action.cid, dedupeKey: action.dedupeKey, roomId: action.roomId, text, at: action.at, status: "queued" }
      return withRoom(state, action.roomId, [...list, entry])
    }
    case "replay": {
      // Claim only the next entry: never skip ahead while an earlier queued or in-flight entry exists (enforces order + single flight)
      const next = nextReplay(state, action.roomId)
      if (!next || next.cid !== action.cid) return state
      const owner = action.owner ? action.owner.trim().slice(0, 128) : ""
      return patchEntry(state, action.roomId, action.cid, ["queued"], (entry) => ({
        ...settled(entry, "replaying"),
        ...(owner ? { claim: owner } : {}),
      }))
    }
    case "sent":
      // Also accept failed: another tab may have recovered the in-flight entry before delivery succeeded
      return patchEntry(state, action.roomId, action.cid, ["replaying", "failed"], () => null, action.owner)
    case "handoff":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["replaying"],
        (entry) => ({ ...settled(entry, "awaiting"), handedAt: action.at }),
        action.owner,
      )
    case "delivered":
      // Device-side fact, no owner check: handles race before handoff settles and late confirmation after sweep timeout
      return patchEntry(state, action.roomId, action.cid, ["replaying", "awaiting", "failed"], () => null)
    case "delivery-failed":
      return patchEntry(
        state,
        action.roomId,
        action.cid,
        ["replaying", "awaiting"],
        (entry) => ({ ...settled(entry, "failed"), error: action.error || t("Send failed") }),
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
      if (!isCid(action.nextCid) || !DEDUPE_KEY_RE.test(action.nextDedupeKey)) return state
      if (hasId(state, action.nextCid, action.nextDedupeKey)) return state
      return patchEntry(state, action.roomId, action.cid, ["failed"], (entry) => ({
        ...settled(entry, "queued"),
        cid: action.nextCid,
        dedupeKey: action.nextDedupeKey,
      }))
    }
    case "cancel":
      return patchEntry(state, action.roomId, action.cid, ["queued", "failed"], () => null)
    case "recover": {
      let changed = false
      const byRoom: Record<string, readonly OutboxEntry[]> = {}
      for (const [roomId, list] of Object.entries(state.byRoom)) {
        byRoom[roomId] = list.map((entry) => {
          if (entry.status !== "replaying" && entry.status !== "awaiting") return entry
          changed = true
          return { ...settled(entry, "failed"), error: action.error, unknown: true }
        })
      }
      return changed ? { byRoom } : state
    }
  }
}

// -- Persistence (localStorage, grouped by room under one key) --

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
  if (!isCid(cid) || typeof dedupeKey !== "string" || !DEDUPE_KEY_RE.test(dedupeKey)) return null
  if (typeof text !== "string" || !text.trim() || text.length > OUTBOX_TEXT_MAX) return null
  if (typeof at !== "number" || !Number.isFinite(at)) return null
  if (status !== "queued" && status !== "replaying" && status !== "awaiting" && status !== "failed") return null
  const entry: OutboxEntry = { cid, dedupeKey, roomId, text, at, status }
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
  if (!isRecord(data) || data.v !== 1 || !isRecord(data.rooms)) return EMPTY_OUTBOX
  const cids = new Set<string>()
  const keys = new Set<string>()
  const byRoom: Record<string, readonly OutboxEntry[]> = {}
  for (const [roomId, list] of Object.entries(data.rooms)) {
    if (!roomId || !Array.isArray(list)) continue
    const entries: OutboxEntry[] = []
    for (const item of list) {
      const entry = parseEntry(item, roomId)
      if (!entry || cids.has(entry.cid) || keys.has(entry.dedupeKey) || entries.length >= OUTBOX_ROOM_MAX) continue
      cids.add(entry.cid)
      keys.add(entry.dedupeKey)
      entries.push(entry)
    }
    if (entries.length) byRoom[roomId] = entries
  }
  return { byRoom }
}

export function serializeOutbox(state: OutboxState): string {
  const rooms: Record<string, unknown[]> = {}
  for (const [roomId, list] of Object.entries(state.byRoom)) {
    // roomId is the grouping key; omit from each serialized entry
    if (list.length) rooms[roomId] = list.map(({ roomId: _roomId, ...rest }) => rest)
  }
  return JSON.stringify({ v: 1, rooms })
}

/** Treat unreadable storage (private mode / disabled) as empty outbox */
export function loadOutbox(storage: StorageLike | null | undefined): OutboxState {
  if (!storage) return EMPTY_OUTBOX
  try {
    return parseOutbox(storage.getItem(OUTBOX_STORAGE_KEY))
  } catch {
    return EMPTY_OUTBOX
  }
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
