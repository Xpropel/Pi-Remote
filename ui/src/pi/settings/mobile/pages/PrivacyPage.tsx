/**
 * Mobile settings - Data & Privacy (compact mobile layout).
 *
 *   o Privacy mode: local pref (prefs.privacyMode), redacts only local render layer, never touches device data;
 *   * Anonymous install telemetry / Block images: writes global settings.json via profile.update;
 *   ~ Data location / Delete records with session: still read-only (not in write-bridge allowlist);
 *   o Local history retention / Export / Import / Clear local cache: browser-side, saves immediately.
 *
 * Export includes local settings, session index (id / title / time / device / online only), and currently loaded session body (if any);
 * import accepts settings files only (envelope or bare prefs), validated then merged.
 */
import { useRef, useState, type ChangeEvent } from "react"
import { exportViewOf } from "@/pi/model/dialogsData"
import { CLIENT_VERSION } from "@/relay/protocol"
import { useSettings } from "../../SettingsContext.tsx"
import {
  SETTINGS_RETENTION,
  SETTINGS_RETENTION_LABELS,
  type SettingsRetention,
} from "../../types.ts"
import {
  buildDataExport,
  clearBrowserCaches,
  clearCacheStorage,
  downloadTextFile,
  parseSettingsImport,
} from "../../pages/dataTools.ts"
import { blockImagesPatch, effectiveSettingsBoolOf, installTelemetryPatch } from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { SettingsHoverTitle } from "../../ui.tsx"
import {
  MobileActionBar,
  MobileActionButton,
  MobileGroup,
  MobilePageBody,
  MobileReadOnlyRow,
  MobileSegmented,
  MobileSwitchRow,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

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
  const telemetry = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "enableInstallTelemetry")
  const blockImages = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "images.blockImages")
  const fileRef = useRef<HTMLInputElement>(null)
  const [exporting, setExporting] = useState(false)

  const sessions = Object.entries(relay.sessionsByDevice ?? {}).flatMap(([deviceId, list]) =>
    (list ?? []).map((session) => ({
      id: session.id,
      title: session.name,
      updatedAt: session.updatedAt,
      deviceId,
      online: session.online,
    })),
  )

  const sessionReady =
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
    if (sessionReady) {
      try {
        const result = await relay.runCommand("export_session")
        const view = exportViewOf(result)
        sessionText = view.text
        sessionTruncated = view.truncated
      } catch {
        // Session body export failure does not block settings + session index export; keep raw error text out of UI.
      }
    }
    const exported = buildDataExport({
      prefs,
      sessions,
      sessionText,
      sessionTruncated,
      appVersion: CLIENT_VERSION,
    })
    const ok = downloadTextFile(exported.fileName, exported.text, exported.mime)
    setExporting(false)
    if (!ok) {
      act.notify(t("Export failed: browser does not support downloads"), "bad")
      return
    }
    act.notify(
      sessionText
        ? tpl`My data exported (${exported.sessionCount} sessions)`
        : tpl`Settings and session index exported (${exported.sessionCount} sessions; current session content not exported)`,
    )
  }

  const importFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ""
    if (!file) return
    file.text().then(
      (text) => {
        const parsed = parseSettingsImport(text)
        if (!parsed.ok) {
          act.notify(tpl`Import failed: ${parsed.error}`, "bad")
          return
        }
        act.mergePrefs(parsed.prefs)
        p.act.setPref("theme", parsed.prefs.appearanceTheme)
        act.notify(t("Settings imported"))
      },
      () => act.notify(t("Import failed: could not read file"), "bad"),
    )
  }

  return (
    <MobilePageBody page="privacy">
      <MobileGroup label={t("Privacy")}>
        <MobileSwitchRow
          title={t("Privacy mode")}
          tooltip={t("Redacts display on this device only; does not modify device data. Only blurs session titles and summaries in the local interface, and does not sync to other devices.")}
          checked={prefs.privacyMode}
          onChange={(checked) => act.setPref("privacyMode", checked)}
        />
        <MobileSwitchRow
          title={t("Anonymous installation statistics")}
          tooltip={t("Enabled by default in Pi: anonymously report installation and update statistics, unrelated to session content")}
          checked={telemetry === true}
          disabled={writeDisabled || telemetry === null}
          onChange={(checked) => {
            void writer.save("enableInstallTelemetry", installTelemetryPatch(checked))
          }}
        />
        <MobileSwitchRow
          title={t("Disallow image sending")}
          checked={blockImages === true}
          disabled={writeDisabled}
          onChange={(checked) => {
            void writer.save("images.blockImages", blockImagesPatch(checked))
          }}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <MobileGroup label={t("Data storage")} tooltip={t("Pi-Remote only mirrors device sessions to this browser; the relay server does not store session content")}>
        <MobileReadOnlyRow title={t("Session history")} value={t("On the connected device")} />
      </MobileGroup>

      <MobileGroup label={t("Retention")}>
        <div className="sm-pad">
          <div className="sm-field-title">
            <SettingsHoverTitle tooltip={t("The local index is retained according to this setting, which takes effect immediately. Automatic cleanup of old session history on the device requires extension bridge support.")}>{t("Local history retention")}</SettingsHoverTitle>
          </div>
          <MobileSegmented
            label={t("Local history retention")}
            value={prefs.retention}
            options={RETENTION_OPTIONS}
            onChange={(value) => act.setPref("retention", value)}
          />
        </div>
        <MobileSwitchRow
          title={t("Also delete history when deleting a session")}
          tooltip={t("When enabled, also delete session files on the device; when disabled, hide them only in this local browser (to prevent them from reappearing through sync)")}
          checked={prefs.syncDeleteSession}
          onChange={(checked) => act.setPref("syncDeleteSession", checked)}
        />
      </MobileGroup>

      <MobileGroup label={t("My data")}>
        <MobileActionBar
          title={t("My data and local cache")}
          tooltip={t("Exports include settings and the session index, but not content or paths; clearing the cache does not affect original records on the device")}
        >
          <MobileActionButton
            title={t("Export my data")}
            label={exporting ? t("Exporting…") : undefined}
            hint={t("Bundle settings, the session index, and the current session into one file")}
            disabled={exporting}
            onClick={() => {
              void exportData()
            }}
          />
          <MobileActionButton
            title={t("Import settings")}
            hint={t("Import settings and preferences from a file")}
            onClick={() => fileRef.current?.click()}
          />
          <MobileActionButton
            title={t("Show hidden sessions")}
            hint={t("Restore sessions hidden in this browser for the selected device. Archived sessions stay archived.")}
            disabled={!relay.selectedDeviceId}
            onClick={() => {
              const result = relay.showHiddenSessions(relay.selectedDeviceId || "")
              if (result === null) act.notify(t("Could not save hidden sessions. Check browser storage."), "bad")
              else act.notify(result ? t("Hidden sessions restored to the list.") : t("This device has no hidden sessions."))
            }}
          />
          <MobileActionButton
            title={t("Clear local cache and index")}
            label={t("Clear cache")}
            hint={t("Does not delete original session history on the device")}
            tone="danger"
            onClick={() => {
              const cleared = clearCacheStorage(window.localStorage, window.sessionStorage)
              void clearBrowserCaches().then((browserCleared) => {
                act.notify(cleared || browserCleared ? t("Local cache and index cleared") : t("Local cache is already empty"))
              })
            }}
          />
        </MobileActionBar>
      </MobileGroup>

      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        className="sm-visually-hidden"
        aria-label={t("Select settings file")}
        onChange={importFile}
      />
    </MobilePageBody>
  )
}
