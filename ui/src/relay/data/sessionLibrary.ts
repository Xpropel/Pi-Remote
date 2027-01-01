import { historyRevision } from "./sessionAccess.ts"
import { hiddenFor, withoutDeletedSessions, type SessionOwner } from "../deletedSessions.ts"
import { deviceErrorText, UNREGISTERED_DEVICE_ID, type Device, type SessionEntry } from "../devices.ts"
import { readSessionMatches, readSessionWindow, redactWindow, toEntry, type IndexWindow, type WindowRequest } from "../sessionPages.ts"
import { createPurgedSessionTable, purgedIdsOf, rememberPurgedSessions, restoreSessions, type SessionRemoved } from "../sessionRemoved.ts"
import { readContentPage, type ContentRequest, type SearchAccess } from "./contentSearch.ts"
import type { Query } from "./queryClient.ts"

type Scope = SessionOwner & { loginId: string }
type Subject = Pick<Device, "id" | "online" | "roomOnly" | "libraryRev" | "sessionAccess" | "accessRevision">
type Mode = "more" | "refresh"
type Flight = { mode: Mode; controller: AbortController }
type Library = {
  deviceId: string
  accessRevision: string
  window?: IndexWindow
  visible?: SessionEntry[]
  active?: Flight
  dirty?: boolean
  wantMore?: boolean
  expanded?: boolean
  error?: { message: string; retry: Mode }
  refresh?: ReturnType<typeof setTimeout>
  searchVersion: number
}

export type SessionPageState = {
  accessRevision: string
  loaded: number
  total: number
  hasMore: boolean
  olderCursor?: string
  expanded?: boolean
  loading: boolean
  loadingMore: boolean
  error?: string
  searchVersion: number
}

type Snapshot = {
  sessionsByDevice: Record<string, SessionEntry[]>
  sessionPages: Record<string, SessionPageState>
}

/** A device owns one immutable result window, one active read, and at
 * most one intent each to extend and refresh it. An empty cached page
 * and a page that has never arrived are distinct states. */
export class SessionLibrary {
  private readonly query: Query
  private owner?: Scope
  private devices = new Map<string, Subject>()
  private selected: string | null = null
  private libraries = new Map<string, Library>()
  private hidden: ReadonlyMap<string, number> = new Map()
  private purged = createPurgedSessionTable()
  private reconnecting = false
  private connected = false
  private listeners = new Set<() => void>()
  private value: Snapshot = { sessionsByDevice: {}, sessionPages: {} }

  constructor(query: Query) { this.query = query }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  readonly snapshot = () => this.value

  private publish() {
    const previous = this.value.sessionsByDevice
    const sessions = new Map<string, SessionEntry[]>()
    const pages = new Map<string, SessionPageState>()
    for (const [id, entry] of this.libraries) {
      if (entry.visible) sessions.set(id, entry.visible)
      const page = entry.window?.page
      pages.set(id, {
        accessRevision: entry.accessRevision,
        loaded: entry.window?.sessions.length ?? 0, total: page?.total ?? 0,
        hasMore: !!page?.nextCursor, loading: !!entry.active,
        loadingMore: !!entry.active && (entry.active.mode === "more" || !!entry.wantMore),
        ...(entry.expanded && { expanded: true }),
        ...(page?.nextCursor && { olderCursor: page.nextCursor }),
        ...(entry.error && { error: entry.error.message }),
        searchVersion: entry.searchVersion,
      })
    }
    const same = Object.keys(previous).length === sessions.size &&
      [...sessions].every(([key, rows]) => previous[key] === rows)
    this.value = { sessionsByDevice: same ? previous : Object.fromEntries(sessions), sessionPages: Object.fromEntries(pages) }
    for (const listener of this.listeners) listener()
  }

  /** Authenticate before accepting the first roster. New logins must not
   * inherit even an in-memory revision or a saved paging intent. */
  connect(scope: Scope, hidden: ReadonlyMap<string, number>) {
    if (this.owner && (this.owner.relayId !== scope.relayId || this.owner.accountId !== scope.accountId ||
        this.owner.loginId !== scope.loginId)) this.reset()
    this.owner = scope
    this.connected = true
    this.reconnecting = true
    this.purged = createPurgedSessionTable()
    this.hidden = hidden
  }

  roster(devices: readonly Subject[], selected: string | null) {
    const previous = this.devices
    this.devices = new Map(devices.filter(row => historyRevision(row) && row.id !== UNREGISTERED_DEVICE_ID).map(row => [row.id, row]))
    let changed = false
    for (const [id, entry] of this.libraries) {
      const next = this.devices.get(id)
      if (!next || next.accessRevision !== entry.accessRevision || previous.get(id)?.sessionAccess !== next.sessionAccess) {
        this.interrupt(entry)
        this.libraries.delete(id)
        changed = true
      } else if (this.reconnecting) {
        entry.dirty = true
        if (entry.window) entry.visible = this.visible(id, entry.window.sessions)
      } else if (next.libraryRev !== previous.get(id)?.libraryRev || (next.online && !previous.get(id)?.online)) {
        this.schedule(id)
      }
    }
    this.select(selected)
    if (this.reconnecting) {
      this.reconnecting = false
      for (const entry of this.libraries.values()) if (entry.dirty || entry.wantMore) this.start(entry)
    }
    if (changed) this.publish()
  }

  accessRevision(deviceId: string) { return historyRevision(this.devices.get(deviceId)) }

  select(deviceId: string | null) {
    const changed = deviceId !== this.selected
    this.selected = deviceId
    if (!deviceId || !this.connected || !this.devices.has(deviceId)) return
    const found = this.libraries.get(deviceId)
    if (found) {
      if (changed && !found.active && found.error) this.retry(deviceId)
      else if (found.dirty || found.wantMore) this.start(found)
      return
    }
    const accessRevision = this.accessRevision(deviceId)
    if (!accessRevision) return
    const entry = { deviceId, accessRevision, dirty: true, searchVersion: 0 }
    this.libraries.set(deviceId, entry)
    this.start(entry)
  }

  /** One short debounce per device. Later edits never postpone an
   * already scheduled refresh indefinitely. */
  readonly schedule = (deviceId: string, delay = 160) => {
    const entry = this.libraries.get(deviceId)
    if (!entry || !this.connected || entry.refresh !== undefined) return
    entry.refresh = setTimeout(() => {
      entry.refresh = undefined
      this.refresh(deviceId)
    }, delay)
  }

  readonly refresh = (deviceId: string) => {
    const entry = this.libraries.get(deviceId)
    if (!entry) return
    entry.dirty = true
    this.start(entry)
  }

  readonly more = (deviceId: string) => {
    const entry = this.libraries.get(deviceId)
    if (!entry?.window?.page.nextCursor || entry.active?.mode === "more") return
    // Refreshing a loaded page must not cancel a click in progress.
    // Expose the single queued request until it runs against the new cursor.
    if (entry.active && entry.wantMore) return
    entry.wantMore = true
    if (entry.active) this.publish()
    else this.start(entry)
  }

  readonly retry = (deviceId: string) => {
    const entry = this.libraries.get(deviceId)
    if (entry?.error?.retry === "more") this.more(deviceId)
    else this.refresh(deviceId)
  }

  private start(entry: Library) {
    if (!this.connected || entry.active) return
    const mode = entry.wantMore && entry.window?.page.nextCursor ? "more" : "refresh"
    entry.wantMore = false
    if (mode === "refresh") {
      clearTimeout(entry.refresh)
      entry.refresh = undefined
    }
    // The first reply to a resumed continuation must match the old
    // revision. Otherwise the window reader rebuilds it from scratch.
    entry.dirty = false
    entry.error = undefined
    const flight: Flight = { mode, controller: new AbortController() }
    entry.active = flight
    const { deviceId } = entry
    const cached = entry.window
    const request: WindowRequest = { deviceId, accessRevision: entry.accessRevision, mode, cached, signal: flight.controller.signal, background: this.selected !== deviceId }
    this.publish()
    void readSessionWindow(this.query, request).then(window => {
      if (entry.active !== flight) return
      if (mode === "more" && window.sessions.length > (cached?.sessions.length ?? 0)) entry.expanded = true
      entry.window = redactWindow(window, purgedIdsOf(this.purged, deviceId))
      if (!entry.window.page.nextCursor) entry.wantMore = false
      entry.visible = this.visible(deviceId, entry.window.sessions)
    }, error => {
      if (entry.active !== flight) return
      entry.error = { message: deviceErrorText(error), retry: mode }
    }).finally(() => {
      if (entry.active !== flight) return
      entry.active = undefined
      if (entry.dirty || (entry.wantMore && entry.window?.page.nextCursor)) this.start(entry)
      else this.publish()
    })
  }

  private visible<T extends { id: string }>(deviceId: string, sessions: T[]): T[] {
    if (!this.owner) return []
    const shown = withoutDeletedSessions(sessions, hiddenFor(this.hidden, { ...this.owner, deviceId }))
    const gone = purgedIdsOf(this.purged, deviceId)
    return gone?.size ? shown.filter(row => !gone.has(row.id)) : shown
  }

  setHidden(hidden: ReadonlyMap<string, number>) {
    this.hidden = hidden
    for (const entry of this.libraries.values()) {
      if (entry.window) entry.visible = this.visible(entry.deviceId, entry.window.sessions)
      entry.searchVersion++
    }
    this.publish()
  }

  /** Resolve an explicit address without expanding the visible window.
   * The lookup cannot revive a hidden row or cross a page owner change. */
  readonly locate = async (deviceId: string, sessionId: string, signal: AbortSignal) => {
    const entry = this.libraries.get(deviceId)
    const owner = this.owner
    const version = entry?.searchVersion
    const current = () => this.connected && this.owner === owner && this.selected === deviceId &&
      this.libraries.get(deviceId) === entry && entry?.searchVersion === version && !signal.aborted
    if (!entry || !current()) throw new DOMException("Aborted", "AbortError")
    const { accessRevision } = entry
    const result = await this.query("sessions.get", { deviceId, sessionId, accessRevision }, { signal })
    if (!current()) throw new DOMException("Aborted", "AbortError")
    if (result.deviceId !== deviceId || result.session.id !== sessionId ||
        !this.visible(deviceId, [result.session]).length) return null
    return { ...toEntry(result.session), deviceId, accessRevision }
  }

  readonly search = async (deviceId: string, term: string, cursor: string, signal: AbortSignal) => {
    const entry = this.libraries.get(deviceId)
    const version = entry?.searchVersion
    const current = () => this.connected && this.selected === deviceId &&
      this.libraries.get(deviceId) === entry && entry?.searchVersion === version && !signal.aborted
    if (!entry || !current()) throw new DOMException("Aborted", "AbortError")
    const page = await readSessionMatches(this.query, deviceId, entry.accessRevision, term, cursor, signal)
    if (!current()) throw new DOMException("Aborted", "AbortError")
    return { ...page, sessions: this.visible(deviceId, page.sessions) }
  }

  async searchContent(request: ContentRequest, access: SearchAccess) {
    const { deviceId } = request
    const entry = this.libraries.get(deviceId)
    const version = entry?.searchVersion
    const current = () => !!entry && this.connected && this.selected === deviceId &&
      this.libraries.get(deviceId) === entry && entry.searchVersion === version &&
      entry.accessRevision === request.accessRevision && access.current()
    const page = await readContentPage(this.query, request, { ...access, current })
    if (!current()) throw new DOMException("Aborted", "AbortError")
    const visible = this.visible(deviceId, page.results)
    const matches = new Map(visible.map(hit => [hit.id, hit]))
    // A known row can have been restored under the same ID. Never attach
    // a snippet from an older generation to the new file.
    for (const row of entry?.visible ?? []) {
      const hit = matches.get(row.id)
      if (hit && ((row.clearedAt ?? 0) !== hit.clearedAt || row.path !== hit.session ||
          (row.fileRevision && row.fileRevision !== hit.fileRevision))) matches.delete(row.id)
    }
    return { ...page, results: [...matches.values()], filtered: matches.size !== page.results.length }
  }

  /** A confirmed rename or fork can arrive before the index change.
   * Apply it to the visible rows only, never to the wire baseline. */
  patch(deviceId: string, update: (current: SessionEntry[]) => SessionEntry[]) {
    const entry = this.libraries.get(deviceId)
    if (!entry) return
    this.interrupt(entry)
    entry.visible = this.visible(deviceId, update(entry.visible ?? []))
    entry.searchVersion++
    this.schedule(deviceId)
    this.publish()
  }

  isRemoved(deviceId: string, id: string) { return !!purgedIdsOf(this.purged, deviceId)?.has(id) }

  invalidate(change: SessionRemoved, restored = false) {
    const { deviceId, ids } = change
    this.purged = restored ? restoreSessions(this.purged, change) : rememberPurgedSessions(this.purged, deviceId, ids)
    const entry = this.libraries.get(deviceId)
    if (!entry) return
    this.interrupt(entry)
    const gone = new Set(ids)
    if (entry.window) entry.window = redactWindow(entry.window, gone)
    if (entry.visible) entry.visible = entry.visible.filter(row => !gone.has(row.id))
    entry.searchVersion++
    this.schedule(deviceId)
    this.publish()
  }

  private interrupt(entry: Library) {
    clearTimeout(entry.refresh)
    entry.refresh = undefined
    const pending = entry.active
    entry.active = undefined
    if (pending?.mode === "more") entry.wantMore = true
    pending?.controller.abort()
  }

  disconnect() {
    this.connected = false
    for (const entry of this.libraries.values()) {
      this.interrupt(entry)
      entry.searchVersion++
    }
    this.publish()
  }

  reset() {
    this.connected = false
    this.owner = undefined
    this.selected = null
    this.hidden = new Map()
    this.purged = createPurgedSessionTable()
    this.devices.clear()
    for (const entry of this.libraries.values()) this.interrupt(entry)
    this.libraries.clear()
    this.publish()
  }
}
