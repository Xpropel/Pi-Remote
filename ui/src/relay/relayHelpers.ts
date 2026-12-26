/**
 * Pure helper functions and safe browser-storage adapters extracted from
 * `useRelay.ts`. Zero React dependencies so Node unit tests can import and
 * exercise every function directly.
 */
import type { MentionFile } from "../chat/composer/mention.ts"
import { MAX_PENDING_FILES } from "../chat/composer/mention.ts"
import {
  MAX_PENDING_IMAGES,
  SEND_IMAGE_MAX_CHARS,
  SEND_IMAGE_TOTAL_MAX_CHARS,
  imageCharsTotal,
} from "../chat/composerTools.ts"
import type { StorageLike } from "../pi/model/outbox.ts"
import { hiddenFor, withoutDeletedSessions, type DeletedSessionsStorage, type SessionOwner } from "./deletedSessions.ts"
import { resolveRelayWsUrl } from "./relayEndpoint.ts"
import {
  COPY,
  firstMessageEncOf,
  rosterActive,
  samePath,
  type Device,
  type ListedSession,
  type RoomInfo,
  type SessionEntry,
} from "./devices.ts"
import { LAZY_SESSION_STORAGE_KEY, parseLazySelection, parseSessionModel, type LazySelection } from "./lazySession.ts"
import { headerMeta } from "./presence.ts"
import { newCid } from "./protocol.ts"
import { SWITCH_COMMANDS, type Notice, type NoticeCode, type SessionRecordInput } from "./relayTypes.ts"
import { sessionTitleOf } from "./titleText.ts"
import { textOf, type SendImage } from "./transcript.ts"
import { translate as __piT } from "../i18n/index.ts"

/** Safe storage wrapper: localStorage/sessionStorage can throw in private mode or when full;
 *  unguarded calls would abort room switches mid-way (new title, stale body, hanging snapshot). */
export const safeStore = {
  get(key: string): string | null {
    try { return window.localStorage.getItem(key) } catch { return null }
  },
  set(key: string, value: string): boolean {
    try { window.localStorage.setItem(key, value); return true } catch { return false }
  },
  remove(key: string) {
    try { window.localStorage.removeItem(key) } catch {}
  },
  session: {
    get(key: string): string | null {
      try { return window.sessionStorage.getItem(key) } catch { return null }
    },
    set(key: string, value: string): boolean {
      try { window.sessionStorage.setItem(key, value); return true } catch { return false }
    },
    remove(key: string) {
      try { window.sessionStorage.removeItem(key) } catch {}
    },
  },
}

/** The not-yet-loaded selection restores from the same sessionStorage slot
 *  family as the live room's "pi_room". */
export function readStoredLazySelection(): LazySelection | null {
  return parseLazySelection(safeStore.session.get(LAZY_SESSION_STORAGE_KEY))
}

/** Outbox storage: reading window.localStorage itself may throw (private mode), disabling outbox and keeping drafts in the composer */
export function outboxStorage(): StorageLike | null {
  try { return window.localStorage } catch { return null }
}

/** Sessions deleted from web (deletedSessions.ts): like outbox, skip persistence if localStorage is unavailable */
export function deletedStorage(): DeletedSessionsStorage | null {
  try { return window.localStorage } catch { return null }
}

export function newDedupeKey(): string {
  return "ob_" + newCid()
}

/** Cap an append-only Set: evict oldest entries in insertion order once size exceeds max. */
export function capGrowingSet(set: Set<string>, max: number): void {
  while (set.size > max) {
    const oldest = set.values().next().value
    if (typeof oldest !== "string") break
    set.delete(oldest)
  }
}

/** Relay URL: custom multi-server config > build-time VITE_RELAY_URL > same-origin > local fallback. Ignores URL query overrides to avoid leaking viewer tokens. */
export function wsUrl(active?: string): string {
  const env = (import.meta as { env?: { VITE_RELAY_URL?: unknown } }).env?.VITE_RELAY_URL
  const envStr = env ? String(env) : ""
  const loc = typeof location !== "undefined" ? { host: location.host, protocol: location.protocol } : null
  // A different tab can change the saved server. A reconnect must stay
  // on the endpoint chosen by this tab, with its own credentials and drafts.
  return active === undefined ? resolveRelayWsUrl(envStr, loc) : active || resolveRelayWsUrl(envStr, loc, null)
}

export function cwdLabel(cwd: string): string {
  const parts = cwd.split(/[/\\]/).filter(Boolean)
  return parts[parts.length - 1] || cwd
}

export function roomGroups(rooms: RoomInfo[]): [string, RoomInfo[]][] {
  const groups = new Map<string, RoomInfo[]>()
  for (const room of rooms) {
    const key = room.cwd || ""
    const list = groups.get(key) || []
    list.push(room)
    groups.set(key, list)
  }
  return [...groups.entries()]
}

export function hasNoticeCode(notice: Notice, code: NoticeCode): boolean {
  return !!notice?.codes?.includes(code)
}

/** Clear only notices tagged with the given stable category code so unrelated errors/results remain intact */
export function clearNoticeCode(prev: Notice, code: NoticeCode): Notice {
  return hasNoticeCode(prev, code) ? null : prev
}

/** On reconnect, clear only connectivity/switching notices: room_list broadcasts for any subscriber, so unconditional clears drop errors.
 *  Match stable code only instead of guessing with text regexes. */
export function clearConnectivity(prev: Notice): Notice {
  return hasNoticeCode(prev, "connectivity") ? null : prev
}

/** The host can still finish after the relay stops waiting. */
export function deliveryUnknown(code: string): boolean {
  return code === "result_unknown" || code === "closed" || code === "timeout"
}

/** Copy shown when a command times out without a result: side-effecting commands warn that execution may already have occurred */
export function lostMessageFor(command: string): string {
  if (command === "regenerate") return __piT("No response received. Regeneration may still be in progress; check the session before deciding whether to retry")
  if (command === "compact") return __piT("No response received. Compaction may still be running in the background; check context usage before deciding whether to compact again")
  if (SWITCH_COMMANDS.has(command)) return __piT("No response received. Check whether a new session appears in the session list to confirm success")
  if (command === "navigate_tree") return __piT("No response received. Confirm the current branch before deciding whether to jump again")
  if (command === "prompt" || command === "steer" || command === "follow_up") return __piT("No response received. The message may have been delivered; check the session before deciding whether to resend")
  return COPY.requestTimeout
}

/** Extension reply session row (rename / cold fork) -> frontend list row; drops malformed entries to avoid dirty state. */
export function sessionFileRow(value: unknown): SessionEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const id = typeof raw.id === "string" ? raw.id.trim() : ""
  const filePath = typeof raw.path === "string" ? raw.path : ""
  if (!id || !filePath) return null
  const firstMessageEnc = firstMessageEncOf(raw.firstMessage)
  const lastModel = parseSessionModel(raw.lastModel)
  const lastThinkingLevel = typeof raw.lastThinkingLevel === "string" && raw.lastThinkingLevel.trim() ? raw.lastThinkingLevel.trim() : ""
  return {
    id,
    path: filePath,
    name: typeof raw.name === "string" ? raw.name : "",
    firstMessage: typeof raw.firstMessage === "string" ? raw.firstMessage : "",
    ...(firstMessageEnc ? { firstMessageEnc } : {}),
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    messageCount: typeof raw.messageCount === "number" && Number.isFinite(raw.messageCount) ? raw.messageCount : 0,
    sizeBytes: typeof raw.sizeBytes === "number" && Number.isFinite(raw.sizeBytes) ? raw.sizeBytes : 0,
    updatedAt: typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    active: false,
    online: false,
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  }
}

export function forkedSessionRow(data: unknown): (ListedSession & { deviceId?: string }) | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null
  const rec = data as Record<string, unknown>
  const nested = sessionFileRow(rec.session)
  const id = nested?.id || (typeof rec.id === "string" ? rec.id.trim() : "")
  const filePath = nested?.path || (typeof rec.sessionPath === "string" ? rec.sessionPath.trim() : "")
  if (!id || !filePath) return null
  const cwd = nested?.cwd || (typeof rec.cwd === "string" ? rec.cwd : "")
  const firstMessage = nested?.firstMessage || (typeof rec.firstMessage === "string" ? rec.firstMessage : "")
  const name = nested?.name || (typeof rec.name === "string" ? rec.name : "")
  const deviceId = typeof rec.deviceId === "string" && rec.deviceId ? rec.deviceId : undefined
  return {
    id,
    ...(deviceId ? { deviceId } : {}),
    title: sessionTitleOf({ name, firstMessage, cwd }),
    ...(firstMessage ? { firstMessage } : {}),
    path: filePath,
    cwd,
    online: false,
    busy: false,
    viewers: 0,
    messageCount: nested?.messageCount ?? 0,
    updatedAt: nested?.updatedAt || Date.now(),
    openable: false,
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

export function resultText(result: unknown): string {
  if (typeof result === "string") return result
  if (Array.isArray(result)) return textOf(result)
  if (isRecord(result) && "content" in result) return textOf(result.content)
  return ""
}

export interface HeaderLineRelayLike {
  lazySession: LazySelection | null
  authed: boolean
  everConnected: boolean
  online: boolean
  roomDown: boolean
  busy: boolean
  deviceMode: boolean
  devices: Device[]
  rooms: RoomInfo[]
  selectedDevice: Device | null
}

/** Header status line (shared across all skins, desktop, and phone; runtime status excluded) */
export function headerLine(relay: HeaderLineRelayLike, room: RoomInfo | null): string {
  if (relay.lazySession && relay.lazySession.id === room?.id && relay.authed && (!relay.selectedDevice || relay.selectedDevice.online)) {
    return [__piT("Pending load"), room?.cwd ? cwdLabel(room.cwd) : "", relay.selectedDevice?.name || ""].filter(Boolean).join(" · ")
  }
  return headerMeta({
    room,
    authed: relay.authed,
    everConnected: relay.everConnected,
    online: relay.online,
    roomDown: relay.roomDown,
    busy: relay.busy,
    device: rosterActive(relay) ? relay.selectedDevice : null,
  }).join(" · ")
}

/** Build a normalized `ListedSession` from either a `ListedSession` or `SessionRecordInput`. */
export function buildListedSession(row: ListedSession | SessionRecordInput, known: SessionEntry | undefined): ListedSession {
  const path = row.path || known?.path
  const cwd = row.cwd || known?.cwd || ""
  const firstMessage = row.firstMessage || known?.firstMessage || undefined
  const lastModel = ("lastModel" in row && row.lastModel) ? row.lastModel : known?.lastModel
  const lastThinkingLevel =
    ("lastThinkingLevel" in row && row.lastThinkingLevel) ? row.lastThinkingLevel : known?.lastThinkingLevel
  if ("openable" in row && "title" in row) {
    return {
      ...row,
      ...(path ? { path } : {}),
      cwd,
      ...(firstMessage ? { firstMessage } : {}),
      ...(lastModel ? { lastModel } : {}),
      ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
    }
  }
  return {
    id: row.id,
    title: sessionTitleOf({ name: row.name ?? known?.name, firstMessage, cwd }),
    ...(firstMessage ? { firstMessage } : {}),
    ...(path ? { path } : {}),
    cwd,
    online: false,
    busy: false,
    viewers: 0,
    messageCount: row.messageCount ?? known?.messageCount ?? 0,
    updatedAt: row.updatedAt ?? known?.updatedAt ?? Date.now(),
    openable: false,
    ...(lastModel ? { lastModel } : {}),
    ...(lastThinkingLevel ? { lastThinkingLevel } : {}),
  }
}

/** Upsert a session entry into a device's sorted session list (descending by `updatedAt`). */
export function upsertSortedSessionRow(list: readonly SessionEntry[] | undefined, row: SessionEntry): SessionEntry[] {
  const base = list || []
  const next = base.some((item) => item.id === row.id)
    ? base.map((item) => (item.id === row.id ? { ...item, ...row } : item))
    : [...base, row]
  next.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return next
}

/** Filter deleted/hidden session IDs out of a `sessionsByDevice` record (identity-preserving). */
export function filterSessionsMapByDeleted(
  prev: Record<string, SessionEntry[]>,
  deleted: ReadonlyMap<string, number>,
  deviceId?: string,
  owner?: SessionOwner,
): Record<string, SessionEntry[]> {
  const scoped = (key: string) => owner ? hiddenFor(deleted, { ...owner, deviceId: key }) : deleted
  if (deviceId) {
    const list = prev[deviceId]
    if (!list) return prev
    const kept = withoutDeletedSessions(list, scoped(deviceId))
    return kept === list ? prev : { ...prev, [deviceId]: kept }
  }
  let changed = false
  const next: Record<string, SessionEntry[]> = {}
  for (const [key, list] of Object.entries(prev)) {
    const kept = list ? withoutDeletedSessions(list, scoped(key)) : list
    if (kept !== list) changed = true
    next[key] = kept
  }
  return changed ? next : prev
}

/** Apply an optimistic session rename to a device's session list when the reply lacked a full row. */
export function applySessionRenameToList(
  list: readonly SessionEntry[],
  changedId: string,
  targetPath: string,
  actualName: string,
  platform: string | undefined,
  now: number,
): SessionEntry[] {
  return list.map((item) =>
    item.id === changedId || samePath(item.path, targetPath, platform)
      ? { ...item, name: actualName, updatedAt: now }
      : item,
  )
}

/** A preview starts with the clicked row, which can outlive several host
 * rescans. Apply only the same device's current metadata. An incomplete
 * or older manifest cannot erase a user rename or a known file path. */
export function resolveLazySessionWithCache(
  lazySession: LazySelection | null,
  sessionsByDevice: Record<string, SessionEntry[]>,
): LazySelection | null {
  if (!lazySession) return null
  const hit = (sessionsByDevice[lazySession.deviceId] ?? []).find((s) => s.id === lazySession.id)
  if (!hit || hit.deleted || (hit.clearedAt || 0) !== (lazySession.clearedAt || 0)) return lazySession
  const updatedAt = Number.isFinite(hit.updatedAt) ? hit.updatedAt : 0
  const fresh = updatedAt >= (lazySession.updatedAt || 0)
  const prefer = (incoming: string | undefined, prior: string | undefined) =>
    incoming?.trim() && (fresh || !prior?.trim()) ? incoming : prior
  const cwd = prefer(hit.cwd, lazySession.cwd) || ""
  const path = prefer(hit.path, lazySession.path)
  const firstMessage = prefer(hit.firstMessage, lazySession.firstMessage)
  const previousName = lazySession.title !== sessionTitleOf(lazySession) ? lazySession.title : undefined
  const name = prefer(hit.name, previousName)
  const title = sessionTitleOf({ name, firstMessage, cwd })
  const lastModel = (fresh && hit.lastModel) || lazySession.lastModel || hit.lastModel
  const lastThinkingLevel = prefer(hit.lastThinkingLevel, lazySession.lastThinkingLevel)
  const messageCount = fresh && hit.messageCount > 0 ? hit.messageCount : lazySession.messageCount
  if (path === lazySession.path && cwd === lazySession.cwd && firstMessage === lazySession.firstMessage &&
      title === lazySession.title && lastModel === lazySession.lastModel && lastThinkingLevel === lazySession.lastThinkingLevel &&
      messageCount === lazySession.messageCount && updatedAt <= lazySession.updatedAt) return lazySession
  return {
    ...lazySession, title, cwd, path, firstMessage, lastModel, lastThinkingLevel, messageCount,
    updatedAt: Math.max(updatedAt, lazySession.updatedAt || 0),
  }
}

/** Pure helper: accept incoming pending images respecting per-image and total byte limits. */
export function acceptPendingImages(current: readonly SendImage[], incoming: readonly SendImage[]): SendImage[] {
  if (!incoming.length) return []
  const room = Math.max(0, MAX_PENDING_IMAGES - current.length)
  let total = imageCharsTotal(current)
  const accepted: SendImage[] = []
  for (const image of incoming) {
    if (accepted.length >= room) break
    if (!image.data || image.data.length > SEND_IMAGE_MAX_CHARS) continue
    if (total + image.data.length > SEND_IMAGE_TOTAL_MAX_CHARS) break
    accepted.push(image)
    total += image.data.length
  }
  return accepted
}

/** Pure helper: accept incoming mention file chips deduplicated by path and capped at MAX_PENDING_FILES. */
export function acceptPendingFiles(current: readonly MentionFile[], incoming: readonly MentionFile[]): MentionFile[] {
  if (!incoming.length) return []
  const fresh = incoming.filter((file) => file.path && !current.some((item) => item.path === file.path))
  return fresh.slice(0, Math.max(0, MAX_PENDING_FILES - current.length))
}

/** Remove a key from a Record<string, T> only if the entry matches a predicate (returns same ref if unchanged). */
export function omitRecordKeyWhen<T>(
  prev: Record<string, T>,
  key: string,
  predicate: (value: T | undefined) => boolean,
): Record<string, T> {
  if (!predicate(prev[key])) return prev
  const next = { ...prev }
  delete next[key]
  return next
}

export interface ActiveToolCallItem {
  id: string
  name: string
  command?: string
}

/** Pure helper: extract concise tool command/path summary and upsert into activeToolCalls. */
export function upsertActiveToolCall(
  prev: readonly ActiveToolCallItem[],
  callId: string,
  callName: string,
  argsRec: Record<string, unknown> | null,
): ActiveToolCallItem[] {
  if (!callId && !callName) return prev as ActiveToolCallItem[]
  const rawSummary =
    (typeof argsRec?.command === "string" && argsRec.command) ||
    (typeof argsRec?.cmd === "string" && argsRec.cmd) ||
    (typeof argsRec?.path === "string" && argsRec.path) ||
    (typeof argsRec?.file_path === "string" && argsRec.file_path) ||
    (typeof argsRec?.pattern === "string" && argsRec.pattern) ||
    ""
  const cmdSummary = rawSummary.replace(/\s+/g, " ").trim().slice(0, 64)
  const key = callId || callName
  const filtered = prev.filter((t) => t.id !== key)
  return [...filtered, { id: key, name: callName, ...(cmdSummary ? { command: cmdSummary } : {}) }]
}

/** Pure helper: remove a finished tool call from activeToolCalls (returns same ref if unchanged). */
export function removeActiveToolCall(
  prev: readonly ActiveToolCallItem[],
  endId: string,
  endName: string,
): ActiveToolCallItem[] {
  if (!prev.length) return prev as ActiveToolCallItem[]
  const next = prev.filter((t) => (endId ? t.id !== endId : t.name !== endName))
  return next.length === prev.length ? (prev as ActiveToolCallItem[]) : next
}
