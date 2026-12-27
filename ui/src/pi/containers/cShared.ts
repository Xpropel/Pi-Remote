import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
import { noteSlashCommandUsed } from "@/chat/slashUsage"
import { usePiStatic } from "@/components/pi/shared/layers"
import { saveLegacyStyle, useLegacyPrefs, useLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { modelDefaultOf, modelPillName, modelRowsOf, modelThinkingOptionsOf, thinkingSegmentsOf, type PiModelRow } from "@/pi/model/models"
import { useAppliedDefaultModel } from "@/pi/settings/pages/settingsWriteHooks"
import { settingsPrefsOf, settingsWritesOf, type PiSettingsPrefs } from "@/pi/model/settingsView"
import { regenerateTargetOf } from "@/components/pi/composer/regenerateTarget"
import { roomDeviceId } from "@/relay/devices"
import { confirmsModel } from "@/relay/initialPrompt"
import { settingsSessionKey } from "../settings/pages/useSettingsOperationTarget.ts"
import { roomTitle } from "@/relay/titleText"
import type { PiUiActions } from "@/pi/hooks/usePiUiState"
import type { PiContainerProps, PiVariant, Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/*
 * Shared IDs, data hooks, and helpers for lane c containers (P5.5; no JSX so .tsx files stay pure for Fast Refresh).
 * Used only by lane c Composer / NewSession / CommandPalette / Dialogs / Settings / DisplayOptions containers.
 */

/** Lane c overlay IDs (ui.menu = desktop anchored menu / tray panel; ui.sheet = phone sheet). arg: model menu = hovered/active row (static shots); queue = entry to edit directly */
export const C_IDS = {
  plus: "c:plus",
  model: "c:model",
  delivery: "c:delivery",
  queue: "c:queue",
  newDevice: "c:new-device",
  newFolder: "c:new-folder",
  newPlus: "c:new-plus",
  newModel: "c:new-model",
  /** Phone new-session folder browser (full-height sheet): hosted in ui.sheet so mobile nav treats it as one layer and back closes only it */
  newBrowse: "c:new-browse",
} as const

/**
 * Open queue panel and edit a specific entry directly (used by "Edit" on queued bubbles; queueId = remoteQueue entry id).
 * Opens tray panel on desktop, queue sheet on phone; ComposerContainer / ComposerSheets read arg, start editing that entry, focus input, then clear arg.
 * If the entry is already sending / removed, shows "Already sending, cannot edit" and keeps panel open.
 */
export function openQueueEdit(act: Pick<PiUiActions, "openMenu" | "openSheet">, variant: PiVariant, queueId: string): void {
  if (variant === "phone") act.openSheet({ id: C_IDS.queue, arg: queueId })
  else act.openMenu({ id: C_IDS.queue, arg: queueId })
}

/** Current session is loaded (not a preview-only lazySession) */
export function sessionLoaded(relay: Pick<Relay, "lazySession" | "roomId">): boolean {
  return !(relay.lazySession && relay.lazySession.id === relay.roomId)
}

/** User-facing reason when command cannot run */
export function sessionBlockedReason(relay: Pick<Relay, "authed" | "browserOnline" | "online" | "roomId" | "lazySession">): string | null {
  if (relay.authed && relay.browserOnline && relay.online && !!relay.roomId && sessionLoaded(relay)) return null
  if (relay.lazySession && relay.lazySession.id === relay.roomId) return t("Session not loaded yet: send a message to load it, then come back")
  if (!relay.authed || !relay.browserOnline) return t("Not connected to the server. Try again once connected")
  return t("This device is not connected. Try again later")
}

const regenerateInFlight = new Set<string>()

/** Trigger regenerate immediately without a confirmation dialog, guarding offline / busy / image-only / double-tap cases. */
export async function runRegenerateNow(relay: Relay): Promise<void> {
  const blocked = sessionBlockedReason(relay)
  if (blocked) {
    relay.notify(blocked, "bad")
    return
  }
  if (relay.busy) {
    relay.notify(t("pi is generating a response. Wait for this turn to finish before regenerating."), "warn")
    return
  }
  const target = regenerateTargetOf(relay.transcript.items)
  if (target && !target.text) {
    relay.notify(t("The previous message contains only an image, with no text to resend."), "bad")
    return
  }
  const key = relay.roomId
  if (regenerateInFlight.has(key)) return
  regenerateInFlight.add(key)
  try {
    await relay.runCommand("regenerate")
    noteSlashCommandUsed("/regenerate")
  } catch (err: unknown) {
    relay.notify(tpl`${t("Regenerate answer")} failed: ${commandErrorText(err)}`, "bad")
  } finally {
    regenerateInFlight.delete(key)
  }
}

/** Room connected and loaded: device commands (get_git_branch, get_commands, ...) can run */
export function commandsReady(relay: Relay): boolean {
  return relay.authed && relay.online && !!relay.roomId && sessionLoaded(relay)
}

/** Convert relay error into a short message (RelayError.message is already localized) */
export function commandErrorText(error: unknown, fallback = t("Command failed")): string {
  const message = error instanceof Error ? error.message.trim() : ""
  return message || fallback
}

export type PiCommandPhase = "idle" | "loading" | "error" | "ready"
export interface PiCommandData {
  phase: PiCommandPhase
  data: unknown
  error: string
  reload: () => void
}

/**
 * Run a read-only command and return its response (mirrors chat/dialogs.tsx useCommandData): skips when command is null; reruns on key change (room / args).
 * Ignores late responses after unmount; reports loading while params changed and new response is in flight (never serves stale response).
 */
export function useRelayCommand(run: Relay["runCommand"], command: string | null, args?: Record<string, unknown>, key = ""): PiCommandData {
  const [state, setState] = useState<{ phase: PiCommandPhase; data: unknown; error: string; sig: string }>(() => ({
    phase: command ? "loading" : "idle",
    data: undefined,
    error: "",
    sig: "",
  }))
  const [nonce, setNonce] = useState(0)
  const argsKey = JSON.stringify(args ?? null)
  const sig = `${command ?? ""}|${argsKey}|${key}|${nonce}`
  useEffect(() => {
    if (!command) return
    let alive = true
    const parsedArgs = JSON.parse(argsKey) as Record<string, unknown> | null
    Promise.resolve()
      .then(() => run(command, parsedArgs ?? undefined))
      .then(
        (data) => {
          if (alive) setState({ phase: "ready", data, error: "", sig })
        },
        (error: unknown) => {
          if (alive) setState({ phase: "error", data: undefined, error: commandErrorText(error, t("Read failed")), sig })
        },
      )
    return () => {
      alive = false
    }
  }, [run, command, argsKey, sig])
  const reload = () => setNonce((n) => n + 1)
  if (!command) return { phase: "idle", data: undefined, error: "", reload }
  const fresh = state.sig === sig
  return { phase: fresh ? state.phase : "loading", data: fresh ? state.data : undefined, error: fresh ? state.error : "", reload }
}

/**
 * Clipboard helper: single implementation in the new UI, piCopyText from lane b (components/pi/conversation/clipboard.ts, matching legacy chat/slash.tsx copyText;
 * avoids importing slash.tsx which pulls in legacy stylesheets). Re-exported here for lane c per lane-requests/p5-c.md item 3.
 */
export { piCopyText as copyToClipboard } from "@/components/pi/conversation/clipboard"

/** Current session name (muted subtitle under dialog title) */
export function currentSessionTitle(relay: Pick<Relay, "rooms" | "roomId">): string | null {
  const room = relay.rooms.find((r) => r.id === relay.roomId) ?? null
  return room ? roomTitle(room) : null
}

/** Device id owning the current room; null if no room */
function currentRoomDeviceId(relay: Pick<Relay, "rooms" | "roomId">): string | null {
  const room = relay.rooms.find((r) => r.id === relay.roomId)
  return room ? roomDeviceId(room) : null
}

export type DeviceDefaultModelInfo = { provider: string; modelId: string; name: string }

function effectiveDeviceDefaultOf(
  data: unknown,
  applied: { provider: string; modelId: string } | null,
): DeviceDefaultModelInfo | null {
  if (applied) {
    const base = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {}
    const resolved = modelDefaultOf({ ...base, defaultModel: { provider: applied.provider, id: applied.modelId } })
    if (resolved) return { provider: resolved.provider, modelId: resolved.modelId, name: resolved.name }
    return { provider: applied.provider, modelId: applied.modelId, name: applied.modelId }
  }
  const resolved = modelDefaultOf(data)
  return resolved ? { provider: resolved.provider, modelId: resolved.modelId, name: resolved.name } : null
}

/** Device id owning the current session (lazySession.deviceId if unloaded, otherwise room device or selected device) */
function sessionDeviceIdOf(relay: Pick<Relay, "lazySession" | "rooms" | "roomId" | "selectedDeviceId">): string | null {
  if (relay.lazySession && relay.lazySession.id === relay.roomId && relay.lazySession.deviceId) {
    return relay.lazySession.deviceId
  }
  return currentRoomDeviceId(relay) ?? (relay.selectedDeviceId || null)
}

function canReadComputer(relay: Relay, deviceId: string | null) {
  return !!deviceId && relay.authed && relay.browserOnline !== false &&
    relay.devices.some(d => d.id === deviceId && d.online && !d.roomOnly)
}

function useComputerChoices(relay: Relay, deviceId: string | null, active: boolean): PiCommandData {
  const { availableModels, models } = relay
  const version = useSyncExternalStore(
    useCallback(listener => active ? models.observe(id => { if (id === deviceId) listener() }) : () => {}, [active, models, deviceId]),
    () => active && deviceId ? models.version(deviceId) : 0,
    () => 0,
  )
  const owner = settingsSessionKey(relay)
  const [attempt, setAttempt] = useState(0)
  const reload = useCallback(() => setAttempt(n => n + 1), [])
  const request = useMemo(() => active && deviceId ? { deviceId, owner, version, attempt } : null,
    [active, deviceId, owner, version, attempt])
  const [reply, setReply] = useState<{ request: typeof request; data?: Awaited<ReturnType<typeof availableModels>>; error?: string }>()
  useEffect(() => {
    if (!request) return
    const controller = new AbortController()
    availableModels(request.deviceId, controller.signal).then(
      data => { if (!controller.signal.aborted) setReply({ request, data }) },
      error => { if (!controller.signal.aborted) setReply({ request, error: commandErrorText(error, t("Read failed")) }) },
    )
    return () => controller.abort()
  }, [availableModels, request])
  const state = request && reply?.request === request ? reply : null
  return { phase: !request ? "idle" : !state ? "loading" : state.error ? "error" : "ready",
    data: state?.data, error: state?.error ?? "", reload }
}

/** A running room owns its live choices. Unloaded and new sessions use
 * the selected computer, even if a different Pi happens to be running. */
export function useModelData(relay: Relay, open: boolean) {
  const isStatic = usePiStatic()
  const deviceId = sessionDeviceIdOf(relay)
  const mode = commandsReady(relay) ? "room" : canReadComputer(relay, deviceId) ? "device" : "off"
  const roomModels = useRelayCommand(relay.runCommand, open && mode === "room" ? "get_available_models" : null,
    { availableOnly: true }, JSON.stringify([settingsSessionKey(relay), relay.roomId, deviceId]))
  const choices = useComputerChoices(relay, deviceId, open && mode === "device")
  const models = mode === "room" ? roomModels : choices
  const levels = useRelayCommand(relay.runCommand, open && mode === "room" ? "get_available_thinking_levels" : null, undefined, `${relay.roomId}|${relay.model}`)
  const model = relay.model
  const modelMeta = relay.modelMeta
  const rows: PiModelRow[] = useMemo(() => (models.phase === "ready" ? modelRowsOf(models.data, { model, modelMeta }) : []), [models.phase, models.data, model, modelMeta])
  const segments = useMemo(() => {
    if (levels.phase === "ready") return thinkingSegmentsOf(levels.data)
    const currentRow = rows.find((r) => r.current)
    return modelThinkingOptionsOf(currentRow?.thinkingLevels)
  }, [levels.phase, levels.data, rows])
  /** Menu loading row: re-queries on every open, loading until response arrives; avoids falsely showing "No models configured" when offline */
  let listPhase: "loading" | "error" | undefined
  let listError = ""
  if (models.phase === "loading" || models.phase === "error") {
    listPhase = models.phase
    listError = models.error
  } else if (open && !isStatic && mode === "off") {
    listPhase = "error"
    if (!relay.authed || relay.browserOnline === false) {
      listError = t("Server not connected")
    } else if (deviceId) {
      const devName = relay.devices.find((d) => d.id === deviceId)?.name
      listError = tpl`${devName || t("Device")} not connected`
    } else {
      listError = t("Select a session or an online device first")
    }
  }
  return { rows, segments, raw: models.data, listPhase, listError, reload: models.reload }
}

/** The label and the identity used for launch come from the same response.
 * Never borrow the last device with an identical id on another server. */
export function useDeviceDefaultModel(relay: Relay, deviceId: string | null): DeviceDefaultModelInfo | null {
  const applied = useAppliedDefaultModel(relay, deviceId)
  return canReadComputer(relay, deviceId) && applied ? effectiveDeviceDefaultOf(undefined, applied) : null
}

/** Composer model picker label: model name (stripping "Claude ") · raw thinking level (design: Sonnet 4.5 · medium) */
export function modelPillOf(relay: Pick<Relay, "model" | "modelMeta" | "thinkingLevel">): {
  name: string
  thinking: string
  provider?: string
  modelId?: string
} {
  return {
    name: modelPillName(relay) ?? t("Select model"),
    thinking: relay.thinkingLevel || "",
    provider: relay.modelMeta?.provider || "",
    modelId: relay.modelMeta?.modelId || relay.model || "",
  }
}

/** Switch model / thinking level: reverts automatically on failure (picker reads relay, unchanged) and raises a warning notice */
export function useModelActions(relay: Relay) {
  return {
    selectModel: async (key: string, rows: readonly PiModelRow[]): Promise<boolean> => {
      const row = rows.find((m) => m.key === key)
      if (!row || row.unconfigured) return false
      const editor = relay.captureDraft("model")
      try {
        const result = await relay.runCommand("set_model", { provider: row.provider, modelId: row.modelId }) as { model?: unknown }
        // A parameter dialog may chain a reasoning change to this result.
        // Invalidate the entire action after a switch, including A → B → A.
        if (!editor.active()) return false
        if (result?.model && !confirmsModel(result.model, row)) throw new Error(t("Pi did not confirm the selected model."))
        noteSlashCommandUsed("/model")
        return true
      } catch (error: unknown) {
        if (editor.active()) relay.notify(tpl`Failed to switch model: ${commandErrorText(error)}`, "warn")
        return false
      }
    },
    setThinking: (level: string, opts?: { force?: boolean }) => {
      if (!opts?.force && level === relay.thinkingLevel) return
      const editor = relay.captureDraft("thinking")
      void relay.runCommand("set_thinking_level", { level }).then(
        () => { if (editor.active()) noteSlashCommandUsed("/thinking") },
        (error: unknown) => editor.active() && relay.notify(tpl`Failed to switch thinking level: ${commandErrorText(error)}`, "warn"),
      )
    },
  }
}

/* Three active keys from legacy pi_remote_style: moved to pi/hooks/useLegacyStyle.ts in P7 B4 (shared by relay/useRelay.ts and chat/composer/sound.ts to avoid cycles), re-exported here */
export { saveLegacyStyle, useLegacyStyle }
/** Apply preference changes to their targets (ui.prefs, legacy pi_remote_style, relay.sendMode). Shared by Settings and Display Options */
export function usePrefsWriter(p: Pick<PiContainerProps, "act" | "relay">) {
  return (patch: Partial<PiSettingsPrefs>) => {
    if (patch.dialogRemote !== undefined || patch.askUser !== undefined ||
        patch.approvalGate !== undefined || patch.approvalGateTier !== undefined) {
      p.relay.updateSwitches(patch)
    }
    for (const w of settingsWritesOf(patch)) {
      if (w.kind === "pref") (p.act.setPref as (key: string, value: unknown) => void)(w.key, w.value)
      else if (w.kind === "legacy") saveLegacyStyle(w.patch)
      else p.relay.setSendMode(w.value)
    }
  }
}

/**
 * Settings-page / display-options preferences. The legacy argument must
 * be the FULL legacyPrefsOf set (legacy three + G1/G2 switches):
 * settingsPrefsOf prefers the legacy copy for the ask_user switch and
 * the approval gate, and device-report adoption rewrites only the
 * legacy key -- feeding it the three-field useLegacyStyle object left
 * those fields undefined, so the display silently fell back to the
 * PiPrefs copy and never followed the device state.
 */
export function useSettingsPrefs(p: Pick<PiContainerProps, "ui" | "relay">): PiSettingsPrefs {
  const legacy = useLegacyPrefs()
  const settings = settingsPrefsOf(p.ui.prefs, legacy, p.relay.sendMode)
  const report = p.relay.switchSyncView
  if (report.mode !== "device" || !p.relay.roomId) return settings
  const tier = report.approvalGateTier
  return {
    ...settings,
    askUser: report.askUserEnabled ?? settings.askUser,
    dialogRemote: report.dialogRemoteAnswer ?? settings.dialogRemote,
    approvalGate: report.approvalGateEnabled ?? settings.approvalGate,
    approvalGateTier: tier === "high-risk" || tier === "all-non-readonly" || tier === "list" ? tier : settings.approvalGateTier,
  }
}

/**
 * Read-only query of available models for target device on new-session page (never sends set_model / set_thinking_level to an existing room).
 * User selection is staged locally in NewSessionContainer and applied only after the new room is created.
 */
export function useDeviceModelData(
  relay: Relay,
  deviceId: string | null,
  open: boolean,
  selected?: { provider: string; modelId: string; name?: string } | null,
) {
  const isStatic = usePiStatic()
  const applied = useAppliedDefaultModel(relay, deviceId)
  const mode = canReadComputer(relay, deviceId) ? "device" : "off"
  const models = useComputerChoices(relay, deviceId, open && mode === "device")
  const selectedProvider = selected?.provider ?? ""
  const selectedModelId = selected?.modelId ?? ""
  const selectedName = selected?.name ?? ""
  const rows: PiModelRow[] = useMemo(() => {
    if (models.phase !== "ready") return []
    const def = effectiveDeviceDefaultOf(models.data, applied)
    const current = selectedProvider && selectedModelId
      ? { model: selectedName || selectedModelId, modelMeta: { provider: selectedProvider, modelId: selectedModelId } }
      : def
        ? { model: def.name, modelMeta: { provider: def.provider, modelId: def.modelId } }
        : {}
    return modelRowsOf(models.data, current)
  }, [models.phase, models.data, applied, selectedProvider, selectedModelId, selectedName])
  const segments = useMemo(() => {
    const currentRow = rows.find((r) => r.current)
    return modelThinkingOptionsOf(currentRow?.thinkingLevels)
  }, [rows])
  let listPhase: "loading" | "error" | undefined
  let listError = ""
  if (models.phase === "loading" || models.phase === "error") {
    listPhase = models.phase
    listError = models.error
  } else if (open && !isStatic && mode === "off") {
    listPhase = "error"
    if (!relay.authed || relay.browserOnline === false) {
      listError = t("Server not connected")
    } else if (deviceId) {
      const devName = relay.devices.find((d) => d.id === deviceId)?.name
      listError = tpl`${devName || t("Device")} not connected`
    } else {
      listError = t("Select an online device first")
    }
  }
  return { rows, segments, raw: models.data, listPhase, listError, reload: models.reload }
}

/** Trigger browser text download (delay revoking object URL because synchronous revoke breaks downloads in some browsers) */
export function downloadText(text: string, filename: string, mime: string) {
  const blob = new Blob([text], { type: `${mime};charset=utf-8` })
  const url = URL.createObjectURL(blob)
  const link = document.createElement("a")
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
