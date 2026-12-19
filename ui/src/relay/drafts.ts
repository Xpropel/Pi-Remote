/** Draft persistence (P3-3 / UX N5): composer drafts live only in browser localStorage; zero protocol changes, not cross-device.
 *
 *  - One master key stores the map for all rooms: { [roomKey]: { text, at } }, roomKey = room id (room is session identity);
 *  - Writes guaranteed by useRelay debounce (300ms) + sync flush on room switch + beforeunload flush;
 *  - Quota/count overflow evicts least-recently-used by at, never touching recent entries;
 *  - Reads/writes still swallow exceptions (typing stays unaffected in private mode / quota full / storage disabled), **write failures are no longer silent**:
 *    saveRoomDraft returns false and reports consecutive failures for the same room once via onDraftPersistFailure (UI low-16).
 *  - Pending images keep a separate sessionStorage copy (UI low-17): drafts hold text only; if images lived only in memory,
 *    they would silently vanish on refresh and users might send bare text. Scoped per room + tab, restored by composer after refresh,
 *    with explicit notice if restore fails (see DRAFT_IMAGES_STORAGE_KEY helpers).
 */

import { MAX_PENDING_IMAGES, SEND_IMAGE_TOTAL_MAX_CHARS } from "../chat/composerTools.ts"
import { prepareSendImage, type SendImage } from "./transcript.ts"

export type DraftEntry = { text: string; at: number }
export type DraftTable = Record<string, DraftEntry>

export const DRAFTS_STORAGE_KEY = "pi_remote_drafts_v1"
/** Max retained rooms and total chars: drafts are short text, so overflow only happens from long accumulation. */
export const DRAFTS_MAX_ROOMS = 40
export const DRAFTS_MAX_CHARS = 120_000

export type DraftStore = {
  get(key: string): string | null
  set(key: string, value: string): boolean
  remove(key: string): void
}

function browserStore(kind: "local" | "session" = "local"): DraftStore {
  const storage = () => (kind === "local" ? window.localStorage : window.sessionStorage)
  return {
    get(key) {
      try {
        return storage().getItem(key)
      } catch {
        return null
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
      } catch {}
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
  return parseDraftTable(s.get(DRAFTS_STORAGE_KEY))
}

/** Read a room draft from a raw localStorage value (e.g. storage event newValue); returns "" if absent. */
export function roomDraftFromRaw(raw: string | null, roomKey: string): string {
  if (!roomKey) return ""
  return parseDraftTable(raw)[roomKey]?.text ?? ""
}

/** Read a room's persisted draft; returns "" if absent. */
export function readRoomDraft(roomKey: string, s: DraftStore = store()): string {
  if (!roomKey) return ""
  return readDraftTable(s)[roomKey]?.text ?? ""
}

/**
 * Write a room's draft (empty text = delete entry). Returns whether write actually persisted.
 * Failures are no longer silent: consecutive failures per room are reported once (onDraftPersistFailure).
 */
export function saveRoomDraft(roomKey: string, text: string, s: DraftStore = store(), now: number = Date.now()): boolean {
  if (!roomKey) return false
  const table = readDraftTable(s)
  if (!text) {
    if (!(roomKey in table)) return true
    delete table[roomKey]
  } else {
    table[roomKey] = { text, at: now }
  }
  const pruned = pruneDraftTable(table)
  if (!Object.keys(pruned).length) {
    s.remove(DRAFTS_STORAGE_KEY)
    settlePersistFailure(roomKey)
    return true
  }
  const ok = s.set(DRAFTS_STORAGE_KEY, JSON.stringify(pruned))
  if (ok) settlePersistFailure(roomKey)
  else reportPersistFailure(roomKey)
  return ok
}

/* -- Session-scoped copy of pending images (UI low-17) ----------------------
 * Images (base64) don't go in the localStorage draft map: one image can be 128K chars and 5 approach 1MB,
 * crowding out scarce localStorage. Write only to sessionStorage (same tab, cleared on close),
 * single slot for the current room's pending images: composer calls addPendingImages to restore after refresh / crash.
 * Cleared on room switch or after send so stale images don't "resurrect" later. All reads/writes swallow errors, returning false on failure. */

export const DRAFT_IMAGES_STORAGE_KEY = "pi_remote_draft_images_v1"

export type DraftImageRecord = { room: string; images: SendImage[]; at: number }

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
    images.push(prepared.image)
    total += prepared.image.data.length
  }
  return images
}

function parseDraftImageRecord(raw: string | null): DraftImageRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || typeof parsed.room !== "string" || !parsed.room) return null
    const images = draftImagesOf(parsed.images)
    if (!images.length) return null
    return {
      room: parsed.room,
      images,
      at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0,
    }
  } catch {
    return null
  }
}

/** Write this tab's pending-image copy; no valid images = clear. Returns whether persisted (caller warns refresh will lose them on false). */
export function saveDraftImages(roomKey: string, images: readonly SendImage[], s: DraftStore = imageStore(), now: number = Date.now()): boolean {
  if (!roomKey) return false
  const clean = draftImagesOf(images)
  if (!clean.length) {
    s.remove(DRAFT_IMAGES_STORAGE_KEY)
    return true
  }
  return s.set(DRAFT_IMAGES_STORAGE_KEY, JSON.stringify({ room: roomKey, images: clean, at: now }))
}

/** Read this tab's pending images from before refresh; returns [] on room mismatch / missing / corrupt value. */
export function readDraftImages(roomKey: string, s: DraftStore = imageStore()): SendImage[] {
  if (!roomKey) return []
  const record = parseDraftImageRecord(s.get(DRAFT_IMAGES_STORAGE_KEY))
  return record && record.room === roomKey ? record.images : []
}

export function clearDraftImages(s: DraftStore = imageStore()): void {
  s.remove(DRAFT_IMAGES_STORAGE_KEY)
}

/* -- Cross-tab sync (UI low: draft conflict) --------------------------------
 * Same room may be open in two tabs simultaneously. When a storage event brings a draft written by another tab:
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

/* -- New-session page draft (UI low: losing draft on skin switch) -----------
 * New-session page (cursor NewSessionContainer) uses this in-memory-only draft: when page unmounts and new page mounts,
 * the unsent first message is no longer lost.
 * Separate from room-persisted session drafts above: new-session page has no room yet, so it cannot key by roomKey or write localStorage
 * (clear on refresh is existing behavior); components subscribe via useSyncExternalStore. */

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
  newSessionDraft = value
  for (const listener of [...newSessionDraftListeners]) listener()
}

/** Subscribe to new-session page draft changes (useSyncExternalStore subscribe parameter). */
export function subscribeNewSessionDraft(listener: () => void): () => void {
  newSessionDraftListeners.add(listener)
  return () => {
    newSessionDraftListeners.delete(listener)
  }
}
