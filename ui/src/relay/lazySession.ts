/** Local state machine for not-loaded sessions (no React).
 *
 *  Selecting an inactive session stores only a local selection while sentinel roomRef stays empty; only on send do we call
 *  harness_start and submit once after the room comes online. Transitions are pure functions because
 *  "duplicate sends" and "sending to old session after switching" are the two easiest bugs here. */

import type { PromptSelection } from "./initialPrompt.ts"
import type { SendImage } from "./transcript.ts"
import type { SendMode } from "../chat/composerTools.ts"
import type { ListedSession, RoomInfo } from "./devices.ts"
import { accessRevision } from "./data/contract.generated.ts"
import { sessionTitleOf } from "./titleText.ts"
import { t } from "../i18n/index.ts"

export type LazySelection = ListedSession & { deviceId: string; accountId?: string }

/** Persist only the address of the last authorized record. A restored
 * selection must pass an authenticated sessions.get before even its
 * title, draft, file path or first message can appear. */
export const LAZY_SESSION_STORAGE_KEY = "pi_lazy_session"

export type StoredSelection = {
  id: string
  deviceId: string
  accountId: string
  loginId: string
  relayId: string
  accessRevision: string
  clearedAt: number
}

export function serializeLazySelection(selection: LazySelection, loginId: string, relayId: string) {
  const { id, deviceId, accountId, accessRevision, clearedAt = 0 } = selection
  return JSON.stringify({ id, deviceId, accountId, loginId, relayId, accessRevision, clearedAt })
}

export function parseLazySelection(raw: string | null): StoredSelection | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const { id, deviceId, accountId, loginId, relayId, accessRevision: revision, clearedAt } = value as Record<string, unknown>
  if (typeof id !== "string" || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(id) ||
      typeof deviceId !== "string" || !deviceId || typeof accountId !== "string" || !accountId ||
      typeof loginId !== "string" || !loginId || typeof relayId !== "string" || !relayId ||
      !accessRevision.is(revision) || typeof clearedAt !== "number" || !Number.isSafeInteger(clearedAt) || clearedAt < 0) return null
  return { id, deviceId, accountId, loginId, relayId, accessRevision: revision, clearedAt }
}

export type LazySendPhase = "starting" | "waiting" | "sending"

export type LazySend = {
  /** Local sequence number per send: checks after async work whether queue was replaced/cancelled */
  token: number
  sessionId: string
  deviceId: string
  phase: LazySendPhase
  text: string
  /** Capture all choices when the user presses Send. A later model or
   * delivery-mode change belongs to the next message. */
  images?: SendImage[]
  expectedSelection?: PromptSelection
  mode: SendMode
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
    previewOnly: true,
    ...(row.enc !== undefined && { enc: row.enc }),
    ...(row.encReason && { encReason: row.encReason }),
    name,
    firstMessage: row.firstMessage || null,
    cwd: row.cwd || null,
    online: true,
    busy: false,
    viewers: 0,
    lastActivity: row.updatedAt || 0,
    ...(row.accountId ? { accountId: row.accountId } : {}),
    deviceId: row.deviceId,
    accessRevision: row.accessRevision,
    clearedAt: row.clearedAt,
  }
}

/** Only a real room owned by this computer can replace its preview.
 * Keep the preview first for the selected editor while the other computer's
 * live room remains accessible to navigation and inbox actions. */
export function withLazyRoom(rooms: RoomInfo[], lazy: RoomInfo | null): RoomInfo[] {
  if (!lazy) return rooms
  const at = rooms.findIndex(room => room.id === lazy.id && room.deviceId === lazy.deviceId &&
    (!room.accountId || room.accountId === lazy.accountId) && (room.clearedAt ?? 0) === (lazy.clearedAt ?? 0))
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
