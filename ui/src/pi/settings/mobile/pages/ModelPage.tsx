/** The computer catalog and its credentials are independent of live rooms.
 * Defaults, thinking behavior and compaction belong to the profile. */
import { useMemo } from "react"
import { thinkingLevelZh } from "@/pi/model/models"
import { useSettings } from "../../useSettings.ts"
import { DefaultModelChoice, ModelCatalog } from "../../pages/ModelCatalog.tsx"
import {
  MODEL_NEW_SESSION_MODES,
  MODEL_THINKING_LEVELS,
  MODEL_THINKING_LEVELS_COPY,
  tokenCountLabel,
} from "../../pages/modelData.ts"
import {
  SETTINGS_WRITE_PENDING_RESTART_TEXT,
  compactionEnabledPatch,
  defaultThinkingLevelPatch,
  effectiveModelThinkingLevelsOf,
  effectiveSettingsArrayOf,
  effectiveSettingsBoolOf,
  effectiveSettingsIntOf,
  effectiveSettingsStringOf,
  hideThinkingBlockPatch,
  thinkingLevelOf,
  tokenBudgetPatch,
} from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, settingsFeedbackFor, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "../../pages/settingsPiRestart.ts"
import { SettingsPiRestartDialog } from "../../pages/SettingsPiDialogs.tsx"
import { useSettingsPiRestart } from "../../pages/useSettingsPiRestart.ts"
import {
  MobileActionButton, MobileField, MobileGroup, MobileNote, MobilePageBody, MobileSelect, MobileSwitchRow,
} from "../atoms.tsx"
import { t } from "../../../../i18n/index.ts"

const NEW_SESSION_MODES = MODEL_NEW_SESSION_MODES.map((m) => ({ value: m.value, label: m.label }))

const TOKEN_PRESETS = [0, 4096, 8192, 16384, 24576, 32768, 49152, 65536, 131072] as const

function tokenOptions(current: number | null): { value: string; label: string }[] {
  const values = new Set<number>(TOKEN_PRESETS)
  if (current !== null) values.add(current)
  const options = [...values]
    .sort((left, right) => left - right)
    .map((value) => ({ value: String(value), label: tokenCountLabel(value) }))
  if (current === null) options.unshift({ value: "", label: t("Not set") })
  return options
}

const MODEL_WRITE_IDS = ["defaultModel", "defaultThinkingLevel", "hideThinkingBlock"] as const
const PROVIDER_WRITE_IDS = ["enabledModels", "modelThinkingLevels"] as const
const COMPACTION_WRITE_IDS = ["compaction.enabled", "compaction.reserveTokens", "compaction.keepRecentTokens"] as const

export function ModelPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay, settingsDoc)
  const configuredEnabledModels = useMemo(
    () => settingsDoc.data && effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "enabledModels"),
    [settingsDoc.data, writer.applied],
  )
  const effectiveThinkingMap = useMemo(
    () => effectiveModelThinkingLevelsOf(settingsDoc.data, writer.applied),
    [settingsDoc.data, writer.applied],
  )
  const writeHint = readOnlyHintOf(settingsDoc, writer)
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || writer.saving !== null
  const defaultProvider = effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultProvider")
  const defaultModel = effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultModel")
  const defaultModelKey = defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : null
  const thinking = thinkingLevelOf(effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultThinkingLevel"))
  const hideThinking = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "hideThinkingBlock")
  const autoCompaction = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "compaction.enabled")
  const reserveTokens = effectiveSettingsIntOf(settingsDoc.data, writer.applied, "compaction.reserveTokens")
  const keepRecentTokens = effectiveSettingsIntOf(settingsDoc.data, writer.applied, "compaction.keepRecentTokens")
  const thinkingOptions = [
    { value: "", label: t("Not set (fall back to model)") },
    ...MODEL_THINKING_LEVELS.map((level) => ({ value: level, label: ChineseThinking(level) })),
  ]
  const modelFeedback = settingsFeedbackFor(writer.feedback, MODEL_WRITE_IDS)
  const providerFeedback = settingsFeedbackFor(writer.feedback, PROVIDER_WRITE_IDS)
  const compactionFeedback = settingsFeedbackFor(writer.feedback, COMPACTION_WRITE_IDS)
  const topWriteHint =
    writeHint === SETTINGS_WRITE_PENDING_RESTART_TEXT && writer.feedback ? null : writeHint
  const restart = useSettingsPiRestart(relay, act.notify)
  const restartBanner = settingsPiRestartBannerOf({
    pendingRestart: restart.pendingRestart,
    phase: restart.phase,
    error: restart.error,
    canRestart: restart.target.canRestart,
    unsupportedReason: restart.target.reason,
  })

  return (
    <MobilePageBody page="model">
      <MobileGroup label={t("Default model")}>
        <DefaultModelChoice value={defaultModelKey ?? ""} writer={writer} />
        <MobileSelect
          label={t("Default thinking level")}
          tooltip={MODEL_THINKING_LEVELS_COPY}
          value={thinking ?? ""}
          options={thinkingOptions}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("defaultThinkingLevel", defaultThinkingLevelPatch(value || null))
          }}
        />
        <MobileSwitchRow
          title={t("Show thinking")}
          tooltip={t("Controls whether the model’s reasoning blocks are displayed in the conversation stream; restart Pi for changes to take effect.")}
          checked={hideThinking === false}
          disabled={writeDisabled || hideThinking === null}
          onChange={(checked) => {
            void writer.save("hideThinkingBlock", hideThinkingBlockPatch(!checked))
          }}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={modelFeedback} fallback={topWriteHint} />

      <MobileGroup label={t("Provider")}>
        <ModelCatalog writer={writer} configured={configuredEnabledModels} thinking={effectiveThinkingMap}>
          <MobileActionButton
            title={t("Restart Pi")}
            label={restart.running ? t("Restarting…") : restartBanner.buttonLabel}
            hint={restartBanner.description}
            disabled={restartBanner.buttonDisabled}
            onClick={restart.requestRestart}
          />
        </ModelCatalog>
      </MobileGroup>
      <SettingsPiRestartDialog viewport="phone" restart={restart} />
      <MobileSettingsWriteNote
        feedback={providerFeedback}
        fallback={restartBanner.title !== t("Restart Pi") ? `${restartBanner.title} · ${restartBanner.description}` : null}
      />

      <MobileGroup label={t("Context compaction")}>
        <MobileSwitchRow
          title={t("Automatically compact long conversations")}
          tooltip={t("When the context approaches the model’s window limit, early messages are automatically summarized to free up context space.")}
          checked={autoCompaction === true}
          disabled={writeDisabled || autoCompaction === null}
          onChange={(checked) => {
            void writer.save("compaction.enabled", compactionEnabledPatch(checked))
          }}
        />
        <MobileSelect
          label={t("Reserve for replies")}
          tooltip={t("The safety buffer in tokens reserved for the model’s next output and tool calls when context compaction is triggered (compaction starts when context exceeds “window limit − reserve”).")}
          value={reserveTokens === null ? "" : String(reserveTokens)}
          options={tokenOptions(reserveTokens)}
          disabled={writeDisabled}
          onChange={(value) => {
            if (value) void writer.save("compaction.reserveTokens", tokenBudgetPatch("reserveTokens", Number(value)))
          }}
        />
        <MobileSelect
          label={t("Keep recent original text")}
          tooltip={t("When compacting the execution context, preserve the most recent number of raw conversation tokens in full at the end, excluding them from the summary to avoid losing recent details.")}
          value={keepRecentTokens === null ? "" : String(keepRecentTokens)}
          options={tokenOptions(keepRecentTokens)}
          disabled={writeDisabled}
          onChange={(value) => {
            if (value) void writer.save("compaction.keepRecentTokens", tokenBudgetPatch("keepRecentTokens", Number(value)))
          }}
        />
      </MobileGroup>
      <MobileSettingsWriteNote feedback={compactionFeedback} />

      <MobileGroup label={t("New session")}>
        <MobileField
          title={t("Default mode")}
          tooltip={t("When “Ask Only” is selected, automatically switch to the read-only toolset when sending the first message in a new session.")}
          value={prefs.newSessionMode}
          options={NEW_SESSION_MODES}
          onChange={(value) => act.setPref("newSessionMode", value)}
        />
        <MobileSwitchRow
          title={t("Automatically generate titles for new sessions")}
          checked={prefs.newSessionAutoTitle}
          onChange={(checked) => act.setPref("newSessionAutoTitle", checked)}
        />
      </MobileGroup>

      {settingsDoc.phase === "error" && settingsDoc.error ? (
        <MobileNote>{t("Failed to load settings:")}{settingsDoc.error}</MobileNote>
      ) : null}
    </MobilePageBody>
  )
}

/** English labels for the 7 levels (aligned with pi level IDs; unknown levels display verbatim). */
function ChineseThinking(level: string): string {
  return thinkingLevelZh(level)
}
