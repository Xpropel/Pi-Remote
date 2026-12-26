import { PrivacyActions, PrivacyStorage } from "../../pages/PrivacyTools.tsx"
import { DELETE_NOTE, RETENTION_NOTE } from "../../pages/privacyData.ts"
import { useSettings } from "../../SettingsContext.tsx"
import {
  SETTINGS_RETENTION,
  SETTINGS_RETENTION_LABELS,
  type SettingsRetention,
} from "../../types.ts"
import { blockImagesPatch, effectiveSettingsBoolOf, installTelemetryPatch } from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { SettingsHoverTitle } from "../../ui.tsx"
import {
  MobileGroup,
  MobilePageBody,
  MobileSegmented,
  MobileSwitchRow,
} from "../atoms.tsx"
import { t } from "../../../../i18n/index.ts"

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

      <MobileGroup label={t("Data storage")}>
        <PrivacyStorage />
      </MobileGroup>

      <MobileGroup label={t("Retention")} description={RETENTION_NOTE}>
        <div className="sm-pad">
          <div className="sm-field-title">
            <SettingsHoverTitle tooltip={RETENTION_NOTE}>{t("Local history retention")}</SettingsHoverTitle>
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
          description={DELETE_NOTE}
          checked={prefs.syncDeleteSession}
          onChange={(checked) => act.setPref("syncDeleteSession", checked)}
        />
      </MobileGroup>

      <MobileGroup label={t("My data")}>
        <PrivacyActions />
      </MobileGroup>
    </MobilePageBody>
  )
}
