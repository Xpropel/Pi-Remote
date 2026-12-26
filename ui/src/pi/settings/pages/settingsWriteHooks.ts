/** Personal profile adapters. The relay owns shared requests, revisions,
 * invalidation and delivery. Components own only unsaved control state. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { t } from "../../../i18n/index.ts"
import type { ProfileData, ProfileUpdate } from "../../../relay/data/contract.generated.ts"
import type { ProfileState, ProfileTarget } from "../../../relay/data/computerProfiles.ts"
import { RelayError } from "../../../relay/devices.ts"
import { useSettings } from "../SettingsContext.tsx"
import { profileRestarts } from "./profileRestarts.ts"
import { settingsSessionKey } from "./useSettingsOperationTarget.ts"
import {
  SETTINGS_RESTART_APPLIED_TEXT, SETTINGS_WRITE_OFFLINE_TEXT, SETTINGS_WRITE_OK_TEXT, SETTINGS_WRITE_PENDING_RESTART_TEXT,
  SETTINGS_WRITE_RELOAD_FALLBACK, effectiveSettingsBoolOf, flattenSettingsPatch, settingsCommandsReady, settingsEditorKey,
  settingsFailureOf, settingsFallbackDeviceIdOf, settingsOverlayTargetKey, settingsReadOnlyHintOf, settingsRunCommand,
  settingsTargetOf, type SettingsApplied, type SettingsRelayLike, type SettingsWriteFailure,
} from "./settingsWrite.ts"

const IDLE: ProfileState = { phase: "idle", writing: false }
const NONE: SettingsApplied = {}
const noop = () => {}

export function notifySettingsPiRestarted(
  deviceId: string | null | undefined, roomId?: string | null, owner?: SettingsRelayLike["sidebarOwner"], startedAt?: number,
) {
  const target = settingsOverlayTargetKey({ ...owner, deviceId, roomId })
  profileRestarts.set(target, false, startedAt)
  if (deviceId && roomId) profileRestarts.set(settingsOverlayTargetKey({ ...owner, roomId }), false, startedAt)
}

export function useSettingsPendingRestart(relay: SettingsRelayLike) {
  return useSettingsPendingRestartAt(relay) > 0
}

export function useSettingsPendingRestartAt(relay: SettingsRelayLike) {
  const target = settingsTargetOf(relay)
  const read = useCallback(() => profileRestarts.pendingAt(target), [target])
  return useSyncExternalStore(profileRestarts.subscribe, read, read)
}

export type SettingsDocumentPhase = ProfileState["phase"]
export interface SettingsDocumentState {
  phase: SettingsDocumentPhase
  data?: ProfileData
  error: string
  failure: SettingsWriteFailure | null
  address: string
  saving: boolean
  reload: () => void
  update: (patch: unknown) => Promise<ProfileUpdate>
}

export function useSettingsDocument(
  relay: SettingsRelayLike,
  options: { deviceId?: string | null; workspace?: string } = {},
): SettingsDocumentState {
  const source = relay.profiles
  const owner = settingsSessionKey(relay)
  const { workspace } = options
  const deviceId = options.deviceId === undefined
    ? relay.selectedDeviceId || settingsFallbackDeviceIdOf(relay)
    : options.deviceId
  const target = useMemo<ProfileTarget | null>(() => deviceId
    ? { owner, deviceId, ...(workspace !== undefined && { workspace }) }
    : null, [owner, deviceId, workspace])
  const address = JSON.stringify([owner, deviceId, workspace])
  const active = useRef(target)
  useLayoutEffect(() => {
    active.current = target
    return () => { active.current = null }
  }, [target])
  const subscribe = useCallback((fn: () => void) => source && target ? source.subscribe(target, fn) : noop, [source, target])
  const read = useCallback(() => source && target ? source.snapshot(target) : IDLE, [source, target])
  const state = useSyncExternalStore(subscribe, read, read)
  const reload = useCallback(() => {
    if (target && target === active.current) source?.reload(target)
  }, [source, target])
  const phase = relay.authed && relay.browserOnline !== false ? state.phase : "idle"
  const failure = phase === "error" ? settingsFailureOf(state.failure) : null
  const revision = state.data?.revision
  const restartTarget = settingsTargetOf(relay, deviceId)
  const session = relay.settingsSession
  const update = useCallback(async (patch: unknown) => {
    if (!target || target !== active.current || session?.current() === false || !source || !revision || phase !== "ready") {
      throw new RelayError("offline", SETTINGS_WRITE_OFFLINE_TEXT)
    }
    const result = await source.update(target, revision, patch)
    if (result.restartRequired) profileRestarts.set(restartTarget, true)
    return result
  }, [target, session, source, revision, phase, restartTarget])
  return { phase, data: state.data, error: failure?.text ?? "", failure, address, saving: state.writing, reload, update }
}

export function useSettingsEffectiveBool(relay: SettingsRelayLike, path: string): boolean | null {
  return effectiveSettingsBoolOf(useSettingsDocument(relay).data, NONE, path)
}

export function useAppliedDefaultModel(relay: SettingsRelayLike, deviceId?: string | null) {
  const profile = useSettingsDocument(relay, { deviceId })
  const { defaultProvider: provider, defaultModel: modelId } = profile.data?.settings ?? {}
  return useMemo(() => provider && modelId ? { provider, modelId, key: provider + "/" + modelId } : null, [provider, modelId])
}

export interface SettingsWriteFeedback {
  id: string
  tone: "ok" | "warn" | "bad"
  text: string
  hint?: string
  detail?: string
}

export function settingsFeedbackFor(feedback: SettingsWriteFeedback | null, ids: readonly string[]) {
  return feedback && ids.includes(feedback.id) ? feedback : null
}

export interface SettingsWriter {
  ready: boolean
  saving: string | null
  feedback: SettingsWriteFeedback | null
  applied: SettingsApplied
  pendingRestart: boolean
  unsupported: boolean
  canWrite: boolean
  save: (id: string, patch: Record<string, unknown> | null) => Promise<boolean>
}

export function useSettingsWriter(relay: SettingsRelayLike, document: SettingsDocumentState): SettingsWriter {
  const { act } = useSettings()
  const { address, phase, saving, update } = document
  const currentToken = useRef(relay.adminToken)
  useLayoutEffect(() => { currentToken.current = relay.adminToken }, [relay.adminToken])
  const { adminAccess, adminToken, setAdminToken } = relay
  const active = useRef<string | null>(address)
  const pending = useRef<string | null>(null)
  const [edit, setEdit] = useState<{ address: string; id: string; applied: SettingsApplied }>()
  const [last, setLast] = useState<{ address: string; feedback: SettingsWriteFeedback }>()
  const pendingRestart = useSettingsPendingRestart(relay)
  const unsupported = document.failure?.kind === "unsupported"
  const ready = phase !== "idle"
  const canWrite = phase === "ready" && !saving && relay.adminAccess !== "required"
  useLayoutEffect(() => {
    active.current = address
    return () => { active.current = null }
  }, [address])
  const save = useCallback(async (id: string, patch: Record<string, unknown> | null) => {
    if (active.current !== address || pending.current === address || saving) return false
    if (!patch || !Object.keys(patch).length || !canWrite) {
      const text = !canWrite ? SETTINGS_WRITE_OFFLINE_TEXT : t("No changes to save")
      setLast({ address, feedback: { id, tone: "warn", text } })
      return false
    }
    pending.current = address
    setLast(undefined)
    setEdit({ address, id, applied: flattenSettingsPatch(patch) })
    try {
      const result = await update(patch)
      if (active.current !== address) return false
      setLast({ address, feedback: {
        id, tone: "ok",
        text: result.restartRequired ? SETTINGS_WRITE_OK_TEXT :
          id === "piRemote.idleTimeoutMinutes" ? t("Saved. Applied immediately without restarting Pi") :
          t("Saved. New sessions will use these settings."),
        hint: result.restartRequired ? SETTINGS_WRITE_RELOAD_FALLBACK : undefined,
      } })
      return true
    } catch (error) {
      if (active.current !== address) return false
      const { code, kind, text, detail } = settingsFailureOf(error)
      if (code === "admin_required" && adminAccess === "token" && adminToken === currentToken.current) setAdminToken?.("")
      const tone = kind === "already_applied" ? "ok" : ["offline", "conflict", "unknown_result", "unsupported"].includes(kind) ? "warn" : "bad"
      setLast({ address, feedback: { id, tone, text, detail: detail && detail !== text ? detail : undefined } })
      act.notify(text, tone === "ok" ? undefined : tone)
      return false
    } finally {
      if (pending.current === address) pending.current = null
      if (active.current === address) setEdit(undefined)
    }
  }, [act, address, canWrite, saving, update, adminAccess, adminToken, setAdminToken])
  const feedback = last?.address === address ? last.feedback : null
  const current = saving && edit?.address === address ? edit : null
  return {
    ready, canWrite, unsupported, pendingRestart, save,
    applied: current?.applied ?? NONE,
    saving: saving ? current?.id ?? "profile" : null,
    feedback: feedback?.text === SETTINGS_WRITE_OK_TEXT && !pendingRestart
      ? { id: feedback.id, tone: "ok", text: SETTINGS_RESTART_APPLIED_TEXT } : feedback,
  }
}

export function readOnlyHintOf(document: SettingsDocumentState, writer: SettingsWriter): string | null {
  const hint = settingsReadOnlyHintOf({
    ready: writer.ready, phase: document.phase, failure: document.failure, unsupported: writer.unsupported,
  })
  if (hint) return hint
  return writer.pendingRestart ? SETTINGS_WRITE_PENDING_RESTART_TEXT : null
}

export interface SettingsCommandState<T = unknown> {
  phase: SettingsDocumentPhase
  data: T | undefined
  error: string
  /** A confirmed write can supply its value while the device refreshes. */
  reload: (confirmed?: T) => void
}

/** A request belongs to one visit to a settings target. Returning to the
 * same device after a switch must not revive a previous result. */
export function useSettingsCommand<T = unknown>(
  relay: SettingsRelayLike | null | undefined,
  command: string | null,
  enabled = true,
  extraKey = "",
): SettingsCommandState<T> {
  const relayRef = useRef(relay)
  useLayoutEffect(() => { relayRef.current = relay }, [relay])
  const ready = Boolean(relay && enabled && command && settingsCommandsReady(relay, command))
  const key = settingsEditorKey(relay ?? {})
  const target = useMemo(() => ({ command, ready, key, extraKey }), [command, ready, key, extraKey])
  const [refresh, setRefresh] = useState<{ target: typeof target; confirmed?: T } | null>(null)
  const reload = useCallback((confirmed?: T) => setRefresh({ target, confirmed }), [target])
  const pending = refresh?.target === target ? refresh : null
  const request = pending ?? target
  const [result, setResult] = useState<{
    request: typeof request; phase: "ready" | "error"; data?: T; error: string
  } | null>(null)

  useEffect(() => {
    const source = relayRef.current
    if (!source || !ready || !command) return
    let active = true
    const current = () => active && source.settingsSession?.current() !== false
    void Promise.resolve().then(async () => {
      if (!current()) return
      try {
        const data = await settingsRunCommand(source, command)
        if (current()) setResult({ request, phase: "ready", data: data as T, error: "" })
      } catch (error) {
        if (!current()) return
        const message = error instanceof Error ? error.message.trim() : ""
        setResult({ request, phase: "error", error: message || t("Read failed") })
      }
    })
    return () => { active = false }
  }, [ready, command, request])

  if (!ready) return { phase: "idle", data: undefined, error: "", reload }
  if (result?.request !== request) return { phase: "loading", data: pending?.confirmed, error: "", reload }
  return { phase: result.phase, data: result.data, error: result.error, reload }
}
