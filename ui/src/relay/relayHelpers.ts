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
import { withoutDeletedSessions, type DeletedSessionsStorage } from "./deletedSessions.ts"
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

/** 存储安全封装：隐私模式 / 配额已满时 localStorage/sessionStorage 会抛异常，
 *  裸调用会让订阅流程半途中断（标题已换、正文还是旧会话、永远等不到 snapshot）。 */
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

/** outbox 的存储：访问 window.localStorage 本身就可能抛（隐私模式），拿不到时 outbox 停用、退回"消息留在输入框" */
export function outboxStorage(): StorageLike | null {
  try { return window.localStorage } catch { return null }
}

/** 网页删掉的会话（deletedSessions.ts）：同 outbox，拿不到 localStorage 时不记，删掉的会话只是在侧栏里多留一会儿 */
export function deletedStorage(): DeletedSessionsStorage | null {
  try { return window.localStorage } catch { return null }
}

export function newDedupeKey(): string {
  return "ob_" + newCid()
}

/** 只增 Set 的封顶：超过 max 时按插入顺序丢最旧的（Set 迭代顺序 = 插入顺序）。 */
export function capGrowingSet(set: Set<string>, max: number): void {
  while (set.size > max) {
    const oldest = set.values().next().value
    if (typeof oldest !== "string") break
    set.delete(oldest)
  }
}

/** relay 地址：自定义多服务器配置 > 构建时的 VITE_RELAY_URL > 同源 > 本机兜底。不接受链接里的地址，避免把查看端 token 发给别人。 */
export function wsUrl(): string {
  const env = (import.meta as { env?: { VITE_RELAY_URL?: unknown } }).env?.VITE_RELAY_URL
  const envStr = env ? String(env) : ""
  const loc = typeof location !== "undefined" ? { host: location.host, protocol: location.protocol } : null
  return resolveRelayWsUrl(envStr, loc)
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

/** 只清带指定稳定类别的提示；新提示都带 codes，unrelated 的错误/结果提示不会被误清 */
export function clearNoticeCode(prev: Notice, code: NoticeCode): Notice {
  return hasNoticeCode(prev, code) ? null : prev
}

/** 恢复在线时只清"连接/切换中"类提示：room_list 随任何人订阅都会广播，无差别清空会吞掉错误提示。
 *  只认稳定 code，不再用文案正则猜（错误文本也可能碰巧包含这些词）。 */
export function clearConnectivity(prev: Notice): Notice {
  return hasNoticeCode(prev, "connectivity") ? null : prev
}

/** 命令丢失（没等到结果）时给用户的话：有副作用的命令要说清楚"可能已经执行了" */
export function lostMessageFor(command: string): string {
  if (command === "regenerate") return "没有收到回应。重新生成可能仍在进行，请看会话再决定是否重试"
  if (command === "compact") return "没有收到回应。压缩可能仍在后台进行，请稍看上下文占用再决定是否重压"
  if (SWITCH_COMMANDS.has(command)) return "没有收到回应。成功与否以会话列表里出现的新会话为准"
  if (command === "navigate_tree") return "没有收到回应。请确认当前分支后再决定是否重跳"
  if (command === "prompt" || command === "steer" || command === "follow_up") return "没有收到回应。消息可能已经送达，请看会话再决定是否重发"
  return COPY.requestTimeout
}

/** 扩展回包里的 session 行（改名/冷 fork）→ 前端清单行；字段不合法就丢弃，不让脏数据进列表。 */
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

/** 页面头部的状态行（三套皮肤、桌面和手机共用一个口径；运行状态不在这里） */
export function headerLine(relay: HeaderLineRelayLike, room: RoomInfo | null): string {
  if (relay.lazySession && relay.lazySession.id === room?.id && relay.authed && (!relay.selectedDevice || relay.selectedDevice.online)) {
    return ["待载入", room?.cwd ? cwdLabel(room.cwd) : "", relay.selectedDevice?.name || ""].filter(Boolean).join(" · ")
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
    ? base.map((item) => (item.id === row.id ? row : item))
    : [...base, row]
  next.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  return next
}

/** Filter deleted/hidden session IDs out of a `sessionsByDevice` record (identity-preserving). */
export function filterSessionsMapByDeleted(
  prev: Record<string, SessionEntry[]>,
  deleted: ReadonlyMap<string, number>,
  deviceId?: string,
): Record<string, SessionEntry[]> {
  if (deviceId) {
    const list = prev[deviceId]
    if (!list) return prev
    const kept = withoutDeletedSessions(list, deleted)
    return kept === list ? prev : { ...prev, [deviceId]: kept }
  }
  let changed = false
  const next: Record<string, SessionEntry[]> = {}
  for (const [key, list] of Object.entries(prev)) {
    const kept = list ? withoutDeletedSessions(list, deleted) : list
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

/** Enrich a lazy selection with path/cwd/lastModel from the cached device session list once loaded. */
export function resolveLazySessionWithCache(
  lazySession: LazySelection | null,
  sessionsByDevice: Record<string, SessionEntry[]>,
): LazySelection | null {
  if (!lazySession) return null
  const hit = (sessionsByDevice[lazySession.deviceId] ?? []).find((s) => s.id === lazySession.id)
  if (!hit) return lazySession
  const needPath = !lazySession.path && !!hit.path
  const needModel = !lazySession.lastModel && !!hit.lastModel
  const needThinking = !lazySession.lastThinkingLevel && !!hit.lastThinkingLevel
  if (!needPath && !needModel && !needThinking) return lazySession
  return {
    ...lazySession,
    ...(needPath ? { path: hit.path, cwd: lazySession.cwd || hit.cwd } : {}),
    ...(needModel ? { lastModel: hit.lastModel } : {}),
    ...(needThinking ? { lastThinkingLevel: hit.lastThinkingLevel } : {}),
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
