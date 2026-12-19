import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { noteSlashCommandUsed } from "@/chat/slashUsage"
import { usePiStatic } from "@/components/pi/shared/layers"
import { saveLegacyStyle, useLegacyPrefs, useLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { modelDefaultOf, modelPillName, modelRowsOf, modelThinkingOptionsOf, thinkingSegmentsOf, type PiModelRow } from "@/pi/model/models"
import { useAppliedDefaultModel, useAppliedDefaultModelKey } from "@/pi/settings/pages/settingsWriteHooks"
import { settingsPrefsOf, settingsWritesOf, type PiSettingsPrefs } from "@/pi/model/settingsView"
import { regenerateTargetOf } from "@/components/pi/composer/regenerateTarget"
import { roomDeviceId } from "@/relay/devices"
import { roomTitle } from "@/relay/useRelay"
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

/** Default model name and metadata per device (defaultModel from get_available_models): null if absent. Used by new-session page to avoid waiting on every visit */
const deviceDefaultModelNames = new Map<string, string | null>()
const deviceDefaultModels = new Map<string, DeviceDefaultModelInfo | null>()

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

function useRememberDeviceDefault(
  deviceId: string | null,
  data: unknown,
  ready: boolean,
  applied: { provider: string; modelId: string } | null = null,
) {
  const info = ready ? effectiveDeviceDefaultOf(data, applied) : applied ? effectiveDeviceDefaultOf(data, applied) : undefined
  const name = info !== undefined ? (info?.name ?? null) : undefined
  useEffect(() => {
    if (deviceId && info !== undefined) {
      deviceDefaultModels.set(deviceId, info)
      deviceDefaultModelNames.set(deviceId, info?.name ?? null)
    }
  }, [deviceId, info])
  return name
}

/** Device id owning the current session (lazySession.deviceId if unloaded, otherwise room device or selected device) */
function sessionDeviceIdOf(relay: Pick<Relay, "lazySession" | "rooms" | "roomId" | "selectedDeviceId">): string | null {
  if (relay.lazySession && relay.lazySession.id === relay.roomId && relay.lazySession.deviceId) {
    return relay.lazySession.deviceId
  }
  return currentRoomDeviceId(relay) ?? (relay.selectedDeviceId || null)
}

/** Model list and thinking levels (fetched only when menu / sheet opens; room command if loaded, direct device command if unloaded) */
export function useModelData(relay: Relay, open: boolean) {
  const isStatic = usePiStatic()
  const relayRef = useRef(relay)
  relayRef.current = relay
  const deviceId = sessionDeviceIdOf(relay)
  const roomReady = commandsReady(relay)
  const deviceOnline =
    !!deviceId &&
    relay.authed &&
    relay.browserOnline !== false &&
    relay.devices.some((d) => d.id === deviceId && d.online) &&
    typeof relay.runDeviceCommand === "function"
  const mode = roomReady ? "room" : deviceOnline ? "device" : "off"
  const runModels = useCallback((command: string, args?: Record<string, unknown>) => {
    const cur = relayRef.current
    if (commandsReady(cur)) return cur.runCommand(command, args)
    const targetDevice = sessionDeviceIdOf(cur)
    if (targetDevice && typeof cur.runDeviceCommand === "function") {
      return cur.runDeviceCommand(targetDevice, command, args)
    }
    return Promise.reject(new Error(t("Device not connected")))
  }, [])
  const models = useRelayCommand(runModels, open && mode !== "off" ? "get_available_models" : null, undefined, `${mode}|${relay.roomId}|${deviceId ?? ""}`)
  const levels = useRelayCommand(relay.runCommand, open && mode === "room" ? "get_available_thinking_levels" : null, undefined, `${relay.roomId}|${relay.model}`)
  const model = relay.model
  const modelMeta = relay.modelMeta
  const applied = useAppliedDefaultModel(relay, deviceId)
  useRememberDeviceDefault(deviceId, models.data, models.phase === "ready", applied)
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

/**
 * Model used by a new session = that device's default model (harness_start cannot specify a model; new-session page shows read-only, never sends set_model / set_thinking_level).
 * Name is only available in get_available_models response, which requires a room: queries once (read-only) only when the current room is on this device.
 * Returns null if unavailable (no room on this device or field missing); page falls back to "Device default model".
 */
export function useDeviceDefaultModelName(relay: Relay, deviceId: string | null): string | null {
  const relayRef = useRef(relay)
  relayRef.current = relay
  const applied = useAppliedDefaultModel(relay, deviceId)
  const appliedDefault = useAppliedDefaultModelKey(relay, deviceId)
  const roomReady = !!deviceId && currentRoomDeviceId(relay) === deviceId && commandsReady(relay)
  const deviceOnline =
    !!deviceId &&
    relay.authed &&
    relay.devices.some((d) => d.id === deviceId && d.online) &&
    typeof relay.runDeviceCommand === "function"
  const mode = roomReady ? "room" : deviceOnline ? "device" : "off"
  const runModels = useCallback(
    (command: string, args?: Record<string, unknown>) => {
      const cur = relayRef.current
      if (deviceId && currentRoomDeviceId(cur) === deviceId && commandsReady(cur)) {
        return cur.runCommand(command, args)
      }
      if (deviceId && typeof cur.runDeviceCommand === "function") {
        return cur.runDeviceCommand(deviceId, command, args)
      }
      return Promise.reject(new Error(t("Device offline")))
    },
    [deviceId],
  )
  const models = useRelayCommand(
    runModels,
    mode !== "off" ? "get_available_models" : null,
    undefined,
    `${mode}|${relay.roomId}|${deviceId ?? ""}|${appliedDefault}`,
  )
  const fresh = useRememberDeviceDefault(mode !== "off" ? deviceId : null, models.data, models.phase === "ready", applied)
  const name = fresh !== undefined ? fresh : deviceId ? (deviceDefaultModelNames.get(deviceId) ?? null) : null
  return name ? modelPillName({ model: name }) : null
}

/** Read cached device default model (provider + modelId + name), aligned with any overlay just saved from Settings. */
export function useDeviceDefaultModel(relay: Relay, deviceId: string | null): DeviceDefaultModelInfo | null {
  const applied = useAppliedDefaultModel(relay, deviceId)
  if (applied) {
    const cached = deviceId ? deviceDefaultModels.get(deviceId) : null
    if (cached && cached.provider === applied.provider && cached.modelId === applied.modelId) return cached
    return { provider: applied.provider, modelId: applied.modelId, name: applied.modelId }
  }
  return deviceId ? (deviceDefaultModels.get(deviceId) ?? null) : null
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
      try {
        await relay.runCommand("set_model", { provider: row.provider, modelId: row.modelId })
        noteSlashCommandUsed("/model")
        return true
      } catch (error: unknown) {
        relay.notify(tpl`Failed to switch model: ${commandErrorText(error)}`, "warn")
        return false
      }
    },
    setThinking: (level: string, opts?: { force?: boolean }) => {
      if (!opts?.force && level === relay.thinkingLevel) return
      void relay.runCommand("set_thinking_level", { level }).then(
        () => noteSlashCommandUsed("/thinking"),
        (error: unknown) => relay.notify(tpl`Failed to switch thinking level: ${commandErrorText(error)}`, "warn"),
      )
    },
  }
}

/* Three active keys from legacy pi_remote_style: moved to pi/hooks/useLegacyStyle.ts in P7 B4 (shared by relay/useRelay.ts and chat/composer/sound.ts to avoid cycles), re-exported here */
export { saveLegacyStyle, useLegacyStyle }
/** Apply preference changes to their targets (ui.prefs, legacy pi_remote_style, relay.sendMode). Shared by Settings and Display Options */
export function usePrefsWriter(p: Pick<PiContainerProps, "act" | "relay">) {
  return (patch: Partial<PiSettingsPrefs>) => {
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
  return settingsPrefsOf(p.ui.prefs, legacy, p.relay.sendMode)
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
  const relayRef = useRef(relay)
  relayRef.current = relay
  const applied = useAppliedDefaultModel(relay, deviceId)
  const appliedDefault = useAppliedDefaultModelKey(relay, deviceId)
  const roomReady = !!deviceId && currentRoomDeviceId(relay) === deviceId && commandsReady(relay)
  const deviceOnline =
    !!deviceId &&
    relay.authed &&
    relay.browserOnline !== false &&
    relay.devices.some((d) => d.id === deviceId && d.online) &&
    typeof relay.runDeviceCommand === "function"
  const mode = roomReady ? "room" : deviceOnline ? "device" : "off"
  const runModels = useCallback(
    (command: string, args?: Record<string, unknown>) => {
      const cur = relayRef.current
      if (deviceId && currentRoomDeviceId(cur) === deviceId && commandsReady(cur)) {
        return cur.runCommand(command, args)
      }
      if (deviceId && typeof cur.runDeviceCommand === "function") {
        return cur.runDeviceCommand(deviceId, command, args)
      }
      return Promise.reject(new Error(t("Device not connected")))
    },
    [deviceId],
  )
  const models = useRelayCommand(
    runModels,
    open && mode !== "off" ? "get_available_models" : null,
    undefined,
    `${mode}|${relay.roomId}|${deviceId ?? ""}|${appliedDefault}`,
  )
  useRememberDeviceDefault(mode !== "off" ? deviceId : null, models.data, models.phase === "ready", applied)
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
