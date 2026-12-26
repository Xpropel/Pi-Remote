/**
 * Settings > Devices > System operations -- state owner (one instance per
 * expanded device).
 *
 * Loads get_host_diag + get_pi_update_info on mount, sends the four mutating
 * commands through the existing device-command channel, and tracks the
 * attach-held operationStatus. The opening load also reads
 * get_operation_status directly and merges the two status copies by
 * freshness: with an active session get_host_diag is answered by the
 * extension and its fixed-shape reply carries no operationStatus, so
 * without the direct read a previous operation's result row would not come
 * back on reopen (the diag field remains the fallback for device builds
 * without the status command). While an operation runs it polls
 * get_operation_status every 2s. Polling tolerates
 * failures (restart_host / update_components take the device offline
 * mid-operation by design); on the terminal status it refreshes the update
 * info and the diag so the version block reflects the outcome. Unmounting
 * stops all polling; the persisted status is re-read on the next mount, so
 * closing and reopening the area loses nothing.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { settingsSessionKey, useSettingsOperationTarget } from "./useSettingsOperationTarget.ts"
import type { SettingsRelayLike } from "./settingsWrite.ts"
import { hostDiagErrorText } from "../../model/hostDiag.ts"
import type { DeviceLike } from "./devicesLogic.ts"
import { notifySettingsPiRestarted } from "./settingsWriteHooks.ts"
import {
  deviceBusyOf,
  deviceOpsSupportedOf,
  IDLE_OPERATION_STATUS,
  mergedOperationStatusOf,
  normalizePiUpdateInfo,
  updateVersionChanged,
  operationErrorTextOf,
  operationStartedStatusOf,
  trackedOperationId,
  requestedStatusOf,
  operationStatusReplyOf,
  systemOpsDiagOf,
  SYSTEM_OPS_NO_COMMAND_TEXT,
  type DeviceBusy,
  type OperationKind,
  type OperationStatus,
  type PiUpdateInfo,
  type RoomBusyLike,
  type SystemOpsDiag,
} from "./systemOpsLogic.ts"
import { t } from "../../../i18n/index.ts"

export type SystemOpsRelayLike = Pick<SettingsRelayLike,
  "sidebarOwner" | "roomId" | "runDeviceCommand" | "settingsSession" | "authed" | "browserOnline">

export interface SystemOpsDeviceLike extends DeviceLike {
  id: string
  features?: string[]
  pairRef?: string
}

const POLL_MS = 2000

export interface UseSystemOps {
  loadPhase: "loading" | "ready" | "error"
  loadError: string
  diag: SystemOpsDiag | null
  update: PiUpdateInfo | null
  updateCheckError: string | null
  status: OperationStatus
  busy: DeviceBusy
  confirmKind: OperationKind | null
  setConfirmKind: (kind: OperationKind | null) => void
  /** Sends the confirmed command; rejects with a user-ready Error so the dialog can keep the error inside. */
  startOperation: (kind: OperationKind) => Promise<void>
  recheckUpdate: () => void
  reload: () => void
}

// Reset the entire operation view before rendering a different login or
// registration, but keep an in-flight restart mounted during a disconnect.
export function systemOpsKey(relay: SystemOpsRelayLike, device: SystemOpsDeviceLike) {
  return JSON.stringify([settingsSessionKey(relay), device.id, device.pairRef])
}

export function useSystemOps(relay: SystemOpsRelayLike, device: SystemOpsDeviceLike, rooms: readonly RoomBusyLike[]): UseSystemOps {
  const deviceId = device.id
  const relayRef = useRef(relay)
  useLayoutEffect(() => { relayRef.current = relay }, [relay])
  const scopeKey = systemOpsKey(relay, device)
  const scope = useMemo(() => ({ key: scopeKey }), [scopeKey])
  const live = useRef<typeof scope | null>(scope)
  const waiting = useRef<typeof scope | null>(null)
  const isCurrent = useCallback(() => live.current === scope && relayRef.current.settingsSession?.current() !== false, [scope])
  const updateSeq = useRef(0)
  const loadSeqRef = useRef(0)

  const [loadPhase, setLoadPhase] = useState<"loading" | "ready" | "error">("loading")
  const [loadError, setLoadError] = useState("")
  const [diag, setDiag] = useState<SystemOpsDiag | null>(null)
  const [update, setUpdate] = useState<PiUpdateInfo | null>(null)
  const [updateCheckError, setUpdateCheckError] = useState<string | null>(null)
  const [status, setStatus] = useState<OperationStatus>(IDLE_OPERATION_STATUS)
  const { checkTarget, setConfirmOpen, confirmOpen } = useSettingsOperationTarget(relay, deviceId)
  const [selected, setSelected] = useState<OperationKind | null>(null)
  const confirmKind = confirmOpen ? selected : null
  const setConfirmKind = useCallback((kind: OperationKind | null) => {
    setSelected(kind)
    setConfirmOpen(kind !== null)
  }, [setConfirmOpen])

  useLayoutEffect(() => {
    live.current = scope
    return () => {
      live.current = null
      waiting.current = null
    }
  }, [scope])

  const runCommand = useCallback(
    (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      if (!isCurrent() || relayRef.current.authed === false || relayRef.current.browserOnline === false) {
        return Promise.reject(new Error(t("The selected computer changed. Review the target before continuing.")))
      }
      const fn = relayRef.current.runDeviceCommand
      if (typeof fn !== "function") return Promise.reject(new Error(SYSTEM_OPS_NO_COMMAND_TEXT))
      return fn(deviceId, command, args)
    },
    [deviceId, isCurrent],
  )

  const fetchUpdate = useCallback(async () => {
    const seq = ++updateSeq.current
    try {
      const info = normalizePiUpdateInfo(await runCommand("get_pi_update_info"))
      if (!isCurrent() || seq !== updateSeq.current) return
      if (info) {
        setUpdate(info)
        setUpdateCheckError(null)
      } else {
        setUpdate(null)
        setUpdateCheckError(t("Device did not return version information"))
      }
    } catch (error) {
      if (!isCurrent() || seq !== updateSeq.current) return
      setUpdate(null)
      setUpdateCheckError(operationErrorTextOf(error))
    }
  }, [runCommand, isCurrent])

  const loadAll = useCallback(
    async (initial: boolean) => {
      const seq = ++loadSeqRef.current
      const [diagResult, statusResult] = await Promise.allSettled([
        runCommand("get_host_diag"),
        // The attach-direct status read rides along: with an active session
        // the extension answers get_host_diag and its reply carries no
        // operationStatus, so this is the read that restores a previous
        // operation's result on open. Its failure only loses that copy.
        runCommand("get_operation_status"),
        // The update check runs alongside; its failure is a row state, not a load failure.
        fetchUpdate(),
      ])
      if (!isCurrent() || seq !== loadSeqRef.current) return
      const commandStatus = statusResult.status === "fulfilled" ? operationStatusReplyOf(statusResult.value) : null
      if (diagResult.status === "fulfilled") {
        const next = systemOpsDiagOf(diagResult.value)
        if (next) {
          setDiag(next)
          const mergedStatus = mergedOperationStatusOf(next.operationStatus, commandStatus)
          // While an operation is tracked as running, a read that raced its
          // acceptance may still report the previous status; only adopt
          // statuses that belong to the same operation kind.
          setStatus(prev => prev.state === "running" && (prev.operationId || mergedStatus.kind !== prev.kind) ? prev : mergedStatus)
          setLoadPhase("ready")
          setLoadError("")
          return
        }
      }
      if (initial) {
        setLoadPhase("error")
        setLoadError(diagResult.status === "rejected" ? hostDiagErrorText(diagResult.reason) : t("No device data to display"))
      }
    },
    [runCommand, fetchUpdate, isCurrent],
  )

  const readable = device.online && deviceOpsSupportedOf(device) && relay.authed !== false && relay.browserOnline !== false
  useEffect(() => {
    if (!readable) return
    // Skip the throwaway subscription during a Strict Mode mount.
    let active = true
    void Promise.resolve().then(() => {
      if (active && isCurrent()) void loadAll(true)
    })
    return () => { active = false }
  }, [readable, loadAll, isCurrent])

  // One diag refresh, used when an operation lands: the version block and
  // the availability facts must reflect the post-operation device state.
  const refreshDiag = useCallback(async () => {
    try {
      const next = systemOpsDiagOf(await runCommand("get_host_diag"))
      if (next && isCurrent()) setDiag(next)
    } catch {
      // The block keeps its last values; reopening the area reloads anyway.
    }
  }, [runCommand, isCurrent])

  // Poll the attach-held status while an operation runs.
  const running = status.state === "running"
  const { kind, operationId } = status
  useEffect(() => {
    if (!running || !kind) return
    let cancelled = false
    let inFlight = false
    const tick = async () => {
      let nextStatus: OperationStatus | null = null
      try {
        const reply = await runCommand("get_operation_status", operationId ? { operationId } : undefined)
        nextStatus = requestedStatusOf(reply, kind, operationId)
      } catch {
        // A device build without the status command, or the device is
        // mid-restart; the diag fallback below (or the next poll) covers it.
      }
      if (!nextStatus && !operationId && !cancelled) {
        try {
          const nextDiag = systemOpsDiagOf(await runCommand("get_host_diag"))
          if (nextDiag) {
            if (!cancelled && isCurrent()) setDiag(nextDiag)
            nextStatus = nextDiag.operationStatus
          }
        } catch {
          // Expected while restart_host / update_components hold the device
          // offline; the next poll reads the boot-completed status.
        }
      }
      if (cancelled || !isCurrent() || !nextStatus || nextStatus.kind !== kind) return
      setStatus(nextStatus)
      if (nextStatus.state === "succeeded" || nextStatus.state === "failed") {
        if (nextStatus.state === "succeeded" && nextStatus.restart?.restarted !== 0 && (nextStatus.kind === "harness_restart" || nextStatus.kind === "update_pi")) {
          notifySettingsPiRestarted(deviceId, relayRef.current.roomId, relayRef.current.sidebarOwner)
        }
        void fetchUpdate()
        void refreshDiag()
      }
    }
    const timer = window.setInterval(() => {
      if (cancelled || inFlight) return
      inFlight = true
      void tick().finally(() => { inFlight = false })
    }, POLL_MS)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [running, kind, operationId, runCommand, fetchUpdate, refreshDiag, deviceId, isCurrent])

  const expectedVersion = update?.canUpdate ? update.latestVersion : undefined
  const startOperation = useCallback(
    async (kind: OperationKind) => {
      checkTarget()
      if (confirmKind !== kind || !isCurrent() || !device.online || running || waiting.current === scope) {
        throw new Error(t("The selected computer changed. Review the target before continuing."))
      }
      if (kind === "update_pi" && !expectedVersion) {
        throw new Error(t("Check for Pi updates"))
      }
      waiting.current = scope
      let operationId: string | undefined
      try {
        const args = kind === "update_pi" ? { expectedVersion } : undefined
        operationId = trackedOperationId(await runCommand(kind, args))
      } catch (error) {
        if (isCurrent() && updateVersionChanged(error)) void fetchUpdate()
        throw new Error(operationErrorTextOf(error))
      } finally {
        if (waiting.current === scope) waiting.current = null
      }
      if (!isCurrent()) return
      ++loadSeqRef.current
      ++updateSeq.current
      setStatus(operationStartedStatusOf(kind, Date.now(), operationId))
    },
    [runCommand, expectedVersion, fetchUpdate, checkTarget, confirmKind, scope, isCurrent, device.online, running],
  )

  const recheckUpdate = useCallback(() => {
    setUpdate(null)
    setUpdateCheckError(null)
    void fetchUpdate()
  }, [fetchUpdate])

  const reload = useCallback(() => {
    void loadAll(loadPhase !== "ready")
  }, [loadAll, loadPhase])

  const busy = useMemo(() => deviceBusyOf(rooms, deviceId), [rooms, deviceId])

  return {
    loadPhase,
    loadError,
    diag,
    update,
    updateCheckError,
    status,
    busy,
    confirmKind,
    setConfirmKind,
    startOperation,
    recheckUpdate,
    reload,
  }
}
