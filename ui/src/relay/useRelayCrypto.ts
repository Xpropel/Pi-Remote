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
import type { ArchiveSession } from "./sessionArchive.ts"
import type { ViewerIdentityCore, ViewerIdentityState } from "./viewerIdentity.ts"
import { waitForHeader, releaseHeaderWaiters, retainKeys, retainRoomFacts, pruneRoomEntries, schedulePruning } from "./roomLifetime.ts"

export interface UseRelayCryptoArgs {
  roomKeyCacheRef: MutableRefObject<RoomKeyCache>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  ensureIdentityReady: () => Promise<ViewerIdentityCore | null>
  syncIdentityState: () => void
  wsRef: MutableRefObject<WebSocket | null>
  authedRef: MutableRefObject<boolean>
  currentRoom: string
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
    currentRoom,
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
  const previewKickedRef = useRef(new Map<string, symbol>())
  const titleKickedRef = useRef(new Map<string, symbol>())

  const epoch = useRef(0)
  const resetLoginCrypto = useCallback(() => {
    // A fresh tab login can reuse room IDs, including "admin" account
    // names. Never reuse a previous server's pending snapshots or keys.
    epoch.current++
    for (const entry of roomCryptoRef.current.values()) releaseHeaderWaiters(entry.keyWaiters)
    roomCryptoRef.current.clear()
    roomKeyCacheRef.current.clear()
    roomChainsRef.current.clear()
    previewKickedRef.current.clear()
    titleKickedRef.current.clear()
    setRoomCryptoStatuses({})
    setDecryptFailures({})
    setDecryptedPreviews(new Map())
  }, [roomKeyCacheRef])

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

  const retireRoomCrypto = useCallback((rooms: ReadonlySet<string>, ciphertexts: ReadonlySet<string>) => {
    for (const id of rooms) {
      const entry = roomCryptoRef.current.get(id)
      if (entry) releaseHeaderWaiters(entry.keyWaiters)
      roomCryptoRef.current.delete(id)
      roomChainsRef.current.delete(id)
    }
    if (rooms.size) {
      roomKeyCacheRef.current.forget(rooms)
      const retain = new Set(roomCryptoRef.current.keys())
      setRoomCryptoStatuses(prev => retainRoomFacts(prev, retain))
      setDecryptFailures(prev => retainRoomFacts(prev, retain))
    }
    if (!ciphertexts.size) return
    for (const ct of ciphertexts) {
      previewKickedRef.current.delete(ct)
      titleKickedRef.current.delete(ct)
    }
    setDecryptedPreviews(prev => {
      const kept = new Map(prev)
      for (const ct of ciphertexts) kept.delete(ct)
      return kept
    })
  }, [roomKeyCacheRef])

  const noteDecryptFailures = useCallback((roomId: string, count: number) => {
    if (!roomId || count <= 0) return
    setDecryptFailures((prev) => ({ ...prev, [roomId]: (prev[roomId] ?? 0) + count }))
  }, [])

  const wakeRoomKeyWaiters = useCallback((roomId: string) => {
    const entry = roomCryptoRef.current.get(roomId)
    if (!entry || !entry.keyWaiters.length) return
    releaseHeaderWaiters(entry.keyWaiters)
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

  useEffect(() => {
    const retain = new Set(rooms.map(room => room.id))
    if (currentRoom) retain.add(currentRoom)
    pruneRoomEntries(roomCryptoRef.current, roomChainsRef.current, retain, currentRoom)
    return schedulePruning(() => {
      setRoomCryptoStatuses(prev => retainRoomFacts(prev, retain))
      setDecryptFailures(prev => retainRoomFacts(prev, retain))
    })
  }, [rooms, currentRoom])

  const enqueueRoomCryptoTask = useCallback((roomId: string, task: () => Promise<void>) => {
    const prev = roomChainsRef.current.get(roomId) ?? Promise.resolve()
    const entry = roomCryptoEntryOf(roomId)
    const run = () => entry === roomCryptoRef.current.get(roomId) ? task() : undefined
    const next = prev.then(run, run).then(undefined, () => {})
    roomChainsRef.current.set(roomId, next)
    void next.then(() => {
      if (roomChainsRef.current.get(roomId) === next) roomChainsRef.current.delete(roomId)
    })
  }, [roomCryptoEntryOf])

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
      const started = epoch.current
      const entry = roomCryptoEntryOf(roomId)
      if (!entry.keyInfo && park) {
        await waitForHeader(entry.keyWaiters, ROOM_KEY_WAIT_MS)
      }
      const core = identityCoreRef.current ?? (await ensureIdentityReady())
      if (!core || started !== epoch.current || roomCryptoRef.current.get(roomId) !== entry) return null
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
      if (started !== epoch.current || roomCryptoRef.current.get(roomId) !== entry) return null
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
      const ticket = Symbol()
      previewKickedRef.current.set(ct, ticket)
      void (async () => {
        const started = epoch.current
        const core = identityCoreRef.current ?? (await ensureIdentityReady())
        const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
        if (previewKickedRef.current.get(ct) !== ticket) return
        if (!ackKey) {
          previewKickedRef.current.delete(ct)
          return
        }
        const text = await decryptCtText(ackKey, ct)
        if (started !== epoch.current || previewKickedRef.current.get(ct) !== ticket) return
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
      const ticket = Symbol()
      titleKickedRef.current.set(ct, ticket)
      void (async () => {
        const started = epoch.current
        const core = identityCoreRef.current ?? (await ensureIdentityReady())
        const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
        if (titleKickedRef.current.get(ct) !== ticket) return
        if (!ackKey) {
          titleKickedRef.current.delete(ct)
          return
        }
        const text = await decryptCtText(ackKey, ct)
        if (started !== epoch.current || titleKickedRef.current.get(ct) !== ticket) return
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
    const previews = new Set<string>()
    const titles = new Set<string>()
    for (const room of rooms) {
      if (room.firstMessageEnc) previews.add(room.firstMessageEnc)
      for (const waiting of room.waiting ?? []) if (waiting.titleEnc) titles.add(waiting.titleEnc)
      if (room.waitingPrompt?.titleEnc) titles.add(room.waitingPrompt.titleEnc)
    }
    for (const list of Object.values(sessionsByDevice)) {
      for (const session of list) if (session.firstMessageEnc) previews.add(session.firstMessageEnc)
    }
    for (const entry of inbox) if (entry.titleEnc) titles.add(entry.titleEnc)
    for (const ct of previewKickedRef.current.keys()) if (!previews.has(ct)) previewKickedRef.current.delete(ct)
    for (const ct of titleKickedRef.current.keys()) if (!titles.has(ct)) titleKickedRef.current.delete(ct)
    const visible = new Set([...previews, ...titles])
    for (const ct of previews) kickPreviewDecryption(ct)
    for (const ct of titles) kickTitleDecryption(ct)
    cryptoDrainRef.current()
    return schedulePruning(() => setDecryptedPreviews(prev => retainKeys(prev, visible)))
  }, [rooms, sessionsByDevice, inbox, viewerIdentity.hasAck, viewerIdentity.ackFp, kickPreviewDecryption, kickTitleDecryption])

  // The preview subscription checks ownership again after asynchronous
  // decryption. Only that consumer may publish into the archive cache.
  const decryptArchive = useCallback(
    async (session: ArchiveSession) => {
      const started = epoch.current
      const core = identityCoreRef.current ?? (await ensureIdentityReady())
      if (started !== epoch.current) return null
      const ackKey = core?.ackCryptoKey(core.accountId()) ?? null
      const decrypted = await decryptArchiveSessionPayload(session, ackKey)
      return started === epoch.current ? decrypted : null
    },
    [ensureIdentityReady, identityCoreRef],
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
    resetLoginCrypto,
    retireRoomCrypto,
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
    enqueueRoomCryptoTask,
    awaitRoomKey,
    decryptArchive,
    deferEncSnapshot,
    deferEncRoomEvent,
    previewRooms,
    previewInbox,
    previewSessionsByDevice,
  }
}
