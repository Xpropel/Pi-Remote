/**
 * Settings > Pi update React hook and shared confirmation dialog.
 *
 * Reuses system ops polling (`get_pi_update_info` / `update_pi` / `get_operation_status`),
 * keeping a module-level per-device store so General / About / left nav share live version and update progress,
 * and ensuring at most one check or poll runs per device at a time.
 */
import { sameSettingsSession, settingsSessionKey, useSettingsOperationTarget } from "./useSettingsOperationTarget.ts"
import { useCallback, useEffect, useRef, useLayoutEffect, useSyncExternalStore } from "react"
import { settingsPiRestartTargetOf, type SettingsPiRestartRelay, type SettingsPiRestartTarget } from "./settingsPiRestart.ts"
import { SETTINGS_PI_UPDATE_TIMEOUT_TEXT, settingsPiUpdateRowOf } from "./settingsPiUpdate.ts"
import { notifySettingsPiRestarted } from "./settingsWriteHooks.ts"
import { SystemOpsConfirm } from "./SystemOpsConfirm.tsx"
import {
  IDLE_OPERATION_STATUS,
  isFreshTerminalOperationStatus,
  normalizePiUpdateInfo,
  restartFailureTextOf,
  updateVersionChanged,
  operationErrorTextOf,
  operationStartedStatusOf,
  trackedOperationId,
  requestedStatusOf,
  operationStatusReplyOf,
  systemOpsDiagOf,
  type OperationStatus,
  type OperationStatusBaseline,
  type PiUpdateInfo,
} from "./systemOpsLogic.ts"
import { t, tpl } from "../../../i18n/index.ts"

const POLL_MS = 2000
const MAX_WAIT_MS = 10 * 60_000
const AUTO_CHECK_TTL_MS = 60_000

export interface PiUpdateEntry {
  checking: boolean
  checkedAt: number
  update: PiUpdateInfo | null
  checkError: string | null
  status: OperationStatus
}

const IDLE_ENTRY: PiUpdateEntry = {
  checking: false,
  checkedAt: 0,
  update: null,
  checkError: null,
  status: IDLE_OPERATION_STATUS,
}

const entries = new Map<string, PiUpdateEntry>()
const lastHostStatuses = new Map<string, OperationStatusBaseline>()
const activeChecks = new Map<string, Promise<void>>()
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

function entryFor(deviceId: string | null): PiUpdateEntry {
  if (!deviceId) return IDLE_ENTRY
  return entries.get(deviceId) ?? IDLE_ENTRY
}

function patchEntry(deviceId: string, patch: Partial<PiUpdateEntry>): PiUpdateEntry {
  const next = { ...entryFor(deviceId), ...patch }
  entries.set(deviceId, next)
  emitStore()
  return next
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
  initialSeenRunning,
  baseline,
  operationId,
}: {
  operationId?: string
  deviceId: string
  roomId: string | null | undefined
  initialSeenRunning: boolean
  baseline: OperationStatusBaseline | null
}): void {
  if (activePollers.has(deviceId)) return
  let cancelled = false
  let inFlight = false
  const session = latestRelay
  const canPoll = () => sameSettingsSession(session, latestRelay) && latestRelay?.authed !== false
  const startedAt = Date.now()
  let seenRunning = initialSeenRunning

  const finish = (nextStatus: OperationStatus) => {
    if (cancelled) return
    cancelled = true
    activePollers.delete(deviceId)
    window.clearInterval(timer)
    patchEntry(deviceId, { status: nextStatus })
    if (nextStatus.state === "succeeded") {
      if (nextStatus.restart?.restarted === 0) {
        latestNotify?.(`${t("Pi updated")} · ${t("No managed Pi processes needed a restart.")}`)
      } else {
        notifySettingsPiRestarted(deviceId, roomId, latestRelay?.sidebarOwner, startedAt)
        const targetVer = nextStatus.installedVersion || entryFor(deviceId).update?.latestVersion
        latestNotify?.(targetVer ? tpl`Pi updated to ${targetVer} and restarted` : t("Pi update and restart complete"))
      }
      void checkDevicePiUpdate(deviceId, latestRelay, { silent: true })
    } else if (nextStatus.state === "failed") {
      if (nextStatus.restart?.failed) {
        latestNotify?.(`${t("Pi updated. Restart incomplete.")} ${restartFailureTextOf(nextStatus)}`, "warn")
        void checkDevicePiUpdate(deviceId, latestRelay, { silent: true })
        return
      }
      const errMsg = nextStatus.error || nextStatus.detail || t("Failed to update Pi")
      latestNotify?.(errMsg, "bad")
    }
  }

  const tick = async () => {
    if (cancelled || inFlight) return
    if (!sameSettingsSession(session, latestRelay)) {
      stopPoller(deviceId)
      return
    }
    if (Date.now() - startedAt > MAX_WAIT_MS) {
      finish({
        state: "failed",
        kind: "update_pi",
        phase: null,
        startedAt,
        finishedAt: Date.now(),
        detail: null,
        error: SETTINGS_PI_UPDATE_TIMEOUT_TEXT,
      })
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
        nextStatus = requestedStatusOf(reply, "update_pi", operationId)
      } catch {
        // Allow timeout/failure during Pi restart or brief disconnect window; retry next tick
      }
      if (!canPoll()) return
      if (!nextStatus && !cancelled && !operationId) {
        try {
          const diag = systemOpsDiagOf(await runDevice(deviceId, "get_host_diag"))
          if (diag) nextStatus = diag.operationStatus
        } catch {
          // Expected restart window
        }
      }
      if (cancelled || !canPoll() || !nextStatus || nextStatus.kind !== "update_pi") return

      if (nextStatus.state === "running") {
        seenRunning = true
        patchEntry(deviceId, { status: nextStatus })
        return
      }
      if (!operationId && !isFreshTerminalOperationStatus(nextStatus, "update_pi", seenRunning, baseline)) return
      lastHostStatuses.set(deviceId, {
        kind: nextStatus.kind,
        startedAt: nextStatus.startedAt,
        finishedAt: nextStatus.finishedAt,
      })
      if (nextStatus.state === "succeeded" || nextStatus.state === "failed") {
        finish(nextStatus)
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

async function checkDevicePiUpdate(
  deviceId: string,
  relay: SettingsPiRestartRelay | null | undefined,
  {
    silent,
    notify,
  }: {
    silent: boolean
    notify?: (message: string, tone?: "warn" | "bad") => void
  },
): Promise<void> {
  const existing = activeChecks.get(deviceId)
  if (existing) return existing

  const runDevice = relay?.runDeviceCommand
  if (typeof runDevice !== "function") return

  const promise = (async () => {
    patchEntry(deviceId, { checking: true })
    const [infoRes, statusRes] = await Promise.allSettled([
      runDevice(deviceId, "get_pi_update_info"),
      runDevice(deviceId, "get_operation_status"),
    ])

    if (!sameSettingsSession(relay, latestRelay)) return
    let nextUpdate: PiUpdateInfo | null = null
    let nextError: string | null = null
    if (infoRes.status === "fulfilled") {
      nextUpdate = normalizePiUpdateInfo(infoRes.value)
      if (!nextUpdate) nextError = t("Device did not return version information")
    } else {
      nextError = operationErrorTextOf(infoRes.reason)
    }

    // A version check can finish after a new update has been accepted.
    // Only its own poller may finish that run.
    const opStatus = !activePollers.has(deviceId) && statusRes.status === "fulfilled"
      ? operationStatusReplyOf(statusRes.value) : null
    if (opStatus && opStatus.kind === "update_pi" && opStatus.state !== "idle") {
      lastHostStatuses.set(deviceId, {
        kind: opStatus.kind,
        startedAt: opStatus.startedAt,
        finishedAt: opStatus.finishedAt,
      })
    }
    const patch: Partial<PiUpdateEntry> = {
      checking: false,
      checkedAt: Date.now(),
      update: nextUpdate,
      checkError: nextError,
    }
    if (opStatus && opStatus.state !== "idle") {
      patch.status = opStatus
    }
    patchEntry(deviceId, patch)

    if (opStatus && opStatus.state === "running" && opStatus.kind === "update_pi") {
      startPoller({
        deviceId,
        roomId: latestRelay?.roomId,
        operationId: opStatus.operationId,
        initialSeenRunning: true,
        baseline: null,
      })
    }

    if (!silent && notify) {
      if (nextError) {
        notify(tpl`Failed to check for Pi updates: ${nextError}`, "warn")
      } else if (nextUpdate && nextUpdate.installMethod !== "npm-global") {
        notify(t("Pi on this device is not installed globally via npm. Please upgrade it manually in the terminal"), "warn")
      } else if (nextUpdate && !nextUpdate.latestVersion) {
        notify(tpl`Failed to check for Pi updates: ${nextUpdate.checkError || t("Unable to connect to the npm registry")}`, "warn")
      } else if (nextUpdate && nextUpdate.canUpdate && nextUpdate.latestVersion) {
        notify(tpl`New version of Pi available: ${nextUpdate.latestVersion} (current: ${nextUpdate.currentVersion || "—"})`)
      } else if (nextUpdate) {
        notify(tpl`Pi ${nextUpdate.currentVersion || nextUpdate.latestVersion || "—"} is up to date`)
      }
    }
  })()

  activeChecks.set(deviceId, promise)
  try {
    await promise
  } finally {
    if (activeChecks.get(deviceId) === promise) activeChecks.delete(deviceId)
  }
}

export interface UseSettingsPiUpdateResult {
  target: SettingsPiRestartTarget
  checking: boolean
  update: PiUpdateInfo | null
  checkError: string | null
  status: OperationStatus
  running: boolean
  confirmOpen: boolean
  setConfirmOpen: (open: boolean) => void
  recheck: () => void
  requestUpdate: () => void
  confirmUpdate: () => Promise<void>
  triggerPrimaryAction: (otherRunning?: boolean) => void
}

export function useSettingsPiUpdate(
  relay: SettingsPiRestartRelay | null | undefined,
  notify?: (message: string, tone?: "warn" | "bad") => void,
  options?: { autoCheck?: boolean },
): UseSettingsPiUpdateResult {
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
      activeChecks.clear()
      latestNotify = undefined
      emitStore()
    }
    if (notify) latestNotify = notify
  }, [relay, notify])

  const target = settingsPiRestartTargetOf(relay)
  const entry = entryFor(target.deviceId)
  const { confirmOpen, setConfirmOpen, checkTarget } = useSettingsOperationTarget(relay, target.deviceId)
  const autoCheck = options?.autoCheck !== false

  useEffect(() => {
    if (!autoCheck || !target.canRestart || !target.deviceId) return
    const current = entryFor(target.deviceId)
    if (current.checking) return
    if (current.checkedAt > 0 && Date.now() - current.checkedAt < AUTO_CHECK_TTL_MS) return
    void checkDevicePiUpdate(target.deviceId, relayRef.current, { silent: true })
  }, [autoCheck, target.canRestart, target.deviceId, entry.checkedAt])

  const recheck = useCallback(() => {
    const currentRelay = relayRef.current
    const currentTarget = settingsPiRestartTargetOf(currentRelay)
    const deviceId = currentTarget.deviceId
    if (!deviceId || !currentTarget.canRestart || entryFor(deviceId).checking) return
    void checkDevicePiUpdate(deviceId, currentRelay, {
      silent: false,
      notify: (msg, tone) => latestNotify?.(msg, tone),
    })
  }, [])

  const requestUpdate = useCallback(() => {
    const currentTarget = settingsPiRestartTargetOf(relayRef.current)
    const current = entryFor(currentTarget.deviceId)
    if (!currentTarget.canRestart || current.status.state === "running") return
    setConfirmOpen(true)
  }, [setConfirmOpen])

  const confirmUpdate = useCallback(async () => {
    checkTarget()
    const currentRelay = relayRef.current
    const currentTarget = settingsPiRestartTargetOf(currentRelay)
    const deviceId = currentTarget.deviceId
    if (!deviceId || !currentTarget.canRestart || typeof currentRelay?.runDeviceCommand !== "function") {
      throw new Error(currentTarget.reason || t("Pi cannot be updated right now"))
    }
    const expectedVersion = entryFor(deviceId).update?.latestVersion
    const existingStatus = entryFor(deviceId).status
    let baseline: OperationStatusBaseline | null =
      lastHostStatuses.get(deviceId) ??
      (existingStatus.kind === "update_pi" && existingStatus.state !== "idle"
        ? { kind: existingStatus.kind, startedAt: existingStatus.startedAt, finishedAt: existingStatus.finishedAt }
        : null)
    try {
      const prev = operationStatusReplyOf(await currentRelay.runDeviceCommand(deviceId, "get_operation_status"))
      checkTarget()
      if (prev && prev.kind === "update_pi" && prev.state !== "idle") {
        baseline = { kind: prev.kind, startedAt: prev.startedAt, finishedAt: prev.finishedAt }
        lastHostStatuses.set(deviceId, baseline)
      }
    } catch {
      // Best-effort baseline capture; proceed with update if unavailable.
    }
    checkTarget()
    if (!sameSettingsSession(currentRelay, latestRelay) || settingsPiRestartTargetOf(relayRef.current).deviceId !== deviceId) {
      throw new Error(t("The selected computer changed. Review the target before continuing."))
    }
    let operationId: string | undefined
    try {
      const accepted = await currentRelay.runDeviceCommand(deviceId, "update_pi", expectedVersion ? { expectedVersion } : undefined)
      operationId = trackedOperationId(accepted)
      if (!sameSettingsSession(currentRelay, latestRelay)) return
    } catch (error: unknown) {
      if (sameSettingsSession(currentRelay, latestRelay) && updateVersionChanged(error)) {
        void checkDevicePiUpdate(deviceId, currentRelay, { silent: true })
      }
      throw new Error(operationErrorTextOf(error))
    }
    stopPoller(deviceId)
    patchEntry(deviceId, { status: operationStartedStatusOf("update_pi", Date.now(), operationId) })
    startPoller({
      deviceId,
      roomId: currentRelay.roomId,
      initialSeenRunning: false,
      baseline,
      operationId,
    })
  }, [checkTarget])

  const triggerPrimaryAction = useCallback(
    (otherRunning = false) => {
      const currentTarget = settingsPiRestartTargetOf(relayRef.current)
      const current = entryFor(currentTarget.deviceId)
      const row = settingsPiUpdateRowOf({
        target: currentTarget,
        checking: current.checking,
        update: current.update,
        checkError: current.checkError,
        status: current.status,
        otherRunning: otherRunning === true,
        now: Date.now(),
      })
      if (row.disabled) return
      if (row.actionKind === "update") requestUpdate()
      else if (row.actionKind === "recheck") recheck()
    },
    [recheck, requestUpdate],
  )

  return {
    target,
    checking: entry.checking,
    update: entry.update,
    checkError: entry.checkError,
    status: entry.status,
    running: entry.status.state === "running" && entry.status.kind === "update_pi",
    confirmOpen,
    setConfirmOpen,
    recheck,
    requestUpdate,
    confirmUpdate,
    triggerPrimaryAction,
  }
}

export function SettingsPiUpdateDialog({
  viewport,
  piUpdate,
}: {
  viewport: "desktop" | "phone"
  piUpdate: Pick<UseSettingsPiUpdateResult, "confirmOpen" | "setConfirmOpen" | "target" | "update" | "confirmUpdate">
}) {
  return (
    <SystemOpsConfirm
      viewport={viewport}
      open={piUpdate.confirmOpen}
      onOpenChange={piUpdate.setConfirmOpen}
      kind="update_pi"
      deviceName={piUpdate.target.deviceName}
      busy={piUpdate.target.busy}
      update={piUpdate.update}
      onConfirm={piUpdate.confirmUpdate}
    />
  )
}
