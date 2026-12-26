import { useCallback, useMemo, type RefObject } from "react"
import type { QueryClient } from "./data/queryClient.ts"
import type { SessionLibrary } from "./data/sessionLibrary.ts"
import { SessionFiles, type FileAccess, type ForkPoint, type SessionReference } from "./data/sessionFiles.ts"
import type { LazySelection } from "./lazySession.ts"
import type { SessionEntry } from "./devices.ts"
import { buildListedSession, upsertSortedSessionRow } from "./relayHelpers.ts"

type FileCommands = {
  dataClient: QueryClient
  access: (ref: SessionReference) => FileAccess
  library: SessionLibrary
  lazySessionRef: RefObject<LazySelection | null>
  setLazySelection: (selection: LazySelection) => void
}

/** Apply receipts to the matching version only. Reconciliation comes from
 * the catalog, never a filename or the device selected when a reply lands. */
export function useRelayFileCommands({ dataClient, access, library, lazySessionRef, setLazySelection }: FileCommands) {
  const files = useMemo(() => new SessionFiles(dataClient, access, id => library.schedule(id)), [dataClient, access, library])

  const renameSessionFile = useCallback(async (target: SessionReference, name: string) => {
    const { current } = access(target)
    const data = await files.rename(target, name)
    if (!current()) return
    const same = (row: SessionEntry | LazySelection) => row.id === target.sessionId &&
      (row.clearedAt ?? 0) === target.clearedAt && row.fileRevision === target.fileRevision
    const selected = lazySessionRef.current
    if (selected?.deviceId === target.deviceId && same(selected)) {
      setLazySelection({ ...selected, title: data.name, fileRevision: data.fileRevision })
    }
    library.patch(target.deviceId, rows => rows.map(row =>
      same(row) ? { ...row, name: data.name, fileRevision: data.fileRevision } : row))
  }, [files, access, library, lazySessionRef, setLazySelection])

  const forkSessionFile = useCallback(async (target: SessionReference, point?: ForkPoint) => {
    const { current } = access(target)
    const { session, deviceId } = await files.fork(target, point)
    const row: SessionEntry = {
      ...session, name: session.name ?? "", firstMessage: "", active: false, online: false,
    }
    if (current() && !library.isRemoved(deviceId, row.id)) {
      library.patch(deviceId, rows => rows.some(item => item.id === row.id) ? rows : upsertSortedSessionRow(rows, row))
    }
    return { ...buildListedSession(row, row), deviceId, accessRevision: target.accessRevision }
  }, [files, access, library])

  const deleteSession = useCallback(async (target: SessionReference, requireTrash: boolean) => {
    const { current } = access(target)
    const data = await files.delete(target, requireTrash)
    // Local history and drafts are cleared only by sessions.check, even
    // when the deletion receipt beats that update.
    if (current() && !library.isRemoved(target.deviceId, target.sessionId)) library.schedule(target.deviceId)
    return data
  }, [files, access, library])

  return { renameSessionFile, exportSessionFile: files.export, refreshSessionFile: files.lookup, forkSessionFile, deleteSession }
}
