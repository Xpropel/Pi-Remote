/**
 * Settings > General (design book section 3, v3 final).
 *
 * Status breakdown:
 *   ○ Local prefs (start view / persistent search / language / send key / auto-scroll / auto-archive / voice options)
 *     write immediately to local storage and update UI;
 *   ● Interjection delivery / follow-up delivery / auto-resize images: device-side pi settings written to global settings.json via profile.update;
 *     requires restarting pi to apply, success toast includes reloadHint;
 *   ● Connection status / server URL / diagnostics / re-pair: backed by live relay.
 *   ◌ No reserved items on this page.
 *   (Conversation group: local preferences, but not the v2 settings store —
 *    read/written via cShared useSettingsPrefs/usePrefsWriter, the same dual
 *    PiPrefs + legacy-style path the composer settings popover uses.)
 */
import { useState } from "react"
import { getLanguage, LANGUAGE_LABELS } from "../../../i18n/locale.ts"
import { commandErrorText, usePrefsWriter, useSettingsPrefs } from "@/pi/containers/cShared"
import { useNow } from "@/pi/hooks/useNow"
import { serverDisplayName } from "@/pi/model/serverName"
import { relayDisplayHostFromUrl, relayHttpBaseFromUrl } from "@/relay/relayEndpoint"
import { switchDisplayStateOf } from "@/pi/model/switchSync"
import type { PiApprovalGateTier } from "@/pi/model/prefs"
import { useSettings } from "../useSettings"
import {
  SETTINGS_AUTO_ARCHIVE,
  SETTINGS_LANGUAGES,
  DICTATION_OPTIONS,
  type SettingsDeliveryMode,
  type SettingsLanguage,
  type SettingsSendKey,
  type SettingsStartView,
} from "../types"
import {
  autoResizeImagesPatch,
  effectiveSettingsBoolOf,
  effectiveSettingsDeliveryModeOf,
  followUpModePatch,
  settingsCommandsReady,
  settingsRunCommand,
  steeringModePatch,
} from "./settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "./settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "./settingsPiUpdate.ts"
import { SettingsPiRestartDialog, SettingsPiUpdateDialog } from "./SettingsPiDialogs.tsx"
import { useSettingsPiRestart } from "./useSettingsPiRestart.ts"
import { useSettingsPiUpdate } from "./useSettingsPiUpdate.ts"
import { DesktopSttSettingsRows } from "./SttSection.tsx"
import { DesktopPiRemoteRuntimeGroup } from "./PiRemoteRuntimeSection.tsx"
import {
  SettingsActionBar,
  SettingsActionButton,
  SettingsActionRow,
  SettingsGroup,
  SettingsInlineRadio,
  SettingsPageTitle,
  SettingsRadioGroup,
  SettingsRow,
  SettingsSelect,
  SettingsShortcutCapture,
  SettingsStatusDot,
  SettingsSwitch,
} from "../ui"
import { t, tpl } from "../../../i18n/index.ts"


const START_VIEW_OPTIONS = [
  { value: "last", label: t("Last session") },
  { value: "list", label: t("New session page") },
  { value: "hub", label: t("Device selection page") },
] as const satisfies readonly { value: SettingsStartView; label: string }[]

const SEND_KEY_OPTIONS = [
  { value: "enter", label: t("Enter to send") },
  { value: "ctrl-enter", label: t("Ctrl + Enter to send") },
] as const satisfies readonly { value: SettingsSendKey; label: string }[]

const AUTO_ARCHIVE_OPTIONS = [
  { value: "never", label: t("Never") },
  { value: "7d", label: t("After 7 days") },
  { value: "30d", label: t("After 30 days") },
] as const satisfies readonly { value: (typeof SETTINGS_AUTO_ARCHIVE)[number]; label: string }[]

const DELIVERY_OPTIONS = [
  { value: "one-at-a-time", label: t("Send one at a time") },
  { value: "all", label: t("Send all together") },
] as const satisfies readonly { value: SettingsDeliveryMode; label: string }[]

const LANGUAGE_OPTIONS = SETTINGS_LANGUAGES.map((language) => ({ value: language, label: LANGUAGE_LABELS[language] })) as readonly {
  value: SettingsLanguage
  label: string
}[]

const APPROVAL_TIER_OPTIONS = [
  { value: "high-risk", label: t("Ask only about high-risk actions") },
  { value: "all-non-readonly", label: t("Ask about all non-read-only actions") },
  { value: "list", label: t("Ask only about allowlisted tools") },
] as const satisfies readonly { value: PiApprovalGateTier; label: string }[]

function serverAddress(relayUrl?: string): string {
  try {
    const custom = relayUrl
    if (custom) return relayDisplayHostFromUrl(custom)
    return typeof window !== "undefined" && window.location.host ? window.location.host : "—"
  } catch {
    return "—"
  }
}

function hostname(relayUrl?: string): string {
  try {
    const custom = relayUrl
    if (custom) return relayDisplayHostFromUrl(custom)
    return typeof window === "undefined" ? "" : window.location.hostname
  } catch {
    return ""
  }
}

export function GeneralPage() {
  const { p, prefs, act, setPage } = useSettings()
  const { relay } = p
  // Conversation trio (ask / remote answer / approval gate): read and written
  // through the exact same cShared path as the composer settings popover, so
  // both surfaces always show and change one shared set of preferences.
  const conversation = useSettingsPrefs(p)
  const writeConversation = usePrefsWriter(p)
  // The three conversation switches are device-owned: until the current
  // room's bridge report arrives (switchSyncView "pending"), the local
  // value is not settled truth, so the switches stay inert rather than
  // presenting -- or recording -- a local guess.
  // E4: the lock applies only while a room is actually entered and its
  // report is still in flight. With no current room the switches stay
  // live and record a local intent; entering a room never pushes that
  // intent unconditionally -- the switchSync push effects send it only
  // where it deviates from the device baseline.
  const switchesPending = relay.switchSyncView.mode === "pending" && !!relay.roomId
  const gateDisabled = switchesPending || !relay.roomId || !!relay.lazySession || !relay.authed || !relay.online ||
    !relay.browserOnline || relay.adminAccess === "required"
  // D-1: without a usable viewer identity no device report can ever
  // reach this viewer, so the pending state would never resolve and the
  // local values rendered under it would masquerade as device truth
  // (measured: local all-on while the device had the gate off). Render
  // an explicit identity-required state with the enable action instead;
  // with an identity, the pending behavior above stays exactly as-is.
  const identityRequired = switchDisplayStateOf(relay.switchSyncView, relay.viewerIdentity) === "identity-required"
  const document = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, document)
  const connected = relay.authed && relay.browserOnline
  const connectionText = connected ? tpl`Connected · ${serverDisplayName(relay.serverName, hostname(relay.relayUrl))}` : relay.browserOnline ? t("Not connected") : t("Browser offline")
  const dictationKeys = prefs.dictationShortcut.split(/\s+\+\s+/).filter(Boolean)

  const writeHint = readOnlyHintOf(document, writer)
  const busy = writer.saving !== null
  const writeDisabled = !writer.canWrite || document.phase !== "ready" || busy
  const steering = effectiveSettingsDeliveryModeOf(document.data, writer.applied, "steeringMode")
  const followUp = effectiveSettingsDeliveryModeOf(document.data, writer.applied, "followUpMode")
  const autoResize = effectiveSettingsBoolOf(document.data, writer.applied, "images.autoResize")

  const [diag, setDiag] = useState<{ phase: "idle" | "probing" | "ok" | "error"; text?: string }>({ phase: "idle" })
  const runDiag = async () => {
    if (diag.phase === "probing") return
    setDiag({ phase: "probing" })
    const started = typeof performance !== "undefined" ? performance.now() : Date.now()
    try {
      if (settingsCommandsReady(relay) && relay.browserOnline) {
        await settingsRunCommand(relay, "get_host_diag")
        const ms = Math.max(1, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - started))
        const text = tpl`Device and relay connected · ${ms} ms`
        setDiag({ phase: "ok", text })
        act.notify(text)
        return
      }
      const httpBase = relayHttpBaseFromUrl(relay.transportUrl ?? relay.relayUrl ?? "")
      const probeUrl = httpBase ? `${httpBase}/healthz` : "/"
      const res = await fetch(probeUrl, { method: httpBase ? "GET" : "HEAD", cache: "no-store" })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const ms = Math.max(1, Math.round((typeof performance !== "undefined" ? performance.now() : Date.now()) - started))
      const text = tpl`Relay server connected · ${ms} ms`
      setDiag({ phase: "ok", text })
      act.notify(text)
    } catch (error) {
      const msg = commandErrorText(error)
      setDiag({ phase: "error", text: tpl`Diagnostics failed: ${msg}` })
      act.notify(tpl`Connection diagnostics failed: ${msg}`, "bad")
    }
  }

  return (
    <div className="settings-page" data-settings-page="general">
      <SettingsPageTitle title={t("General")} />

      <SettingsGroup label={t("Startup and navigation")} first>
        <SettingsRadioGroup
          label={t("Open on launch")}
          value={prefs.startView}
          options={START_VIEW_OPTIONS}
          onChange={(value) => act.setPref("startView", value)}
        />
        <SettingsRow title={t("Keep search box visible in sidebar")}>
          <SettingsSwitch
            label={t("Keep search box visible in sidebar")}
            checked={prefs.sidebarPersistentSearch}
            onChange={(checked) => act.setPref("sidebarPersistentSearch", checked)}
          />
        </SettingsRow>
        <SettingsSelect
          label={t("Interface language")}
          value={getLanguage()}
          options={LANGUAGE_OPTIONS}
          onChange={(value) => act.setPref("language", value)}
        />
      </SettingsGroup>

      <SettingsGroup label={t("Sending and sessions")}>
        <SettingsRadioGroup
          label={t("Send messages")}
          value={prefs.sendKey}
          options={SEND_KEY_OPTIONS}
          onChange={(value) => act.setPref("sendKey", value)}
        />
        <SettingsRow title={t("Automatically scroll to bottom while generating")}>
          <SettingsSwitch
            label={t("Automatically scroll to bottom while generating")}
            checked={prefs.autoScroll}
            onChange={(checked) => act.setPref("autoScroll", checked)}
          />
        </SettingsRow>
        <SettingsInlineRadio
          label={t("Automatically archive completed sessions")}
          value={prefs.autoArchive}
          options={AUTO_ARCHIVE_OPTIONS}
          onChange={(value) => act.setPref("autoArchive", value)}
        />
        <SettingsRadioGroup
          label={t("Steering message delivery")}
          tooltip={t("Delivery strategy for new messages sent while the model is generating (insert one at a time or merge and send); written to the device's settings.json and takes effect after restarting Pi.")}
          value={steering}
          options={DELIVERY_OPTIONS}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("steeringMode", steeringModePatch(value))
          }}
        />
        <SettingsRadioGroup
          label={t("Follow-up message delivery")}
          tooltip={t("Delivery strategy for queued messages after the model finishes generating this turn; written to the device's settings.json and takes effect after restarting Pi.")}
          value={followUp}
          options={DELIVERY_OPTIONS}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("followUpMode", followUpModePatch(value))
          }}
        />
        <SettingsRow
          title={t("Automatically resize images before sending")}
          tooltip={t("Before sending, proportionally compress oversized images to within 2000px to reduce context usage; written to the device's settings.json and takes effect after restarting Pi.")}
        >
          <SettingsSwitch
            label={t("Automatically resize images before sending")}
            checked={autoResize === true}
            disabled={writeDisabled || autoResize === null}
            onChange={(checked) => {
              void writer.save("images.autoResize", autoResizeImagesPatch(checked))
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <SettingsGroup
        label={t("Conversation")}
        description={
          identityRequired
            ? t("These three toggles are device-owned. The current viewer has no available identity and cannot read the actual settings on the device. Values saved locally do not reflect the device's state, so they are not shown here.")
            : undefined
        }
      >
        {identityRequired ? (
          <SettingsActionRow
            title={t("Enable viewer identity")}
            description={t("When enabled, this will show and let you change the actual toggle states on the device")}
            onClick={() => setPage("devices")}
          />
        ) : null}
        <SettingsRow
          title={t("Allow the agent to ask me questions")}
          tooltip={t("Allow the model to use the ask_user tool to ask the current webpage a single-choice, multiple-choice, or free-text question.")}
        >
          {identityRequired ? (
            <span className="settings-value">{t("Enable identity first")}</span>
          ) : (
            <SettingsSwitch
              label={t("Allow the agent to ask me questions")}
              checked={conversation.askUser}
              disabled={switchesPending}
              onChange={(checked) => writeConversation({ askUser: checked })}
            />
          )}
        </SettingsRow>
        <SettingsRow
          title={t("Answer confirmation prompts on your computer from the web")}
          tooltip={t("Forward confirmation dialogs shown in the device terminal to the webpage for a response; when disabled, confirmation is only possible in the device terminal.")}
        >
          {identityRequired ? (
            <span className="settings-value">{t("Enable identity first")}</span>
          ) : (
            <SettingsSwitch
              label={t("Answer confirmation prompts on your computer from the web")}
              checked={conversation.dialogRemote}
              disabled={switchesPending}
              onChange={(checked) => writeConversation({ dialogRemote: checked })}
            />
          )}
        </SettingsRow>
        <SettingsRow
          title={t("Tool execution approval gate")}
          tooltip={t("Pause and request your approval before running controlled tools; this is independent of forwarding terminal confirmation dialogs.")}
        >
          {identityRequired ? (
            <span className="settings-value">{t("Enable identity first")}</span>
          ) : (
            <SettingsSwitch
              label={t("Tool execution approval gate")}
              checked={conversation.approvalGate}
              disabled={gateDisabled}
              onChange={(checked) => writeConversation({ approvalGate: checked })}
            />
          )}
        </SettingsRow>
        {identityRequired ? (
          <SettingsRow
            title={t("Which tools should the approval gate ask about?")}
            tooltip={t("When “Ask only about listed tools” is selected, the specific tool list is managed by the device-side extension configuration.")}
          >
            <span className="settings-value">{t("Enable identity first")}</span>
          </SettingsRow>
        ) : (
          <SettingsRadioGroup
            label={t("Which tools should the approval gate ask about?")}
            tooltip={t("When “Ask only about listed tools” is selected, the specific tool list is managed by the device-side extension configuration.")}
            disabled={gateDisabled}
            value={conversation.approvalGateTier}
            options={APPROVAL_TIER_OPTIONS}
            onChange={(value) => writeConversation({ approvalGateTier: value })}
          />
        )}
      </SettingsGroup>

      <SettingsGroup label={t("Voice input")}>
        <SettingsRow title={t("Speech-to-text")}>
          <SettingsSwitch
            label={t("Speech-to-text")}
            checked={prefs.speechToText}
            onChange={(checked) => act.setPref("speechToText", checked)}
          />
        </SettingsRow>
        <SettingsSelect
          label={t("Dictation language")}
          value={prefs.dictationLanguage}
          options={DICTATION_OPTIONS}
          onChange={value => act.setPref("dictationLanguage", value)}
        />
        <SettingsRow title={t("Dictation shortcut")}>
          <SettingsShortcutCapture
            label={t("Dictation shortcut")}
            keys={dictationKeys}
            onChange={(keys) => act.setPref("dictationShortcut", keys.join(" + "))}
          />
        </SettingsRow>
        <DesktopSttSettingsRows />
      </SettingsGroup>

      <SettingsGroup label={t("Relay server")}>
        <SettingsRow title={t("Connection status")}>
          <span className="settings-value">
            <SettingsStatusDot tone={connected ? "online" : "offline"} />
            {connectionText}
          </span>
        </SettingsRow>
        <SettingsRow title={t("Server address")}>
          <span className="settings-value">{serverAddress(relay.relayUrl)}</span>
        </SettingsRow>
        <SettingsActionBar
          title={t("Connection & pairing")}
          description={diag.text}
        >
          <SettingsActionButton
            title={t("Connection diagnostics")}
            label={diag.phase === "probing" ? t("Checking…") : diag.phase === "ok" ? t("Run diagnostics again") : t("Connection diagnostics")}
            disabled={diag.phase === "probing"}
            onClick={() => {
              void runDiag()
            }}
          />
          <SettingsActionButton title={t("Pair again")} onClick={act.openPairing} />
          <SettingsActionButton title={t("Switch server")} label={t("Switch server")} onClick={() => {
            p.act.closeSettings?.()
            relay.logout()
          }} />
        </SettingsActionBar>
      </SettingsGroup>

      <DesktopPiRemoteRuntimeGroup
        relay={relay}
        document={document}
        platform={relay.selectedDevice?.platform ?? null}
        writer={writer}
      />

      <GeneralRestartGroup relay={relay} notify={act.notify} onOpenDevices={() => setPage("devices")} />
    </div>
  )
}

function GeneralRestartGroup({
  relay,
  notify,
  onOpenDevices,
}: {
  relay: Parameters<typeof useSettingsPiRestart>[0]
  notify: Parameters<typeof useSettingsPiRestart>[1]
  onOpenDevices: () => void
}) {
  const restart = useSettingsPiRestart(relay, notify)
  const piUpdate = useSettingsPiUpdate(relay, notify)
  const now = useNow(piUpdate.running ? 1000 : 60_000)
  const updateRow = settingsPiUpdateRowOf({
    target: piUpdate.target,
    checking: piUpdate.checking,
    update: piUpdate.update,
    checkError: piUpdate.checkError,
    status: piUpdate.status,
    otherRunning: restart.running,
    now,
  })
  const banner = settingsPiRestartBannerOf({
    pendingRestart: restart.pendingRestart,
    phase: restart.phase,
    error: restart.error,
    canRestart: restart.target.canRestart,
    unsupportedReason: restart.target.reason,
  })
  const description = piUpdate.running
    ? t("Updating Pi. It will restart automatically when the update is complete.")
    : banner.title !== t("Restart Pi")
      ? `${banner.title} · ${banner.description}`
      : banner.description
  const barSummary =
    piUpdate.running || updateRow.canUpdate || piUpdate.checkError || (piUpdate.status.state === "failed" && piUpdate.status.kind === "update_pi")
      ? updateRow.description
      : restart.pendingRestart || restart.phase === "running" || restart.phase === "failed"
        ? description
        : undefined

  return (
    <>
      <SettingsGroup label={t("Run & restart")}>
        <SettingsActionBar description={barSummary}>
          <SettingsActionButton
            title={t("Update Pi")}
            label={updateRow.canUpdate ? updateRow.actionLabel : piUpdate.checking ? t("Checking…") : piUpdate.running ? t("Updating…") : t("Check for updates")}
            tone={updateRow.canUpdate ? "primary" : "default"}
            hint={updateRow.description}
            disabled={updateRow.disabled}
            onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
          />
          <SettingsActionButton
            title={t("Restart Pi")}
            label={restart.running ? t("Restarting…") : banner.buttonLabel}
            tone={restart.pendingRestart ? "primary" : "default"}
            hint={description}
            disabled={banner.buttonDisabled || piUpdate.running}
            onClick={restart.requestRestart}
          />
          <SettingsActionButton
            title={t("Device updates and system operations")}
            label={t("System operations")}
            hint={t("View the Pi / extension / Attach version matrix, or restart the device-side service or update device-side components")}
            onClick={onOpenDevices}
          />
        </SettingsActionBar>
      </SettingsGroup>
      <SettingsPiUpdateDialog viewport="desktop" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="desktop" restart={restart} />
    </>
  )
}
