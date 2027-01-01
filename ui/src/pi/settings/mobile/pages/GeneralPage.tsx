/**
 * Mobile settings · General (compact mobile version of desktop section 3).
 *
 * Contract matches desktop GeneralPage:
 *   ○ Local items write immediately to pi_remote_pi_settings_v2 (open destination / persistent search / send key /
 *     auto-scroll / auto-archive / voice / dictation key);
 *   ● Steering / follow-up / auto-resize images: device-side pi settings written to global settings.json via profile.update;
 *     requires pi restart (success notice includes reloadHint); stays read-only when unsupported/offline;
 *   ● Conversation (ask_user / dialog forwarding / approval gate): shares cShared read/write contract with desktop;
 *   ● Connection status / server URL / diagnostics / re-pair: backed by real relay (re-pair opens existing pairing flow).
 *   ◌ No reserved items on this page.
 */
import { useState } from "react"
import { getLanguage, LANGUAGE_LABELS, SUPPORTED_LANGUAGES } from "../../../../i18n/locale.ts"
import { commandErrorText, usePrefsWriter, useSettingsPrefs } from "@/pi/containers/cShared"
import { useNow } from "@/pi/hooks/useNow"
import { serverDisplayName } from "@/pi/model/serverName"
import { isNativeApp, relayDisplayHostFromUrl, relayHttpBaseFromUrl } from "@/relay/relayEndpoint"
import { switchDisplayStateOf } from "@/pi/model/switchSync"
import type { PiApprovalGateTier } from "@/pi/model/prefs"
import { useSettings } from "../../useSettings.ts"
import { SettingsShortcutCapture } from "../../ui.tsx"
import { DICTATION_OPTIONS } from "../../types.ts"
import type { SettingsDeliveryMode, SettingsSendKey, SettingsStartView } from "../../types.ts"
import {
  autoResizeImagesPatch,
  effectiveSettingsBoolOf,
  effectiveSettingsDeliveryModeOf,
  followUpModePatch,
  settingsCommandsReady,
  settingsRunCommand,
  steeringModePatch,
} from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "../../pages/settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "../../pages/settingsPiUpdate.ts"
import { SettingsPiRestartDialog, SettingsPiUpdateDialog } from "../../pages/SettingsPiDialogs.tsx"
import { useSettingsPiRestart } from "../../pages/useSettingsPiRestart.ts"
import { useSettingsPiUpdate } from "../../pages/useSettingsPiUpdate.ts"
import { MobileSttSettingsRows } from "../../pages/SttSection.tsx"
import { MobilePiRemoteRuntimeGroup } from "../../pages/PiRemoteRuntimeSection.tsx"
import {
  MobileActionBar,
  MobileActionButton,
  MobileActionRow,
  MobileField,
  MobileGroup,
  MobileOptionList,
  MobilePageBody,
  MobileReadOnlyRow,
  MobileRow,
  MobileSelect,
  MobileStatusLine,
  MobileSwitch,
  MobileSwitchRow,
  MobileValue,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

const START_VIEW_OPTIONS = [
  { value: "last", label: t("Last session") },
  { value: "list", label: t("Session list") },
  { value: "hub", label: t("Devices") },
] as const satisfies readonly { value: SettingsStartView; label: string }[]

const SEND_KEY_OPTIONS = [
  { value: "enter", label: t("Enter to send") },
  { value: "ctrl-enter", label: "Ctrl+Enter" },
] as const satisfies readonly { value: SettingsSendKey; label: string }[]

const AUTO_ARCHIVE_OPTIONS = [
  { value: "never", label: t("Never") },
  { value: "7d", label: t("After 7 days") },
  { value: "30d", label: t("After 30 days") },
] as const

const DELIVERY_OPTIONS = [
  { value: "one-at-a-time", label: t("Send one at a time") },
  { value: "all", label: t("Send all together") },
] as const satisfies readonly { value: SettingsDeliveryMode; label: string }[]

const APPROVAL_TIER_OPTIONS = [
  { value: "high-risk", title: t("Ask only about high-risk actions") },
  { value: "all-non-readonly", title: t("Ask about all non-read-only actions") },
  { value: "list", title: t("Ask only about allowlisted tools") },
] as const satisfies readonly { value: PiApprovalGateTier; title: string }[]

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
  const conversation = useSettingsPrefs(p)
  const writeConversation = usePrefsWriter(p)
  const switchesPending = relay.switchSyncView.mode === "pending" && !!relay.roomId
  const gateDisabled = switchesPending || !relay.roomId || !!relay.lazySession || !relay.authed || !relay.online ||
    !relay.browserOnline || relay.adminAccess === "required"
  const identityRequired = switchDisplayStateOf(relay.switchSyncView, relay.viewerIdentity) === "identity-required"
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const native = isNativeApp()
  const connected = relay.authed && relay.browserOnline
  const connectionText = connected
    ? tpl`Connected · ${serverDisplayName(relay.serverName, hostname(relay.relayUrl))}`
    : relay.browserOnline
      ? t("Not connected")
      : native
        ? t("Network offline")
        : t("Browser offline")
  const dictationKeys = prefs.dictationShortcut.split(/\s+\+\s+/).filter(Boolean)
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null
  const steering = effectiveSettingsDeliveryModeOf(settingsDoc.data, writer.applied, "steeringMode")
  const followUp = effectiveSettingsDeliveryModeOf(settingsDoc.data, writer.applied, "followUpMode")
  const autoResize = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "images.autoResize")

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
    <MobilePageBody page="general">
      <MobileGroup label={t("Startup and navigation")}>
        <MobileField
          title={t("Open on launch")}
          value={prefs.startView}
          options={START_VIEW_OPTIONS}
          onChange={(value) => act.setPref("startView", value)}
        />
        {!native && (
          <MobileSwitchRow
            title={t("Keep search box visible in sidebar")}
            checked={prefs.sidebarPersistentSearch}
            onChange={(checked) => act.setPref("sidebarPersistentSearch", checked)}
          />
        )}
        <MobileSelect
          label={t("Interface language")}
          value={getLanguage()}
          options={SUPPORTED_LANGUAGES.map((language) => ({ value: language, label: LANGUAGE_LABELS[language] }))}
          onChange={(value) => act.setPref("language", value)}
        />
      </MobileGroup>

      <MobileGroup label={t("Sending and sessions")}>
        {!native && (
          <MobileField
            title={t("Send messages")}
            value={prefs.sendKey}
            options={SEND_KEY_OPTIONS}
            onChange={(value) => act.setPref("sendKey", value)}
          />
        )}
        <MobileSwitchRow
          title={t("Automatically scroll to bottom while generating")}
          checked={prefs.autoScroll}
          onChange={(checked) => act.setPref("autoScroll", checked)}
        />
        <MobileSelect
          label={t("Automatically archive completed sessions")}
          value={prefs.autoArchive}
          options={AUTO_ARCHIVE_OPTIONS}
          onChange={(value) => act.setPref("autoArchive", value)}
        />
        <MobileField
          title={t("Steering message delivery")}
          tooltip={t("Delivery strategy for new messages sent while the model is generating (insert one at a time or merge and send); written to the device's settings.json and takes effect after restarting Pi.")}
          value={steering ?? undefined}
          options={DELIVERY_OPTIONS}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("steeringMode", steeringModePatch(value))
          }}
        />
        <MobileField
          title={t("Follow-up message delivery")}
          tooltip={t("Delivery strategy for queued messages after the model finishes generating this turn; written to the device's settings.json and takes effect after restarting Pi.")}
          value={followUp ?? undefined}
          options={DELIVERY_OPTIONS}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("followUpMode", followUpModePatch(value))
          }}
        />
        <MobileSwitchRow
          title={t("Automatically resize images before sending")}
          tooltip={t("Before sending, proportionally compress oversized images to within 2000px to reduce context usage; written to the device's settings.json and takes effect after restarting Pi.")}
          checked={autoResize === true}
          disabled={writeDisabled || autoResize === null}
          onChange={(checked) => {
            void writer.save("images.autoResize", autoResizeImagesPatch(checked))
          }}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <MobileGroup
        label={t("Conversation")}
        description={
          identityRequired
            ? t("These three toggles are device-owned. The current viewer has no available identity and cannot read the actual settings on the device. Values saved locally do not reflect the device's state, so they are not shown here.")
            : undefined
        }
      >
        {identityRequired ? (
          <MobileActionRow
            title={t("Enable viewer identity")}
            description={t("When enabled, this will show and let you change the actual toggle states on the device")}
            onClick={() => setPage("devices")}
          />
        ) : null}
        <MobileRow
          title={t("Allow the agent to ask me questions")}
          tooltip={t("Allow the model to use the ask_user tool to ask the current webpage a single-choice, multiple-choice, or free-text question.")}
        >
          {identityRequired ? (
            <MobileValue>{t("Enable identity first")}</MobileValue>
          ) : (
            <MobileSwitch
              label={t("Allow the agent to ask me questions")}
              checked={conversation.askUser}
              disabled={switchesPending}
              onChange={(checked) => writeConversation({ askUser: checked })}
            />
          )}
        </MobileRow>
        <MobileRow
          title={native ? t("Answer desktop prompts on this phone") : t("Answer confirmation prompts on your computer from the web")}
          tooltip={t("Forward terminal confirmation prompts to mobile; when off, confirm directly on the host.")}
        >
          {identityRequired ? (
            <MobileValue>{t("Enable identity first")}</MobileValue>
          ) : (
            <MobileSwitch
              label={native ? t("Answer desktop prompts on this phone") : t("Answer confirmation prompts on your computer from the web")}
              checked={conversation.dialogRemote}
              disabled={switchesPending}
              onChange={(checked) => writeConversation({ dialogRemote: checked })}
            />
          )}
        </MobileRow>
        <MobileRow
          title={t("Tool execution approval gate")}
          tooltip={t("Pause and request your approval before running controlled tools; this is independent of forwarding terminal confirmation dialogs.")}
        >
          {identityRequired ? (
            <MobileValue>{t("Enable identity first")}</MobileValue>
          ) : (
            <MobileSwitch
              label={t("Tool execution approval gate")}
              checked={conversation.approvalGate}
              disabled={gateDisabled}
              onChange={(checked) => writeConversation({ approvalGate: checked })}
            />
          )}
        </MobileRow>
        {identityRequired ? (
          <MobileRow
            title={t("Which tools should the approval gate ask about?")}
            tooltip={t("When “Ask only about listed tools” is selected, the specific tool list is managed by the device-side extension configuration.")}
          >
            <MobileValue>{t("Enable identity first")}</MobileValue>
          </MobileRow>
        ) : (
          <MobileField
            title={t("Which tools should the approval gate ask about?")}
            tooltip={t("When “Ask only about listed tools” is selected, the specific tool list is managed by the device-side extension configuration.")}
          >
            <MobileOptionList
              label={t("Which tools should the approval gate ask about?")}
              disabled={gateDisabled}
              value={conversation.approvalGateTier}
              options={APPROVAL_TIER_OPTIONS}
              onChange={(value) => writeConversation({ approvalGateTier: value })}
            />
          </MobileField>
        )}
      </MobileGroup>

      <MobileGroup label={t("Voice input")}>
        <MobileSwitchRow
          title={t("Speech-to-text")}
          checked={prefs.speechToText}
          onChange={(checked) => act.setPref("speechToText", checked)}
        />
        <MobileSelect
          label={t("Dictation language")}
          value={prefs.dictationLanguage}
          options={DICTATION_OPTIONS}
          onChange={value => act.setPref("dictationLanguage", value)}
        />
        {!native && (
          <MobileRow title={t("Dictation shortcut")}>
            <SettingsShortcutCapture
              label={t("Dictation shortcut")}
              keys={dictationKeys}
              onChange={(keys) => act.setPref("dictationShortcut", keys.join(" + "))}
            />
          </MobileRow>
        )}
        <MobileSttSettingsRows />
      </MobileGroup>

      <MobileGroup label={t("Relay server")}>
        <MobileRow title={t("Connection status")}>
          <MobileStatusLine tone={connected ? "online" : "offline"}>{connectionText}</MobileStatusLine>
        </MobileRow>
        <MobileReadOnlyRow title={t("Server address")} value={serverAddress(relay.relayUrl)} />
        <MobileActionBar
          title={t("Connection & pairing")}
          description={diag.text}
        >
          <MobileActionButton
            title={t("Connection diagnostics")}
            label={diag.phase === "probing" ? t("Checking…") : diag.phase === "ok" ? t("Run diagnostics again") : t("Connection diagnostics")}
            disabled={diag.phase === "probing"}
            onClick={() => {
              void runDiag()
            }}
          />
          <MobileActionButton title={t("Pair again")} onClick={act.openPairing} />
          <MobileActionButton
            title={t("Switch server")}
            label={t("Switch server")}
            onClick={() => {
              p.act.closeSettings?.()
              relay.logout()
            }}
          />
        </MobileActionBar>
      </MobileGroup>

      <MobilePiRemoteRuntimeGroup
        relay={relay}
        document={settingsDoc}
        platform={relay.selectedDevice?.platform ?? null}
        writer={writer}
      />

      <MobileGeneralRestartGroup relay={relay} notify={act.notify} onOpenDevices={() => setPage("devices")} />
    </MobilePageBody>
  )
}

function MobileGeneralRestartGroup({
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
      <MobileGroup label={t("Run & restart")}>
        <MobileActionBar description={barSummary}>
          <MobileActionButton
            title={t("Update Pi")}
            label={updateRow.canUpdate ? updateRow.actionLabel : piUpdate.checking ? t("Checking…") : piUpdate.running ? t("Updating…") : t("Check for updates")}
            tone={updateRow.canUpdate ? "primary" : "default"}
            hint={updateRow.description}
            disabled={updateRow.disabled}
            onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
          />
          <MobileActionButton
            title={t("Restart Pi")}
            label={restart.running ? t("Restarting…") : banner.buttonLabel}
            tone={restart.pendingRestart ? "primary" : "default"}
            hint={description}
            disabled={banner.buttonDisabled || piUpdate.running}
            onClick={restart.requestRestart}
          />
          <MobileActionButton
            title={t("Device updates and system operations")}
            label={t("System operations")}
            hint={t("View the Pi / extension / Attach version matrix, or restart the device-side service or update device-side components")}
            onClick={onOpenDevices}
          />
        </MobileActionBar>
      </MobileGroup>
      <SettingsPiUpdateDialog viewport="phone" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="phone" restart={restart} />
    </>
  )
}
