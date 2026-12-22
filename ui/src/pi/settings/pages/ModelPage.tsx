/**
 * Settings > Model & Session.
 *
 *   ● Default model, default thinking level, show thinking, enabledModels, modelThinkingLevels, compaction.*:
 *     written to global settings.json via settings_set (room command with session, direct device command without);
 *   ● Providers and custom models (get_models_config / upsert_model_provider / delete_model_provider /
 *     upsert_provider_model / delete_provider_model): written directly to connected device models.json / auth.json;
 *   ○ New session default mode, auto-generate title for new sessions: local preferences (persisted immediately, applied on first message of new session).
 */
import { Fragment, useEffect, useMemo, useState, type CSSProperties } from "react"
import { ChevronDown, Plus, RefreshCw } from "lucide-react"
import { commandErrorText } from "@/pi/containers/cShared"
import { settingsDeviceOfflineOf } from "../model"
import { useSettings } from "../SettingsContext"
import {
  MODEL_NEW_SESSION_MODES,
  MODEL_PROVIDER_MODEL_LIMIT,
  MODEL_THINKING_LEVELS,
  MODEL_THINKING_LEVEL_LABELS,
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
} from "./modelData"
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
  settingsCommandsReady,
  settingsRunCommand,
  thinkingLevelOf,
  tokenBudgetPatch,
  type SettingsThinkingLevel,
} from "./settingsWrite.ts"
import {
  readOnlyHintOf,
  settingsFeedbackFor,
  useSettingsCommand,
  useSettingsDocument,
  useSettingsWriter,
} from "./settingsWriteHooks.ts"
import { SettingsWriteNote } from "./settingsWriteFeedback.tsx"
import { settingsPiRestartBannerOf } from "./settingsPiRestart.ts"
import { SettingsPiRestartDialog, useSettingsPiRestart } from "./useSettingsPiRestart.tsx"
import { catalogModelSpecsOf } from "./modelContextOptions.ts"
import {
  ModelConfigModal,
  ProviderConfigModal,
  ProviderModelsFetchModal,
  SettingsActionBar,
  SettingsActionButton,
  SettingsActionRow,
  SettingsGroup,
  SettingsPageTitle,
  SettingsRadioGroup,
  SettingsRow,
  SettingsSelect,
  SettingsStatusDot,
  SettingsSwitch,
  type FetchedProviderModel,
  type FetchedProviderModelsResult,
  type ModelConfigModel,
  type ModelConfigProvider,
  type UpsertModelPayload,
  type UpsertProviderPayload,
} from "../ui"
import "./model.css"
import { t, tpl } from "../../../i18n/index.ts"

/** Monospace for model names / numeric values (design .mono: 12.5px, tracking -0.01em). */
const MONO: CSSProperties = { fontFamily: "var(--st-font-mono)", fontSize: 12.5, letterSpacing: "-0.01em" }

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

function providerStateText(provider: ProviderRow): string {
  if (provider.state === "connected") return t("Connected")
  if (provider.state === "disconnected") return t("Not connected")
  return t("Status unknown")
}

function providerStateTone(provider: ProviderRow): "online" | "offline" {
  return provider.state === "connected" ? "online" : "offline"
}

function providerKeyText(provider: ProviderRow): string {
  if (provider.configured === true) return t("Key configured")
  if (provider.configured === false) return t("API key not configured")
  return t("API key status unknown")
}

function ProviderTitle({ provider }: { provider: ProviderRow }) {
  return (
    <span className="settings-model-provider" data-settings-provider={provider.id}>
      <span className="settings-model-provider-name">{provider.name}</span>
      <span className="settings-model-provider-state">
        <SettingsStatusDot tone={providerStateTone(provider)} />
        {providerStateText(provider)}
      </span>
    </span>
  )
}

function ProviderMeta({ provider }: { provider: ProviderRow }) {
  return (
    <>
      {provider.endpoint ? (
        <>{t("API endpoint ")}<span style={MONO}>{provider.endpoint}</span> ·{" "}
        </>
      ) : null}
      {providerKeyText(provider)}
    </>
  )
}

export function ModelPage() {
  const { p, prefs, act } = useSettings()
  const { relay } = p
  const ready = settingsCommandsReady(relay) && relay.browserOnline
  const deviceOffline = settingsDeviceOfflineOf(relay)
  const refreshReady = ready && !deviceOffline
  const targetKey = `${relay.selectedDeviceId ?? ""}:${relay.roomId ?? ""}`

  const settingsDoc = useSettingsDocument(relay)
  const writer = useSettingsWriter(relay)
  const providersQuery = useSettingsCommand(relay, "get_provider_auth", ready, targetKey)
  const modelsQuery = useSettingsCommand(relay, "get_available_models", ready, targetKey)
  const modelsConfigQuery = useSettingsCommand(relay, "get_models_config", ready, targetKey)

  // Keep last successfully fetched model list while refreshing (loading / error does not clear previous data).
  const [lastModels, setLastModels] = useState<{ key: string; data: unknown } | null>(null)
  useEffect(() => {
    if (modelsQuery.phase === "ready") setLastModels({ key: targetKey, data: modelsQuery.data })
  }, [modelsQuery.phase, modelsQuery.data, targetKey])
  const lastModelsData = lastModels?.key === targetKey ? lastModels.data : undefined
  const modelsData = modelsQuery.phase === "ready" ? modelsQuery.data : lastModelsData
  const modelsLoading = modelsQuery.phase === "loading"
  const modelsHint = deviceOffline
    ? t("Device is offline, so the model catalog can't be refreshed; try again when the device reconnects")
    : !ready
      ? t("Reconnect to the host to reload the model list")
      : modelsLoading
        ? t("Reading model list…")
        : modelsQuery.phase === "error"
          ? tpl`Failed to read: ${modelsQuery.error}${lastModelsData != null ? t("; still showing the last retrieved list") : ""}`
          : undefined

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

  // Write side: prefer applied returned by the latest successful save (do not re-read stale get_settings).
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
  const modelGroups = useMemo(() => defaultModelGroupsOf(providers, defaultModelKey), [providers, defaultModelKey])
  const emptyModelOptionLabel = !ready
    ? t("Not connected to host")
    : modelsLoading || (!providersSettled && !providersFailed)
      ? t("Reading configured models…")
      : providersFailed
        ? t("Could not read available models")
        : t("No configured models yet (configure a provider below first)")
  const defaultModelOptions = modelChoices.length
    ? [...(defaultModelKey ? [] : [{ value: "", label: t("Not set (fall back to pi)") }])]
    : [{ value: "", label: emptyModelOptionLabel }]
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

  const noProviderHint = !ready
    ? t("Not connected to host; cannot read providers or login status")
    : providersFailed && providers.length === 0
      ? t("Could not read providers or login status (command unavailable)")
      : !providersSettled
        ? t("Reading providers and login status…")
        : providers.length === 0
          ? t("No providers configured locally")
          : ""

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
    if (!refreshReady || fetchingProviderId) return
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
    <div className="settings-page" data-settings-page="model">
      <SettingsPageTitle title={t("Models & sessions")} />

      {/* Group 1: Default model */}
      <SettingsGroup label={t("Default model")} first>
        <SettingsSelect
          label={t("Default model")}
          tooltip={t("Written together to the device’s settings.json as defaultProvider and defaultModel; only applies to new sessions.")}
          value={defaultModelKey}
          options={defaultModelOptions}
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

      {/* Group 2: Provider and model management */}
      <SettingsGroup
        label={t("Provider")}
        headerActions={
          <>
            <SettingsActionButton
              title={t("Add provider")}
              leading={<Plus size={13} strokeWidth={1.8} aria-hidden="true" />}
              disabled={!ready}
              onClick={() => setProviderModal({ open: true, initial: null })}
            />
            <SettingsActionButton
              title={t("Refresh model catalog")}
              label={modelsLoading ? t("Reading…") : undefined}
              hint={modelsHint}
              disabled={!refreshReady || modelsLoading}
              onClick={reloadAllCatalog}
            />
            <SettingsActionButton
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
          <SettingsRow title={t("Provider list")} description={noProviderHint} status="existing">
            <span className="settings-value">—</span>
          </SettingsRow>
        ) : (
          <>
            {visibleProviders.length === 0 ? (
              <SettingsRow
                title={t("No model providers configured yet")}
                description={t("Click \"Add provider\" above for a custom endpoint, or expand the built-in catalog to enter an API key")}
              />
            ) : null}
            {visibleProviders.map((provider) => {
              const compactUnconfigured = isBuiltInUnconfiguredProvider(provider)
              if (compactUnconfigured) {
                return (
                  <SettingsActionRow
                    key={provider.id}
                    title={<ProviderTitle provider={provider} />}
                    description={
                      <>
                        <ProviderMeta provider={provider} />
                        {provider.models.length > 0 ? tpl` · ${provider.models.length} built-in models` : null}
                      </>
                    }
                    disabled={!ready}
                    value={t("Configure")}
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
                )
              }
              const overflow = providerModelOverflowOf(provider)
              const isExpanded = expandedProviders[provider.id] === true
              const shown = isExpanded ? provider.models : provider.models.slice(0, MODEL_PROVIDER_MODEL_LIMIT)
              return (
                <Fragment key={provider.id}>
                  <SettingsRow
                    className="settings-model-provider-row"
                    title={<ProviderTitle provider={provider} />}
                    description={<ProviderMeta provider={provider} />}
                  >
                    <span className="settings-model-provider-actions">
                      <SettingsActionButton
                        title={t("Fetch models")}
                        label={fetchingProviderId === provider.id ? t("Fetching…") : undefined}
                        hint={t("Request the provider endpoint from the host machine to list available models")}
                        leading={<RefreshCw size={12} strokeWidth={2} aria-hidden="true" />}
                        disabled={!refreshReady || fetchingProviderId !== null}
                        onClick={() => void handleFetchProviderModels(provider)}
                      />
                      <SettingsActionButton
                        title={t("Add model")}
                        leading={<Plus size={13} strokeWidth={2} aria-hidden="true" />}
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
                      <SettingsActionButton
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
                  </SettingsRow>
                  {provider.models.length === 0 && !modelsLoading && modelsConfigQuery.phase !== "loading" ? (
                    <SettingsRow
                      title={t("No models added yet")}
                      description={t("Click “Fetch models” or “Add model” above to add a model ID (e.g. deepseek-chat, gpt-4o) for chats and default model selection")}
                    />
                  ) : null}
                  {shown.map((model) => {
                    const perModelLevel = effectiveThinkingMap[model.key] ?? ""
                    return (
                      <SettingsRow key={model.key} title={<span style={MONO}>{model.label}</span>}>
                        <span className="settings-model-row-controls">
                          <span className="settings-select-wrap">
                            <select
                              aria-label={tpl`${model.label} thinking levels`}
                              className="settings-inline-select"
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
                              {THINKING_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  Thinking · {opt.label}
                                </option>
                              ))}
                            </select>
                            <ChevronDown size={13} strokeWidth={2} aria-hidden="true" className="settings-select-chevron" />
                          </span>
                          {model.customModel ? (
                            <button
                              type="button"
                              className="settings-inline-btn"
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
                          <SettingsSwitch
                            label={tpl`Enable ${model.label}`}
                            checked={model.enabled}
                            disabled={writeDisabled}
                            onChange={(checked) => {
                              const next = toggledEnabledModelsOf(providers, configuredEnabledModels, model.key, checked)
                              void writer.save("enabledModels", enabledModelsPatch(next))
                            }}
                          />
                        </span>
                      </SettingsRow>
                    )
                  })}
                  {overflow > 0 ? (
                    <SettingsActionBar>
                      <SettingsActionButton
                        title={isExpanded ? t("Collapse model list") : tpl`Expand ${overflow} more models`}
                        hint={isExpanded ? undefined : tpl`${provider.models.length} models total; click to view and configure them individually`}
                        ariaExpanded={isExpanded}
                        onClick={() =>
                          setExpandedProviders((prev) => ({
                            ...prev,
                            [provider.id]: !prev[provider.id],
                          }))
                        }
                      />
                    </SettingsActionBar>
                  ) : null}
                </Fragment>
              )
            })}
          </>
        )}
        {providerFold.folded.length > 0 ? (
          <SettingsActionRow
            title={providersExpanded ? t("Collapse unconfigured providers") : tpl`${providerFold.folded.length} more unconfigured providers`}
            value={providersExpanded ? t("Collapse") : t("Expand")}
            onClick={() => setProvidersExpanded((open) => !open)}
          />
        ) : null}
      </SettingsGroup>
      <SettingsWriteNote
        feedback={providerFeedback}
        fallback={
          restartBanner.title !== t("Restart Pi")
            ? `${restartBanner.title} · ${restartBanner.description}`
            : modelsHint
        }
      />
      <SettingsPiRestartDialog viewport="desktop" restart={restart} />

      {/* Group 3: Context compaction (writes compaction.*) */}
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
    </div>
  )
}
