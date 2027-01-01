/** Draft persistence (P3-3 / UX N5): composer drafts live only in browser localStorage; zero protocol changes, not cross-device.
 *
 *  - One master key stores the map for all rooms: { [roomKey]: { text, at } }, roomKey includes room, device, account and relay;
 *  - Writes guaranteed by useRelay debounce (300ms) + sync flush on room switch, page hide and unload;
 *  - Quota/count overflow evicts least-recently-used by at, never touching recent entries;
 *  - Reads/writes still swallow exceptions (typing stays unaffected in private mode / quota full / storage disabled), **write failures are no longer silent**:
 *    saveRoomDraft returns false and reports consecutive failures for the same room once via onDraftPersistFailure (UI low-16).
 *  - Pending images keep a separate sessionStorage copy (UI low-17): drafts hold text only; if images lived only in memory,
 *    they would silently vanish on refresh and users might send bare text. Scoped per room + tab, restored by composer after refresh,
 *    with explicit notice if restore fails (see DRAFT_IMAGES_STORAGE_KEY helpers).
 */

import { clearNewSessionState } from "./newSessionState.ts"
import { newCid } from "./protocol.ts"
import type { SessionTarget } from "./sessionTarget.ts"
import { MAX_PENDING_IMAGES, SEND_IMAGE_TOTAL_MAX_CHARS } from "../chat/composerTools.ts"
import { prepareSendImage, type SendImage } from "./transcript.ts"

/**
 * A slow operation can outlive the editor it started in. Track selection
 * separately from edits so file imports can append to newer text, while a
 * command completion may only clear the exact revision that was submitted.
 */
export function createDraftActions() {
  let selection = 0, revision = 0
  const latest = { model: 0, thinking: 0 }
  return {
    switched() { selection++ },
    edited() { revision++ },
    capture(field?: "model" | "thinking") {
      const selected = selection, submitted = revision
      const ticket = field && ++latest[field]
      const active = () => selection === selected && (!field || latest[field] === ticket)
      return { active, unchanged: () => active() && revision === submitted }
    },
  }
}

/** A session copied to another machine can have the same Pi id. A tuple
 * also keeps arbitrary device names and server paths unambiguous. */
export function sessionDraftKey(id: string, target: SessionTarget | null): string {
  if (!id || !target) return ""
  const key = [id, target.deviceId, target.accountId, target.relayId]
  return JSON.stringify(target.clearedAt ? [...key, target.clearedAt] : key)
}

/** Recover the editor's bound owner even when its room has already left
 * the roster. A bare historical ID never establishes a device identity. */
export function sessionDraftOwner(key: string, sessionId: string, relayId: string, accountId: string): SessionTarget | null {
  if (!key.startsWith("[") || !sessionId || !accountId || !relayId) return null
  try {
    const parts = JSON.parse(key)
    if (!Array.isArray(parts) || (parts.length !== 4 && parts.length !== 5)) return null
    const [id, deviceId, account, relay, clearedAt] = parts
    if (id !== sessionId || account !== accountId || relay !== relayId ||
        typeof deviceId !== "string" || !deviceId || deviceId !== deviceId.trim()) return null
    if (parts.length === 5 && (!Number.isSafeInteger(clearedAt) || clearedAt <= 0)) return null
    return { deviceId, accountId, relayId, ...(clearedAt && { clearedAt }) }
  } catch { return null }
}

function legacyRoomId(key: string): string {
  if (!key.startsWith("[")) return ""
  try {
    const parts = JSON.parse(key)
    return Array.isArray(parts) && parts.length === 4 && parts.every(item => typeof item === "string") ? parts[0] : ""
  } catch {
    return ""
  }
}

export type DraftEntry = { text: string; at: number }
export type DraftTable = Record<string, DraftEntry>

// Only conflicting edits need a separate, tab-scoped recovery copy.
// Keep the same pruning limits and failure reporting as shared text.
export const TAB_DRAFTS_KEY = "pi_remote_tab_drafts_v1"
export const DRAFTS_STORAGE_KEY = "pi_remote_drafts_v1"
/** Max retained rooms and total chars: drafts are short text, so overflow only happens from long accumulation. */
export const DRAFTS_MAX_ROOMS = 40
export const DRAFTS_MAX_CHARS = 120_000

export type DraftStore = {
  /** null means missing. undefined means the read failed, so a rewrite would lose other rooms. */
  get(key: string): string | null | undefined
  set(key: string, value: string): boolean
  remove(key: string): boolean | void
}

function browserStore(kind: "local" | "session" = "local"): DraftStore {
  const storage = () => (kind === "local" ? window.localStorage : window.sessionStorage)
  return {
    get(key) {
      try {
        return storage().getItem(key)
      } catch {
        return undefined
      }
    },
    set(key, value) {
      try {
        storage().setItem(key, value)
        return true
      } catch {
        return false
      }
    },
    remove(key) {
      try {
        storage().removeItem(key)
        return true
      } catch {
        return false
      }
    },
  }
}

let defaultStore: DraftStore | null = null
function store(): DraftStore {
  if (!defaultStore) defaultStore = browserStore()
  return defaultStore
}

/* -- Persist failure reporting (UI low-16) ----------------------------------
 * Previously saveRoomDraft swallowed localStorage exceptions: when quota filled / private mode / storage disabled, users kept typing
 * and lost the whole draft on refresh with zero notice. Data layer reports "consecutive failures for the same room" once here (no repeat until
 * a write succeeds); composer informs via the existing notice bar without altering read/write semantics or interrupting typing. */

export type DraftPersistFailure = { roomKey: string }
export type DraftPersistFailureListener = (failure: DraftPersistFailure) => void

const persistFailureListeners = new Set<DraftPersistFailureListener>()
/** Rooms already reported without a subsequent successful write: consecutive failures notify once */
const failingRooms = new Set<string>()

/** Subscribe to draft persist failures; returns unsubscribe. Callback errors never affect the persist path. */
export function onDraftPersistFailure(listener: DraftPersistFailureListener): () => void {
  persistFailureListeners.add(listener)
  return () => {
    persistFailureListeners.delete(listener)
  }
}

function reportPersistFailure(roomKey: string): void {
  if (failingRooms.has(roomKey)) return
  failingRooms.add(roomKey)
  for (const listener of [...persistFailureListeners]) {
    try {
      listener({ roomKey })
    } catch {}
  }
}

function settlePersistFailure(roomKey: string): void {
  failingRooms.delete(roomKey)
}

export function parseDraftTable(raw: string | null): DraftTable {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {}
    const table: DraftTable = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key || !value || typeof value !== "object") continue
      const entry = value as { text?: unknown; at?: unknown }
      if (typeof entry.text !== "string" || !entry.text) continue
      table[key] = { text: entry.text, at: typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : 0 }
    }
    return table
  } catch {
    return {}
  }
}

/** Overflow eviction: delete least-recently-used entries until room count and total chars are within limits; never deletes the last remaining entry. */
export function pruneDraftTable(table: DraftTable): DraftTable {
  const keys = Object.keys(table)
  if (!keys.length) return table
  const byOldest = [...keys].sort((a, b) => (table[a].at || 0) - (table[b].at || 0))
  let total = keys.reduce((sum, key) => sum + table[key].text.length, 0)
  const next: DraftTable = { ...table }
  for (const key of byOldest) {
    if (Object.keys(next).length <= DRAFTS_MAX_ROOMS && total <= DRAFTS_MAX_CHARS) break
    if (Object.keys(next).length <= 1) break
    total -= next[key].text.length
    delete next[key]
  }
  return next
}

export function readDraftTable(s: DraftStore = store()): DraftTable {
  return parseDraftTable(s.get(DRAFTS_STORAGE_KEY) ?? null)
}

/** Read a room draft from a raw localStorage value (e.g. storage event newValue); returns "" if absent. */
export function roomDraftFromRaw(raw: string | null, roomKey: string): string {
  if (!roomKey) return ""
  return parseDraftTable(raw)[roomKey]?.text ?? ""
}

/** Read a room's persisted draft; returns "" if absent. */
export function readRoomDraft(roomKey: string, s: DraftStore = store()): string {
  if (!roomKey) return ""
  const table = readDraftTable(s)
  return table[roomKey]?.text ?? table[legacyRoomId(roomKey)]?.text ?? ""
}

export function tabDraftStore(storage = browserStore("session")): DraftStore {
  return {
    get: () => storage.get(TAB_DRAFTS_KEY),
    set: (_, value) => storage.set(TAB_DRAFTS_KEY, value),
    remove: () => storage.remove(TAB_DRAFTS_KEY),
  }
}

/** A failed read is not evidence that another tab deleted the draft. */
export function sharedDraftChanged(key: string, base: string, next: string, s: DraftStore = store()): boolean {
  const raw = s.get(DRAFTS_STORAGE_KEY)
  if (raw === undefined) return false
  const table = parseDraftTable(raw)
  const saved = table[key]?.text ?? table[legacyRoomId(key)]?.text ?? ""
  return saved !== base && saved !== next
}

export function readEditorDraft(key: string): string {
  return readRoomDraft(key, tabDraftStore()) || readRoomDraft(key)
}

export function clearTabDrafts(): void {
  tabDraftStore().remove(DRAFTS_STORAGE_KEY)
}

/** Claim a legacy room-only record once, outside render. Move it in one
 * write so a later switch to another device cannot restore the same draft. */
export function bindLegacyDraft(roomKey: string, s: DraftStore = store()): boolean {
  const legacy = legacyRoomId(roomKey)
  if (!legacy) return true
  const raw = s.get(DRAFTS_STORAGE_KEY)
  if (raw === undefined) return false
  const table = parseDraftTable(raw)
  if (!Object.hasOwn(table, legacy)) return true
  table[roomKey] ??= table[legacy]
  delete table[legacy]
  if (s.set(DRAFTS_STORAGE_KEY, JSON.stringify(table))) return true
  reportPersistFailure(roomKey)
  return false
}

/**
 * Write a room's draft (empty text = delete entry). Returns whether write actually persisted.
 * Failures are no longer silent: consecutive failures per room are reported once (onDraftPersistFailure).
 */
export function saveRoomDraft(roomKey: string, text: string, s: DraftStore = store(), now: number = Date.now()): boolean {
  if (!roomKey) return false
  const raw = s.get(DRAFTS_STORAGE_KEY)
  if (raw === undefined) {
    reportPersistFailure(roomKey)
    return false
  }
  const table = parseDraftTable(raw)
  const legacy = legacyRoomId(roomKey)
  const unclaimed = !!legacy && Object.hasOwn(table, legacy)
  if (unclaimed) delete table[legacy]
  if (!text) {
    if (!unclaimed && !Object.hasOwn(table, roomKey)) {
      settlePersistFailure(roomKey)
      return true
    }
    delete table[roomKey]
  } else {
    table[roomKey] = { text, at: now }
  }
  const pruned = pruneDraftTable(table)
  const ok = !Object.keys(pruned).length
    ? s.remove(DRAFTS_STORAGE_KEY) !== false
    : (!text || Object.hasOwn(pruned, roomKey)) && s.set(DRAFTS_STORAGE_KEY, JSON.stringify(pruned))
  if (ok) settlePersistFailure(roomKey)
  else reportPersistFailure(roomKey)
  return ok
}

/* Pending images belong to the originating tab and device. Bound the
 * number of rooms as well as the existing image count and character limits.
 * A full store must warn the user instead of discarding a different draft. */

export const DRAFT_IMAGES_STORAGE_KEY = "pi_remote_draft_images_v1"

export type DraftImageRecord = { room: string; images: SendImage[]; at: number }

const IMAGE_DRAFT_ROOMS = 10
// Keep identity local. SendImage stays a plain { data, mimeType } on the wire.
const imageIds = new WeakMap<object, string>()
function imageId(image: object): string {
  const known = imageIds.get(image)
  if (known) return known
  const id = newCid()
  imageIds.set(image, id)
  return id
}

export function withoutSentImages(images: readonly SendImage[], sent: readonly SendImage[]): SendImage[] {
  const ids = new Set(sent.map(imageId))
  return images.filter(image => !ids.has(imageId(image)))
}

let defaultImageStore: DraftStore | null = null
function imageStore(): DraftStore {
  if (!defaultImageStore) defaultImageStore = browserStore("session")
  return defaultImageStore
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** Shared write/read shape validation: png/jpeg/gif/webp only, each <= SEND_IMAGE_MAX_CHARS, within total budget,
 *  up to MAX_PENDING_IMAGES images; discard malformed entries instead of forcing through (matching other parsers). */
function draftImagesOf(value: unknown): SendImage[] {
  if (!Array.isArray(value)) return []
  const images: SendImage[] = []
  let total = 0
  // Scan only meaningful prefix; avoid full traversal on corrupt arrays
  for (const raw of value.slice(0, MAX_PENDING_IMAGES * 4)) {
    if (images.length >= MAX_PENDING_IMAGES) break
    if (!isRecord(raw)) continue
    const prepared = prepareSendImage({
      data: typeof raw.data === "string" ? raw.data : "",
      mimeType: typeof raw.mimeType === "string" ? raw.mimeType : "",
    })
    if (!prepared.image) continue
    if (total + prepared.image.data.length > SEND_IMAGE_TOTAL_MAX_CHARS) break
    imageIds.set(prepared.image, typeof raw.draftId === "string" && raw.draftId && raw.draftId.length <= 64 ? raw.draftId : imageId(raw))
    images.push(prepared.image)
    total += prepared.image.data.length
  }
  return images
}

function imageRecords(raw: string | null): DraftImageRecord[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    // A pre-upgrade tab holds a single {room, images, at} object.
    const entries = Array.isArray(parsed) ? parsed : [parsed]
    const records: DraftImageRecord[] = []
    for (const entry of entries.slice(0, IMAGE_DRAFT_ROOMS)) {
      if (!isRecord(entry) || typeof entry.room !== "string" || !entry.room) continue
      const images = draftImagesOf(entry.images)
      if (!images.length) continue
      records.push({ room: entry.room, images, at: typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : 0 })
    }
    return records
  } catch {
    return []
  }
}

function writeImages(s: DraftStore, records: DraftImageRecord[]): boolean {
  if (!records.length) return s.remove(DRAFT_IMAGES_STORAGE_KEY) !== false
  if (records.length > IMAGE_DRAFT_ROOMS) return false
  return s.set(DRAFT_IMAGES_STORAGE_KEY, JSON.stringify(records.map(record => ({
    ...record, images: record.images.map(image => ({ ...image, draftId: imageId(image) })),
  }))))
}

/** Emptying the current composer only clears its own slot. */
export function saveDraftImages(roomKey: string, images: readonly SendImage[], s: DraftStore = imageStore(), now: number = Date.now()): boolean {
  if (!roomKey) return false
  const raw = s.get(DRAFT_IMAGES_STORAGE_KEY)
  if (raw === undefined) return false
  const records = imageRecords(raw)
  const legacy = legacyRoomId(roomKey)
  const next = records.filter(record => record.room !== roomKey && record.room !== legacy)
  const clean = draftImagesOf(images)
  if (clean.length) next.push({ room: roomKey, images: clean, at: now })
  else if (next.length === records.length) return true
  return writeImages(s, next)
}

export function readDraftImages(roomKey: string, s: DraftStore = imageStore()): SendImage[] {
  if (!roomKey) return []
  const records = imageRecords(s.get(DRAFT_IMAGES_STORAGE_KEY) ?? null)
  return (records.find(item => item.room === roomKey) ?? records.find(item => item.room === legacyRoomId(roomKey)))?.images ?? []
}

/** A reply may arrive after switching away and back. Compare local ids so
 * re-adding the very same file during the send still keeps the new copy. */
export function dropSentDraftImages(roomKey: string, sent: readonly SendImage[], s: DraftStore = imageStore()): boolean {
  if (!roomKey || !sent.length) return true
  const raw = s.get(DRAFT_IMAGES_STORAGE_KEY)
  if (raw === undefined) return false
  const records = imageRecords(raw)
  const record = records.find(item => item.room === roomKey)
  if (!record) return true
  const next = withoutSentImages(record.images, sent)
  if (next.length === record.images.length) return true
  record.images = next
  return writeImages(s, records.filter(item => item.images.length))
}

export function clearDraftImages(s: DraftStore = imageStore()): void {
  s.remove(DRAFT_IMAGES_STORAGE_KEY)
}

/** Only the ownership keys are used to check deletions after a disconnect. */
export function storedSessionDraftKeys(): string[] {
  return [
    ...Object.keys(readDraftTable(tabDraftStore())),
    ...Object.keys(readDraftTable()),
    ...imageRecords(imageStore().get(DRAFT_IMAGES_STORAGE_KEY) ?? null).map(item => item.room),
  ]
}

/** Clear all versions on deletion. On reconnect after a restore, retire
 * only drafts from before that restore. New edits can race these checks. */
export function purgeSessionDrafts(
  ids: readonly string[], target: SessionTarget | null, legacy: ReadonlySet<string>,
  retainFrom?: ReadonlyMap<string, number>,
): boolean {
  const removed = new Set(legacy)
  const sessions = new Set(ids)
  if (target) for (const key of storedSessionDraftKeys()) {
    if (!key.startsWith("[")) continue
    try {
      const parts = JSON.parse(key)
      if (!Array.isArray(parts) || (parts.length !== 4 && parts.length !== 5)) continue
      const [id, device, account, relay, clearedAt] = parts
      if (!sessions.has(id) || device !== target.deviceId || account !== target.accountId || relay !== target.relayId) continue
      const cutoff = retainFrom?.get(id)
      if (cutoff && typeof clearedAt === "number" && clearedAt >= cutoff) continue
      removed.add(key)
    } catch { /* Unknown legacy key. */ }
  }
  const tabSaved = purgeDraftText(removed, tabDraftStore())
  return purgeDrafts(removed) && tabSaved
}

/** One read and at most one write per storage area for a whole sessions.check update. */
export function purgeDrafts(ids: ReadonlySet<string>, s: DraftStore = store(), images: DraftStore = imageStore()): boolean {
  const saved = purgeDraftText(ids, s)
  const imageRaw = images.get(DRAFT_IMAGES_STORAGE_KEY)
  if (imageRaw === undefined) return false
  const records = imageRecords(imageRaw)
  const keep = records.filter(record => !ids.has(record.room))
  if (keep.length !== records.length && !writeImages(images, keep)) return false
  return saved
}

function purgeDraftText(ids: ReadonlySet<string>, s: DraftStore): boolean {
  const raw = s.get(DRAFTS_STORAGE_KEY)
  const table = parseDraftTable(raw ?? null)
  const removed = Object.keys(table).filter(id => ids.has(id))
  for (const id of removed) delete table[id]
  const saved = raw !== undefined && (!removed.length || (Object.keys(table).length
    ? s.set(DRAFTS_STORAGE_KEY, JSON.stringify(table))
    : s.remove(DRAFTS_STORAGE_KEY) !== false))
  if (saved) for (const id of removed) settlePersistFailure(id)
  return saved
}

/* -- Cross-tab sync (UI low: draft conflict) --------------------------------
 * The hook isolates divergent edits before calling this helper. For a
 * non-conflicting storage event from another tab:
 *  - No unsaved edits here (current === base, where base = last value synced with storage) -> adopt remote value;
 *  - Editing here (current !== base) -> keep local input and let debounced write win as last-write-wins;
 *  - Remote value equals local -> align base only without triggering re-render.
 * Also, sync flush on room switch / close writes only when current !== base so a stale tab won't overwrite
 * another tab's newer draft. */

export type RemoteDraftReconcile = {
  /** true = adopt remote value (caller calls setDraft) */
  adopt: boolean
  draft: string
  /** Updated "synced with storage" baseline */
  base: string
}

/** Decide whether to adopt after receiving another tab's draft change (pure function, tested directly by node --test). */
export function reconcileRemoteDraft(current: string, base: string, remote: string): RemoteDraftReconcile {
  if (remote === current) return { adopt: false, draft: current, base: remote }
  if (current !== base) return { adopt: false, draft: current, base }
  return { adopt: true, draft: remote, base: remote }
}

/** Write only when local draft differs from persisted baseline (prevents stale tab from overwriting another tab's newer draft). */
export function shouldPersistDraft(current: string, base: string): boolean {
  return current !== base
}

/** New-session drafts stay in memory while typing. Once the user presses
 * Send, keep a tab-local recovery copy until a specific room owns the text.
 * A refresh restores text only. It never resumes a pending launch or send. */
const START_DRAFT_KEY = "pi_remote_start_draft_v1"
let startOwner = ""
let startSaved = false

function updateNewDraft(value: string, ownerChanged = false) {
  const changed = newSessionDraft !== value
  newSessionDraft = value
  // Both stores must reflect the new login before either notifies a reader,
  // even if both accounts happen to have identical (often empty) text.
  if (ownerChanged) clearNewSessionState()
  if (!changed) return
  for (const listener of [...newSessionDraftListeners]) listener()
}

export function bindNewSessionDraft(relay: string, account: string, storage = browserStore("session")): void {
  const owner = relay ? JSON.stringify([relay, account || "admin"]) : ""
  if (owner && startOwner === owner) return
  startOwner = owner
  startSaved = false
  let text = ""
  if (owner) {
    try {
      const saved = JSON.parse(storage.get(START_DRAFT_KEY) || "null")
      if (saved?.owner === owner && typeof saved.text === "string") {
        text = saved.text
        startSaved = true
      }
    } catch { /* absent or malformed recovery record */ }
  } else {
    storage.remove(START_DRAFT_KEY)
  }
  updateNewDraft(text, true)
}

export function keepStartingDraft(storage = browserStore("session")): void {
  if (!startOwner || !newSessionDraft) return
  startSaved = storage.set(START_DRAFT_KEY, JSON.stringify({ owner: startOwner, text: newSessionDraft }))
  if (!startSaved) reportPersistFailure(START_DRAFT_KEY)
  else settlePersistFailure(START_DRAFT_KEY)
}

let newSessionDraft = ""
const newSessionDraftListeners = new Set<() => void>()

/** Current unsent draft on the new-session page (empty string = none) */
export function newSessionDraftOf(): string {
  return newSessionDraft
}

/** Write new-session page draft; supports functional updates. No-op notifications when value unchanged. */
export function setNewSessionDraft(next: string | ((prev: string) => string)): void {
  const value = typeof next === "function" ? next(newSessionDraft) : next
  if (value === newSessionDraft) return
  if (startSaved) {
    if (browserStore("session").remove(START_DRAFT_KEY) === false) reportPersistFailure(START_DRAFT_KEY)
    startSaved = false
  }
  updateNewDraft(value)
}

/** Subscribe to new-session page draft changes (useSyncExternalStore subscribe parameter). */
export function subscribeNewSessionDraft(listener: () => void): () => void {
  newSessionDraftListeners.add(listener)
  return () => {
    newSessionDraftListeners.delete(listener)
  }
}
