/**
 * Mobile settings · Models & Sessions (compact phone layout).
 *
 *   * Default model / default thinking level / show thinking / enabledModels / modelThinkingLevels / compaction.*:
 *     writes global settings.json via `settings_set` (room command if session open, else direct device command);
 *   * Providers & custom models (`get_models_config` / `upsert_model_provider` / `delete_model_provider` /
 *     `upsert_provider_model` / `delete_provider_model`): writes connected device models.json / auth.json directly;
 *   o New-session default mode & auto-title: local preferences (applied immediately and persisted).
 */
import { useEffect, useMemo, useState } from "react"
import { Plus, RefreshCw } from "lucide-react"
import { ProviderIcon } from "@/components/pi/composer/ProviderIcon"
import { commandErrorText } from "@/pi/containers/cShared"
import { thinkingLevelZh } from "@/pi/model/models"
import { useSettings } from "../../SettingsContext.tsx"
import { hostCommandsReady, useHostCommand } from "../data.ts"
import {
  MODEL_NEW_SESSION_MODES,
  MODEL_PROVIDER_MODEL_LIMIT,
  MODEL_THINKING_LEVELS,
  MODEL_THINKING_LEVELS_COPY,
  configuredModelChoicesOf,
  defaultModelGroupsOf,
  isBuiltInUnconfiguredProvider,
  modelChangeWarning,
  providerModelOverflowOf,
  providerRowsOf,
  splitSettingsProviders,
  thinkingLevelLabelOf,
  tokenCountLabel,
  toggledEnabledModelsOf,
  type ProviderRow,
} from "../../pages/modelData.ts"
import {
  SETTINGS_WRITE_PENDING_RESTART_TEXT,
  compactionEnabledPatch,
  defaultModelPatch,
  defaultThinkingLevelPatch,
  effectiveModelThinkingLevelsOf,
  effectiveSettingsArrayOf,
  effectiveSettingsBoolOf,
  effectiveSettingsIntOf,
  effectiveSettingsStringOf,
  enabledModelsPatch,
  hideThinkingBlockPatch,
  modelThinkingLevelsPatch,
  settingsRunCommand,
  thinkingLevelOf,
  tokenBudgetPatch,
  type SettingsThinkingLevel,
} from "../../pages/settingsWrite.ts"
import { readOnlyHintOf, settingsFeedbackFor, useSettingsDocument, useSettingsWriter } from "../../pages/settingsWriteHooks.ts"
import { MobileSettingsWriteNote } from "../../pages/settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "../../pages/settingsPiRestart.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "../../pages/useSettingsPiRestart.tsx"
import { catalogModelSpecsOf } from "../../pages/modelContextOptions.ts"
import {
  ModelConfigModal,
  ProviderConfigModal,
  ProviderModelsFetchModal,
  type FetchedProviderModel,
  type FetchedProviderModelsResult,
  type ModelConfigModel,
  type ModelConfigProvider,
  type UpsertModelPayload,
  type UpsertProviderPayload,
} from "../../ui.tsx"
import {
  MobileActionBar,
  MobileActionButton,
  MobileActionRow,
  MobileCard,
  MobileEmpty,
  MobileField,
  MobileGroup,
  MobileNote,
  MobilePageBody,
  MobileRow,
  MobileSelect,
  MobileStatusLine,
  MobileSwitch,
  MobileSwitchRow,
} from "../atoms.tsx"
import { t, tpl } from "../../../../i18n/index.ts"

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
  const ready = hostCommandsReady(relay)
  const targetKey = `${relay.selectedDeviceId ?? ""}:${relay.roomId ?? ""}`
  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay)
  const providersQuery = useHostCommand(relay, "get_provider_auth", ready, targetKey)
  const modelsQuery = useHostCommand(relay, "get_available_models", ready, targetKey)
  const modelsConfigQuery = useHostCommand(relay, "get_models_config", ready, targetKey)

  const configuredEnabledModels = useMemo(
    () => effectiveSettingsArrayOf(settingsDoc.data, writer.applied, "enabledModels"),
    [settingsDoc.data, writer.applied],
  )
  const effectiveThinkingMap = useMemo(
    () => effectiveModelThinkingLevelsOf(settingsDoc.data, writer.applied),
    [settingsDoc.data, writer.applied],
  )
  const thinkingLabelMap = useMemo(() => {
    const out: Record<string, string> = {}
    for (const [key, level] of Object.entries(effectiveThinkingMap)) {
      const label = thinkingLevelLabelOf(level)
      if (label) out[key] = label
    }
    return out
  }, [effectiveThinkingMap])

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

  // Preserve the previous successful model list while refreshing (loading / error do not clear stale data).
  const [lastModels, setLastModels] = useState<{ key: string; data: unknown } | null>(null)
  useEffect(() => {
    if (modelsQuery.phase === "ready") setLastModels({ key: targetKey, data: modelsQuery.data })
  }, [modelsQuery.phase, modelsQuery.data, targetKey])
  const lastModelsData = lastModels?.key === targetKey ? lastModels.data : undefined
  const modelsData = modelsQuery.phase === "ready" ? modelsQuery.data : lastModelsData

  const providers = useMemo(
    () =>
      providerRowsOf(
        providersQuery.data,
        modelsData,
        thinkingLabelMap,
        modelsConfigQuery.data,
        configuredEnabledModels,
      ),
    [providersQuery.data, modelsData, thinkingLabelMap, modelsConfigQuery.data, configuredEnabledModels],
  )
  const catalogModels = useMemo(() => catalogModelSpecsOf(modelsData), [modelsData])
  const providerFold = useMemo(() => splitSettingsProviders(providers), [providers])
  const [providersExpanded, setProvidersExpanded] = useState(false)
  const [expandedProviders, setExpandedProviders] = useState<Record<string, boolean>>({})
  const [providerModal, setProviderModal] = useState<{ open: boolean; initial: ModelConfigProvider | null }>({
    open: false,
    initial: null,
  })
  const [modelModal, setModelModal] = useState<{
    open: boolean
    providerId: string
    providerLabel?: string
    initial: ModelConfigModel | null
  }>({ open: false, providerId: "", initial: null })

  const visibleProviders = providersExpanded ? [...providerFold.primary, ...providerFold.folded] : providerFold.primary

  const providersSettled =
    providersQuery.phase === "ready" ||
    providersQuery.phase === "error" ||
    modelsQuery.phase === "ready" ||
    modelsQuery.phase === "error" ||
    modelsConfigQuery.phase === "ready" ||
    modelsConfigQuery.phase === "error"
  const providersFailed =
    providersQuery.phase === "error" &&
    (modelsQuery.phase === "error" || modelsQuery.phase === "idle") &&
    (modelsConfigQuery.phase === "error" || modelsConfigQuery.phase === "idle")

  const modelChoices = useMemo(
    () => configuredModelChoicesOf(providers, defaultProvider, defaultModel),
    [providers, defaultProvider, defaultModel],
  )
  const modelGroups = useMemo(() => defaultModelGroupsOf(providers, defaultModelKey ?? ""), [providers, defaultModelKey])
  const emptyModelLabel = !ready
    ? t("Not connected to host")
    : modelsQuery.phase === "loading" || (!providersSettled && !providersFailed)
      ? t("Reading configured models…")
      : providersFailed
        ? t("Could not read available models")
        : t("No configured models yet (configure a provider below first)")
  const modelOptions = modelChoices.length
    ? [...(defaultModelKey ? [] : [{ value: "", label: t("Not set (fall back to pi)") }])]
    : [{ value: "", label: emptyModelLabel }]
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

  const modelCount = modelChoices.length
  const modelsLoading = modelsQuery.phase === "loading"
  const modelsValue = modelsLoading
    ? t("Reading…")
    : lastModelsData != null
      ? modelCount > 0
        ? tpl`${modelCount} available models`
        : t("No available models")
      : undefined
  const refreshHint = !ready
    ? t("Reconnect to the host to reload the model list")
    : modelsLoading
      ? t("Reading model list…")
      : modelsQuery.phase === "error"
        ? tpl`Failed to read: ${modelsQuery.error}${lastModelsData != null ? t("; still showing the last retrieved list") : ""}`
        : undefined

  const providersEmpty = !ready
    ? t("Not connected to host; cannot read providers or login status")
    : providersQuery.phase === "loading" || modelsConfigQuery.phase === "loading"
      ? t("Reading providers and login status…")
      : providersQuery.phase === "error" && modelsConfigQuery.phase === "error"
        ? t("Could not read providers or login status (command unavailable)")
        : t("No providers configured locally")

  const reloadAllCatalog = () => {
    providersQuery.reload()
    modelsQuery.reload()
    modelsConfigQuery.reload()
  }

  const [fetchingProviderId, setFetchingProviderId] = useState<string | null>(null)
  const [fetchModal, setFetchModal] = useState<{
    open: boolean
    providerLabel: string
    result: FetchedProviderModelsResult | null
  }>({ open: false, providerLabel: "", result: null })

  const handleFetchProviderModels = async (provider: ProviderRow) => {
    if (!ready || fetchingProviderId) return
    setFetchingProviderId(provider.id)
    try {
      const res = (await settingsRunCommand(relay, "fetch_provider_models", { provider: provider.id })) as FetchedProviderModelsResult | undefined
      if (!res || !Array.isArray(res.models)) {
        act.notify(t("Could not fetch the provider's model list. Please try again later."), "bad")
        return
      }
      setFetchModal({ open: true, providerLabel: provider.name || provider.id, result: res })
    } catch (error) {
      act.notify(tpl`Failed to fetch models for "${provider.name}": ${commandErrorText(error)}`, "bad")
    } finally {
      setFetchingProviderId(null)
    }
  }

  const reportModelChange = (result: unknown, success: string) => {
    const warning = modelChangeWarning(result)
    if (warning) act.notify(warning, "warn")
    else act.notify(success)
  }

  const handleImportFetchedModels = async (models: FetchedProviderModel[]) => {
    const providerId = fetchModal.result?.provider
    if (!providerId || models.length === 0) return
    try {
      let added = models.length
      let warning = ""
      try {
        const res = (await settingsRunCommand(relay, "upsert_provider_models", { provider: providerId, models })) as { added?: number } | undefined
        warning = modelChangeWarning(res)
        if (typeof res?.added === "number") added = res.added
      } catch (err) {
        const msg = commandErrorText(err)
        if (/unknown_command|unsupported|not supported/i.test(msg)) {
          for (const model of models) {
            const item = await settingsRunCommand(relay, "upsert_provider_model", { provider: providerId, model })
            warning ||= modelChangeWarning(item)
          }
        } else {
          throw err
        }
      }
      reloadAllCatalog()
      if (warning) act.notify(warning, "warn")
      else act.notify(added > 0 ? t("Imported {1} models for \"{0}\"", [fetchModal.providerLabel || providerId, added]) : tpl`Selected models for "${fetchModal.providerLabel || providerId}" already exist; existing settings were kept`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleSaveProvider = async (payload: UpsertProviderPayload) => {
    try {
      const res = await settingsRunCommand(relay, "upsert_model_provider", payload)
      reloadAllCatalog()
      reportModelChange(res, tpl`Saved provider “${payload.id}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleDeleteProvider = async (providerId: string) => {
    try {
      const res = (await settingsRunCommand(relay, "delete_model_provider", { id: providerId })) as { deleted?: boolean } | undefined
      reloadAllCatalog()
      if (res?.deleted === false) act.notify(t("This provider comes from an environment variable or built-in directory and cannot be deleted from the config file"), "warn")
      else reportModelChange(res, tpl`Deleted provider “${providerId}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleSaveModel = async (payload: UpsertModelPayload) => {
    try {
      const res = await settingsRunCommand(relay, "upsert_provider_model", payload)
      reloadAllCatalog()
      reportModelChange(res, tpl`Saved model “${payload.model.id}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  const handleDeleteModel = async (providerId: string, modelId: string) => {
    try {
      const res = await settingsRunCommand(relay, "delete_provider_model", { provider: providerId, modelId })
      reloadAllCatalog()
      reportModelChange(res, tpl`Deleted model “${modelId}”`)
    } catch (error) {
      throw new Error(commandErrorText(error))
    }
  }

  return (
    <MobilePageBody page="model">
      <MobileGroup label={t("Default model")}>
        <MobileSelect
          label={t("Default model")}
          tooltip={t("Written together to the device’s settings.json as defaultProvider and defaultModel; only applies to new sessions.")}
          value={defaultModelKey ?? ""}
          options={modelOptions}
          groups={modelChoices.length ? modelGroups : undefined}
          disabled={writeDisabled || modelChoices.length === 0}
          onChange={(value) => {
            const choice = modelChoices.find((item) => item.key === value)
            if (choice) {
              void writer.save("defaultModel", defaultModelPatch(choice.provider, choice.modelId)).then((ok) => {
                if (ok) modelsQuery.reload()
              })
            }
          }}
        />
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

      <MobileGroup
        label={t("Provider")}
        stacked
        headerActions={
          <>
            <MobileActionButton
              title={t("Add provider")}
              leading={<Plus size={14} strokeWidth={2} aria-hidden="true" />}
              disabled={!ready}
              onClick={() => setProviderModal({ open: true, initial: null })}
            />
            <MobileActionButton
              title={t("Refresh model catalog")}
              label={modelsValue}
              hint={refreshHint}
              disabled={!ready || modelsLoading}
              onClick={reloadAllCatalog}
            />
            <MobileActionButton
              title={t("Restart Pi")}
              label={restart.running ? t("Restarting…") : restartBanner.buttonLabel}
              hint={restartBanner.description}
              disabled={restartBanner.buttonDisabled}
              onClick={restart.requestRestart}
            />
          </>
        }
      >
        {providers.length === 0 ? (
          <MobileCard>
            <MobileEmpty title={t("Provider list")} body={providersEmpty} />
          </MobileCard>
        ) : (
          <>
            {visibleProviders.length === 0 ? (
              <MobileCard>
                <MobileEmpty
                  title={t("No model providers configured yet")}
                  body={t("Click \"Add provider\" above for a custom endpoint, or expand a built-in provider to enter an API key")}
                />
              </MobileCard>
            ) : null}
            {visibleProviders.map((provider) => {
              const compactUnconfigured = isBuiltInUnconfiguredProvider(provider)
              if (compactUnconfigured) {
                return (
                  <MobileCard key={provider.id}>
                    <MobileActionRow
                      title={
                        <span className="sm-provider-head">
                          <ProviderIcon provider={provider.id} model={provider.name} size={17} style={{ color: "var(--st-text-1)" }} />
                          <span className="sm-provider-name">{provider.name}</span>
                          <MobileStatusLine tone="offline">{t("Not connected")}</MobileStatusLine>
                        </span>
                      }
                      description={
                        tpl`${provider.endpoint ? `${provider.endpoint} · ` : ""}no key configured${provider.models.length > 0 ? tpl` · ${provider.models.length} built-in models` : ""}`
                      }
                      value={t("Configure")}
                      disabled={!ready}
                      onClick={() =>
                        setProviderModal({
                          open: true,
                          initial: provider.customConfig ?? {
                            id: provider.id,
                            name: provider.name,
                            inModelsJson: false,
                            inAuthJson: false,
                            hasApiKey: provider.configured === true,
                            models: [],
                          },
                        })
                      }
                    />
                  </MobileCard>
                )
              }
              const overflow = providerModelOverflowOf(provider)
              const isExpanded = expandedProviders[provider.id] === true
              const shown = isExpanded ? provider.models : provider.models.slice(0, MODEL_PROVIDER_MODEL_LIMIT)
              return (
                <MobileCard key={provider.id}>
                  <MobileRow
                    className="sm-provider-header-row"
                    title={
                      <span className="sm-provider-head">
                        <ProviderIcon provider={provider.id} model={provider.name} size={17} style={{ color: "var(--st-text-1)" }} />
                        <span className="sm-provider-name">{provider.name}</span>
                        <MobileStatusLine tone={provider.state === "connected" ? "online" : "offline"}>
                          {provider.state === "connected" ? t("Connected") : provider.state === "disconnected" ? t("Not connected") : t("Status unknown")}
                        </MobileStatusLine>
                      </span>
                    }
                    description={
                      `${provider.endpoint ? `${provider.endpoint} · ` : ""}${provider.configured ? t("Key configured") : t("No key configured")}`
                    }
                  >
                    <span className="sm-provider-actions">
                      <MobileActionButton
                        title={t("Fetch models")}
                        label={fetchingProviderId === provider.id ? t("Fetching…") : undefined}
                        hint={t("Request the provider endpoint from the host machine to list available models")}
                        leading={<RefreshCw size={13} strokeWidth={2} aria-hidden="true" />}
                        disabled={!ready || fetchingProviderId !== null}
                        onClick={() => void handleFetchProviderModels(provider)}
                      />
                      <MobileActionButton
                        title={t("Add model")}
                        hint={t("Add a model ID under this provider")}
                        leading={<Plus size={14} strokeWidth={2} aria-hidden="true" />}
                        disabled={!ready}
                        onClick={() =>
                          setModelModal({
                            open: true,
                            providerId: provider.id,
                            providerLabel: provider.name,
                            initial: null,
                          })
                        }
                      />
                      <MobileActionButton
                        title={t("Configure")}
                        disabled={!ready}
                        onClick={() =>
                          setProviderModal({
                            open: true,
                            initial: provider.customConfig ?? {
                              id: provider.id,
                              name: provider.name,
                              inModelsJson: false,
                              inAuthJson: false,
                              hasApiKey: provider.configured === true,
                              models: [],
                            },
                          })
                        }
                      />
                    </span>
                  </MobileRow>
                  {provider.models.length === 0 && !modelsLoading && modelsConfigQuery.phase !== "loading" ? (
                    <MobileRow title={t("No models added yet")} description={t("Tap “Fetch models” or “Add model” above to add a model ID to get started")} />
                  ) : null}
                  {shown.map((model) => {
                    const perModelLevel = effectiveThinkingMap[model.key] ?? ""
                    return (
                      <MobileRow
                        key={model.key}
                        title={
                          <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
                            <ProviderIcon provider={provider.id} model={model.key || model.label} size={16} style={{ color: "var(--st-text-1)" }} />
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{model.label}</span>
                          </span>
                        }
                        description={
                          <span className="sm-inline-controls">
                            <select
                              aria-label={tpl`${model.label} thinking levels`}
                              className="sm-inline-select"
                              value={perModelLevel}
                              disabled={writeDisabled}
                              onChange={(event) => {
                                const nextVal = event.target.value as SettingsThinkingLevel | ""
                                const nextMap: Record<string, SettingsThinkingLevel | null> = { ...effectiveThinkingMap }
                                nextMap[model.key] = nextVal || null
                                void writer.save("modelThinkingLevels", modelThinkingLevelsPatch(nextMap))
                              }}
                            >
                              <option value="">Thinking · Default</option>
                              {MODEL_THINKING_LEVELS.map((lvl) => (
                                <option key={lvl} value={lvl}>
                                  Thinking · {ChineseThinking(lvl)}
                                </option>
                              ))}
                            </select>
                            {model.customModel ? (
                              <button
                                type="button"
                                className="sm-inline-btn"
                                disabled={!ready}
                                onClick={() =>
                                  setModelModal({
                                    open: true,
                                    providerId: provider.id,
                                    providerLabel: provider.name,
                                    initial: model.customModel ?? null,
                                  })
                                }
                              >{t("Edit")}</button>
                            ) : null}
                          </span>
                        }
                      >
                        <MobileSwitch
                          label={tpl`Enable ${model.label}`}
                          checked={model.enabled}
                          disabled={writeDisabled}
                          onChange={(checked) => {
                            const next = toggledEnabledModelsOf(providers, configuredEnabledModels, model.key, checked)
                            void writer.save("enabledModels", enabledModelsPatch(next))
                          }}
                        />
                      </MobileRow>
                    )
                  })}
                  {overflow > 0 ? (
                    <MobileActionBar>
                      <MobileActionButton
                        title={isExpanded ? t("Collapse model list") : tpl`Expand ${overflow} more models`}
                        ariaExpanded={isExpanded}
                        onClick={() =>
                          setExpandedProviders((prev) => ({
                            ...prev,
                            [provider.id]: !prev[provider.id],
                          }))
                        }
                      />
                    </MobileActionBar>
                  ) : null}
                </MobileCard>
              )
            })}
          </>
        )}
        {providerFold.folded.length > 0 ? (
          <MobileCard>
            <MobileActionRow
              title={providersExpanded ? t("Collapse unconfigured providers") : tpl`${providerFold.folded.length} more unconfigured providers`}
              value={providersExpanded ? t("Collapse") : t("Expand")}
              onClick={() => setProvidersExpanded((open) => !open)}
            />
          </MobileCard>
        ) : null}
      </MobileGroup>
      <SettingsPiRestartDialog viewport="phone" restart={restart} />
      <MobileSettingsWriteNote
        feedback={providerFeedback}
        fallback={
          restartBanner.title !== t("Restart Pi")
            ? `${restartBanner.title} · ${restartBanner.description}`
            : refreshHint
        }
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
      {providersQuery.phase === "error" && providersQuery.error ? (
        <MobileNote>{t("Failed to load providers:")}{providersQuery.error}</MobileNote>
      ) : null}
      {modelsQuery.phase === "error" && modelsQuery.error && lastModelsData == null ? (
        <MobileNote>{t("Failed to load model catalog:")}{modelsQuery.error}</MobileNote>
      ) : null}

      <ProviderConfigModal
        open={providerModal.open}
        initialProvider={providerModal.initial}
        onClose={() => setProviderModal({ open: false, initial: null })}
        onSave={handleSaveProvider}
        onDelete={
          providerModal.initial && (providerModal.initial.inModelsJson || providerModal.initial.inAuthJson)
            ? handleDeleteProvider
            : undefined
        }
      />
      <ModelConfigModal
        open={modelModal.open}
        providerId={modelModal.providerId}
        providerLabel={modelModal.providerLabel}
        initialModel={modelModal.initial}
        catalogModels={catalogModels}
        onClose={() => setModelModal({ open: false, providerId: "", initial: null })}
        onSave={handleSaveModel}
        onDelete={modelModal.initial ? handleDeleteModel : undefined}
      />
      <ProviderModelsFetchModal
        open={fetchModal.open}
        providerLabel={fetchModal.providerLabel}
        result={fetchModal.result}
        onClose={() => setFetchModal({ open: false, providerLabel: "", result: null })}
        onImport={handleImportFetchedModels}
      />
    </MobilePageBody>
  )
}

/** English labels for the 7 levels (aligned with pi level IDs; unknown levels display verbatim). */
function ChineseThinking(level: string): string {
  return thinkingLevelZh(level)
}
