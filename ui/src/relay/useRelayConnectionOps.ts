/**
 * Connection control, query settlement, room-switch verification, and viewer
 * identity action callbacks extracted from `useRelay.ts`.
 */
import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { payloadLimitMessage, type CommandChannel } from "./commands.ts"
import {
  COPY,
  GET_SESSIONS_TIMEOUT_MS,
  RelayError,
  devicePlatformOf,
  roomDeviceId,
  samePath,
  type Device,
  type RoomInfo,
} from "./devices.ts"
import { parsePairLookup, type PairLookupInfo } from "./pairLink.ts"
import { pairLookupFrame } from "./protocol.ts"
import type { Notice, RelayQueryWaiter } from "./relayTypes.ts"
import { viewerIdentity as viewerIdentityFacade, type ViewerIdentityCore } from "./viewerIdentity.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayConnectionOpsArgs {
  wsRef: MutableRefObject<WebSocket | null>
  authedRef: MutableRefObject<boolean>
  tokenRef: MutableRefObject<string>
  stopRef: MutableRefObject<boolean>
  genRef: MutableRefObject<number>
  setTrying: Dispatch<SetStateAction<boolean>>
  setStatus: Dispatch<SetStateAction<string>>
  setRetryAt: Dispatch<SetStateAction<number | null>>
  setRetryCount: Dispatch<SetStateAction<number>>
  backoffRef: MutableRefObject<number>
  roomRef: MutableRefObject<string>
  roomsRef: MutableRefObject<RoomInfo[]>
  devicesRef: MutableRefObject<Device[]>
  expectedSessionFileRef: MutableRefObject<string | null>
  switchTicketRef: MutableRefObject<number>
  queriesRef: MutableRefObject<Map<string, RelayQueryWaiter>>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  keyAuthBlockedFpRef: MutableRefObject<string | null>
  pairLookupStashRef: MutableRefObject<{ code: string; info: PairLookupInfo } | null>
  channel: CommandChannel
  connectRef: MutableRefObject<() => void>
  ensureIdentityReady: () => Promise<ViewerIdentityCore | null>
  syncIdentityState: () => void
  setAuthed: Dispatch<SetStateAction<boolean>>
  setNotice: (next: Notice | ((prev: Notice) => Notice)) => void
}

export function useRelayConnectionOps(args: UseRelayConnectionOpsArgs) {
  const {
    wsRef,
    authedRef,
    tokenRef,
    stopRef,
    genRef, setTrying, setStatus, setRetryAt, setRetryCount,
    backoffRef,
    roomsRef,
    devicesRef,
    roomRef,
    expectedSessionFileRef,
    switchTicketRef,
    queriesRef,
    identityCoreRef,
    keyAuthBlockedFpRef,
    pairLookupStashRef,
    channel,
    connectRef,
    ensureIdentityReady,
    syncIdentityState,
    setAuthed,
    setNotice,
  } = args

  const querySeq = useRef(0)

  const settleQuery = useCallback(
    (id: string, msg: Record<string, unknown> | null, error: Error | null) => {
      const pending = queriesRef.current.get(id)
      if (!pending) return
      queriesRef.current.delete(id)
      window.clearTimeout(pending.timer)
      if (error) pending.reject(error)
      else pending.resolve(msg || {})
    },
    [queriesRef],
  )

  const rejectQueries = useCallback(
    (error: Error, onlyId = "") => {
      if (onlyId) {
        settleQuery(onlyId, null, error)
        return
      }
      for (const id of [...queriesRef.current.keys()]) settleQuery(id, null, error)
    },
    [queriesRef, settleQuery],
  )

  const sendQuery = useCallback(
    (frame: Record<string, unknown>) => {
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new RelayError("offline", t("Connection unavailable")))
      const id = "q" + (++querySeq.current) + "_" + Math.random().toString(36).slice(2, 8)
      const data = JSON.stringify({ ...frame, id })
      if (!channel.acceptsFrame(data)) return Promise.reject(new RelayError("payload_too_large", payloadLimitMessage()))
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          queriesRef.current.delete(id)
          reject(new RelayError("timeout", COPY.requestTimeout))
        }, GET_SESSIONS_TIMEOUT_MS)
        queriesRef.current.set(id, { resolve, reject, timer })
        try {
          ws.send(data)
        } catch {
          window.clearTimeout(timer)
          queriesRef.current.delete(id)
          reject(new RelayError("offline", t("Send failed")))
        }
      })
    },
    [channel, queriesRef, wsRef],
  )

  const suspendSocketRef = useRef<(() => void) | null>(null)
  const reconnectRef = useRef<number | null>(null)
  const clearConnectionHandlers = useCallback(() => {
    if (reconnectRef.current !== null) window.clearTimeout(reconnectRef.current)
    reconnectRef.current = null
    suspendSocketRef.current = null
  }, [])
  const suspendConnection = useCallback(() => {
    const suspend = suspendSocketRef.current
    clearConnectionHandlers()
    setRetryAt(null)
    suspend?.()
  }, [clearConnectionHandlers, setRetryAt])

  /** Both close paths release the socket once. A network outage waits for
   * recovery. A server disconnect uses backoff while the network is up. */
  const bindDisconnect = useCallback((ws: WebSocket, gen: number, guard: number, clearLiveState: () => void) => {
    const disconnected = (suspended: boolean) => {
      if (gen !== genRef.current || wsRef.current !== ws) return
      suspendSocketRef.current = null
      window.clearTimeout(guard)
      if (suspended) ++genRef.current
      if (stopRef.current) {
        channel.dispose(t("Connection closed"))
        return
      }
      wsRef.current = null
      channel.attach(null)
      authedRef.current = false
      setAuthed(false)
      setTrying(false)
      clearLiveState()
      // Suspend in-flight commands: same relay process returns result via dedupeKey after reconnect without re-executing
      channel.disconnected()
      // Fail pending queries (get_sessions, etc.) immediately instead of waiting 10s to time out
      // and misclassifying an empty device list as a legacy relay
      rejectQueries(new RelayError("offline", t("Connection disconnected")))
      if (!tokenRef.current) {
        setStatus(t("Not connected"))
        setRetryAt(null)
        channel.dispose(t("Connection closed"))
        return
      }
      setStatus(t("Disconnected"))
      if (suspended) {
        setRetryAt(null)
        return
      }
      // Real retry counter: +1 per unexpected disconnect, reset on auth success. Never fabricate attempt 1.
      setRetryCount((count) => count + 1)
      const wait = backoffRef.current
      backoffRef.current = Math.min(wait * 2, 20000)
      setRetryAt(Date.now() + wait)
      reconnectRef.current = window.setTimeout(() => connectRef.current(), wait)
    }
    ws.onclose = () => disconnected(false)
    suspendSocketRef.current = () => {
      // WebSocket.close() may wait for the dead network. Do not depend
      // on its close event to fence commands, queries or outbox claims.
      disconnected(true)
      try { ws.close() } catch { /* already detached */ }
    }
  }, [authedRef, backoffRef, channel, connectRef, genRef, rejectQueries, setAuthed,
    setRetryAt, setRetryCount, setStatus, setTrying, stopRef, tokenRef, wsRef])

  const reconnect = useCallback(
    (force: boolean) => {
      if (!tokenRef.current || stopRef.current) return
      const state = wsRef.current ? wsRef.current.readyState : WebSocket.CLOSED
      if (state === WebSocket.CONNECTING) return
      if (state === WebSocket.OPEN && !force) return
      if (state !== WebSocket.CLOSED) {
        authedRef.current = false
        setAuthed(false)
        channel.disconnected()
        rejectQueries(new RelayError("offline", t("Connection disconnected")))
      }
      backoffRef.current = 1000
      connectRef.current()
    },
    [authedRef, backoffRef, channel, connectRef, rejectQueries, setAuthed, stopRef, tokenRef, wsRef],
  )

  const reconnectNow = useCallback(() => reconnect(false), [reconnect])

  const checkSwitchedRoom = useCallback(
    async (roomId: string, sessionFile: string) => {
      const ticket = switchTicketRef.current
      const current = () => ticket === switchTicketRef.current && roomRef.current === roomId && expectedSessionFileRef.current === sessionFile
      try {
        const state = (await channel.command(roomId, "get_state", {}, t("Verification timed out"))) as { sessionFile?: string } | null
        const actual = state && state.sessionFile ? String(state.sessionFile).replace(/\\/g, "/") : ""
        if (!current()) return
        const switchedRoom = roomsRef.current.find((room) => room.id === roomId)
        const platform = switchedRoom ? devicePlatformOf(devicesRef.current, roomDeviceId(switchedRoom)) : undefined
        if (actual && !samePath(actual, sessionFile, platform)) {
          setNotice({ text: t("The switched session doesn't match expectations. Confirm which session to view in the list on the left."), tone: "warn" })
        }
      } catch {
        // Verification is best-effort. A newer switch still owns its own target.
      } finally {
        if (current()) expectedSessionFileRef.current = null
      }
    },
    [channel, devicesRef, expectedSessionFileRef, roomRef, roomsRef, setNotice, switchTicketRef],
  )

  const lookupPairLink = useCallback(
    async (code: string): Promise<PairLookupInfo> => {
      // The relay returns pair_lookup_result (or an id-bearing error), not
      // a generic ack. Keep the same query cancellation path as sessions.
      pairLookupStashRef.current = null
      const data = await sendQuery(pairLookupFrame(code))
      const info = parsePairLookup(data)
      pairLookupStashRef.current = { code, info }
      return info
    },
    [sendQuery, pairLookupStashRef],
  )

  const enableViewerIdentity = useCallback(async (registrationToken?: string) => {
    const state = await viewerIdentityFacade.enable(registrationToken)
    keyAuthBlockedFpRef.current = null
    syncIdentityState()
    reconnect(true)
    return state
  }, [keyAuthBlockedFpRef, reconnect, syncIdentityState])

  const disableViewerIdentity = useCallback(async () => {
    const core = identityCoreRef.current ?? (await ensureIdentityReady())
    await core?.forget()
    keyAuthBlockedFpRef.current = null
    syncIdentityState()
    reconnect(true)
  }, [ensureIdentityReady, identityCoreRef, keyAuthBlockedFpRef, reconnect, syncIdentityState])

  const retryViewerIdentityAuth = useCallback(() => {
    keyAuthBlockedFpRef.current = null
    reconnect(true)
  }, [keyAuthBlockedFpRef, reconnect])

  const notify = useCallback(
    (text: string, tone: "warn" | "bad" = "warn") => {
      if (!text) setNotice(null)
      else setNotice({ text, tone })
    },
    [setNotice],
  )

  return {
    settleQuery,
    rejectQueries,
    sendQuery,
    reconnect, bindDisconnect, clearConnectionHandlers, suspendConnection,
    reconnectNow,
    checkSwitchedRoom,
    lookupPairLink,
    enableViewerIdentity,
    disableViewerIdentity,
    retryViewerIdentityAuth,
    notify,
  }
}
