/**
 * Settings > General > Background execution (`piRemote.launcher` & `piRemote.idleTimeoutMinutes`).
 *
 * Shared between desktop and mobile GeneralPage. Reuses the already-fetched
 * `useSettingsDocument` result and sends `{ patch: { piRemote: ... } }` via
 * `settings_set` without entering the pi-native pending-restart overlay.
 */
import { useState } from "react"
import { useNow } from "@/pi/hooks/useNow"
import {
  PI_REMOTE_IDLE_DEFAULT_MINUTES,
  idleKillStatusText,
  idleTimeoutOptionsFor,
  parsePiRemoteSettings,
  piRemoteIdleTimeoutPatch,
  piRemoteLauncherOptionsFor,
  piRemoteLauncherPatch,
  type PiRemoteLauncher,
  type PiRemoteSettings,
} from "./piRemoteSettings.ts"
import {
  settingsEditorKey,
  settingsCommandsReady,
  settingsFailureOf,
  settingsRunCommand,
  settingsSetArgs,
  settingsSetResultOf,
  type SettingsRelayLike,
} from "./settingsWrite.ts"
import type { SettingsDocumentState } from "./settingsWriteHooks.ts"
import { SettingsGroup, SettingsRow, SettingsSelect } from "../ui.tsx"
import { MobileGroup, MobileReadOnlyRow, MobileSelect } from "../mobile/atoms.tsx"
import { t } from "../../../i18n/index.ts"

const LAUNCHER_TOOLTIP = t("How Pi starts for newly opened remote sessions. Hidden background avoids opening terminal windows; takes effect for new sessions without restarting.")
const IDLE_TOOLTIP = t("Automatically stops managed background Pi processes after the last reply finishes. Manually opened terminal windows are never stopped; takes effect immediately.")
const GROUP_DESC = t("Changes apply immediately; launcher affects newly opened sessions. Override via PI_REMOTE_LAUNCHER or PI_REMOTE_IDLE_TIMEOUT_MINUTES in .env.")
const LEGACY_DESC = t("Update the device extension or attach to configure background launch and idle auto-stop.")
const SAVED_TEXT = t("Saved. Applied immediately without restarting Pi")

function usePiRemoteRuntimeController(
  relay: SettingsRelayLike,
  document: SettingsDocumentState,
  platform: string | null | undefined,
  notify: (text: string, tone?: "warn" | "bad") => void,
) {
  const parsed = document.phase === "ready" ? parsePiRemoteSettings(document.data) : null
  const targetKey = settingsEditorKey(relay)
  const [optimistic, setOptimistic] = useState<{
    targetKey: string
    dataRef: unknown
    patch: Partial<Pick<PiRemoteSettings, "launcher" | "idleTimeoutMinutes">>
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const [feedback, setFeedback] = useState<{ targetKey: string; tone: "ok" | "bad"; text: string } | null>(null)

  const activeOptimistic =
    optimistic && optimistic.targetKey === targetKey && optimistic.dataRef === document.data
      ? optimistic.patch
      : null
  const activeFeedback = feedback && feedback.targetKey === targetKey ? feedback : null
  const current: PiRemoteSettings | null = parsed
    ? { ...parsed, ...(activeOptimistic ?? {}) }
    : null
  const now = useNow(current?.idleKillAt != null ? 30_000 : 60_000)
  const ready = settingsCommandsReady(relay) && document.phase === "ready" && current !== null
  const disabled = !ready || saving

  const commitPatch = async (
    patch: { piRemote: { launcher?: PiRemoteLauncher; idleTimeoutMinutes?: number } } | null,
    nextOptimistic: Partial<Pick<PiRemoteSettings, "launcher" | "idleTimeoutMinutes">>,
  ) => {
    if (!patch || !ready || saving) return
    setSaving(true)
    setFeedback(null)
    setOptimistic((prev) => ({
      targetKey,
      dataRef: document.data,
      patch: {
        ...(prev && prev.targetKey === targetKey && prev.dataRef === document.data ? prev.patch : {}),
        ...nextOptimistic,
      },
    }))
    try {
      const reply = await settingsRunCommand(relay, "settings_set", settingsSetArgs(patch))
      const ok = settingsSetResultOf(reply)
      if (!ok) throw new Error(t("Save result could not be confirmed"))
      const appliedText = ok.restartRequired ? t("Saved. Takes effect after restarting pi") : SAVED_TEXT
      setFeedback({ targetKey, tone: "ok", text: appliedText })
      notify(appliedText)
      document.reload()
    } catch (error) {
      setOptimistic(null)
      const failure = settingsFailureOf(error)
      setFeedback({ targetKey, tone: "bad", text: failure.text })
      notify(failure.text, "bad")
    } finally {
      setSaving(false)
    }
  }

  const onLauncherChange = (value: PiRemoteLauncher) => {
    void commitPatch(piRemoteLauncherPatch(value), { launcher: value })
  }

  const onIdleTimeoutChange = (raw: string) => {
    const minutes = Number(raw)
    void commitPatch(piRemoteIdleTimeoutPatch(minutes), { idleTimeoutMinutes: minutes })
  }

  const launcherOptions = piRemoteLauncherOptionsFor(platform ?? null, current?.launcher ?? null)
  const idleOptions = idleTimeoutOptionsFor(current?.idleTimeoutMinutes ?? null)
  const statusText = current ? idleKillStatusText(current, now) : null
  const legacyUnavailable = document.phase === "ready" && parsed === null
  const message = activeFeedback?.tone === "bad"
    ? activeFeedback.text
    : legacyUnavailable
      ? LEGACY_DESC
      : activeFeedback?.tone === "ok"
        ? activeFeedback.text
        : GROUP_DESC

  const settings = [
    current?.launcherLocked ? "PI_REMOTE_LAUNCHER" : "",
    current?.idleTimeoutLocked ? "PI_REMOTE_IDLE_TIMEOUT_MINUTES" : "",
  ].filter(Boolean)
  const description = settings.length
    ? [message === GROUP_DESC ? "" : message, t("Controlled on this computer by {0}.", [settings.join(", ")])].filter(Boolean).join(" ")
    : message

  return {
    current,
    disabled,
    legacyUnavailable,
    launcherOptions,
    idleOptions,
    statusText,
    description,
    onLauncherChange,
    onIdleTimeoutChange,
  }
}

export function DesktopPiRemoteRuntimeGroup({
  relay,
  document,
  platform,
  notify,
}: {
  relay: SettingsRelayLike
  document: SettingsDocumentState
  platform?: string | null
  notify: (text: string, tone?: "warn" | "bad") => void
}) {
  const ctrl = usePiRemoteRuntimeController(relay, document, platform, notify)
  return (
    <SettingsGroup label={t("Background execution")} description={ctrl.description}>
      <SettingsSelect
        label={t("Launch mode")}
        tooltip={LAUNCHER_TOOLTIP}
        value={ctrl.current?.launcher ?? "hidden"}
        options={ctrl.launcherOptions}
        disabled={ctrl.disabled || ctrl.current?.launcherLocked}
        onChange={ctrl.onLauncherChange}
      />
      <SettingsSelect
        label={t("Idle auto-stop")}
        tooltip={IDLE_TOOLTIP}
        value={String(ctrl.current?.idleTimeoutMinutes ?? PI_REMOTE_IDLE_DEFAULT_MINUTES)}
        options={ctrl.idleOptions}
        disabled={ctrl.disabled || ctrl.current?.idleTimeoutLocked}
        onChange={ctrl.onIdleTimeoutChange}
      />
      {ctrl.statusText ? (
        <SettingsRow title={t("Current session status")}>
          <span className="settings-value">{ctrl.statusText}</span>
        </SettingsRow>
      ) : null}
    </SettingsGroup>
  )
}

export function MobilePiRemoteRuntimeGroup({
  relay,
  document,
  platform,
  notify,
}: {
  relay: SettingsRelayLike
  document: SettingsDocumentState
  platform?: string | null
  notify: (text: string, tone?: "warn" | "bad") => void
}) {
  const ctrl = usePiRemoteRuntimeController(relay, document, platform, notify)
  return (
    <MobileGroup label={t("Background execution")} description={ctrl.description}>
      <MobileSelect
        label={t("Launch mode")}
        tooltip={LAUNCHER_TOOLTIP}
        value={ctrl.current?.launcher ?? "hidden"}
        options={ctrl.launcherOptions}
        disabled={ctrl.disabled || ctrl.current?.launcherLocked}
        onChange={ctrl.onLauncherChange}
      />
      <MobileSelect
        label={t("Idle auto-stop")}
        tooltip={IDLE_TOOLTIP}
        value={String(ctrl.current?.idleTimeoutMinutes ?? PI_REMOTE_IDLE_DEFAULT_MINUTES)}
        options={ctrl.idleOptions}
        disabled={ctrl.disabled || ctrl.current?.idleTimeoutLocked}
        onChange={ctrl.onIdleTimeoutChange}
      />
      {ctrl.statusText ? (
        <MobileReadOnlyRow title={t("Current session status")} value={ctrl.statusText} />
      ) : null}
    </MobileGroup>
  )
}
