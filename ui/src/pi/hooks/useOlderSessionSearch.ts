import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { DATA_LIMITS } from "../../relay/data/contract.generated.ts"
import type { SessionEntry } from "../../relay/devices.ts"
import type { Relay } from "../../relay/useRelay.ts"
import type { PiSidebarSearchState } from "../sidebar/types.ts"

type Source = Pick<Relay,
  "selectedDeviceId" | "selectedDevice" | "sessionsByDevice" | "sessionPages" |
  "searchOlderSessions" | "settingsSession" | "sidebarOwner" | "sealedSearch">
type Phase = NonNullable<PiSidebarSearchState["older"]>
type Scope = {
  read: NonNullable<Source["searchOlderSessions"]>
  deviceId: string
  owner: string
  manual: boolean
  query: string
  cursor: string
}
type Result = {
  scope: Scope
  phase: Phase
  rows: SessionEntry[]
  revision?: string
  next?: string
}

export const INDEX_SEARCH_DELAY_MS = 280

/** Match loaded rows immediately. Search the unread part of the index
 * after typing settles. Search results stay separate from ordinary pages,
 * preserving the sidebar's depth and selection when the panel is closed. */
export function useOlderSessionSearch(relay: Source, value: string | null) {
  const deviceId = relay.selectedDeviceId
  const query = value?.trim() ?? ""
  const read = relay.searchOlderSessions
  const page = deviceId ? relay.sessionPages[deviceId] : undefined
  const cursor = page?.olderCursor
  const owner = JSON.stringify([relay.sidebarOwner?.relayId, relay.sidebarOwner?.accountId, relay.settingsSession?.id,
    relay.selectedDevice?.libraryRev, page?.accessRevision, page?.searchVersion])
  const manual = relay.sealedSearch
  const limit = !!cursor && query.length > DATA_LIMITS.searchChars
  const scope = useMemo<Scope | undefined>(() => read && deviceId && cursor && query && !limit
    ? { read, deviceId, cursor, query, owner, manual } : undefined, [read, deviceId, cursor, query, limit, owner, manual])
  const [result, setResult] = useState<Result>()
  const pending = useRef<AbortController | null>(null)
  const current = result?.scope === scope ? result : undefined
  const fetchPage = useCallback(async (target: Scope, previous?: Result) => {
    if (pending.current || previous?.phase === "done") return
    const operation = new AbortController()
    pending.current = operation
    const before = previous ?? { scope: target, rows: [] }
    setResult({ ...before, phase: "loading" })
    try {
      const page = await target.read(target.deviceId, target.query, previous?.next ?? target.cursor, operation.signal)
      if (operation.signal.aborted) return
      const base = page.restarted ? [] : before.rows
      const seen = new Set(base.map(row => row.id))
      if ((!page.restarted && previous?.revision && previous.revision !== page.revision) ||
          page.sessions.some(row => seen.has(row.id))) throw new Error("Inconsistent session matches")
      setResult({
        scope: target, revision: page.revision, rows: [...base, ...page.sessions],
        phase: page.nextCursor ? "more" : "done", next: page.nextCursor ?? undefined,
      })
    } catch {
      if (!operation.signal.aborted) setResult({ ...before, phase: "error" })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }, [])

  useEffect(() => {
    if (!scope) return
    const timer = scope.manual ? undefined : window.setTimeout(() => { void fetchPage(scope) }, INDEX_SEARCH_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      pending.current?.abort()
      pending.current = null
    }
  }, [scope, fetchPage])
  const run = useCallback(() => {
    if (!scope) return
    if (scope.manual && !current) void fetchPage(scope)
    else if (current && (current.phase === "more" || current.phase === "error")) void fetchPage(scope, current)
  }, [scope, current, fetchPage])
  const rows = current?.rows
  const sessionsByDevice = useMemo(() => {
    if (!deviceId || !rows?.length) return relay.sessionsByDevice
    const existing = relay.sessionsByDevice[deviceId] ?? []
    const known = new Set(existing.map(row => row.id))
    return { ...relay.sessionsByDevice, [deviceId]: [...existing, ...rows.filter(row => !known.has(row.id))] }
  }, [relay.sessionsByDevice, deviceId, rows])
  const phase: Phase | undefined = limit ? "limit" : scope ? current?.phase ?? (manual ? "ready" : "loading") : undefined
  return { sessionsByDevice, phase, run }
}
