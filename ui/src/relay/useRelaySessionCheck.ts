import { useState, useCallback, useEffect, useRef, type MutableRefObject } from "react"
import type { NoticeStore } from "../chat/composer/noticeStore.ts"
import { t } from "../i18n/index.ts"
import type { OutboxState } from "../pi/model/outbox.ts"
import { purgeSessionDrafts, storedSessionDraftKeys } from "./drafts.ts"
import { hasCap, type ServerInfo } from "./protocol.ts"
import { readSidebarLocal } from "../pi/sidebar/useSidebarLocal.ts"
import { sidebarBindings } from "../pi/sidebar/storage.ts"
import { readDeletedSessions } from "./deletedSessions.ts"
import { deletedStorage } from "./relayHelpers.ts"
import { sessionChecks, type SessionRemoved } from "./sessionRemoved.ts"

// Reconcile only identities this browser actually holds. No draft text,
// attachments, viewer credentials or queue payloads leave the browser.
export function useRelaySessionCheck(
  socket: MutableRefObject<WebSocket | null>, authed: boolean,
  server: ServerInfo, relayId: string, outbox: OutboxState,
) {
  const sent = useRef(new Set<string>())
  const keys = useRef<string[]>([])
  const retry = useRef<number | null>(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    sent.current.clear()
    keys.current = authed && hasCap(server, "session.cleanup") && server.accountId ? [
      ...readDeletedSessions(deletedStorage(), Date.now()).keys(),
      ...storedSessionDraftKeys(),
      ...sidebarBindings(readSidebarLocal(), { accountId: server.accountId, relayId }),
    ] : []
    return () => {
      if (retry.current !== null) window.clearTimeout(retry.current)
      retry.current = null
    }
  }, [authed, server, relayId, refresh])

  const defer = useCallback(() => {
    if (retry.current === null) retry.current = window.setTimeout(() => setRefresh(n => n + 1), 5000)
  }, [])

  useEffect(() => {
    const ws = socket.current
    if (!authed || !hasCap(server, "session.cleanup") || !server.accountId || ws?.readyState !== WebSocket.OPEN) return
    const next = new Set<string>()
    for (const frame of sessionChecks(keys.current, outbox, relayId, server.accountId)) {
      const payload = JSON.stringify(frame)
      next.add(payload)
      if (sent.current.has(payload)) continue
      try { ws.send(payload) } catch { defer() }
    }
    sent.current = next
  }, [socket, authed, server, relayId, outbox, refresh, defer])
  return defer
}

/** A browser may have missed both deletion and restoration. The room is
 * live again, so keep the selection and retire only its earlier local work. */
export async function retireOldVersions(
  msg: { deviceId?: unknown; restored?: unknown }, relayId: string, accountId: string,
  purge: (record: SessionRemoved, legacy: ReadonlySet<string>, keep: ReadonlyMap<string, number>, accountId: string) => Promise<boolean>,
) {
  if (typeof msg.deviceId !== "string" || !msg.deviceId || !Array.isArray(msg.restored) || !accountId) return true
  const deviceId = msg.deviceId
  const versions = new Map<string, number>()
  for (const item of msg.restored.slice(0, 200)) {
    if (Array.isArray(item) && typeof item[0] === "string" && Number.isSafeInteger(item[1]) && item[1] > 0) versions.set(item[0], item[1])
  }
  if (!versions.size) return true
  const ids = [...versions.keys()]
  const legacy = new Set<string>()
  const cleared = purgeSessionDrafts(ids, { deviceId, accountId, relayId }, legacy, versions)
  return await purge({ ids, deviceId }, legacy, versions, accountId) && cleared
}

export function useRelayCleanupNotice(
  { push: pushNotice, retract: retractNoticeStack }: Pick<NoticeStore, "push" | "retract">,
  selectedDeviceRef: MutableRefObject<string | null>, loadSessionsRef: MutableRefObject<(deviceId: string) => void>,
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
    if (selectedDeviceRef.current) loadSessionsRef.current(selectedDeviceRef.current)
  }, [pushNotice, retractNoticeStack, selectedDeviceRef, loadSessionsRef])
}

/** Watch one unloaded session. Clearing the selection also stops the
 * relay forwarding background updates for its old preview. */
export function useSessionPreview(
  socket: MutableRefObject<WebSocket | null>, authed: boolean, server: ServerInfo,
  selection: { id: string; deviceId: string } | null,
) {
  const id = selection?.id
  const deviceId = selection?.deviceId
  useEffect(() => {
    const ws = socket.current
    if (!authed || !hasCap(server, "session.preview") || !id || !deviceId || ws?.readyState !== WebSocket.OPEN) return
    try { ws.send(JSON.stringify({ type: "session_preview", sessionId: id, deviceId })) } catch { return }
    return () => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: "session_preview" })) } catch { /* Already disconnected. */ }
      }
    }
  }, [socket, authed, server, id, deviceId])
}
