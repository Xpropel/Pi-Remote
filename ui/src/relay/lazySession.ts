/** Local state machine for not-loaded sessions (no React).
 *
 *  Selecting an inactive session stores only a local selection while sentinel roomRef stays empty; only on send do we call
 *  harness_start and submit once after the room comes online. Transitions are pure functions because
 *  "duplicate sends" and "sending to old session after switching" are the two easiest bugs here. */

import { parseEncReason, type ListedSession, type RoomInfo } from "./devices.ts"
import { sessionTitleOf } from "./titleText.ts"
import { t } from "../i18n/index.ts"

export type LazySelection = ListedSession & { deviceId: string; accountId?: string }

/** sessionStorage key holding the not-yet-loaded selection, written next to
 *  the live room's "pi_room" entry: a reload / shell switch must restore the
 *  record the user had open, not fall back to a live room (C-D1). */
export const LAZY_SESSION_STORAGE_KEY = "pi_lazy_session"

export function serializeLazySelection(selection: LazySelection): string {
  return JSON.stringify(selection)
}

/** Parse a stored lazy selection. Only id + deviceId are load-bearing, so
 *  they are required; every other field falls back to the neutral value the
 *  session list would produce, and a malformed payload restores nothing.
 *  Display fields (title / firstMessage / cwd / updatedAt) survive the round
 *  trip so the restored placeholder shows the same title chain as a click. */
export function parseLazySelection(raw: string | null): LazySelection | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const id = typeof row.id === "string" ? row.id : ""
  const deviceId = typeof row.deviceId === "string" ? row.deviceId : ""
  if (!id || !deviceId) return null
  const text = (v: unknown): string => (typeof v === "string" ? v : "")
  const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)
  const selection: LazySelection = {
    id,
    deviceId,
    title: text(row.title),
    cwd: text(row.cwd),
    online: row.online === true,
    busy: row.busy === true,
    viewers: count(row.viewers),
    messageCount: count(row.messageCount),
    updatedAt: count(row.updatedAt),
    openable: row.openable === true,
  }
  if (Number.isSafeInteger(row.clearedAt) && count(row.clearedAt) > 0) selection.clearedAt = count(row.clearedAt)
  if (text(row.accountId)) selection.accountId = text(row.accountId)
  const firstMessage = text(row.firstMessage)
  if (firstMessage) selection.firstMessage = firstMessage
  const path = text(row.path)
  if (path) selection.path = path
  if (row.enc === true) selection.enc = true
  const encReason = parseEncReason(row.encReason)
  if (encReason) selection.encReason = encReason
  const parentLabel = text(row.parentLabel)
  if (parentLabel) selection.parentLabel = parentLabel
  const lastModel = parseSessionModel(row.lastModel)
  if (lastModel) selection.lastModel = lastModel
  const lastThinkingLevel = text(row.lastThinkingLevel).trim()
  if (lastThinkingLevel) selection.lastThinkingLevel = lastThinkingLevel
  return selection
}

export type LazySendImage = { data: string; mimeType: string }

export type LazySendPhase = "starting" | "waiting" | "sending"

export type LazySend = {
  /** Local sequence number per send: checks after async work whether queue was replaced/cancelled */
  token: number
  sessionId: string
  deviceId: string
  phase: LazySendPhase
  text: string
  /** Images already validated for sending (normalized mime, within size limit) */
  image: LazySendImage | null
  /** Matches optimistic bubble with delivery ack when relay supports msg.cid */
  cid: string
}

export type LazySendEvent =
  | { type: "harness-accepted" }
  | { type: "room-ready"; roomId: string; deviceId: string }
  | { type: "submitted" }
  | { type: "failed" }
  | { type: "cancelled" }

export type LazySendTransition = {
  send: LazySend | null
  action: "none" | "submit" | "fail" | "cancel"
}

/** Room-online notice may arrive from subscribed / snapshot / room_list:
 *  only the first transitions waiting → sending; subsequent notices for the same target return none. */
export function stepLazySend(current: LazySend | null, event: LazySendEvent): LazySendTransition {
  if (!current) return { send: null, action: "none" }
  switch (event.type) {
    case "harness-accepted":
      return current.phase === "starting" ? { send: { ...current, phase: "waiting" }, action: "none" } : { send: current, action: "none" }
    case "room-ready":
      if (event.roomId !== current.sessionId || event.deviceId !== current.deviceId) return { send: current, action: "none" }
      if (current.phase === "sending") return { send: current, action: "none" }
      return { send: { ...current, phase: "sending" }, action: "submit" }
    case "submitted":
      return { send: null, action: "none" }
    case "failed":
      return { send: null, action: "fail" }
    case "cancelled":
      return { send: null, action: "cancel" }
  }
}

export function lazySendPhaseText(phase: LazySendPhase): string {
  if (phase === "sending") return t("Sending…")
  if (phase === "waiting") return t("Loading session and sending…")
  return t("Starting local session…")
}

/** Queue belongs to one "device + session" pair: final guard when switching away. */
export function lazySendTargets(send: LazySend | null, sessionId: string, deviceId: string): boolean {
  return !!send && send.sessionId === sessionId && send.deviceId === deviceId
}

/**
 * Whether a crypto_required refusal for `roomId` kills the pending lazy send.
 * The relay refuses a subscription to an encrypted room from a viewer
 * connection without the content capability (a token-auth viewer never
 * declares it) and then sends neither subscribed nor snapshot -- the two
 * events the state machine waits for -- so the queued send can never flush
 * and would hang until the generic watch timeout. The refusal is fatal only
 * for the send that targets that very room and has not been submitted yet;
 * a send already in "sending" got its room-ready and is unaffected, and an
 * unrelated room's refusal must not touch the queue.
 */
export function lazySendCryptoBlocked(send: LazySend | null, roomId: string): boolean {
  return !!send && !!roomId && send.sessionId === roomId && send.phase !== "sending"
}

/** Synthetic room in list for not-loaded session: online means only "device online, selectable/sendable",
 *  not that a local room exists; body shows empty state without subscribing. */
export function lazyRoomFromRow(row: LazySelection): RoomInfo {
  // Callers may hand in a raw stored-session entry (no resolved title,
  // first message possibly sealed and therefore empty). The listed title
  // only counts as the session name when the first message / workspace
  // would not produce it: a derived title posing as `name` would outrank
  // the stored entry's real name and a first message decrypted later.
  const derived = sessionTitleOf({ firstMessage: row.firstMessage, cwd: row.cwd })
  const name = row.title && row.title !== derived ? row.title : null
  return {
    id: row.id,
    label: row.title || derived,
    name,
    firstMessage: row.firstMessage || null,
    cwd: row.cwd || null,
    online: true,
    busy: false,
    viewers: 0,
    lastActivity: row.updatedAt || 0,
    ...(row.accountId ? { accountId: row.accountId } : {}),
    deviceId: row.deviceId,
  }
}

/** Merge synthetic rooms into relay room list: real online room wins on same id; real offline room is replaced by synthetic entry. */
export function withLazyRoom(rooms: RoomInfo[], lazy: RoomInfo | null): RoomInfo[] {
  if (!lazy) return rooms
  const at = rooms.findIndex((room) => room.id === lazy.id)
  if (at < 0) return [lazy, ...rooms]
  if (rooms[at]?.online) return rooms
  const next = rooms.slice()
  next[at] = lazy
  return next
}

/** Restore draft when load/send fails: do not overwrite newer text if the user already typed in the input. */
export function restoreLazyDraft(current: string, original: string): string {
  if (!original) return current
  if (!current.trim()) return original
  if (current.includes(original)) return current
  return `${original}\n\n${current}`
}

/** Same for images: keep newer images already in the bar; restore queued image only when empty. */
export function restoreLazyImage<T>(current: T | null, original: T | null): T | null {
  if (current) return current
  return original
}

export type LazyCatalogItem = {
  provider: string
  modelId: string
  name: string
  thinkingLevels?: string[]
}

export type LazyPendingModel = {
  sessionId: string
  model?: { provider: string; modelId: string; name: string }
  thinkingLevel?: string
}

/** Extract compact catalog from get_available_models response; scan available first to retain thinkingLevels, then deduplicate and merge models. */
export function extractLazyCatalog(data: unknown): LazyCatalogItem[] {
  if (!data || typeof data !== "object" || Array.isArray(data)) return []
  const rec = data as { available?: unknown; models?: unknown }
  const available = Array.isArray(rec.available) ? rec.available : []
  const models = Array.isArray(rec.models) ? rec.models : []
  const out: LazyCatalogItem[] = []
  const seen = new Set<string>()
  for (const list of [available, models]) {
    for (const raw of list) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
      const item = raw as Record<string, unknown>
      const provider = typeof item.provider === "string" ? item.provider.trim() : ""
      const modelId =
        typeof item.modelId === "string" && item.modelId.trim()
          ? item.modelId.trim()
          : typeof item.id === "string" && item.id.trim()
            ? item.id.trim()
            : ""
      if (!provider || !modelId) continue
      const key = `${provider}\n${modelId}`
      if (seen.has(key)) continue
      seen.add(key)
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : modelId
      const levels = Array.isArray(item.thinkingLevels)
        ? [...new Set(item.thinkingLevels.filter((x): x is string => typeof x === "string" && x.length > 0))]
        : []
      out.push(levels.length ? { provider, modelId, name, thinkingLevels: levels } : { provider, modelId, name })
    }
  }
  return out
}

/** Stage selected model for a not-loaded session; if chosen thinking level is unsupported by the new model, normalize to a supported level. */
export function stageLazyModel(
  prev: LazyPendingModel | null,
  sessionId: string,
  provider: string,
  modelId: string,
  catalog: readonly LazyCatalogItem[],
  currentThinking: string,
): { next: LazyPendingModel; name: string; nextThinking: string } {
  const hit = catalog.find((item) => item.provider === provider && item.modelId === modelId) ?? null
  const name = hit?.name || modelId
  const levels = hit?.thinkingLevels
  let nextThinking = currentThinking
  let thinkingLevel = prev?.sessionId === sessionId ? prev.thinkingLevel : undefined
  if (levels && levels.length && currentThinking && !levels.includes(currentThinking)) {
    nextThinking = levels.length === 1 && levels[0] === "off" ? "off" : levels.includes("high") ? "high" : levels[levels.length - 1]
    thinkingLevel = nextThinking
  }
  const next: LazyPendingModel = { sessionId, model: { provider, modelId, name } }
  if (thinkingLevel) next.thinkingLevel = thinkingLevel
  return { next, name, nextThinking }
}

export type SessionModelCandidate = {
  provider?: string
  modelId: string
  name?: string
}

export type SessionModelSource = "none" | "default" | "archive" | "staged" | "live"

export function parseSessionModel(raw: unknown): SessionModelCandidate | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const modelId =
    typeof rec.modelId === "string" && rec.modelId.trim()
      ? rec.modelId.trim()
      : typeof rec.id === "string" && rec.id.trim()
        ? rec.id.trim()
        : ""
  if (!modelId) return null
  const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : ""
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : ""
  return {
    ...(provider ? { provider } : {}),
    modelId,
    ...(name ? { name } : {}),
  }
}

export type DeviceModelSnapshot = {
  catalog: LazyCatalogItem[]
  available: LazyCatalogItem[]
  defaultModel: SessionModelCandidate | null
}

/** Extract full compact catalog, configured available catalog, and device default model from get_available_models response. */
export function extractDeviceModelSnapshot(data: unknown): DeviceModelSnapshot {
  const catalog = extractLazyCatalog(data)
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { catalog, available: [], defaultModel: null }
  }
  const rec = data as { available?: unknown; defaultModel?: unknown }
  const available = Array.isArray(rec.available) ? extractLazyCatalog({ available: rec.available }) : []
  const rawDefault = parseSessionModel(rec.defaultModel)
  const defaultModel = rawDefault
    ? {
        ...rawDefault,
        name: resolveCatalogModelName(rawDefault, catalog),
      }
    : null
  return { catalog, available, defaultModel }
}

/** Look up readable display name for a model in catalog; fall back to own name / modelId if missing. */
export function resolveCatalogModelName(candidate: SessionModelCandidate, catalog: readonly LazyCatalogItem[]): string {
  const hit = candidate.provider
    ? catalog.find(item => item.provider === candidate.provider && item.modelId === candidate.modelId)
    : catalog.find(item => item.modelId === candidate.modelId)
  return hit?.name || candidate.name || candidate.modelId
}

/** Check whether a model is in the available catalog; skip eviction check while catalog is empty (not fetched yet). */
export function isModelAvailableInCatalog(candidate: SessionModelCandidate, available: readonly LazyCatalogItem[]): boolean {
  if (!available.length) return true
  if (candidate.provider) {
    return available.some((item) => item.provider === candidate.provider && item.modelId === candidate.modelId)
  }
  return available.some((item) => item.modelId === candidate.modelId)
}

export type ResolvedSessionModel = {
  source: SessionModelSource
  model: string
  modelMeta: { provider?: string; modelId?: string; name?: string }
  thinkingLevel: string
}

/**
 * Resolve initial model when opening a session (priority: explicit staged > last used in session > device default > empty).
 * If last-used model is confirmed unavailable (old provider deleted) and device default is available, fall back to device default.
 */
export function resolveInitialSessionModel(input: {
  sessionId: string
  staged?: LazyPendingModel | null
  archiveModel?: SessionModelCandidate | null
  archiveThinking?: string | null
  rowModel?: SessionModelCandidate | null
  rowThinking?: string | null
  defaultModel?: SessionModelCandidate | null
  defaultThinking?: string | null
  catalog?: readonly LazyCatalogItem[]
  available?: readonly LazyCatalogItem[]
}): ResolvedSessionModel {
  const catalog = input.catalog ?? []
  const available = input.available ?? []
  if (input.staged && input.staged.sessionId === input.sessionId && input.staged.model) {
    const m = input.staged.model
    const name = m.name || resolveCatalogModelName(m, catalog)
    return {
      source: "staged",
      model: name,
      modelMeta: { provider: m.provider, modelId: m.modelId, name },
      thinkingLevel: (input.staged.thinkingLevel || "").trim(),
    }
  }
  const recorded = input.archiveModel ?? input.rowModel ?? null
  const recordedThinking = (input.archiveThinking || input.rowThinking || "").trim()
  const defModel = input.defaultModel ?? null
  const defThinking = (input.defaultThinking || "").trim()
  if (recorded) {
    const unavailableWithValidDefault =
      available.length > 0 &&
      !isModelAvailableInCatalog(recorded, available) &&
      defModel !== null &&
      isModelAvailableInCatalog(defModel, available)
    if (!unavailableWithValidDefault) {
      const name = resolveCatalogModelName(recorded, catalog)
      const provider =
        recorded.provider ||
        catalog.find((item) => item.modelId === recorded.modelId)?.provider ||
        undefined
      return {
        source: "archive",
        model: name,
        modelMeta: { ...(provider ? { provider } : {}), modelId: recorded.modelId, name },
        thinkingLevel: recordedThinking,
      }
    }
  }
  if (defModel) {
    const name = resolveCatalogModelName(defModel, catalog)
    return {
      source: "default",
      model: name,
      modelMeta: { ...(defModel.provider ? { provider: defModel.provider } : {}), modelId: defModel.modelId, name },
      thinkingLevel: defThinking,
    }
  }
  return { source: "none", model: "", modelMeta: {}, thinkingLevel: "" }
}

/** Stage selected thinking level for a not-loaded session (preserving previously chosen model for the same session). */
export function stageLazyThinking(prev: LazyPendingModel | null, sessionId: string, level: string): LazyPendingModel {
  const next: LazyPendingModel = { sessionId, thinkingLevel: level }
  if (prev?.sessionId === sessionId && prev.model) next.model = prev.model
  return next
}
