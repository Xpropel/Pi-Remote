import { PrivacyActions, PrivacyStorage } from "./PrivacyTools.tsx"
import { DELETE_NOTE, RETENTION_NOTE } from "./privacyData.ts"
import { useSettings } from "../SettingsContext"
import {
  SETTINGS_RETENTION,
  SETTINGS_RETENTION_LABELS,
  type SettingsRetention,
} from "../types"
import {
  SettingsGroup,
  SettingsInlineRadio,
  SettingsPageTitle,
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

  return (
    <div className="settings-page settings-privacy" data-settings-page="privacy">
      <SettingsPageTitle title={t("Data & privacy")} />

      <SettingsGroup
        label={t("Privacy")}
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
      </SettingsGroup>
      <SettingsWriteNote feedback={writer.feedback} fallback={writeHint} />

      <SettingsGroup label={t("Data storage")}>
        <PrivacyStorage />
      </SettingsGroup>

      <SettingsGroup label={t("Retention")} description={RETENTION_NOTE}>
        <SettingsInlineRadio
          label={t("Local history retention")}
          tooltip={RETENTION_NOTE}
          value={prefs.retention}
          options={RETENTION_OPTIONS}
          onChange={(value) => act.setPref("retention", value)}
        />
        <SettingsRow
          title={t("Also delete history when deleting a session")}
          description={DELETE_NOTE}
        >
          <SettingsSwitch
            label={t("Also delete history when deleting a session")}
            checked={prefs.syncDeleteSession}
            onChange={(checked) => act.setPref("syncDeleteSession", checked)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t("My data")}>
        <PrivacyActions />
      </SettingsGroup>
    </div>
  )
}
