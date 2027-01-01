/** Desktop and phone share one device profile. Only live room state can
 * describe a running process or predict when it will stop. */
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
} from "./piRemoteSettings.ts"
import { settingsRoomReady, type SettingsRelayLike } from "./settingsWrite.ts"
import { settingsFeedbackFor, useSettingsCommand, type SettingsDocumentState, type SettingsWriter } from "./settingsWriteHooks.ts"
import { SettingsGroup, SettingsRow, SettingsSelect } from "../ui.tsx"
import { MobileGroup, MobileReadOnlyRow, MobileSelect } from "../mobile/atoms.tsx"
import { t } from "../../../i18n/index.ts"

const LAUNCHER_TOOLTIP = t("How Pi starts for newly opened remote sessions. Hidden background avoids opening terminal windows; takes effect for new sessions without restarting.")
const IDLE_TOOLTIP = t("Automatically stops managed background Pi processes after the last reply finishes. Manually opened terminal windows are never stopped; takes effect immediately.")
const GROUP_DESC = t("Changes apply immediately; launcher affects newly opened sessions. Override via PI_REMOTE_LAUNCHER or PI_REMOTE_IDLE_TIMEOUT_MINUTES in .env.")
const RUNTIME_KEYS = ["piRemote.launcher", "piRemote.idleTimeoutMinutes"]

function usePiRemoteRuntimeController(
  relay: SettingsRelayLike, document: SettingsDocumentState, platform: string | null | undefined, writer: SettingsWriter,
) {
  const room = relay.rooms?.find(item => item.id === relay.roomId)
  const connected = !!room?.deviceId && room.deviceId === document.data?.deviceId && settingsRoomReady(relay)
  const live = useSettingsCommand(relay, "get_state", connected, String(document.data?.settings.piRemote.idleTimeoutMinutes))
  const current = parsePiRemoteSettings(document.data, live.data)
  const now = useNow(current?.idleKillAt != null ? 30_000 : 60_000)
  const disabled = !writer.canWrite || !current
  const onLauncherChange = (value: PiRemoteLauncher) => {
    if (!disabled) void writer.save("piRemote.launcher", piRemoteLauncherPatch(value))
  }
  const onIdleTimeoutChange = (raw: string) => {
    if (!disabled) void writer.save("piRemote.idleTimeoutMinutes", piRemoteIdleTimeoutPatch(Number(raw)))
  }
  const launcherOptions = piRemoteLauncherOptionsFor(platform ?? null, current?.launcher ?? null)
  const idleOptions = idleTimeoutOptionsFor(current?.idleTimeoutMinutes ?? null)
  const statusText = current?.managed != null ? idleKillStatusText(current, now) : null
  const feedback = settingsFeedbackFor(writer.feedback, RUNTIME_KEYS)
  const message = feedback?.text ?? GROUP_DESC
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
  writer,
}: {
  relay: SettingsRelayLike
  document: SettingsDocumentState
  platform?: string | null
  writer: SettingsWriter
}) {
  const ctrl = usePiRemoteRuntimeController(relay, document, platform, writer)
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
  writer,
}: {
  relay: SettingsRelayLike
  document: SettingsDocumentState
  platform?: string | null
  writer: SettingsWriter
}) {
  const ctrl = usePiRemoteRuntimeController(relay, document, platform, writer)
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
