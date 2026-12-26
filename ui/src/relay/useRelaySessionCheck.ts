import { useState, useCallback, useEffect, useLayoutEffect, useRef, type MutableRefObject } from "react"
import type { NoticeStore } from "../chat/composer/noticeStore.ts"
import { t } from "../i18n/index.ts"
import type { OutboxState } from "../pi/model/outbox.ts"
import { purgeSessionDrafts, storedSessionDraftKeys } from "./drafts.ts"
import type { ServerInfo } from "./protocol.ts"
import type { SessionCheck } from "./data/contract.generated.ts"
import type { Query, QueryClient } from "./data/queryClient.ts"
import type { ArchiveSession } from "./sessionArchive.ts"
import type { SessionLibrary } from "./data/sessionLibrary.ts"
import { SessionChecks } from "./data/sessionChecks.ts"
import { readSidebarLocal } from "../pi/sidebar/useSidebarLocal.ts"
import { sidebarBindings } from "../pi/sidebar/storage.ts"
import { readDeletedSessions } from "./deletedSessions.ts"
import { deletedStorage } from "./relayHelpers.ts"
import { sessionChecks, type SessionRemoved } from "./sessionRemoved.ts"
import { SessionPreview, type PreviewSnapshot } from "./sessionPreview.ts"

/** Reconcile only identities this browser actually holds, including
 * the editor if there is no saved draft and the small archive cache.
 * Capture these once per login, then add newly persisted queue bindings. */
export function useRelaySessionCheck(
  query: Query, authed: boolean, server: ServerInfo, relayId: string, outbox: OutboxState,
  draftOwner: MutableRefObject<string>, archives: MutableRefObject<ReadonlyMap<string, unknown>>,
) {
  const [checks] = useState(() => new SessionChecks(query))
  useEffect(() => {
    if (!authed || !server.accountId) return
    const { accountId } = server
    const keys = [
      draftOwner.current,
      ...readDeletedSessions(deletedStorage(), Date.now()).keys(),
      ...storedSessionDraftKeys(),
      ...sidebarBindings(readSidebarLocal(), { accountId, relayId }),
    ]
    for (const key of archives.current.keys()) {
      const [deviceId, sessionId] = key.split("\n")
      keys.push(JSON.stringify([sessionId, deviceId, accountId, relayId]))
    }
    checks.add(sessionChecks(keys, { byRoom: {} }, relayId, accountId))
  }, [authed, server, relayId, draftOwner, archives, checks])
  useEffect(() => {
    if (authed) checks.add(sessionChecks([], outbox, relayId, server.accountId))
  }, [authed, server, relayId, outbox, checks])
  return checks
}

/** A browser may have missed both deletion and restoration. The room is
 * live again, so keep the selection and retire only its earlier local work. */
export async function retireOldVersions(
  msg: Pick<SessionCheck, "deviceId" | "restored">, relayId: string, accountId: string,
  purge: (record: SessionRemoved, legacy: ReadonlySet<string>, keep: ReadonlyMap<string, number>, accountId: string) => Promise<boolean>,
) {
  const { deviceId } = msg
  const versions = new Map(msg.restored)
  if (!versions.size) return true
  const ids = [...versions.keys()]
  const legacy = new Set<string>()
  const cleared = purgeSessionDrafts(ids, { deviceId, accountId, relayId }, legacy, versions)
  return await purge({ ids, deviceId }, legacy, versions, accountId) && cleared
}

export function useRelayCleanupNotice(
  { push: pushNotice, retract: retractNoticeStack }: Pick<NoticeStore, "push" | "retract">,
  selectedDeviceRef: MutableRefObject<string | null>, refresh: (deviceId: string) => void,
) {
  const cleanupPending = useRef(false)
  return useCallback((pending: boolean) => {
    if (pending === cleanupPending.current) return
    cleanupPending.current = pending
    const scope = "session-cleanup"
    if (!pending) { retractNoticeStack(scope); return }
    pushNotice({
      level: "warning", scope, dedupeKey: scope, sticky: true,
      title: t("The session was removed on the host. Relay cleanup is pending and will retry automatically."),
    })
    if (selectedDeviceRef.current) refresh(selectedDeviceRef.current)
  }, [pushNotice, retractNoticeStack, selectedDeviceRef, refresh])
}

/** Watch one unloaded session. Clearing the selection also stops the
 * relay forwarding background updates for its old preview. */
type Target = { id: string; deviceId: string; clearedAt?: number }
export function useSessionPreview(
  client: QueryClient, library: SessionLibrary, socket: MutableRefObject<WebSocket | null>,
  authed: boolean, server: ServerInfo, selection: Target | null, selected: MutableRefObject<Target | null>,
  decrypt: (session: ArchiveSession) => Promise<ArchiveSession | null>,
  store: (deviceId: string, session: ArchiveSession) => void,
) {
  const sessionId = selection?.id
  const deviceId = selection?.deviceId
  const clearedAt = selection?.clearedAt
  const accessRevision = deviceId ? library.accessRevision(deviceId) : undefined
  const [snapshot, setSnapshot] = useState<PreviewSnapshot | null>(null)
  const [preview] = useState(() => new SessionPreview(client.watchPreview, setSnapshot))
  useLayoutEffect(() => {
    const ws = socket.current
    if (!authed || !sessionId || !deviceId || !accessRevision || !ws) return
    return preview.select({
      server, target: { deviceId, sessionId, accessRevision }, decrypt, store,
      current: () => socket.current === ws && ws.readyState === WebSocket.OPEN &&
        selected.current?.id === sessionId && selected.current.deviceId === deviceId &&
        selected.current.clearedAt === clearedAt && library.accessRevision(deviceId) === accessRevision && !library.isRemoved(deviceId, sessionId),
    })
  }, [preview, socket, authed, server, selected, sessionId, deviceId, clearedAt, accessRevision, library, decrypt, store])
  const previewStatus = authed && snapshot?.server === server && snapshot.sessionId === sessionId &&
    snapshot.deviceId === deviceId && snapshot.accessRevision === accessRevision ? snapshot.status : null
  const retrySessionPreview = useCallback(() => preview.retry(deviceId, sessionId), [preview, deviceId, sessionId])
  return { preview, previewStatus, retrySessionPreview }
}
