import { historyRevision, type HistoryDevice } from "../../relay/data/sessionAccess.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { t, tpl } from "../../i18n/index.ts"
import { errorCode } from "../../relay/devices.ts"
import type { UsageOptions, UsageReport } from "../../relay/data/computerUsage.ts"
import { checkedUsage } from "./validate.ts"
import { settingsSessionKey } from "../settings/pages/useSettingsOperationTarget.ts"
import type { UsageSnapshotV1, UsageUnavailableReason } from "./types.ts"

export type UsageActivityFailureReason = UsageUnavailableReason | "invalid" | "access"
export interface UsageActivityRelayLike {
  settingsSession?: { id: string; current: () => boolean }
  sidebarOwner?: { relayId: string; accountId: string }
  devices?: readonly (HistoryDevice & { online?: boolean })[]
  getUsage?: (deviceId: string, opts: UsageOptions) => Promise<UsageReport>
  peekUsage?: (deviceId: string, accessRevision: string) => UsageReport | undefined
  authed?: boolean
}

export interface UseUsageActivityOptions {
  deviceId: string | null | undefined
  enabled?: boolean
}

export interface UseUsageActivityState {
  snapshot: UsageSnapshotV1 | null
  loading: boolean
  stale: boolean
  reason: UsageActivityFailureReason | null
  error: string | null
  updatedAt: number | null
  refresh: () => void
}

type Display = Omit<UseUsageActivityState, "loading" | "refresh">
type Attempt = { owner: string; online?: boolean; connected: boolean }
type Outcome = { request: Attempt; display: Display }

const EMPTY: Display = { snapshot: null, stale: false, reason: null, error: null, updatedAt: null }

export function usageFrameDeviceMatches(frame: { deviceId?: unknown } | null | undefined, target: string): boolean {
  return !!target && target === target.trim() && frame?.deviceId === target
}

function summary(errors: readonly string[], droppedDays = 0) {
  const head = errors.filter(item => item.trim()).slice(0, 2).join(t("; "))
  const text = droppedDays > 0
    ? tpl`Skipped ${droppedDays} days of anomalous data: ${head || t("Incomplete fields")}`
    : tpl`Data validation failed: ${head || t("Unknown reason")}`
  return text.length > 160 ? text.slice(0, 159) + "…" : text
}

export function usageFailure(reason: UsageActivityFailureReason, previous?: Display, error?: string): Display {
  // A completed empty scan supersedes old data. A failed refresh cannot
  // overwrite a successful scan with fictitious zeroes.
  const cached = previous?.snapshot && reason !== "no_data" && reason !== "unsupported" && reason !== "access" ? previous : null
  return { ...(cached ?? EMPTY), reason, error: error || null, stale: !!cached }
}

/** QueryClient validates the closed wire schema. Calendar validity,
 * ordering and aggregate coverage are domain-specific constraints. */
export function usageDisplay(data: UsageReport, deviceId: string, previous?: Display): Display {
  if (!usageFrameDeviceMatches(data, deviceId) || (data.available && !usageFrameDeviceMatches(data.snapshot, deviceId))) {
    return usageFailure("invalid", previous, t("Response device does not match requested device (relay may have returned the wrong device)"))
  }
  if (!data.available) return usageFailure(data.reason, previous)
  const checked = checkedUsage(data.snapshot)
  if (!checked.ok) return usageFailure("invalid", previous, summary(checked.errors))
  return {
    snapshot: checked.snapshot, stale: data.stale, reason: null, updatedAt: data.receivedAt,
    error: checked.droppedDays ? summary(checked.warnings, checked.droppedDays) : null,
  }
}

/** A single request owns its display state. Different pages can join the
 * same device scan. The last reader leaving cancels it at the relay. */
export function useUsageActivity(
  relay: UsageActivityRelayLike | null | undefined, { deviceId, enabled = true }: UseUsageActivityOptions,
): UseUsageActivityState {
  const [outcome, setOutcome] = useState<Outcome>()
  const [tick, setTick] = useState(0)
  const target = deviceId?.trim() || ""
  const device = relay?.devices?.find(device => device.id === target)
  const accessRevision = historyRevision(device)
  const owner = JSON.stringify([settingsSessionKey(relay), target, accessRevision])
  const read = relay?.getUsage
  const online = device?.online
  const connected = relay?.authed === true
  const request = useMemo(() => ({ owner, online, connected, tick, enabled, read }),
    [owner, online, connected, tick, enabled, read])
  const peek = relay?.peekUsage
  const preview = useMemo(() => {
    if (!request.connected || !request.enabled || !accessRevision || !target) return undefined
    const saved = peek?.(target, accessRevision)
    return saved && usageDisplay(saved, target)
  }, [request, peek, target, accessRevision])
  const prior = useRef<Attempt | null>(null)
  const manual = useRef<string | null>(null)
  const refresh = useCallback(() => {
    manual.current = owner
    setTick(n => n + 1)
  }, [owner])

  useEffect(() => {
    const previous = prior.current
    prior.current = request
    if (!enabled || !target || !accessRevision || !read || !connected) return
    const force = manual.current === owner || (previous?.owner === owner &&
      (!previous.connected || (online && !previous.online)))
    manual.current = null
    const controller = new AbortController()
    const settle = (render: (cached?: Display) => Display) => {
      if (controller.signal.aborted) return
      setOutcome(last => ({ request, display: render(last?.request.owner === owner ? last.display : preview) }))
    }
    void read(target, { accessRevision, force: !!force, signal: controller.signal }).then(data => {
      settle(cached => usageDisplay(data, target, cached))
    }, error => {
      const code = errorCode(error)
      const reason = code === "access_changed" || code === "session_outside_root" ? "access" :
        code === "invalid_response" ? "invalid" :
        code === "offline" || code === "device_offline" ? "device_offline" :
        code === "unsupported" ? "unsupported" : "timeout"
      settle(cached => usageFailure(reason, cached, error instanceof Error ? error.message : undefined))
    })
    return () => controller.abort()
  }, [request, owner, target, accessRevision, enabled, read, connected, online, preview])

  // A render of the next computer must never show the previous one's
  // counters, including the render before effect cleanup runs.
  const cached = outcome?.request.owner === owner ? outcome.display : preview
  if (!enabled || !target) return { ...usageFailure("no_data"), loading: false, refresh }
  if (!accessRevision) return { ...usageFailure("access"), loading: false, refresh }
  if (!read) return { ...usageFailure("unsupported"), loading: false, refresh }
  if (!connected) return { ...usageFailure("device_offline", cached), loading: false, refresh }
  if (outcome?.request === request) return { ...outcome.display, loading: false, refresh }
  return { ...(cached?.snapshot ? cached : EMPTY), reason: null, error: null, loading: true, refresh }
}
