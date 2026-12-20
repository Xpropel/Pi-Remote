/**
 * On-demand archive fetch for unloaded sessions: relay keeps only a bounded
 * archive cache, so selecting a saved session whose body was evicted asks the
 * device for that one session's archive before the user has to send a message.
 */
import { useEffect, type MutableRefObject } from "react"
import type { Device } from "./devices.ts"
import type { LazySelection } from "./lazySession.ts"
import type { ArchiveSession } from "./sessionArchive.ts"

export interface UseRelayArchiveFetchArgs {
  authed: boolean
  lazySession: LazySelection | null
  devices: readonly Device[]
  archiveTick: number
  archivesRef: MutableRefObject<Map<string, ArchiveSession>>
  archiveRequestedRef: MutableRefObject<Set<string>>
  runDeviceCommand: (deviceId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>
}

export function useRelayArchiveFetch(args: UseRelayArchiveFetchArgs) {
  const { authed, lazySession, devices, archiveTick, archivesRef, archiveRequestedRef, runDeviceCommand } = args

  useEffect(() => {
    const selected = lazySession
    if (!authed || !selected || !selected.id || !selected.deviceId) return
    const key = `${selected.deviceId}\n${selected.id}`
    if (archivesRef.current.has(key)) {
      archiveRequestedRef.current.delete(key)
      return
    }
    if (archiveRequestedRef.current.has(key)) return
    const device = devices.find((item) => item.id === selected.deviceId)
    if (!device?.online) return
    archiveRequestedRef.current.add(key)
    void runDeviceCommand(selected.deviceId, "get_session_archive", { sessionId: selected.id }).catch(() => {
      archiveRequestedRef.current.delete(key)
    })
  }, [authed, lazySession, devices, archiveTick, archivesRef, archiveRequestedRef, runDeviceCommand])
}
