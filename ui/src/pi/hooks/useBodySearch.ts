import { historyRevision } from "../../relay/data/sessionAccess.ts"
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import {
  errorCode, mergeDeviceSessions, roomDeviceId, samePath, type Device, type ListedSession, type RoomInfo, type SessionEntry,
} from "../../relay/devices.ts"
import { appendContentPage, type ContentMatches, type ContentRequest } from "../../relay/data/contentSearch.ts"
import type { Relay } from "../../relay/useRelay.ts"
import { BODY_SEARCH_QUERY_MIN, BODY_SEARCH_QUERY_MAX, bodySearchErrorText, contentCoverage } from "../../shell/searchModel.ts"
import { paletteBodyHitsOf, type PiPaletteBodyHit } from "../model/palette.ts"
import { openSessionRow } from "../model/sidebarSource.ts"
import type { PiSidebarSearchBody } from "../sidebar/types.ts"
import { t } from "../../i18n/index.ts"

type BodySearchRelay = Pick<Relay,
  "searchSessionBodies" | "selectedDeviceId" | "selectedDevice" | "settingsSession" | "sidebarOwner" | "sessionPages" |
  "authed" | "browserOnline" | "sealedSearch">
type Scope = { accessRevision: string; query: string; deviceId: string; owner: string; read: (request: ContentRequest) => Promise<ContentMatches> }
export type BodySearchUiState =
  | { phase: "idle" | "ready"; page?: undefined }
  | { phase: "unavailable"; text: string; page?: undefined }
  | { phase: "searching"; page?: ContentMatches }
  | { phase: "done"; page: ContentMatches }
  | { phase: "error"; text: string; restart: boolean; page?: ContentMatches }

export interface BodySearch {
  accessRevision?: string
  deviceId: string | null
  deviceName: string
  platform?: string
  state: BodySearchUiState
  run: () => void
}

/** No effect starts a device scan. The same action can start, cancel,
 * retry, or advance a page. Scope changes synchronously detach old hits
 * before the next computer, login or query is shown. */
export function useBodySearch(relay: BodySearchRelay, query: string, active: boolean): BodySearch {
  const deviceId = relay.selectedDeviceId
  const device = relay.selectedDevice
  const term = query.trim()
  const read = relay.searchSessionBodies
  const owner = JSON.stringify([relay.sidebarOwner?.relayId, relay.sidebarOwner?.accountId, relay.settingsSession?.id,
    relay.sealedSearch, deviceId && relay.sessionPages[deviceId]?.searchVersion])
  const accessRevision = historyRevision(device)
  const available = !!(accessRevision && relay.authed && relay.browserOnline && device?.online && !device.roomOnly)
  const long = term.length > BODY_SEARCH_QUERY_MAX
  const usable = active && !!deviceId && term.length >= BODY_SEARCH_QUERY_MIN
  const scope = useMemo<Scope | null>(() => deviceId && usable && accessRevision && available && !long
    ? { query: term, accessRevision, deviceId, owner, read } : null, [term, deviceId, accessRevision, owner, read, available, long, usable])
  const [last, setLast] = useState<{ scope: Scope; state: BodySearchUiState }>()
  const current = useRef<Scope | null>(null)
  const pending = useRef<AbortController | null>(null)
  const state: BodySearchUiState = useMemo(() => {
    if (!usable) return { phase: "idle" }
    if (long) return { phase: "unavailable", text: t("Use 2 to 100 characters to search messages.") }
    if (!available) return { phase: "unavailable", text: bodySearchErrorText("offline", "") }
    return last?.scope === scope ? last.state : { phase: "ready" }
  }, [usable, long, available, last, scope])

  useLayoutEffect(() => {
    current.current = scope
    return () => {
      current.current = null
      pending.current?.abort()
      pending.current = null
    }
  }, [scope])

  const run = useCallback(async () => {
    if (!scope || current.current !== scope) return
    if (state.phase === "searching") {
      pending.current?.abort()
      pending.current = null
      setLast({ scope, state: state.page ? { phase: "done", page: state.page } : { phase: "ready" } })
      return
    }
    if (pending.current || (state.phase === "done" && !state.page.nextCursor)) return
    const operation = pending.current = new AbortController()
    const before = state.phase === "error" && state.restart ? undefined : state.page
    const cursor = before?.nextCursor
    setLast({ scope, state: { phase: "searching", page: before } })
    try {
      const result = await scope.read({
        deviceId: scope.deviceId, accessRevision: scope.accessRevision, query: scope.query, ...(cursor && { cursor }), signal: operation.signal,
      })
      if (operation.signal.aborted || current.current !== scope) return
      setLast({ scope, state: { phase: "done", page: appendContentPage(before, result) } })
    } catch (error) {
      if (operation.signal.aborted || current.current !== scope) return
      const code = errorCode(error)
      const text = bodySearchErrorText(code, error instanceof Error ? error.message : "")
      setLast({ scope, state: { phase: "error", page: before, text, restart: code === "stale_cursor" } })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }, [scope, state])

  return useMemo(() => ({ deviceId, accessRevision, deviceName: device?.name ?? "", platform: device?.platform, state, run }),
    [deviceId, accessRevision, device?.name, device?.platform, state, run])
}

export function bodySearchNoteOf(state: BodySearchUiState, shown: number, filtered = false): string | undefined {
  if (state.phase === "unavailable") return state.text
  const page = state.page
  const notes: string[] = []
  if (state.phase === "searching") notes.push(t("Searching messages…"))
  if (state.phase === "error") notes.push(state.text)
  if (page) {
    if (state.phase === "done" && !shown) {
      if (filtered || page.filtered) notes.push(t("Some matches are hidden by your session filters."))
      else if (page.results.length) notes.push(t("Sessions with body matches are listed above"))
      else if (!page.truncated) notes.push(t("No messages matched."))
    }
    notes.push(contentCoverage(page))
  }
  return notes.length ? notes.join(" · ") : undefined
}

type Listed = { id: string; path?: string; deviceId?: string }

export function bodyResults(
  search: BodySearch, titleMatched: readonly Listed[],
  visible: (hit: PiPaletteBodyHit) => boolean = () => true,
): { body?: PiSidebarSearchBody; hits: PiPaletteBodyHit[] } {
  const { state, deviceId, deviceName, platform } = search
  if (state.phase === "idle" || !deviceId) return { hits: [] }
  const matches = state.page ? paletteBodyHitsOf(state.page, { id: deviceId, name: deviceName, platform, accessRevision: search.accessRevision }, titleMatched) : []
  const hits = matches.filter(visible)
  const action = state.phase === "ready" ? t("Search messages")
    : state.phase === "searching" ? t("Cancel search")
    : state.phase === "error" ? state.restart ? t("Search again") : t("Retry")
    : state.phase === "done" && state.page.nextCursor ? t("Search more files") : undefined
  return {
    hits,
    body: {
      deviceName, phase: state.phase, action,
      hits: hits.map(hit => ({ id: hit.id, label: hit.title, snippet: hit.snippet, matchCount: hit.matchCount })),
      note: bodySearchNoteOf(state, hits.length, matches.length !== hits.length),
    },
  }
}

interface BodyHitOpenRelay {
  roomId: string
  selectedDeviceId: string | null
  devices: readonly Device[]
  rooms: readonly RoomInfo[]
  sessionsByDevice: Readonly<Record<string, readonly SessionEntry[]>>
  selectDevice: (id: string) => void
  selectRoom: (id: string) => void
  selectListedSession: (row: ListedSession) => void
  notify: (text: string, tone: "warn") => void
}

/** Bind a body match to its exact computer and generation, including hits
 * outside the ordinary sidebar window. A path alone is never identity. */
export function openBodySearchHit(relay: BodyHitOpenRelay, hit: PiPaletteBodyHit, onOpened: () => void) {
  const device = relay.devices.find(d => d.id === hit.deviceId)
  if (!device || device.id !== relay.selectedDeviceId || historyRevision(device) !== hit.accessRevision) return
  const merged = mergeDeviceSessions(device, [...relay.rooms], [...(relay.sessionsByDevice[hit.deviceId] ?? [])])
  const listed = merged.find(x => x.id === hit.id)
  if (listed && ((listed.clearedAt ?? 0) !== hit.clearedAt ||
      (listed.path && !samePath(listed.path, hit.session, device.platform)) ||
      (listed.fileRevision && listed.fileRevision !== hit.fileRevision))) {
    relay.notify(t("The session list changed. Start the message search again."), "warn")
    return
  }
  const online = relay.rooms.some(room => room.id === hit.id && roomDeviceId(room) === device.id && room.online)
  openSessionRow(relay, {
    title: hit.title, cwd: hit.cwd, online, busy: false, viewers: 0, messageCount: 0, updatedAt: hit.mtime, openable: online,
    ...listed, id: hit.id, path: hit.session, deviceId: device.id, accessRevision: hit.accessRevision, clearedAt: hit.clearedAt, fileRevision: hit.fileRevision,
  }, onOpened)
}
