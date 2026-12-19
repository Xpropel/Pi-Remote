/**
 * Per-room content decryption, ACK preview/title/archive decryption, and
 * deferred-frame queue management extracted from `useRelay.ts` (crypto Phase 3).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import { UNDECRYPTABLE_LABEL, decryptCtText, type RoomKeyCache } from "./contentDecrypt.ts"
import type { RoomInfo, SessionEntry } from "./devices.ts"
import type { InboxEntry } from "./inbox.ts"
import { contentKeyRequestFrame } from "./protocol.ts"
import {
  applyDecryptedPreviewsToInbox,
  applyDecryptedPreviewsToRooms,
  applyDecryptedPreviewsToSessions,
  decryptArchiveSessionPayload,
  deferEventInEntry,
  deferSnapshotInEntry,
} from "./relayFrameParsers.ts"
import { ROOM_KEY_WAIT_MS, type RoomCryptoEntry, type RoomCryptoStatus } from "./relayTypes.ts"
import { rememberSessionArchive, type ArchiveSession } from "./sessionArchive.ts"
import type { ViewerIdentityCore, ViewerIdentityState } from "./viewerIdentity.ts"
import { t } from "../i18n/index.ts"

export interface UseRelayCryptoArgs {
  roomKeyCacheRef: MutableRefObject<RoomKeyCache>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  ensureIdentityReady: () => Promise<ViewerIdentityCore | null>
  syncIdentityState: () => void
  wsRef: MutableRefObject<WebSocket | null>
  authedRef: MutableRefObject<boolean>
  archivesRef: MutableRefObject<Map<string, ArchiveSession>>
  onArchiveStored: () => void
  pushNotice: (input: { level: "error" | "warning" | "info"; title: string; scope?: string; dedupeKey?: string; sticky?: boolean }) => unknown
  rooms: RoomInfo[]
  sessionsByDevice: Record<string, SessionEntry[]>
  inbox: InboxEntry[]
  viewerIdentity: ViewerIdentityState
}

export function useRelayCrypto(args: UseRelayCryptoArgs) {
  const {
    roomKeyCacheRef,
    identityCoreRef,
    ensureIdentityReady,
    syncIdentityState,
    wsRef,
    authedRef,
    archivesRef,
    onArchiveStored,
    pushNotice,
    rooms,
    sessionsByDevice,
    inbox,
    viewerIdentity,
  } = args

  const roomCryptoRef = useRef(new Map<string, RoomCryptoEntry>())
  const cryptoDrainRef = useRef<() => void>(() => {})
  const roomChainsRef = useRef(new Map<string, Promise<void>>())
  const [decryptFailures, setDecryptFailures] = useState<Readonly<Record<string, number>>>({})
  const [roomCryptoStatuses, setRoomCryptoStatuses] = useState<Readonly<Record<string, RoomCryptoStatus>>>({})
  const [decryptedPreviews, setDecryptedPreviews] = useState<ReadonlyMap<string, string>>(new Map())
  const previewKickedRef = useRef(new Set<string>())
  const titleKickedRef = useRef(new Set<string>())
  const fileCappedNotifiedRef = useRef(new Set<string>())

  const roomCryptoEntryOf = useCallback((roomId: string): RoomCryptoEntry => {
    let entry = roomCryptoRef.current.get(roomId)
    if (!entry) {
      entry = { enc: false, keyInfo: null, status: null, keyWaiters: [], ackRequested: false, deferred: null, drainingDeferred: false }
      roomCryptoRef.current.set(roomId, entry)
    }
    return entry
  }, [])

  const noteRoomCryptoStatus = useCallback(
    (roomId: string, status: RoomCryptoStatus) => {
      const entry = roomCryptoEntryOf(roomId)
      if (entry.status === status) return
      entry.status = status
      setRoomCryptoStatuses((prev) => (prev[roomId] === status ? prev : { ...prev, [roomId]: status }))
    },
    [roomCryptoEntryOf],
  )

  const noteDecryptFailures = useCallback((roomId: string, count: number) => {
    if (!roomId || count <= 0) return
    setDecryptFailures((prev) => ({ ...prev, [roomId]: (prev[roomId] ?? 0) + count }))
  }, [])

  const wakeRoomKeyWaiters = useCallback((roomId: string) => {
    const entry = roomCryptoRef.current.get(roomId)
    if (!entry || !entry.keyWaiters.length) return
    const waiters = entry.keyWaiters
    entry.keyWaiters = []
    for (const wake of waiters) wake()
  }, [])

  const noteRoomKeyInfo = useCallback(
    (roomId: string, keyInfo: { ackFp: string; rckWrap: string }) => {
      const entry = roomCryptoEntryOf(roomId)
      entry.enc = true
      entry.keyInfo = keyInfo
      wakeRoomKeyWaiters(roomId)
    },
    [roomCryptoEntryOf, wakeRoomKeyWaiters],
  )

  const noteRoomsCrypto = useCallback(
    (list: readonly RoomInfo[]) => {
      for (const room of list) {
        if (room.enc !== undefined) roomCryptoEntryOf(room.id).enc = room.enc
      }
    },
    [roomCryptoEntryOf],
  )

  const noteFileCapped = useCallback(
    (roomId: string) => {
      if (!roomId || fileCappedNotifiedRef.current.has(roomId)) return
      fileCappedNotifiedRef.current.add(roomId)
      pushNotice({
        level: "error",
        title: t("This session has reached the relay's storage limit. New messages will no longer be saved to the relay; live conversation is unaffected, and saved history remains readable."),
        scope: `room:${roomId}`,
        dedupeKey: `file-capped:${roomId}`,
        sticky: true,
      })
    },
    [pushNotice],
  )

  const enqueueRoomCryptoTask = useCallback((roomId: string, task: () => Promise<void>) => {
    const prev = roomChainsRef.current.get(roomId) ?? Promise.resolve()
    const next = prev.then(task, task).then(undefined, () => {})
    roomChainsRef.current.set(roomId, next)
    void next.then(() => {
      if (roomChainsRef.current.get(roomId) === next) roomChainsRef.current.delete(roomId)
    })
  }, [])

  const requestAckForRoom = useCallback(
    (roomId: string) => {
      const entry = roomCryptoEntryOf(roomId)
      if (entry.ackRequested) return
      const ws = wsRef.current
      if (!ws || ws.readyState !== WebSocket.OPEN || !authedRef.current) return
      entry.ackRequested = true
      try {
        ws.send(JSON.stringify(contentKeyRequestFrame()))
      } catch {
        entry.ackRequested = false
      }
    },
    [authedRef, roomCryptoEntryOf, wsRef],
  )

  const awaitRoomKey = useCallback(
    async (roomId: string, park: boolean): Promise<CryptoKey | null> => {
      const entry = roomCryptoEntryOf(roomId)
      if (!entry.keyInfo && park) {
        await new Promise<void>((resolve) => {
          const timer = window.setTimeout(resolve, ROOM_KEY_WAIT_MS)
          entry.keyWaiters.push(() => {
            window.clearTimeout(timer)
            resolve()
          })
        })
      }
      const core = identityCoreRef.current ?? (await ensureIdentityReady())
      if (!core) return null
      const accountId = core.accountId()
      if (!entry.keyInfo) {
        if (!core.hasAckFor(accountId)) {
          noteRoomCryptoStatus(roomId, "waiting-ack")
          requestAckForRoom(roomId)
        } else {
          noteRoomCryptoStatus(roomId, "failed")
        }
        return null
      }
      const heldFp = core.ackFpFor(accountId)
      if (heldFp && entry.keyInfo.ackFp && heldFp !== entry.keyInfo.ackFp) {
        if (entry.status !== "mismatch") {
          noteRoomCryptoStatus(roomId, "mismatch")
          core.noteKeyMismatch([heldFp, entry.keyInfo.ackFp])
          syncIdentityState()
        }
        return null
      }
      const ackKey = core.ackCryptoKey(accountId)
      if (!ackKey) {
        noteRoomCryptoStatus(roomId, "waiting-ack")
        requestAckForRoom(roomId)
        return null
      }
      const key = await roomKeyCacheRef.current.roomKey(roomId, entry.keyInfo.ackFp, entry.keyInfo.rckWrap, ackKey)
      if (!key) {
        noteRoomCryptoStatus(roomId, "failed")
        return null
      }
      noteRoomCryptoStatus(roomId, "ready")
      return key
    },
    [ensureIdentityReady, identityCoreRef, noteRoomCryptoStatus, requestAckForRoom, roomCryptoEntryOf, roomKeyCacheRef, syncIdentityState],
  )

  const kickPreviewDecryption = useCallback(
    (ct: string) => {
      if (!ct || previewKickedRef.current.has(ct)) return
      previewKickedRef.current.add(ct)
      void (async () => {
        const core = identityCoreRef.current ?? (await ensureIdentityReady())
        const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
        if (!ackKey) {
          previewKickedRef.current.delete(ct)
          return
        }
        const text = await decryptCtText(ackKey, ct)
        const value = text ?? UNDECRYPTABLE_LABEL
        setDecryptedPreviews((prev) => {
          if (prev.get(ct) === value) return prev
          const next = new Map(prev)
          next.set(ct, value)
          return next
        })
      })()
    },
    [ensureIdentityReady, identityCoreRef],
  )

  const kickTitleDecryption = useCallback(
    (ct: string) => {
      if (!ct || titleKickedRef.current.has(ct)) return
      titleKickedRef.current.add(ct)
      void (async () => {
        const core = identityCoreRef.current ?? (await ensureIdentityReady())
        const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
        if (!ackKey) {
          titleKickedRef.current.delete(ct)
          return
        }
        const text = await decryptCtText(ackKey, ct)
        if (text === null) {
          titleKickedRef.current.delete(ct)
          return
        }
        setDecryptedPreviews((prev) => {
          if (prev.get(ct) === text) return prev
          const next = new Map(prev)
          next.set(ct, text)
          return next
        })
      })()
    },
    [ensureIdentityReady, identityCoreRef],
  )

  useEffect(() => {
    for (const room of rooms) if (room.firstMessageEnc) kickPreviewDecryption(room.firstMessageEnc)
    for (const list of Object.values(sessionsByDevice)) {
      for (const session of list) if (session.firstMessageEnc) kickPreviewDecryption(session.firstMessageEnc)
    }
    for (const room of rooms) {
      for (const waiting of room.waiting ?? []) if (waiting.titleEnc) kickTitleDecryption(waiting.titleEnc)
      if (room.waitingPrompt?.titleEnc) kickTitleDecryption(room.waitingPrompt.titleEnc)
    }
    for (const entry of inbox) if (entry.titleEnc) kickTitleDecryption(entry.titleEnc)
    cryptoDrainRef.current()
  }, [rooms, sessionsByDevice, inbox, viewerIdentity.hasAck, viewerIdentity.ackFp, kickPreviewDecryption, kickTitleDecryption])

  const decryptAndStoreArchive = useCallback(
    async (deviceId: string, session: ArchiveSession) => {
      const core = identityCoreRef.current ?? (await ensureIdentityReady())
      const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
      const decrypted = await decryptArchiveSessionPayload(session, ackKey)
      rememberSessionArchive(archivesRef.current, `${deviceId}\n${decrypted.id}`, decrypted)
      onArchiveStored()
    },
    [archivesRef, ensureIdentityReady, identityCoreRef, onArchiveStored],
  )

  const deferEncSnapshot = useCallback(
    (roomId: string, msg: Record<string, unknown>) => {
      deferSnapshotInEntry(roomCryptoEntryOf(roomId), msg)
    },
    [roomCryptoEntryOf],
  )

  const deferEncRoomEvent = useCallback(
    (roomId: string, msg: Record<string, unknown>) => {
      deferEventInEntry(roomCryptoEntryOf(roomId), msg)
    },
    [roomCryptoEntryOf],
  )

  const previewRooms = useMemo(() => applyDecryptedPreviewsToRooms(rooms, decryptedPreviews), [rooms, decryptedPreviews])
  const previewInbox = useMemo(() => applyDecryptedPreviewsToInbox(inbox, decryptedPreviews), [inbox, decryptedPreviews])
  const previewSessionsByDevice = useMemo(
    () => applyDecryptedPreviewsToSessions(sessionsByDevice, decryptedPreviews),
    [sessionsByDevice, decryptedPreviews],
  )

  return {
    roomCryptoRef,
    cryptoDrainRef,
    roomChainsRef,
    decryptFailures,
    roomCryptoStatuses,
    decryptedPreviews,
    roomCryptoEntryOf,
    noteRoomCryptoStatus,
    noteDecryptFailures,
    wakeRoomKeyWaiters,
    noteRoomKeyInfo,
    noteRoomsCrypto,
    noteFileCapped,
    enqueueRoomCryptoTask,
    awaitRoomKey,
    decryptAndStoreArchive,
    deferEncSnapshot,
    deferEncRoomEvent,
    previewRooms,
    previewInbox,
    previewSessionsByDevice,
  }
}
