/**
 * Settings > `settings_set` write bridge · React adapters (shared across pages; pure logic in settingsWrite.ts).
 *
 * - `useSettingsDocument`: reads `get_settings` only, keeping error classifications (unknown_command / device_offline)
 *   so pages stay read-only with "update extension / device offline" hints;
 * - `useSettingsWriter`: `relay.runCommand("settings_set", { patch })` with optimistic update + rollback on failure +
 *   "saved, restart pi to apply" feedback. Does not refetch `get_settings` after success (DOC/76 §2.3).
 * - Confirmed writes land in local overlay (`pi_remote_pi_settings_v2.write_overlay`) so the UI still shows written values
 *   while running pi holds stale in-memory state; converges automatically on next `get_settings` match or host version change.
 *
 * Never writes local UI prefs (`pi_remote_pi_settings_v2`); overlay only stores whitelisted settings values (no bodies/tokens).
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { writePreferenceRecord } from "../../model/localPreferences.ts"
import { useSettings } from "../SettingsContext.tsx"
import {
  SETTINGS_OVERLAY_VERSION,
  SETTINGS_OVERLAY_STORAGE_KEY,
  SETTINGS_RESTART_APPLIED_TEXT,
  SETTINGS_WRITE_OFFLINE_TEXT,
  SETTINGS_WRITE_OK_TEXT,
  SETTINGS_WRITE_PENDING_RESTART_TEXT,
  SETTINGS_WRITE_RELOAD_FALLBACK,
  effectiveSettingsBoolOf,
  flattenSettingsPatch,
  mergeSettingsApplied,
  recordSettingsOverlayApplied,
  reconcileSettingsOverlay,
  settingsCommandsReady,
  settingsHostVersionOf,
  settingsOverlayAppliedOf,
  settingsOverlayBookOf,
  parseSettingsOverlayBook,
  settingsOverlayTargetKey,
  settingsEditorKey,
  settingsTargetOf,
  settingsReadErrorOf,
  settingsRunCommand,
  isSettingsDocumentResponse,
  settingsFailureOf,
  settingsReadOnlyHintOf,
  settingsSetArgs,
  settingsSetResultOf,
  type SettingsApplied,
  type SettingsOverlayBook,
  type SettingsRelayLike,
  type SettingsSetSuccess,
  type SettingsWriteFailure,
} from "./settingsWrite.ts"
import { t } from "../../../i18n/index.ts"

type Obj = Record<string, unknown>

/* ------------------------------------------------------------------ */
/* External store for pending-restart overlay (localStorage + cross-hook sync) */
/* ------------------------------------------------------------------ */

let overlayBookCache: SettingsOverlayBook | null = null
const overlayListeners = new Set<() => void>()

function overlayStorage(): {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
} | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function overlayBookSnapshot(): SettingsOverlayBook {
  if (overlayBookCache) return overlayBookCache
  try {
    overlayBookCache = settingsOverlayBookOf(overlayStorage()?.getItem(SETTINGS_OVERLAY_STORAGE_KEY) ?? null)
  } catch {
    overlayBookCache = {}
  }
  return overlayBookCache
}

function changedOverlay(book: SettingsOverlayBook) {
  if (book === overlayBookCache) return
  overlayBookCache = book
  for (const listener of overlayListeners) listener()
}

// Each write belongs to one target. Rebase on the latest document even if
// the browser has not delivered another tab's storage event yet.
function updateOverlayBook(target: string, update: (book: SettingsOverlayBook) => SettingsOverlayBook): void {
  const current = overlayBookSnapshot()
  let next = update(current)
  if (next === current) return
  const result = writePreferenceRecord(overlayStorage(), SETTINGS_OVERLAY_STORAGE_KEY, SETTINGS_OVERLAY_VERSION, latest => {
    const stored = latest ? parseSettingsOverlayBook(latest) : {}
    next = update(stored)
    if (next === stored) return null
    return { v: SETTINGS_OVERLAY_VERSION, entries: next }
  })
  // Successful disk writes on the computer still matter in private mode.
  if (!result.ok) next = update(current)
  changedOverlay(next)
  try {
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("pi-settings-overlay-change", { detail: { target } }))
  } catch { /* restricted environment */ }
}

function refreshOverlay(event: StorageEvent) {
  if (event.key !== null && event.key !== SETTINGS_OVERLAY_STORAGE_KEY) return
  try {
    const raw = overlayStorage()?.getItem(SETTINGS_OVERLAY_STORAGE_KEY)
    if (raw === undefined) return
    if (raw !== null && JSON.parse(raw)?.v !== SETTINGS_OVERLAY_VERSION) return
    changedOverlay(settingsOverlayBookOf(raw))
  } catch { /* keep the last readable entries */ }
}

function subscribeOverlay(listener: () => void): () => void {
  if (!overlayListeners.size && typeof window !== "undefined") window.addEventListener("storage", refreshOverlay)
  overlayListeners.add(listener)
  return () => {
    overlayListeners.delete(listener)
    if (!overlayListeners.size && typeof window !== "undefined") {
      window.removeEventListener("storage", refreshOverlay)
      // If storage is available read it again on remount, after a period
      // without listeners. Retain the in-memory copy in private mode.
      try {
        const raw = overlayStorage()?.getItem(SETTINGS_OVERLAY_STORAGE_KEY)
        if (raw !== undefined && settingsOverlayBookMatches(raw)) overlayBookCache = null
      } catch { /* unavailable */ }
    }
  }
}

function settingsOverlayBookMatches(raw: string | null): boolean {
  return JSON.stringify(settingsOverlayBookOf(raw)) === JSON.stringify(overlayBookCache)
}

function commitOverlayApplied(target: string, applied: SettingsApplied, restartRequired: boolean): void {
  updateOverlayBook(target, book => recordSettingsOverlayApplied(book, target, applied, { restartRequired }))
}

/* ------------------------------------------------------------------ */
/* Pi restart convergence signal: align state & feedback after harness_restart */
/* ------------------------------------------------------------------ */

let restartEpoch = 0
let lastRestartedTarget = ""
const restartListeners = new Set<() => void>()

function restartEpochSnapshot(): number {
  return restartEpoch
}

function subscribeRestart(listener: () => void): () => void {
  restartListeners.add(listener)
  return () => {
    restartListeners.delete(listener)
  }
}

/** Clear pending overlay for a target key (e.g. after Pi finished restarting). */
export function clearSettingsOverlayTarget(target: string): void {
  if (!target) return
  updateOverlayBook(target, current => {
    if (!current[target]) return current
    const next = { ...current }
    delete next[target]
    return next
  })
}

/** Notify all settings hooks that Pi restarted on the given device so runtime settings and banners realign. */
export function notifySettingsPiRestarted(deviceId: string | null | undefined, roomId?: string | null, owner?: SettingsRelayLike["sidebarOwner"]): void {
  const id = (deviceId ?? "").trim()
  const rid = (roomId ?? "").trim()
  lastRestartedTarget = settingsOverlayTargetKey({ ...owner, deviceId: id, roomId: rid })
  clearSettingsOverlayTarget(lastRestartedTarget)
  if (id && rid) clearSettingsOverlayTarget(settingsOverlayTargetKey({ ...owner, roomId: rid }))
  restartEpoch += 1
  for (const listener of restartListeners) listener()
}

/** Check across pages whether the active settings target still has pending-restart changes. */
export function useSettingsPendingRestart(relay: SettingsRelayLike): boolean {
  const target = overlayTargetOf(relay)
  const overlayBook = useSyncExternalStore(subscribeOverlay, overlayBookSnapshot, overlayBookSnapshot)
  return overlayBook[target]?.restartRequired !== false && Object.keys(settingsOverlayAppliedOf(overlayBook, target)).length > 0
}

const overlayTargetOf = settingsTargetOf

/**
 * Reconcile overlay after a get_settings read: remove keys matching runtime values first,
 * then (if overlay remains) check host version and clear the whole entry if extension / pi version changed.
 */
function reconcileOverlayAfterRead(
  target: string,
  data: unknown,
  isAlive: () => boolean,
  readHostDiag: (() => Promise<unknown> | null) | null,
): void {
  const current = overlayBookSnapshot()
  if (!current[target]) return
  const seen = JSON.stringify(current[target])
  updateOverlayBook(target, book => JSON.stringify(book[target]) === seen
    ? reconcileSettingsOverlay({ book, target, data }).book : book)
  const pendingEntry = overlayBookSnapshot()[target]
  if (!pendingEntry || !readHostDiag) return
  const expected = JSON.stringify(pendingEntry)

  let pending: Promise<unknown> | null = null
  try {
    pending = readHostDiag()
  } catch {
    pending = null
  }
  if (!pending) return
  void pending.then(
    (diag) => {
      if (!isAlive()) return
      const hostVersion = settingsHostVersionOf(diag)
      if (!hostVersion) return
      updateOverlayBook(target, book => JSON.stringify(book[target]) === expected
        ? reconcileSettingsOverlay({ book, target, data, hostVersion }).book : book)
    },
    () => {
      // Legacy extension / offline device: skip version clearing; overlay still converges against runtime values.
    },
  )
}

export type SettingsDocumentPhase = "idle" | "loading" | "ready" | "error"

export interface SettingsDocumentState {
  phase: SettingsDocumentPhase
  data: unknown
  error: string
  failure: SettingsWriteFailure | null
  reload: () => void
}

/**
 * Read global settings for the current device. Stays idle when offline or no device/room is available.
 * Re-runs on device / session change or manual reload; discards late replies after unmount.
 */
export function useSettingsDocument(relay: SettingsRelayLike): SettingsDocumentState {
  const relayRef = useRef(relay)
  useLayoutEffect(() => { relayRef.current = relay }, [relay])
  const ready = settingsCommandsReady(relay)
  const run = useCallback(
    (command: string, args?: Record<string, unknown>) => settingsRunCommand(relayRef.current, command, args),
    [],
  )
  const key = settingsEditorKey(relay)
  const target = overlayTargetOf(relay)
  const restartedAt = useSyncExternalStore(subscribeRestart, restartEpochSnapshot, restartEpochSnapshot)
  const relayOnline = Boolean((relay as { online?: boolean }).online)
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState<{
    phase: SettingsDocumentPhase
    data: unknown
    error: string
    failure: SettingsWriteFailure | null
    sig: string
  }>({ phase: "loading", data: undefined, error: "", failure: null, sig: "" })
  const sig = `${ready ? "on" : "off"}|${relayOnline ? "1" : "0"}|${key}|${nonce}|r${restartedAt}`

  useEffect(() => {
    if (!ready) return
    let alive = true
    const startingEntry = overlayBookSnapshot()[target]
    Promise.resolve()
      .then(() => run("get_settings"))
      .then(
        (data) => {
          if (!alive) return
          if (!isSettingsDocumentResponse(data)) {
            const failure: SettingsWriteFailure = {
              kind: "error",
              code: "bad_response",
              text: t("Failed to read settings. Read-only for now"),
              detail: t("Device response is missing settings content"),
            }
            setState({ phase: "error", data: undefined, error: failure.text, failure, sig })
            return
          }
          setState({ phase: "ready", data, error: "", failure: null, sig })
          // Only reconcile overlay on a clean read; internal read failures (settings:{} + error) don't mean runtime changed.
          // Version probe uses the same room command so it hits the exact same pi process as get_settings / settings_set.
          if (!settingsReadErrorOf(data) && overlayBookSnapshot()[target] === startingEntry) {
            // The restart handler clears the old entry once. A newer write
            // made before this read must still be reconciled by value.
            reconcileOverlayAfterRead(target, data, () => alive, () => run("get_host_diag"))
          }
        },
        (error: unknown) => {
          if (!alive) return
          const failure = settingsFailureOf(error)
          setState({ phase: "error", data: undefined, error: failure.text, failure, sig })
        },
      )
    return () => {
      alive = false
    }
  }, [ready, run, sig, target])

  const reload = useCallback(() => setNonce((value) => value + 1), [])
  if (!ready) return { phase: "idle", data: undefined, error: "", failure: null, reload }
  const fresh = state.sig === sig
  return {
    phase: fresh ? state.phase : "loading",
    data: fresh ? state.data : undefined,
    error: fresh ? state.error : "",
    failure: fresh ? state.failure : null,
    reload,
  }
}

/** Read an effective boolean setting (merging get_settings with pending-restart overlay) without requiring SettingsProvider. */
export function useSettingsEffectiveBool(relay: SettingsRelayLike, path: string): boolean | null {
  const doc = useSettingsDocument(relay)
  const overlayBook = useSyncExternalStore(subscribeOverlay, overlayBookSnapshot, overlayBookSnapshot)
  const applied = settingsOverlayAppliedOf(overlayBook, overlayTargetOf(relay))
  return effectiveSettingsBoolOf(doc.data, applied, path)
}

/** Subscribe to the latest saved default model for a device (or current target) for immediate effect on new-session page. */
export function useAppliedDefaultModel(
  relay: SettingsRelayLike,
  deviceId?: string | null,
): { provider: string; modelId: string; key: string } | null {
  const target = settingsTargetOf(relay, deviceId)
  const book = useSyncExternalStore(subscribeOverlay, overlayBookSnapshot, overlayBookSnapshot)
  const primary = settingsOverlayAppliedOf(book, target)
  const p = typeof primary.defaultProvider === "string" ? primary.defaultProvider.trim() : ""
  const m = typeof primary.defaultModel === "string" ? primary.defaultModel.trim() : ""
  return p && m ? { provider: p, modelId: m, key: `${p}/${m}` } : null
}

/** Subscribe to the latest saved default model key so the new-session page refetches get_available_models on return. */
export function useAppliedDefaultModelKey(relay: SettingsRelayLike, deviceId?: string | null): string {
  return useAppliedDefaultModel(relay, deviceId)?.key ?? ""
}

export interface SettingsWriteFeedback {
  /** Control ID that triggered save (places feedback under the matching section). */
  id: string
  tone: "ok" | "warn" | "bad"
  text: string
  /** Expandable restart note; only set on success. */
  hint?: string
  /** restartReason / raw error message; supplemental detail only. */
  detail?: string
}

/** Pick feedback belonging to the specified control IDs so other groups don't duplicate it. */
export function settingsFeedbackFor(
  feedback: SettingsWriteFeedback | null,
  ids: readonly string[],
): SettingsWriteFeedback | null {
  return feedback && ids.includes(feedback.id) ? feedback : null
}

export interface SettingsWriter {
  ready: boolean
  /** Control ID currently saving; pages should disable all write controls while non-null. */
  saving: string | null
  feedback: SettingsWriteFeedback | null
  /** Confirmed writes (including persisted overlay) + current optimistic values; prefer reading from here. */
  applied: SettingsApplied
  /** Whether any written keys have not yet taken effect in running pi (non-empty overlay). */
  pendingRestart: boolean
  /** Confirmed extension does not support writes: keep page read-only with update hint. */
  unsupported: boolean
  canWrite: boolean
  save: (id: string, patch: Obj | null) => Promise<boolean>
}

/**
 * Write device settings. `patch` comes from settingsWrite.ts mappers; returns whether save succeeded.
 * Always rolls back optimistic values on failure (never leaves unwritten values in UI or overlay).
 */
export function useSettingsWriter(relay: SettingsRelayLike): SettingsWriter {
  const { act } = useSettings()
  const relayRef = useRef(relay)
  useLayoutEffect(() => { relayRef.current = relay }, [relay])
  const ready = settingsCommandsReady(relay)
  const key = settingsEditorKey(relay)
  const target = overlayTargetOf(relay)
  const overlayBook = useSyncExternalStore(subscribeOverlay, overlayBookSnapshot, overlayBookSnapshot)
  const overlayApplied = useMemo(() => settingsOverlayAppliedOf(overlayBook, target), [overlayBook, target])
  const [saving, setSaving] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<SettingsWriteFeedback | null>(null)
  // Holds only in-flight optimistic values; confirmed writes live in overlay (persisted across pages / reloads).
  const [optimistic, setOptimistic] = useState<SettingsApplied>({})
  const [unsupported, setUnsupported] = useState(false)
  const [offline, setOffline] = useState(false)
  // Guard same-tick double clicks: state updates lag a render, so saving alone isn't enough.
  const busyRef = useRef(false)
  const restartedAt = useSyncExternalStore(subscribeRestart, restartEpochSnapshot, restartEpochSnapshot)
  const prevRestartRef = useRef(restartedAt)
  const applied = useMemo(() => mergeSettingsApplied(overlayApplied, optimistic), [overlayApplied, optimistic])
  const pendingRestart = overlayBook[target]?.restartRequired !== false && Object.keys(overlayApplied).length > 0

  // Device / session switch: drop optimistic state from the previous target; overlay is already scoped by target.
  useEffect(() => {
    setSaving(null)
    setFeedback(null)
    setOptimistic({})
    setUnsupported(false)
    setOffline(false)
  }, [key])

  // After Pi restarts from settings, upgrade the pending-restart success toast to applied.
  useEffect(() => {
    if (restartedAt === prevRestartRef.current) return
    prevRestartRef.current = restartedAt
    if (lastRestartedTarget !== settingsTargetOf(relayRef.current)) return
    setFeedback((prev) =>
      prev && prev.text === SETTINGS_WRITE_OK_TEXT
        ? {
            id: prev.id,
            tone: "ok",
            text: SETTINGS_RESTART_APPLIED_TEXT,
          }
        : prev,
    )
  }, [restartedAt])

  const save = useCallback(
    async (id: string, patch: Obj | null) => {
      if (!patch || Object.keys(patch).length === 0) {
        setFeedback({ id, tone: "warn", text: t("No changes to save") })
        return false
      }
      if (!ready) {
        setFeedback({ id, tone: "warn", text: SETTINGS_WRITE_OFFLINE_TEXT })
        return false
      }
      if (saving || busyRef.current) return false

      // Restore pre-save snapshot on failure / unknown result; append to overlay only after confirmed success.
      const before = optimistic
      busyRef.current = true
      const optimisticPatch = flattenSettingsPatch(patch)
      setOptimistic(mergeSettingsApplied(before, optimisticPatch))
      setSaving(id)
      setFeedback(null)

      let result: SettingsSetSuccess | null = null
      try {
        const data = await settingsRunCommand(relayRef.current, "settings_set", settingsSetArgs(patch))
        result = settingsSetResultOf(data)
        if (!result) {
          setOptimistic(before)
          setFeedback({ id, tone: "warn", text: t("Unable to confirm write result; restart pi and check whether the settings took effect") })
          act.notify(t("Unable to confirm write result. Restart pi and check the settings"), "warn")
          return false
        }
        // If reply omitted applied despite ok:true, fall back to the sent patch (extension contract always returns applied).
        const confirmed = Object.keys(result.applied).length > 0 ? result.applied : optimisticPatch
        // Commit overlay before reverting optimistic state to avoid a single-frame flash back to stale get_settings value.
        const needsRestart = (data as { restartRequired?: boolean }).restartRequired !== false
        commitOverlayApplied(target, confirmed, needsRestart)
        setOptimistic(before)
        setFeedback({
          id,
          tone: "ok",
          text: needsRestart ? SETTINGS_WRITE_OK_TEXT : t("Saved. New sessions will use these settings."),
          hint: needsRestart ? result.reloadHint || SETTINGS_WRITE_RELOAD_FALLBACK : undefined,
          detail: result.restartReason || undefined,
        })
        return true
      } catch (error: unknown) {
        const failure = settingsFailureOf(error)
        setOptimistic(before)
        if (failure.kind === "unsupported") setUnsupported(true)
        if (failure.kind === "offline") setOffline(true)
        setFeedback({
          id,
          tone:
            failure.kind === "unsupported" || failure.kind === "offline" || failure.kind === "unknown_result"
              ? "warn"
              : "bad",
          text: failure.text,
          detail: failure.detail && failure.detail !== failure.text ? failure.detail : undefined,
        })
        act.notify(failure.text, failure.kind === "unsupported" || failure.kind === "offline" ? "warn" : "bad")
        return false
      } finally {
        busyRef.current = false
        setSaving(null)
      }
    },
    [act, optimistic, ready, saving, target],
  )

  return useMemo(
    () => ({
      ready,
      saving,
      feedback,
      applied,
      pendingRestart,
      unsupported,
      canWrite: ready && !unsupported && !offline,
      save,
    }),
    [ready, saving, feedback, applied, pendingRestart, unsupported, offline, save],
  )
}

/**
 * Page write-bridge hint: read failure / unsupported write take priority; otherwise, if overlay has pending-restart keys,
 * show a persistent note so reopening the page doesn't show switches that only look applied.
 */
export function readOnlyHintOf(document: SettingsDocumentState, writer: SettingsWriter): string | null {
  const hint = settingsReadOnlyHintOf({
    ready: writer.ready,
    phase: document.phase,
    failure: document.failure,
    unsupported: writer.unsupported,
  })
  if (hint) return hint
  return writer.pendingRestart ? SETTINGS_WRITE_PENDING_RESTART_TEXT : null
}

export interface SettingsCommandState<T = unknown> {
  phase: SettingsDocumentPhase
  data: T | undefined
  error: string
  reload: () => void
}

/**
 * Run a single read-only settings command: prefers active online room, falling back to selected/online device attach channel.
 */
export function useSettingsCommand<T = unknown>(
  relay: SettingsRelayLike | null | undefined,
  command: string | null,
  enabled = true,
  extraKey = "",
): SettingsCommandState<T> {
  const relayRef = useRef(relay)
  useLayoutEffect(() => { relayRef.current = relay }, [relay])
  const ready = Boolean(relay && enabled && command && settingsCommandsReady(relay, command))
  const key = JSON.stringify([settingsEditorKey(relay ?? {}), extraKey])
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState<{ phase: SettingsDocumentPhase; data: T | undefined; error: string; sig: string }>({
    phase: ready ? "loading" : "idle",
    data: undefined,
    error: "",
    sig: "",
  })
  const sig = `${command ?? ""}|${ready ? "on" : "off"}|${key}|${nonce}`

  useEffect(() => {
    if (!ready || !command) return
    const targetRelay = relayRef.current
    if (!targetRelay) return
    let alive = true
    Promise.resolve()
      .then(() => settingsRunCommand(targetRelay, command))
      .then(
        (data) => {
          if (alive) setState({ phase: "ready", data: data as T, error: "", sig })
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message.trim() : ""
          if (alive) setState({ phase: "error", data: undefined, error: message || t("Read failed"), sig })
        },
      )
    return () => {
      alive = false
    }
  }, [ready, command, sig])

  const reload = useCallback(() => setNonce((value) => value + 1), [])
  if (!ready || !command) return { phase: "idle", data: undefined, error: "", reload }
  const fresh = state.sig === sig
  return {
    phase: fresh ? state.phase : "loading",
    data: fresh ? state.data : undefined,
    error: fresh ? state.error : "",
    reload,
  }
}
