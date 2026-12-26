/**
 * Settings > Data & Privacy (design doc §11 / source settings-set-privacy-v3.html).
 *
 * Status legend:
 *   o Privacy mode: local pref (prefs.privacyMode), redacts only local render layer, never touches device data;
 *   * Anonymous install telemetry / Block images: writes global settings.json via profile.update (enableInstallTelemetry /
 *      images.blockImages); prompts to restart pi on success, rolls back with reason on failure.
 *   ~ Data location / Delete records with session: still read-only (not in write-bridge allowlist).
 *   o Local history retention / Import settings / Clear local cache: browser-side, effective and persisted immediately.
 *   * Export my data: existing export_session bridge for current session; downloaded only on explicit click, never printed.
 */
import { useRef, useState, type ChangeEvent } from "react"
import { exportViewOf } from "@/pi/model/dialogsData"
import { CLIENT_VERSION } from "@/relay/protocol"
import { useSettings } from "../SettingsContext"
import {
  SETTINGS_RETENTION,
  SETTINGS_RETENTION_LABELS,
  type SettingsRetention,
} from "../types"
import {
  SettingsActionBar,
  SettingsActionButton,
  SettingsGroup,
  SettingsInlineRadio,
  SettingsPageTitle,
  SettingsReadOnlyRow,
  SettingsRow,
  SettingsSwitch,
} from "../ui"
import {
  blockImagesPatch,
  effectiveSettingsBoolOf,
  installTelemetryPatch,
} from "./settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import {
  buildDataExport,
  clearBrowserCaches,
  clearCacheStorage,
  downloadTextFile,
  parseSettingsImport,
} from "./dataTools"
import "./privacy.css"
import { t } from "../../../i18n/index.ts"

const RETENTION_OPTIONS = SETTINGS_RETENTION.map((value) => ({ value, label: SETTINGS_RETENTION_LABELS[value] })) as readonly {
  value: SettingsRetention
  label: string
}[]

export function PrivacyPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null
  const installTelemetry = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "enableInstallTelemetry")
  const blockImages = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "images.blockImages")
  const fileInput = useRef<HTMLInputElement | null>(null)
  const [exporting, setExporting] = useState(false)
  const [clearing, setClearing] = useState(false)

  const ready =
    relay.authed &&
    relay.browserOnline &&
    relay.online &&
    !!relay.roomId &&
    !(relay.lazySession && relay.lazySession.id === relay.roomId)

  const exportData = async () => {
    if (exporting) return
    setExporting(true)
    let sessionText: string | null = null
    let sessionTruncated = false
    if (ready) {
      try {
        const result = await relay.runCommand("export_session")
        const view = exportViewOf(result)
        sessionText = view.text
        sessionTruncated = view.truncated
      } catch {
        // Session body export failure does not block settings + session index export; keep raw error text out of UI.
      }
    }
    const file = buildDataExport({
      prefs,
      sessions: relay.listedSessions,
      sessionText,
      sessionTruncated,
      appVersion: CLIENT_VERSION,
    })
    const ok = downloadTextFile(file.fileName, file.text, file.mime)
    setExporting(false)
    if (!ok) {
      act.notify(t("Unable to download export file"), "warn")
      return
    }
    act.notify(sessionText ? t("My data exported") : t("Settings and session index exported (current session content was not exported)"))
  }

  const openImport = () => {
    fileInput.current?.click()
  }

  const importSettings = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    let text = ""
    try {
      text = await file.text()
    } catch {
      act.notify(t("Failed to read settings file"), "warn")
      return
    }
    const parsed = parseSettingsImport(text)
    if (!parsed.ok) {
      act.notify(parsed.error, "warn")
      return
    }
    act.mergePrefs(parsed.prefs)
    p.act.setPref("theme", parsed.prefs.appearanceTheme)
    act.notify(t("Local settings imported"))
  }

  const clearCache = async () => {
    if (clearing) return
    setClearing(true)
    let removed = false
    try {
      removed = clearCacheStorage(window.localStorage, window.sessionStorage)
    } catch {
      removed = false
    }
    const browserCleared = await clearBrowserCaches()
    setClearing(false)
    act.notify(removed || browserCleared ? t("Local cache and index cleared") : t("No cache to clear on this device"))
  }

  return (
    <div className="settings-page settings-privacy" data-settings-page="privacy">
      <SettingsPageTitle title={t("Data & privacy")} />

      <SettingsGroup
        label={t("Privacy")}
        tooltip={t("Pi-Remote only mirrors device sessions to this browser; the relay server does not store session content")}
        first
      >
        <SettingsRow
          title={t("Privacy mode")}
          tooltip={t("Redaction is local only and doesn't modify device data; it only blurs session titles and summaries in the local interface (hover or focus to temporarily reveal them) and is not synced to other devices")}
        >
          <SettingsSwitch
            label={t("Privacy mode")}
            checked={prefs.privacyMode}
            onChange={(checked) => act.setPref("privacyMode", checked)}
          />
        </SettingsRow>
        <SettingsRow
          title={t("Anonymous installation statistics")}
          tooltip={t("Enabled by default in Pi: anonymously report installation and update statistics, unrelated to session content")}
        >
          <SettingsSwitch
            label={t("Anonymous installation statistics")}
            checked={installTelemetry === true}
            disabled={writeDisabled || installTelemetry === null}
            onChange={(checked) => {
              void writer.save("enableInstallTelemetry", installTelemetryPatch(checked))
            }}
          />
        </SettingsRow>
        <SettingsRow title={t("Disallow image sending")}>
          <SettingsSwitch
            label={t("Disallow image sending")}
            checked={blockImages === true}
            disabled={writeDisabled}
            onChange={(checked) => {
              void writer.save("images.blockImages", blockImagesPatch(checked))
            }}
          />
        </SettingsRow>
        <SettingsReadOnlyRow title={t("Data storage")} value={t("On the connected device")} status="existing" />
      </SettingsGroup>
      <SettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <SettingsGroup label={t("Retention")}>
        <SettingsInlineRadio
          label={t("Local history retention")}
          tooltip={t("The local index is retained according to this setting, which takes effect immediately. Automatic cleanup of old session history on the device requires extension bridge support.")}
          value={prefs.retention}
          options={RETENTION_OPTIONS}
          onChange={(value) => act.setPref("retention", value)}
        />
        <SettingsRow
          title={t("Also delete history when deleting a session")}
          tooltip={t("When enabled, also deletes session files on the device; when disabled, the session is hidden only in this local browser (to prevent history sync from restoring it)")}
        >
          <SettingsSwitch
            label={t("Also delete history when deleting a session")}
            checked={prefs.syncDeleteSession}
            onChange={(checked) => act.setPref("syncDeleteSession", checked)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t("My data")}>
        <SettingsActionBar
          title={t("My data and local cache")}
          tooltip={t("Export bundles local settings and the session index; import only updates local preferences in the current browser; clearing the cache does not delete original session records on the device")}
        >
          <SettingsActionButton
            title={t("Export my data")}
            label={exporting ? t("Exporting…") : undefined}
            hint={t("Bundle settings and the session index into one file")}
            disabled={exporting}
            onClick={() => {
              void exportData()
            }}
          />
          <SettingsActionButton
            title={t("Import settings")}
            hint={t("Import local settings and preferences from a file")}
            onClick={openImport}
          />
          <SettingsActionButton
            title={t("Show hidden sessions")}
            hint={t("Restore sessions hidden in this browser for the selected device. Archived sessions stay archived.")}
            disabled={!relay.selectedDeviceId}
            onClick={() => {
              const result = relay.showHiddenSessions(relay.selectedDeviceId || "")
              if (result === null) act.notify(t("Could not save hidden sessions. Check browser storage."), "bad")
              else act.notify(result ? t("Hidden sessions restored to the list.") : t("This device has no hidden sessions."))
            }}
          />
          <SettingsActionButton
            title={t("Clear local cache and index")}
            label={clearing ? t("Clearing…") : t("Clear cache")}
            hint={t("Does not delete original session history on the device")}
            tone="danger"
            disabled={clearing}
            onClick={() => {
              void clearCache()
            }}
          />
        </SettingsActionBar>
      </SettingsGroup>

      <input
        ref={fileInput}
        type="file"
        accept=".json,application/json"
        className="settings-privacy-file"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(event) => {
          void importSettings(event)
        }}
      />
    </div>
  )
}
