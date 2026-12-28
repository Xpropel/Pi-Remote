/** The computer catalog and its credentials are independent of live rooms.
 * Defaults, thinking behavior and compaction belong to the profile. */
import { useMemo } from "react"
import { useSettings } from "../useSettings.ts"
import { DefaultModelChoice, ModelCatalog } from "./ModelCatalog.tsx"
import {
  MODEL_NEW_SESSION_MODES,
  MODEL_THINKING_LEVELS,
  MODEL_THINKING_LEVEL_LABELS,
  MODEL_THINKING_LEVELS_COPY,
  tokenCountLabel,
} from "./modelData"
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
} from "./settingsWrite.ts"
import {
  readOnlyHintOf,
  settingsFeedbackFor,
  useSettingsDocument,
  useSettingsWriter,
} from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "./settingsPiRestart.ts"
import { SettingsPiRestartDialog } from "./SettingsPiDialogs.tsx"
import { useSettingsPiRestart } from "./useSettingsPiRestart.ts"
import {
  SettingsActionButton, SettingsGroup, SettingsPageTitle, SettingsRadioGroup, SettingsRow, SettingsSelect, SettingsSwitch,
} from "../ui"
import { t } from "../../../i18n/index.ts"

const NEW_SESSION_OPTIONS = MODEL_NEW_SESSION_MODES.map((mode) => ({ value: mode.value, label: mode.label }))

const THINKING_OPTIONS = MODEL_THINKING_LEVELS.map((level) => ({
  value: level,
  label: MODEL_THINKING_LEVEL_LABELS[level],
}))
const THINKING_UNSET = { value: "", label: t("Not set (fall back to model)") } as const

/** Common compaction budget presets; append current value when absent so the select never renders blank. */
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

const DEFAULT_MODEL_WRITE_IDS = ["defaultModel", "defaultThinkingLevel", "hideThinkingBlock"] as const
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
  const busy = writer.saving !== null
  const writeDisabled = !writer.canWrite || settingsDoc.phase !== "ready" || busy
  const defaultProvider = effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultProvider")
  const defaultModel = effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultModel")
  const defaultModelKey = defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : ""
  const thinking = thinkingLevelOf(effectiveSettingsStringOf(settingsDoc.data, writer.applied, "defaultThinkingLevel"))
  const hideThinking = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "hideThinkingBlock")
  const compactionEnabled = effectiveSettingsBoolOf(settingsDoc.data, writer.applied, "compaction.enabled")
  const reserveTokens = effectiveSettingsIntOf(settingsDoc.data, writer.applied, "compaction.reserveTokens")
  const keepRecentTokens = effectiveSettingsIntOf(settingsDoc.data, writer.applied, "compaction.keepRecentTokens")
  const defaultModelFeedback = settingsFeedbackFor(writer.feedback, DEFAULT_MODEL_WRITE_IDS)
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
    <div className="settings-page" data-settings-page="model">
      <SettingsPageTitle title={t("Models & sessions")} />

      {/* Group 1: Default model */}
      <SettingsGroup label={t("Default model")} first>
        <DefaultModelChoice value={defaultModelKey ?? ""} writer={writer} />
        <SettingsSelect
          label={t("Default thinking level")}
          tooltip={MODEL_THINKING_LEVELS_COPY}
          value={thinking ?? ""}
          options={[THINKING_UNSET, ...THINKING_OPTIONS]}
          disabled={writeDisabled}
          onChange={(value) => {
            void writer.save("defaultThinkingLevel", defaultThinkingLevelPatch(value || null))
          }}
        />
        <SettingsRow
          title={t("Show thinking")}
          tooltip={t("Controls whether the model’s reasoning blocks are displayed in the conversation stream; restart Pi for changes to take effect.")}
        >
          <SettingsSwitch
            label={t("Show thinking")}
            checked={hideThinking === false}
            disabled={writeDisabled || hideThinking === null}
            onChange={(checked) => {
              void writer.save("hideThinkingBlock", hideThinkingBlockPatch(!checked))
            }}
          />
        </SettingsRow>
      </SettingsGroup>
      <SettingsWriteNote feedback={defaultModelFeedback} fallback={topWriteHint} />

      <SettingsGroup label={t("Provider")}>
        <ModelCatalog writer={writer} configured={configuredEnabledModels} thinking={effectiveThinkingMap}>
          <SettingsActionButton
            title={t("Restart Pi")}
            label={restart.running ? t("Restarting…") : restartBanner.buttonLabel}
            hint={restartBanner.description}
            disabled={restartBanner.buttonDisabled}
            onClick={restart.requestRestart}
          />
        </ModelCatalog>
      </SettingsGroup>
      <SettingsPiRestartDialog viewport="desktop" restart={restart} />
      <SettingsWriteNote
        feedback={providerFeedback}
        fallback={restartBanner.title !== t("Restart Pi") ? `${restartBanner.title} · ${restartBanner.description}` : null}
      />

      <SettingsGroup label={t("Context compaction")}>
        <SettingsRow
          title={t("Automatically compact long conversations")}
          tooltip={t("When the context approaches the model’s window limit, early messages are automatically summarized to free up context space.")}
        >
          <SettingsSwitch
            label={t("Automatically compact long conversations")}
            checked={compactionEnabled === true}
            disabled={writeDisabled || compactionEnabled === null}
            onChange={(checked) => {
              void writer.save("compaction.enabled", compactionEnabledPatch(checked))
            }}
          />
        </SettingsRow>
        <SettingsSelect
          label={t("Reserve for replies")}
          tooltip={t("The safety buffer in tokens reserved for the model’s next output and tool calls when context compaction is triggered (compaction starts when context exceeds “window limit − reserve”).")}
          value={reserveTokens === null ? "" : String(reserveTokens)}
          options={tokenOptions(reserveTokens)}
          disabled={writeDisabled}
          onChange={(value) => {
            if (value) void writer.save("compaction.reserveTokens", tokenBudgetPatch("reserveTokens", Number(value)))
          }}
        />
        <SettingsSelect
          label={t("Keep recent original text")}
          tooltip={t("When compacting the execution context, preserve the most recent number of raw conversation tokens in full at the end, excluding them from the summary to avoid losing recent details.")}
          value={keepRecentTokens === null ? "" : String(keepRecentTokens)}
          options={tokenOptions(keepRecentTokens)}
          disabled={writeDisabled}
          onChange={(value) => {
            if (value) void writer.save("compaction.keepRecentTokens", tokenBudgetPatch("keepRecentTokens", Number(value)))
          }}
        />
      </SettingsGroup>
      <SettingsWriteNote feedback={compactionFeedback} />

      {/* Group 4: New session (local preference, saved to localStorage and applied on first message of new session) */}
      <SettingsGroup label={t("New session")}>
        <SettingsRadioGroup
          label={t("Default mode")}
          tooltip={t("When “Ask Only” is selected, automatically switch to the read-only toolset when sending the first message in a new session.")}
          value={prefs.newSessionMode}
          options={NEW_SESSION_OPTIONS}
          onChange={(value) => act.setPref("newSessionMode", value)}
        />
        <SettingsRow title={t("Automatically generate titles for new sessions")}>
          <SettingsSwitch
            label={t("Automatically generate titles for new sessions")}
            checked={prefs.newSessionAutoTitle}
            onChange={(checked) => act.setPref("newSessionAutoTitle", checked)}
          />
        </SettingsRow>
      </SettingsGroup>
    </div>
  )
}
