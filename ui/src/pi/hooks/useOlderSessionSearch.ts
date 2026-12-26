import { useEffect, useMemo, useRef, useState } from "react"
import { DELETED_SESSIONS_KEY } from "../../relay/deletedSessions.ts"
import type { SessionEntry } from "../../relay/devices.ts"
import type { Relay } from "../../relay/useRelay.ts"
import type { PiSidebarSearchState } from "../sidebar/types.ts"

type Source = Pick<Relay, "selectedDeviceId" | "selectedDevice" | "sessionsByDevice" | "sessionPages" | "searchOlderSessions">
type Phase = NonNullable<PiSidebarSearchState["older"]>
type Scope = {
  read: NonNullable<Source["searchOlderSessions"]>
  deviceId: string
  query: string
  cursor: string
  libraryRev?: number
}
type Result = {
  scope: Scope
  phase: Phase
  rows: SessionEntry[]
  revision?: string
  next?: string
}

// Searches only run on an explicit action. The temporary rows go through
// the regular device, retention, archive, pin and selection logic. They
// never enter the page loader, generation tracking or persisted profiles.
export function useOlderSessionSearch(relay: Source, value: string | null) {
  const deviceId = relay.selectedDeviceId
  const query = value?.trim() ?? ""
  const read = relay.searchOlderSessions
  const cursor = deviceId && relay.sessionPages[deviceId]?.olderCursor
  const libraryRev = relay.selectedDevice?.libraryRev
  const scope = useMemo<Scope | undefined>(() =>
    read && deviceId && cursor && query && query.length <= 100
      ? { read, deviceId, cursor, query, libraryRev } : undefined,
  [read, deviceId, cursor, query, libraryRev])
  const [result, setResult] = useState<Result>()
  const pending = useRef<AbortController | null>(null)
  if (result && result.scope !== scope) setResult(undefined)
  const current = result?.scope === scope ? result : undefined
  useEffect(() => {
    if (!scope) return
    const cancel = () => {
      pending.current?.abort()
      pending.current = null
    }
    const hide = (event: StorageEvent) => {
      if (event.key !== DELETED_SESSIONS_KEY && event.key !== null) return
      cancel()
      setResult(undefined)
    }
    window.addEventListener("storage", hide)
    return () => {
      window.removeEventListener("storage", hide)
      cancel()
    }
  }, [scope])

  const sessionsByDevice = useMemo(() => {
    if (!current?.rows.length) return relay.sessionsByDevice
    const id = current.scope.deviceId
    const existing = relay.sessionsByDevice[id] ?? []
    const known = new Set(existing.map(row => row.id))
    const extra = current.rows.filter(row => !known.has(row.id))
    return { ...relay.sessionsByDevice, [id]: [...existing, ...extra] }
  }, [relay.sessionsByDevice, current])

  const run = async () => {
    if (!scope || pending.current || current?.phase === "done") return
    const operation = new AbortController()
    pending.current = operation
    const previous = current ?? { scope, rows: [] }
    setResult({ ...previous, phase: "loading" })
    try {
      const page = await scope.read(scope.deviceId, scope.query, current?.next ?? scope.cursor, operation.signal)
      if (operation.signal.aborted) return
      const base = page.restarted ? [] : previous.rows
      const seen = new Set(base.map(row => row.id))
      if ((!page.restarted && current?.revision && current.revision !== page.revision) ||
          page.sessions.some(row => seen.has(row.id))) throw new Error("Inconsistent session matches")
      setResult({
        scope, revision: page.revision, rows: [...base, ...page.sessions],
        phase: page.nextCursor ? "more" : "done", next: page.nextCursor ?? undefined,
      })
    } catch {
      if (!operation.signal.aborted) setResult({ ...previous, phase: "error" })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }
  const phase: Phase | undefined = scope ? current?.phase ?? "ready" : undefined
  return { sessionsByDevice, phase, run }
}
