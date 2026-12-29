/** Pure logic for remote-managed pending queue (P1 §6): event parsing, labels, and summaries.
 *
 *  - Pure mirror of relay/extension snapshots: never synthesizes tasks or mutates edit drafts;
 *  - `remote_queue_state` replaces wholesale (`items: []` clears); invalid frames keep the previous frame;
 *  - Edit/cancel apply only to `pending`; `injected`/`failed` are terminal.
 */

import { t, tpl } from "../i18n/index.ts"
import { LOCAL_ECHO_CIDS_MAX } from "./relayTypes.ts"
export type RemoteQueueSegment = "steer" | "follow_up"
export type RemoteQueueStatus = "pending" | "injected" | "failed"

export type RemoteQueueImage = { mimeType: string; bytes: number }

export type RemoteQueueItem = {
  id: string
  segment: RemoteQueueSegment
  source: string
  text: string
  /** Required when extension projection truncates text to 4000 chars (R3-3 item 1):
   *  must fetch full text by id before editing; if unavailable, stay read-only and never save truncated text. */
  truncated?: boolean
  /** Full text length (chars) when `truncated` is true, shown so users know the full size. */
  textLen?: number
  /** Full-text version hash (computed over full text regardless of truncation): optimistic-concurrency baseline
   *  (`baseHash` in `queue_edit`) and cache invalidation key; undefined on older extensions. */
  textHash?: string
  images: RemoteQueueImage[]
  status: RemoteQueueStatus
  at: number
  cid?: string
  updatedAt?: number
  injectedAt?: number
  error?: string
  code?: string
}

export type RemoteQueueState = { rev: number; items: RemoteQueueItem[] }

export const EMPTY_REMOTE_QUEUE: RemoteQueueState = { rev: 0, items: [] }

export function emptyRemoteQueue(): RemoteQueueState {
  return { rev: 0, items: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function validSegment(value: unknown): value is RemoteQueueSegment {
  return value === "steer" || value === "follow_up"
}

function validStatus(value: unknown): value is RemoteQueueStatus {
  return value === "pending" || value === "injected" || value === "failed"
}

function parseImages(value: unknown): RemoteQueueImage[] {
  if (!Array.isArray(value)) return []
  const out: RemoteQueueImage[] = []
  for (const raw of value.slice(0, 16)) {
    if (!isRecord(raw)) continue
    const mimeType = typeof raw.mimeType === "string" ? raw.mimeType : ""
    if (!mimeType) continue
    const bytes = finiteNumber(raw.bytes)
    out.push({ mimeType, bytes: bytes != null && bytes >= 0 ? Math.floor(bytes) : 0 })
  }
  return out
}

function parseItem(raw: unknown): RemoteQueueItem | null {
  if (!isRecord(raw)) return null
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  const segment = raw.segment
  const status = raw.status
  if (!id || !validSegment(segment) || !validStatus(status)) return null
  const item: RemoteQueueItem = {
    id,
    segment,
    source: typeof raw.source === "string" && raw.source ? raw.source : "web",
    text: typeof raw.text === "string" ? raw.text : "",
    images: parseImages(raw.images),
    status,
    at: finiteNumber(raw.at) ?? 0,
  }
  if (typeof raw.truncated === "boolean") {
    // Pass through explicit false too: full-text responses distinguish "confirmed complete" from older frames lacking the flag.
    item.truncated = raw.truncated
    const len = finiteNumber(raw.textLen)
    if (len != null && len >= 0) item.textLen = Math.floor(len)
  }
  if (typeof raw.textHash === "string" && raw.textHash) item.textHash = raw.textHash
  if (typeof raw.cid === "string" && raw.cid) item.cid = raw.cid
  const updatedAt = finiteNumber(raw.updatedAt)
  if (updatedAt != null) item.updatedAt = updatedAt
  const injectedAt = finiteNumber(raw.injectedAt)
  if (injectedAt != null) item.injectedAt = injectedAt
  if (typeof raw.error === "string" && raw.error) item.error = raw.error
  if (typeof raw.code === "string" && raw.code) item.code = raw.code
  return item
}

/** Parse a single projected item (`queue_get` single/full response): returns null on invalid shape, matching snapshot rules. */
export function parseRemoteQueueItem(raw: unknown): RemoteQueueItem | null {
  return parseItem(raw)
}

/**
 * Parse `remote_queue_state`.
 * - `items` not an array: return null (ignore bad frame, keep previous frame);
 * - item missing id/segment/status or invalid enum: skip item without filling defaults;
 * - empty array validly clears the queue.
 */
export function parseRemoteQueueState(event: unknown): RemoteQueueState | null {
  if (!isRecord(event) || !Array.isArray(event.items)) return null
  const items: RemoteQueueItem[] = []
  const seen = new Set<string>()
  for (const raw of event.items.slice(0, 200)) {
    const item = parseItem(raw)
    if (!item || seen.has(item.id)) continue
    seen.add(item.id)
    items.push(item)
  }
  const rev = finiteNumber(event.rev)
  return { rev: rev != null && rev >= 0 ? Math.floor(rev) : 0, items }
}

export type QueueEcho = Pick<RemoteQueueItem, "id" | "status" | "textHash" | "error"> & {
  unversionedText?: string; complete: boolean
}

/** A preview and a full edit can describe the same version. Apply the
 * full text once, never degrade it to a preview, and never retain another
 * copy of a versioned prompt just to skip redundant transcript scans. */
export function changedQueueEchoes(
  items: readonly RemoteQueueItem[], local: ReadonlySet<string>, seen: Map<string, QueueEcho>,
): RemoteQueueItem[] {
  const updates: RemoteQueueItem[] = []
  if (!local.size) return updates
  for (const item of items) {
    const { cid, id, status, textHash, error } = item
    if (!cid || !local.has(cid)) continue
    const unversionedText = textHash ? undefined : item.text
    const previous = seen.get(cid)
    if (previous?.id === id && previous.status === status && previous.error === error &&
      previous.textHash === textHash && previous.unversionedText === unversionedText &&
      (previous.complete || item.truncated)) continue
    seen.delete(cid)
    seen.set(cid, { id, status, error, textHash, unversionedText, complete: !item.truncated })
    updates.push(item)
  }
  while (seen.size > LOCAL_ECHO_CIDS_MAX) {
    const oldest = seen.keys().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  return updates
}

/** A state frame can arrive on either side of the edit reply. Use the
 * submitted body only for that confirmed version. Never put the full text
 * into the bounded queue snapshot or overwrite a newer edit or removal. */
export function confirmedQueueEdit(
  before: RemoteQueueState, current: RemoteQueueState, id: string, text: string, result: unknown,
): RemoteQueueItem | null {
  if (!isRecord(result) || result.ok !== true || typeof result.rev !== "number" ||
    !Number.isSafeInteger(result.rev) || result.rev <= before.rev || current.rev < before.rev) return null
  const saved = parseItem(result.item)
  if (!saved?.cid || !saved.textHash || saved.id !== id || saved.status !== "pending") return null
  const source = before.items.find(item => item.id === id)
  const latest = current.items.find(item => item.id === id)
  if (source?.status !== "pending" || source.cid !== saved.cid || latest?.status !== "pending" || latest.cid !== saved.cid) return null
  if (current.rev >= result.rev && latest.textHash !== saved.textHash) return null
  if (saved.truncated ? saved.textLen !== text.length || !text.startsWith(saved.text) : saved.text !== text) return null
  return { ...saved, text, truncated: false, textLen: text.length }
}

export function remoteQueuePendingCount(items: readonly RemoteQueueItem[]): number {
  return items.reduce((count, item) => count + (item.status === "pending" ? 1 : 0), 0)
}

export function remoteQueueSegmentLabel(segment: RemoteQueueSegment): string {
  return segment === "steer" ? t("After current turn") : t("After it ends")
}

export function remoteQueueStatusLabel(status: RemoteQueueStatus): string {
  if (status === "pending") return t("Pending")
  if (status === "injected") return t("Injected")
  return t("Failed")
}

export function remoteQueueSourceLabel(source: string): string {
  if (source === "web") return t("Web")
  return source || t("Unknown")
}

export function remoteQueueImagesLabel(images: readonly RemoteQueueImage[]): string {
  return images.length ? tpl`${images.length} images` : ""
}

/** Single-line summary for list rows: collapses newlines and truncates to `max` (never mutates editable full text). */
export function remoteQueueTextSummary(text: string, max = 96): string {
  const oneLine = String(text || "").replace(/\s+/g, " ").trim()
  if (oneLine.length <= max) return oneLine
  return oneLine.slice(0, max) + "…"
}

/** Whether an item can still be edited/cancelled: `pending` only; terminal items show lock reason in UI. */
export function canMutateRemoteQueueItem(item: RemoteQueueItem): boolean {
  return item.status === "pending"
}

/** Baseline for full-text cache (C-2): `hash` = cached full text fingerprint; `frameHash` = frame fingerprint
 *  when cached (the frame may temporarily still hold this after local save before the new frame arrives). */
export type QueueFullTextBase = { hash: string; frameHash: string }

/** Whether full-text cache is stale (C-2): missing item -> stale; frame hash matching neither cached `hash`
 *  (frame catching up to our save) nor `frameHash` (frame predating our save) means a third value -> modified elsewhere, discard and refetch.
 *  Missing hash on either side (old extension) -> cannot compare, treat as not stale. Errors err on refetching once rather than editing stale text. */
export function queueFullTextCacheStale(item: RemoteQueueItem | undefined, base: QueueFullTextBase | undefined): boolean {
  if (!item) return true
  if (!base || !base.hash || !item.textHash) return false
  if (item.textHash === base.hash) return false
  if (item.textHash === base.frameHash) return false
  return true
}
