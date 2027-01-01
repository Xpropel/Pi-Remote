import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { mergeModelMeta, modelMetaFrom, type ModelMeta } from "@/chat/composerTools"
import type { ComputerModels, AvailableChoices } from "./data/computerModels.ts"
import type { ComputerProfiles } from "./data/computerProfiles.ts"
import { roomDeviceId, type Device, type RoomInfo, type SessionEntry } from "./devices"
import {
  extractDeviceModelSnapshot,
  parseSessionModel,
  resolveInitialSessionModel,
  type DeviceModelSnapshot,
  type LazyCatalogItem,
  type LazyPendingModel,
  type LazySelection,
  type ResolvedSessionModel,
  type SessionModelCandidate,
  type SessionModelSource,
} from "./lazySession"
import { createRoomReplyOrder, type CurrentField } from "./roomReplies"
import type { SessionLibrary } from "./data/sessionLibrary.ts"
import { selectedArchiveSession, type ArchiveSession } from "./sessionArchive.ts"
import type { AgentMessage } from "./transcript"

type ModelRow = {
  id: string
  deviceId?: string
  clearedAt?: number
  lastModel?: SessionModelCandidate
  lastThinkingLevel?: string
}

export interface UseRelayModelSyncDeps {
  authed: boolean
  authedRef: MutableRefObject<boolean>
  devices: Device[]
  devicesRef: MutableRefObject<Device[]>
  roomsRef: MutableRefObject<RoomInfo[]>
  roomId: string
  roomRef: MutableRefObject<string>
  selectedDeviceRef: MutableRefObject<string | null>
  lazySession: LazySelection | null
  lazySessionRef: MutableRefObject<LazySelection | null>
  lazyPendingModelRef: MutableRefObject<LazyPendingModel | null>
  lazyCatalogRef: MutableRefObject<{ deviceId: string; items: LazyCatalogItem[] } | null>
  archivesRef: MutableRefObject<Map<string, ArchiveSession>>
  archiveIndex: ReadonlyMap<string, ArchiveSession>
  sessionsByDevice: Record<string, SessionEntry[]>
  library: SessionLibrary
  profiles: ComputerProfiles
  thinkingLevelRef: MutableRefObject<string>
  setModel: Dispatch<SetStateAction<string>>
  setModelMeta: Dispatch<SetStateAction<ModelMeta>>
  setThinkingLevel: Dispatch<SetStateAction<string>>
  models: ComputerModels
}

/**
 * Per-conversation model & thinking-level hydration:
 * - Restores an existing conversation's last-used model from its archive/manifest or live state;
 * - Falls back to the computer’s current default model when a
 *   conversation has no prior model or its previous provider is no longer available;
 * - Keeps `modelSourceRef` precedence (`live` > `staged` > `archive` > `default` > `none`) so
 *   delayed archives or device catalog reads never clobber live/explicit selections.
 */
export function useRelayModelSync(deps: UseRelayModelSyncDeps) {
  const {
    authed,
    authedRef,
    devices,
    devicesRef,
    roomsRef,
    roomId,
    roomRef,
    selectedDeviceRef,
    lazySession,
    lazySessionRef,
    lazyPendingModelRef,
    lazyCatalogRef,
    archivesRef,
    archiveIndex,
    sessionsByDevice,
    library,
    profiles,
    thinkingLevelRef,
    setModel,
    setModelMeta,
    setThinkingLevel,
    models,
  } = deps

  const [replyOrder] = useState(createRoomReplyOrder)
  const modelSourceRef = useRef<SessionModelSource>("none")
  const deviceModelsRef = useRef(new Map<string, DeviceModelSnapshot>())
  const deviceModelsInFlightRef = useRef(new Map<string, Promise<DeviceModelSnapshot | null>>())
  const catalogLoadedAt = useRef(new Map<string, number>())
  const catalogRetryAt = useRef(new Map<string, number>())
  const hydrateRef = useRef<() => void>(() => {})

  const recordDeviceModels = useCallback(
    (deviceId: string, data: AvailableChoices) => {
      if (!deviceId) return
      const snap = extractDeviceModelSnapshot(data)
      if (data.partial) snap.available = []
      lazyCatalogRef.current = { deviceId, items: snap.catalog }
      catalogRetryAt.current.delete(deviceId)
      catalogLoadedAt.current.set(deviceId, Date.now())
      deviceModelsRef.current.set(deviceId, snap)
    },
    [lazyCatalogRef],
  )

  const applyResolvedModel = useCallback(
    (resolved: ResolvedSessionModel) => {
      modelSourceRef.current = resolved.source
      setModel(resolved.model)
      setModelMeta(resolved.modelMeta)
      thinkingLevelRef.current = resolved.thinkingLevel
      setThinkingLevel(resolved.thinkingLevel)
    },
    [setModel, setModelMeta, setThinkingLevel, thinkingLevelRef],
  )

  const resetModelState = useCallback(
    (clearCache = false) => {
      replyOrder.reset()
      modelSourceRef.current = "none"
      thinkingLevelRef.current = ""
      setModel("")
      setModelMeta({})
      setThinkingLevel("")
      if (clearCache) {
        deviceModelsRef.current.clear()
        catalogLoadedAt.current.clear()
        catalogRetryAt.current.clear()
        deviceModelsInFlightRef.current.clear()
      }
    },
    [replyOrder, setModel, setModelMeta, setThinkingLevel, thinkingLevelRef],
  )

  const resolveSessionModelFor = useCallback(
    (
      sessionId: string,
      deviceId: string | null,
      rowHint?: ModelRow | null,
    ): ResolvedSessionModel => {
      const listed = deviceId ? library.snapshot().sessionsByDevice[deviceId]?.find(row => row.id === sessionId) : undefined
      const hint = rowHint?.id === sessionId && (!rowHint.deviceId || rowHint.deviceId === deviceId) ? rowHint : undefined
      const target = hint ?? roomsRef.current.find(room => room.id === sessionId && roomDeviceId(room) === deviceId) ?? listed
      // Reused IDs can have an older archive and an older paged row.
      // Both model and thinking must belong to the selected generation.
      const known = (listed?.clearedAt ?? 0) === (target?.clearedAt ?? 0) ? listed : undefined
      const archive = deviceId && target ? selectedArchiveSession(archivesRef.current, {
        deviceId, id: sessionId, clearedAt: target.clearedAt,
      }, null) : undefined
      const cached = deviceId ? deviceModelsRef.current.get(deviceId) : undefined
      const profile = deviceId ? profiles.current(deviceId) : undefined
      const configured = profile?.defaultModel && profile.defaultProvider
        ? { provider: profile.defaultProvider, modelId: profile.defaultModel }
        : null
      return resolveInitialSessionModel({
        sessionId,
        staged: lazyPendingModelRef.current,
        archiveModel: parseSessionModel(archive?.lastModel),
        archiveThinking: archive?.lastThinkingLevel ?? null,
        rowModel: parseSessionModel(hint?.lastModel ?? known?.lastModel),
        rowThinking: hint?.lastThinkingLevel ?? known?.lastThinkingLevel ?? null,
        defaultModel: configured ?? cached?.defaultModel ?? null,
        defaultThinking: profile?.defaultThinkingLevel ?? "",
        catalog: cached?.catalog,
        available: cached?.available,
      })
    },
    [archivesRef, lazyPendingModelRef, profiles, library, roomsRef],
  )

  const ensureDeviceModels = useCallback(
    (deviceId: string) => {
      if (!deviceId || !authedRef.current) return
      if (!devicesRef.current.some((item) => item.id === deviceId && item.online)) return
      if (deviceModelsInFlightRef.current.has(deviceId) || (catalogRetryAt.current.get(deviceId) ?? 0) > Date.now()) return
      // Snapshot hydration can run on every foreground selection. A
      // successful lookup without a configured default is still a result.
      // An explicit request from the model menu bypasses this path.
      const age = Date.now() - (catalogLoadedAt.current.get(deviceId) ?? 0)
      if (deviceModelsRef.current.has(deviceId) && age >= 0 && age < 60_000) return
      const pending = models.available(deviceId, { background: true })
        .then((data) => {
          if (deviceModelsInFlightRef.current.get(deviceId) !== pending) return null
          recordDeviceModels(deviceId, data)
          // Hydration can itself issue the query when no catalog is cached.
          // Only rehydrate on success, while this request still owns the slot.
          hydrateRef.current()
          return deviceModelsRef.current.get(deviceId) ?? null
        })
        .catch(() => {
          if (deviceModelsInFlightRef.current.get(deviceId) === pending) {
            catalogRetryAt.current.set(deviceId, Date.now() + 30_000)
          }
          return null
        })
        .finally(() => {
          if (deviceModelsInFlightRef.current.get(deviceId) === pending) deviceModelsInFlightRef.current.delete(deviceId)
        })
      deviceModelsInFlightRef.current.set(deviceId, pending)
    },
    [authedRef, devicesRef, recordDeviceModels, models],
  )

  const seedSessionModel = useCallback(
    (
      sessionId: string,
      deviceId: string | null,
      opts?: { rowHint?: ModelRow | null; fetchIfMissing?: boolean },
    ) => {
      replyOrder.reset()
      const resolved = resolveSessionModelFor(sessionId, deviceId, opts?.rowHint)
      applyResolvedModel(resolved)
      if (opts?.fetchIfMissing && deviceId && (resolved.source === "none" || !deviceModelsRef.current.has(deviceId))) {
        ensureDeviceModels(deviceId)
      }
      return resolved
    },
    [applyResolvedModel, ensureDeviceModels, replyOrder, resolveSessionModelFor],
  )

  const rememberModel = useCallback(
    (message?: AgentMessage, source: SessionModelSource = "live") => {
      if (!message) return
      let updated = false
      if (typeof message.model === "string" && message.model) {
        setModel(message.model)
        updated = true
      }
      const meta = modelMetaFrom(message)
      if (meta) {
        setModelMeta((prev) => mergeModelMeta(prev, meta))
        updated = true
      }
      if (updated) modelSourceRef.current = source
    },
    [setModel, setModelMeta],
  )

  const hydrateActiveSessionModel = useCallback(() => {
    const curSource = modelSourceRef.current
    if (curSource === "live" || curSource === "staged") return
    const lazy = lazySessionRef.current
    const activeId = lazy?.id || roomRef.current
    if (!activeId) return
    const activeRoom = !lazy ? roomsRef.current.find((r) => r.id === activeId) : null
    const activeDeviceId = lazy?.deviceId || (activeRoom ? roomDeviceId(activeRoom) : null) || selectedDeviceRef.current
    if (!activeDeviceId) return
    const resolved = resolveSessionModelFor(activeId, activeDeviceId, lazy ?? activeRoom)
    if (resolved.source !== "none") {
      applyResolvedModel(resolved)
    } else if (authedRef.current && !deviceModelsRef.current.has(activeDeviceId)) {
      ensureDeviceModels(activeDeviceId)
    }
  }, [applyResolvedModel, authedRef, ensureDeviceModels, lazySessionRef, resolveSessionModelFor, roomRef, roomsRef, selectedDeviceRef])

  useEffect(() => {
    hydrateRef.current = hydrateActiveSessionModel
  }, [hydrateActiveSessionModel])

  useEffect(() => {
    if (!authed) {
      catalogRetryAt.current.clear()
      catalogLoadedAt.current.clear()
    } else {
      const live = new Set(devices.map(device => device.id))
      const online = new Set(devices.filter(device => device.online).map(device => device.id))
      for (const id of catalogLoadedAt.current.keys()) if (!online.has(id)) catalogLoadedAt.current.delete(id)
      for (const id of catalogRetryAt.current.keys()) if (!online.has(id)) catalogRetryAt.current.delete(id)
      for (const id of deviceModelsInFlightRef.current.keys()) if (!online.has(id)) deviceModelsInFlightRef.current.delete(id)
      for (const id of deviceModelsRef.current.keys()) if (!live.has(id)) deviceModelsRef.current.delete(id)
      if (lazyCatalogRef.current && !live.has(lazyCatalogRef.current.deviceId)) lazyCatalogRef.current = null
    }
    hydrateActiveSessionModel()
  }, [archiveIndex, sessionsByDevice, lazySession, roomId, authed, devices, hydrateActiveSessionModel, lazyCatalogRef])

  useEffect(() => models.observe(deviceId => {
    deviceModelsInFlightRef.current.delete(deviceId)
    deviceModelsRef.current.delete(deviceId)
    catalogRetryAt.current.delete(deviceId)
    catalogLoadedAt.current.delete(deviceId)
    if (lazyCatalogRef.current?.deviceId === deviceId) lazyCatalogRef.current = null
  }), [models, lazyCatalogRef])

  useEffect(() => profiles.observeDefaults(deviceId => {
    if (modelSourceRef.current !== "none" && modelSourceRef.current !== "default") return
    const active = lazySessionRef.current?.deviceId ||
      roomsRef.current.find(room => room.id === roomRef.current)?.deviceId || selectedDeviceRef.current
    if (active === deviceId) hydrateActiveSessionModel()
  }), [profiles, hydrateActiveSessionModel, lazySessionRef, roomRef, roomsRef, selectedDeviceRef])

  const applyThinkingEvent = useCallback(
    (level: unknown) => {
      replyOrder.changed("thinking")
      const nextLvl = String(level || "")
      thinkingLevelRef.current = nextLvl
      setThinkingLevel(nextLvl)
    },
    [replyOrder, setThinkingLevel, thinkingLevelRef],
  )

  const applyModelSelectEvent = useCallback(
    (raw: unknown) => {
      replyOrder.changed("model")
      const m = raw as { name?: string; modelId?: string; id?: string } | undefined
      if (m) {
        setModel(m.name || m.modelId || m.id || "")
        modelSourceRef.current = "live"
      }
      const meta = modelMetaFrom(m)
      if (meta) {
        setModelMeta((prev) => mergeModelMeta(prev, meta))
        modelSourceRef.current = "live"
      }
    },
    [replyOrder, setModel, setModelMeta],
  )

  const applySnapshotModel = useCallback(
    (messages: AgentMessage[]) => {
      const hasStagedModel = !!(lazyPendingModelRef.current?.sessionId === roomRef.current && lazyPendingModelRef.current.model)
      if (hasStagedModel || modelSourceRef.current === "live") return
      for (let k = messages.length - 1; k >= 0; k -= 1) {
        const item = messages[k]
        if (item?.role === "assistant" && typeof item.model === "string" && item.model) {
          rememberModel(item, "archive")
          return
        }
      }
      if (modelSourceRef.current === "none") {
        const curRoom = roomsRef.current.find((r) => r.id === roomRef.current)
        const snapDeviceId = (curRoom ? roomDeviceId(curRoom) : null) ?? selectedDeviceRef.current
        if (snapDeviceId) ensureDeviceModels(snapDeviceId)
      }
    },
    [ensureDeviceModels, lazyPendingModelRef, rememberModel, roomRef, roomsRef, selectedDeviceRef],
  )

  const applyCommandModelResult = useCallback(
    (command: string, data: unknown, effectiveRoomId: string, current: CurrentField) => {
      if (!data || typeof data !== "object") return
      if (command === "set_model" && current("model", roomRef.current)) {
        const meta = modelMetaFrom((data as { model?: unknown }).model)
        if (meta) {
          modelSourceRef.current = "live"
          setModel(meta.name || meta.modelId || "")
          setModelMeta((prev) => mergeModelMeta(prev, meta))
        }
        const level = (data as { thinkingLevel?: string }).thinkingLevel
        if (level && current("thinking", roomRef.current)) {
          thinkingLevelRef.current = level
          setThinkingLevel(level)
        }
      } else if (command === "set_thinking_level" && current("thinking", roomRef.current)) {
        const level = (data as { level?: string }).level
        if (level) {
          thinkingLevelRef.current = level
          setThinkingLevel(level)
        }
      } else if (command === "get_state") {
        const st = data as { model?: unknown; thinkingLevel?: string }
        const stagedForRoom = lazyPendingModelRef.current?.sessionId === roomRef.current ? lazyPendingModelRef.current : null
        const useModel = current("model", roomRef.current)
        const meta = useModel ? modelMetaFrom(st.model) : null
        if (meta && !stagedForRoom?.model) {
          modelSourceRef.current = "live"
          setModel(meta.name || meta.modelId || "")
          setModelMeta((prev) => mergeModelMeta(prev, meta))
        } else if (useModel && !meta && !stagedForRoom?.model && modelSourceRef.current === "none") {
          const targetRoom = roomsRef.current.find((room) => room.id === effectiveRoomId)
          const targetDevice = (targetRoom ? roomDeviceId(targetRoom) : null) ?? selectedDeviceRef.current
          if (targetDevice) ensureDeviceModels(targetDevice)
        }
        if (current("thinking", roomRef.current) && typeof st.thinkingLevel === "string" && st.thinkingLevel && !stagedForRoom?.thinkingLevel) {
          thinkingLevelRef.current = st.thinkingLevel
          setThinkingLevel(st.thinkingLevel)
        }
      }
    },
    [ensureDeviceModels, lazyPendingModelRef, roomRef, roomsRef, selectedDeviceRef, setModel, setModelMeta, setThinkingLevel, thinkingLevelRef],
  )

  return {
    replyOrder,
    modelSourceRef,
    recordDeviceModels,
    ensureDeviceModels,
    seedSessionModel,
    resetModelState,
    rememberModel,
    applyThinkingEvent,
    applyModelSelectEvent,
    applySnapshotModel,
    applyCommandModelResult,
  }
}
