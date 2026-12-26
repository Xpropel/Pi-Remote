/**
 * Settings > Pi restart -- React hook and shared confirmation dialog.
 *
 * Reuses the system-ops `harness_restart` + `get_operation_status` / `get_host_diag` polling protocol,
 * keeping per-device state at module scope so all settings entry points (sidebar, inline notes,
 * general, model & session) see a consistent restarting / succeeded / failed state with a single poller.
 */
import { sameSettingsSession, settingsSessionKey, useSettingsOperationTarget } from "./useSettingsOperationTarget.ts"
import { useCallback, useEffect, useRef, useLayoutEffect, useSyncExternalStore } from "react"
import { notifySettingsPiRestarted, useSettingsPendingRestart } from "./settingsWriteHooks.ts"
import {
  SETTINGS_PI_RESTART_TIMEOUT_TEXT,
  settingsPiRestartTargetOf,
  type SettingsPiRestartPhase,
  type SettingsPiRestartRelay,
  type SettingsPiRestartTarget,
} from "./settingsPiRestart.ts"
import { SystemOpsConfirm } from "./SystemOpsConfirm.tsx"
import {
  isFreshTerminalOperationStatus,
  restartFailureTextOf,
  operationErrorTextOf,
  trackedOperationId,
  requestedStatusOf,
  operationStatusReplyOf,
  systemOpsDiagOf,
  type OperationStatus,
  type OperationStatusBaseline,
} from "./systemOpsLogic.ts"
import { t } from "../../../i18n/index.ts"

const POLL_MS = 2000
const MAX_WAIT_MS = 90_000

export interface PiRestartEntry {
  phase: SettingsPiRestartPhase
  error: string
  startedAt: number
}

const IDLE_ENTRY: PiRestartEntry = { phase: "idle", error: "", startedAt: 0 }

const entries = new Map<string, PiRestartEntry>()
const lastHostStatuses = new Map<string, OperationStatusBaseline>()
const activePollers = new Map<string, () => void>()
const storeListeners = new Set<() => void>()
let storeEpoch = 0
let latestRelay: SettingsPiRestartRelay | null | undefined = null
let latestNotify: ((message: string, tone?: "warn" | "bad") => void) | undefined = undefined

function emitStore(): void {
  storeEpoch += 1
  for (const listener of storeListeners) listener()
}

function subscribeStore(listener: () => void): () => void {
  storeListeners.add(listener)
  return () => {
    storeListeners.delete(listener)
  }
}

function epochSnapshot(): number {
  return storeEpoch
}

function entryFor(deviceId: string | null): PiRestartEntry {
  if (!deviceId) return IDLE_ENTRY
  return entries.get(deviceId) ?? IDLE_ENTRY
}

function setEntry(deviceId: string, next: PiRestartEntry): void {
  entries.set(deviceId, next)
  emitStore()
}

function stopPoller(deviceId: string): void {
  const stop = activePollers.get(deviceId)
  if (!stop) return
  activePollers.delete(deviceId)
  stop()
}

function stopAllPollers(): void {
  for (const deviceId of [...activePollers.keys()]) stopPoller(deviceId)
}

function startPoller({
  deviceId,
  roomId,
  baseline,
  operationId,
}: {
  operationId?: string
  deviceId: string
  roomId: string | null | undefined
  baseline: OperationStatusBaseline | null
}): void {
  stopPoller(deviceId)
  let cancelled = false
  let inFlight = false
  const session = latestRelay
  const canPoll = () => sameSettingsSession(session, latestRelay) && latestRelay?.authed !== false
  const startedAt = Date.now()
  let seenRunning = false

  const finish = (phase: "succeeded" | "failed", error: string) => {
    if (cancelled) return
    cancelled = true
    activePollers.delete(deviceId)
    window.clearInterval(timer)
    setEntry(deviceId, { phase, error, startedAt })
    if (phase === "succeeded") {
      notifySettingsPiRestarted(deviceId, roomId, latestRelay?.sidebarOwner, startedAt)
      latestNotify?.(t("Pi has restarted. Saved settings are now in effect"))
    } else if (error) {
      latestNotify?.(error, "bad")
    }
  }

  const tick = async () => {
    if (cancelled || inFlight) return
    if (!sameSettingsSession(session, latestRelay)) {
      stopPoller(deviceId)
      return
    }
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      finish("failed", SETTINGS_PI_RESTART_TIMEOUT_TEXT)
      return
    }
    if (!canPoll()) return
    const runDevice = latestRelay?.runDeviceCommand
    if (typeof runDevice !== "function") return

    inFlight = true
    try {
      let nextStatus: OperationStatus | null = null
      try {
        const reply = await runDevice(deviceId, "get_operation_status", operationId ? { operationId } : undefined)
        nextStatus = requestedStatusOf(reply, "harness_restart", operationId)
      } catch {
        // Device may be unresponsive during restart or brief disconnect; fall back to host_diag below or retry next tick.
      }
      if (!canPoll()) return
      if (!nextStatus && !cancelled && !operationId) {
        try {
          const diag = systemOpsDiagOf(await runDevice(deviceId, "get_host_diag"))
          if (diag) nextStatus = diag.operationStatus
        } catch {
          // Expected restart disconnect window; wait for next tick.
        }
      }
      if (cancelled || !canPoll() || !nextStatus) return
      if (nextStatus.kind !== "harness_restart") return
      if (nextStatus.state === "running") {
        seenRunning = true
        return
      }
      if (!operationId && !isFreshTerminalOperationStatus(nextStatus, "harness_restart", seenRunning, baseline)) return
      lastHostStatuses.set(deviceId, {
        kind: nextStatus.kind,
        startedAt: nextStatus.startedAt,
        finishedAt: nextStatus.finishedAt,
      })
      if (nextStatus.state === "succeeded") {
        finish("succeeded", "")
        return
      }
      if (nextStatus.state === "failed") {
        finish("failed", restartFailureTextOf(nextStatus) || nextStatus.error || nextStatus.detail || t("Failed to restart Pi"))
      }
    } finally {
      inFlight = false
    }
  }

  const timer = window.setInterval(() => {
    void tick()
  }, POLL_MS)
  activePollers.set(deviceId, () => {
    cancelled = true
    window.clearInterval(timer)
  })
}

export interface UseSettingsPiRestartResult {
  target: SettingsPiRestartTarget
  pendingRestart: boolean
  phase: SettingsPiRestartPhase
  error: string
  running: boolean
  confirmOpen: boolean
  setConfirmOpen: (open: boolean) => void
  requestRestart: () => void
  confirmRestart: () => Promise<void>
  resetFeedback: () => void
}

export function useSettingsPiRestart(
  relay: SettingsPiRestartRelay | null | undefined,
  notify?: (message: string, tone?: "warn" | "bad") => void,
): UseSettingsPiRestartResult {
  useSyncExternalStore(subscribeStore, epochSnapshot, epochSnapshot)
  const relayRef = useRef(relay)
  useLayoutEffect(() => {
    relayRef.current = relay
    const changed = settingsSessionKey(relay) !== settingsSessionKey(latestRelay)
    latestRelay = relay
    // Session-aware clients keep observing a restart through temporary
    // disconnects. Older hosts expose only the authentication bit.
    if (!relay?.settingsSession?.current()) {
      if (relay?.authed === false) stopAllPollers()
    }
    if (changed) {
      stopAllPollers()
      entries.clear()
      lastHostStatuses.clear()
      latestNotify = undefined
      emitStore()
    }
    if (notify) latestNotify = notify
  }, [relay, notify])

  const target = settingsPiRestartTargetOf(relay)
  const pendingRestart = useSettingsPendingRestart(relay ?? {})
  const entry = entryFor(target.deviceId)
  const { confirmOpen, setConfirmOpen, checkTarget } = useSettingsOperationTarget(relay, target.deviceId)

  // Clear prior "succeeded" state once another write becomes pending restart (pendingRestart flips false -> true).
  const prevPendingRef = useRef(pendingRestart)
  useEffect(() => {
    if (!prevPendingRef.current && pendingRestart && target.deviceId) {
      const current = entryFor(target.deviceId)
      if (current.phase === "succeeded") {
        setEntry(target.deviceId, IDLE_ENTRY)
      }
    }
    prevPendingRef.current = pendingRestart
  }, [pendingRestart, target.deviceId])

  const requestRestart = useCallback(() => {
    if (!target.canRestart || entry.phase === "running") return
    setConfirmOpen(true)
  }, [entry.phase, target.canRestart, setConfirmOpen])

  const confirmRestart = useCallback(async () => {
    checkTarget()
    const currentRelay = relayRef.current
    const currentTarget = settingsPiRestartTargetOf(currentRelay)
    const deviceId = currentTarget.deviceId
    if (!deviceId || !currentTarget.canRestart || typeof currentRelay?.runDeviceCommand !== "function") {
      throw new Error(currentTarget.reason || t("Pi cannot be restarted right now"))
    }
    let baseline: OperationStatusBaseline | null = lastHostStatuses.get(deviceId) ?? null
    try {
      const prev = operationStatusReplyOf(await currentRelay.runDeviceCommand(deviceId, "get_operation_status"))
      checkTarget()
      if (prev && prev.kind === "harness_restart" && prev.state !== "idle") {
        baseline = { kind: prev.kind, startedAt: prev.startedAt, finishedAt: prev.finishedAt }
        lastHostStatuses.set(deviceId, baseline)
      }
    } catch {
      // Best-effort baseline capture; proceed with restart if unavailable.
    }
    checkTarget()
    if (!sameSettingsSession(currentRelay, latestRelay) || settingsPiRestartTargetOf(relayRef.current).deviceId !== deviceId) {
      throw new Error(t("The selected computer changed. Review the target before continuing."))
    }
    let operationId: string | undefined
    try {
      operationId = trackedOperationId(await currentRelay.runDeviceCommand(deviceId, "harness_restart"))
      if (!sameSettingsSession(currentRelay, latestRelay)) return
    } catch (error: unknown) {
      throw new Error(operationErrorTextOf(error))
    }
    setEntry(deviceId, { phase: "running", error: "", startedAt: Date.now() })
    startPoller({
      deviceId,
      roomId: currentRelay.roomId,
      baseline,
      operationId,
    })
  }, [checkTarget])

  const resetFeedback = useCallback(() => {
    if (!target.deviceId) return
    const current = entryFor(target.deviceId)
    if (current.phase === "running") return
    if (current.phase !== "idle" || current.error) {
      setEntry(target.deviceId, IDLE_ENTRY)
    }
  }, [target.deviceId])

  return {
    target,
    pendingRestart,
    phase: entry.phase,
    error: entry.error,
    running: entry.phase === "running",
    confirmOpen,
    setConfirmOpen,
    requestRestart,
    confirmRestart,
    resetFeedback,
  }
}

export function SettingsPiRestartDialog({
  viewport,
  restart,
}: {
  viewport: "desktop" | "phone"
  restart: Pick<UseSettingsPiRestartResult, "confirmOpen" | "setConfirmOpen" | "target" | "confirmRestart">
}) {
  return (
    <SystemOpsConfirm
      viewport={viewport}
      open={restart.confirmOpen}
      onOpenChange={restart.setConfirmOpen}
      kind="harness_restart"
      deviceName={restart.target.deviceName}
      busy={restart.target.busy}
      update={null}
      onConfirm={restart.confirmRestart}
    />
  )
}
