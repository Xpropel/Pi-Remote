/**
 * Real data hook for Usage Activity (P10): `useUsageActivity(relay, { deviceId })`.
 *
 * Data flow: calls only `relay.getUsage(deviceId, { force })` (added to useRelay: sends `usage_get`, waits for `usage_snapshot`);
 * relay fetches and caches device extension snapshot. UI fabricates zero fake data here:
 * - No relay / legacy relay (caps lacks usage.activity.v1) → `reason: "unsupported"` honest empty state;
 * - Device offline / no data / timeout → corresponding empty reason (`snapshot: null`, never fake 0s);
 * - Re-validate returned snapshot via shared `validateUsageSnapshot` (guards against old relay/corrupt data); error on failure;
 * - When frame includes deviceId, verify it matches request (prevents cross-device mix-up); allow missing field on legacy relay via requestId;
 * - Never hang loading while unauthenticated: cap wait at 8s protocol + 1s grace, resolving to retryable timeout;
 * - `stale: true` means relay returned cache (device offline/timeout); UI can flag data as possibly stale.
 *
 * Usage (Settings > Usage activity):
 * ```tsx
 * const usage = useUsageActivity(relay, { deviceId: relay.selectedDevice?.id })
 * // usage.snapshot (null = empty), usage.loading, usage.stale, usage.reason, usage.error, usage.refresh()
 * ```
 * Owned by arch: UI pages (UsageActivityPage/usage.css, settings v2 UsagePage) consume only this hook return shape.
 */
import { useCallback, useEffect, useRef, useState } from "react"
import { settingsSessionKey } from "../settings/pages/useSettingsOperationTarget.ts"
import { validateUsageSnapshot } from "./validate.ts"
import { USAGE_VIEWER_TIMEOUT_MS } from "./types.ts"
import type { UsageSnapshotFrame, UsageSnapshotV1, UsageUnavailableReason } from "./types.ts"
import { t, tpl } from "../../i18n/index.ts"

/**
 * Empty/failure reason: `invalid` is UI-only -- snapshot arrived but failed validation (never disguised as
 * "no activity yet"). Relay frames still use only UsageUnavailableReason values.
 */
export type UsageActivityFailureReason = UsageUnavailableReason | "invalid"

/** Minimal slice of useRelay return value needed by this hook (structural type avoids coupling to giant Relay type) */
export interface UsageActivityRelayLike {
  settingsSession?: { id: string; current: () => boolean }
  sidebarOwner?: { relayId: string; accountId: string }
  devices?: readonly { id: string; online?: boolean }[]
  rooms?: readonly { deviceId?: string | null; online?: boolean }[]
  /** Added on useRelay: request device snapshot from relay; absent = standalone gallery/old runner */
  getUsage?: (deviceId: string, opts?: { force?: boolean; signal?: AbortSignal }) => Promise<unknown>
  /** Relay handshake info (caps used to detect legacy relay) */
  server?: { caps?: readonly string[] } | null
  /** Socket authenticated; wait while false to avoid pointless requests */
  authed?: boolean
}

export interface UseUsageActivityOptions {
  /** Current device id (settings page typically passes relay.selectedDevice?.id); null/empty = no-device empty state */
  deviceId: string | null | undefined
  /** Skip all requests when false (e.g. page collapsed/hidden) */
  enabled?: boolean
}

export interface UseUsageActivityState {
  /** Real snapshot; null = empty state (no data/offline/legacy/timeout/validation error), never fake data */
  snapshot: UsageSnapshotV1 | null
  loading: boolean
  /** true when relay returned cached data (device offline/timeout) */
  stale: boolean
  /** Empty-state reason (UI mapping: no_data/device_offline/unsupported/timeout/stale/invalid) */
  reason: UsageActivityFailureReason | null
  /** Transport/validation error (diagnostics beyond empty reason; UI shows summary, never raw stack) */
  error: string | null
  /** Snapshot success timestamp (relay receivedAt or snapshot.generatedAt) */
  updatedAt: number | null
  /** Refetch (force=true, bypass relay cache) */
  refresh: () => void
}

const USAGE_ACTIVITY_CAP = "usage.activity.v1"
/** Max displayed error summary length: keep technical details out of UI, show one actionable short line. */
const USAGE_ERROR_SUMMARY_MAX = 160

function frameOf(raw: unknown): UsageSnapshotFrame | null {
  if (!raw || typeof raw !== "object") return null
  const frame = raw as UsageSnapshotFrame
  if (frame.type !== "usage_snapshot" || typeof frame.available !== "boolean") return null
  return frame
}

/**
 * Response device check (UI usage low-risk 22): contract requires `deviceId`, but legacy relay omitted it on viewer frames.
 * Do not reject valid data over that -- **allow absent/blank for legacy compat** (matched via requestId only),
 * **if present, it must match requested device**, otherwise relay crossed devices and we must refuse to show another device numbers.
 */
export function usageFrameDeviceMatches(frame: { deviceId?: unknown } | null | undefined, target: string): boolean {
  const want = typeof target === "string" ? target.trim() : ""
  if (!want || (frame?.deviceId != null && typeof frame.deviceId !== "string")) return false
  const got = typeof frame?.deviceId === "string" ? frame.deviceId.trim() : ""
  return got === "" || got === want
}

/** Validation error / daily drop warning → one displayable summary (no session body, max 160 chars). */
function usageErrorSummaryOf(errors: readonly string[], droppedDays = 0): string {
  const head = errors.filter((item) => typeof item === "string" && item.trim()).slice(0, 2).join(t("; "))
  const text = droppedDays > 0 ? tpl`Skipped ${droppedDays} days of anomalous data: ${head || t("Incomplete fields")}` : tpl`Data validation failed: ${head || t("Unknown reason")}`
  return text.length > USAGE_ERROR_SUMMARY_MAX ? `${text.slice(0, USAGE_ERROR_SUMMARY_MAX - 1)}…` : text
}

export function useUsageActivity(relay: UsageActivityRelayLike | null | undefined, options: UseUsageActivityOptions): UseUsageActivityState {
  const { deviceId, enabled = true } = options
  const [snapshot, setSnapshot] = useState<UsageSnapshotV1 | null>(null)
  const [loading, setLoading] = useState(false)
  const [stale, setStale] = useState(false)
  const [reason, setReason] = useState<UsageActivityFailureReason | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [updatedAt, setUpdatedAt] = useState<number | null>(null)
  const [tick, setTick] = useState(0)
  const target = typeof deviceId === "string" ? deviceId.trim() : ""
  const owner = JSON.stringify([settingsSessionKey(relay), target])
  const forceRef = useRef<string | null>(null)
  const previous = useRef<{ owner: string; online?: boolean; room: boolean; authed?: boolean } | null>(null)
  const requestGenRef = useRef(0)

  const refresh = useCallback(() => {
    forceRef.current = owner
    setTick((n) => n + 1)
  }, [owner])

  // Structural deps: getUsage is stable useCallback([]); boolean fingerprint for caps avoids refetch on every relay object update
  const getUsage = relay && typeof relay.getUsage === "function" ? relay.getUsage : null
  const caps = relay?.server?.caps
  const capsKnown = Array.isArray(caps) && caps.length > 0
  const capsHasUsage = capsKnown ? (caps as readonly string[]).includes(USAGE_ACTIVITY_CAP) : null
  const authed = relay?.authed
  const online = relay?.devices?.find(device => device.id === target)?.online
  const room = relay?.rooms?.some(item => item.deviceId === target && item.online) === true
  const scope = JSON.stringify([owner, enabled, authed !== false, capsHasUsage !== false, !!getUsage])
  const [displayedScope, setDisplayedScope] = useState(scope)
  // Clear the previous subject before a new device name can paint above
  // its counters. An effect alone leaves at least one mismatched render.
  if (displayedScope !== scope) {
    setDisplayedScope(scope)
    setSnapshot(null)
    setUpdatedAt(null)
    setLoading(!!(enabled && target && getUsage && capsHasUsage !== false))
    setStale(false)
    setReason(null)
    setError(null)
  }

  useEffect(() => {
    const gen = ++requestGenRef.current
    const prior = previous.current
    // A live attach window can precede the Pi room that supplies usage.
    // Follow both transitions, without rescanning on unrelated room updates.
    const restored = prior?.owner === owner && (
      (online && prior.online === false) || (room && !prior.room) || (authed && prior.authed === false)
    )
    previous.current = { owner, online, room, authed }
    const force = forceRef.current === owner || !!restored
    forceRef.current = null
    if (!enabled || !target) {
      setSnapshot(null)
      setLoading(false)
      setStale(false)
      setReason("no_data")
      setError(null)
      return
    }
    if (!getUsage) {
      // No relay implementation (standalone gallery/old runner): honest empty state, no fake data
      setSnapshot(null)
      setLoading(false)
      setStale(false)
      setReason("unsupported")
      setError(null)
      return
    }
    if (authed === false) {
      // Not authenticated yet: stay empty without erroring (reruns when authed flips). Low-risk 27: do not spin forever --
      // resolve to retryable timeout at deadline; effect reruns automatically once auth recovers.
      setLoading(true)
      setReason(null)
      setError(null)
      const authTimer = setTimeout(() => {
        if (gen !== requestGenRef.current) return
        setLoading(false)
        setReason("timeout")
        setError(t("Timed out waiting for relay authentication; will retry automatically when the connection/login is restored."))
      }, USAGE_VIEWER_TIMEOUT_MS)
      return () => clearTimeout(authTimer)
    }
    if (capsHasUsage === false) {
      // Legacy relay: handshake caps explicitly lacks usage.activity.v1 → empty state + honest reason
      setSnapshot(null)
      setLoading(false)
      setStale(false)
      setReason("unsupported")
      setError(null)
      return
    }
    setLoading(true)
    setReason(null)
    setError(null)
    const controller = new AbortController()
    let cancelled = false
    let settled = false
    let loadTimer: ReturnType<typeof setTimeout> | null = null
    const clearLoadTimer = () => {
      if (loadTimer !== null) {
        clearTimeout(loadTimer)
        loadTimer = null
      }
    }
    // Low-risk 24: derive viewer fallback timeout from 8s protocol (9s) instead of waiting for hardcoded 12s in useRelay.
    // Let relay reply timeout/stale at 8s first, with 1s grace for frame arrival.
    loadTimer = setTimeout(() => {
      if (cancelled || settled || gen !== requestGenRef.current) return
      settled = true
      controller.abort()
      setSnapshot(null)
      setLoading(false)
      setStale(false)
      setReason("timeout")
      setError(tpl`Read timed out (${Math.round(USAGE_VIEWER_TIMEOUT_MS / 1000)} seconds)`)
    }, USAGE_VIEWER_TIMEOUT_MS)
    Promise.resolve()
      .then(() => getUsage(target, { force, signal: controller.signal }))
      .then((raw) => {
        if (cancelled || settled || gen !== requestGenRef.current) return
        settled = true
        clearLoadTimer()
        const frame = frameOf(raw)
        if (!frame) {
          setSnapshot(null)
          setLoading(false)
          setStale(false)
          // Bad response shape: distinct failure reason + retryable rather than "no activity yet"
          setReason("invalid")
          setError(t("Incorrect response format (usage_snapshot frame is incomplete)"))
          return
        }
        if (!usageFrameDeviceMatches(frame, target) || !usageFrameDeviceMatches(frame.snapshot, target)) {
          // Low-risk 22: relay returned another device → show empty error rather than another device numbers
          setSnapshot(null)
          setLoading(false)
          setStale(false)
          setReason("invalid")
          setError(t("Response device does not match requested device (relay may have returned the wrong device)"))
          return
        }
        setStale(frame.stale === true)
        if (!frame.available || !frame.snapshot) {
          setSnapshot(null)
          setLoading(false)
          setReason(frame.reason ?? "no_data")
          setUpdatedAt(typeof frame.receivedAt === "number" ? frame.receivedAt : null)
          return
        }
        const checked = validateUsageSnapshot(frame.snapshot)
        if (!checked.ok) {
          setSnapshot(null)
          setLoading(false)
          setStale(false)
          // Validation failure != no data: distinct reason + summary (with first cause), page offers retry
          setReason("invalid")
          setError(usageErrorSummaryOf(checked.errors))
          return
        }
        setSnapshot(checked.snapshot)
        setLoading(false)
        setReason(null)
        // Per-day quarantine degradation (few bad days dropped) does not block display; keep summary in error for diagnostics
        setError(checked.droppedDays > 0 ? usageErrorSummaryOf(checked.warnings, checked.droppedDays) : null)
        setUpdatedAt(typeof frame.receivedAt === "number" ? frame.receivedAt : checked.snapshot.generatedAt)
      })
      .catch((e: unknown) => {
        if (cancelled || settled || gen !== requestGenRef.current) return
        settled = true
        clearLoadTimer()
        setSnapshot(null)
        setLoading(false)
        setStale(false)
        setReason(e && typeof e === "object" && "code" in e && e.code === "invalid_response" ? "invalid" : "timeout")
        setError(e instanceof Error ? e.message : String(e))
      })
    return () => {
      cancelled = true
      controller.abort()
      clearLoadTimer()
    }
  }, [owner, target, enabled, tick, getUsage, capsKnown, capsHasUsage, authed, online, room])

  return { snapshot, loading, stale, reason, error, updatedAt: snapshot ? updatedAt : null, refresh }
}
