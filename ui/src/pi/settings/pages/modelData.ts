/**
 * Settings > Models & Sessions · pure data adapters (no React / DOM / side effects), tested with node --test.
 *
 * Design book §4 four groups: Default model / Providers / Context compaction / New session.
 * Read side uses existing read-only commands (Appendix A):
 *   profile.read         default model / default thinking level / hideThinkingBlock / modelThinkingLevels / compaction.*
 *   get_provider_auth    provider list and login state (no secrets)
 *   get_available_models models per provider + auth-available list (Model.baseUrl provides endpoint)
 *   get_state            autoCompactionEnabled
 * Write side is handled elsewhere; this module only formats values for read-only display.
 *
 * Missing fields return null (UI shows "-"), never substituting session values or invented defaults.
 */
import { localizeServerMessage } from "../../../i18n/serverMessages.ts"
import { t, tpl } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* Thinking levels                                                    */
/* ------------------------------------------------------------------ */

/** pi's seven levels (docs/settings.md §Model and thinking): pi reports supported levels per model; this only maps labels. */
export const MODEL_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type ModelThinkingLevel = (typeof MODEL_THINKING_LEVELS)[number]

export const MODEL_THINKING_LEVEL_LABELS: Record<ModelThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

/** Helper text under the "Default thinking level" row. */
export const MODEL_THINKING_LEVELS_COPY = t("Seven levels: Off / Minimal / Low / Medium / High / XHigh / Max")

export function thinkingLevelLabelOf(value: unknown): string | null {
  if (typeof value !== "string" || !Object.hasOwn(MODEL_THINKING_LEVEL_LABELS, value)) return null
  return (MODEL_THINKING_LEVEL_LABELS as Record<string, string>)[value] ?? null
}

/* ------------------------------------------------------------------ */
/* Settings response                                                  */
/* ------------------------------------------------------------------ */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function pathValue(record: Record<string, unknown> | null, path: readonly string[]): unknown {
  let current: unknown = record
  for (const key of path) {
    const node = asRecord(current)
    if (!node) return undefined
    current = node[key]
  }
  return current
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

/** profile.read returns either { settings } or a bare settings object; accept both. */
export function settingsRecordOf(value: unknown): Record<string, unknown> {
  const outer = asRecord(value)
  if (!outer) return {}
  return asRecord(outer.settings) ?? outer
}

/** pi compaction defaults (docs/settings.md §Compaction), used only when read-only rows fail to fetch values. */
export const MODEL_COMPACTION_DEFAULTS = { reserveTokens: 16384, keepRecentTokens: 20000 } as const

export interface ModelSettingsView {
  defaultModel: string | null
  defaultProvider: string | null
  /** Mapped thinking level label (Off / Minimal / ... / Max), or null if unavailable. */
  defaultThinkingLevel: string | null
  /** Show thinking process = !hideThinkingBlock (pi defaults false, i.e. shown). */
  showThinking: boolean
  reserveTokens: number | null
  keepRecentTokens: number | null
  /** "provider/modelId" -> level label, used for the provider card's thinking column. */
  modelThinkingLevels: Record<string, string>
}

export function modelSettingsOf(value: unknown): ModelSettingsView {
  const record = settingsRecordOf(value)
  const levels = asRecord(pathValue(record, ["modelThinkingLevels"]))
  const modelThinkingLevels: Record<string, string> = {}
  if (levels) {
    for (const [key, level] of Object.entries(levels)) {
      const label = thinkingLevelLabelOf(level)
      if (label) modelThinkingLevels[key] = label
    }
  }
  return {
    defaultModel: nonEmptyString(pathValue(record, ["defaultModel"])),
    defaultProvider: nonEmptyString(pathValue(record, ["defaultProvider"])),
    defaultThinkingLevel: thinkingLevelLabelOf(pathValue(record, ["defaultThinkingLevel"])),
    showThinking: pathValue(record, ["hideThinkingBlock"]) !== true,
    reserveTokens: nonNegativeNumber(pathValue(record, ["compaction", "reserveTokens"])),
    keepRecentTokens: nonNegativeNumber(pathValue(record, ["compaction", "keepRecentTokens"])),
    modelThinkingLevels,
  }
}

/* ------------------------------------------------------------------ */
/* Providers and models                                               */
/* ------------------------------------------------------------------ */

export type ModelProviderState = "connected" | "disconnected" | "unknown"

export interface ModelConfigModelData {
  id: string
  name?: string
  api?: string
  baseUrl?: string
  reasoning?: boolean
  input?: string[]
  contextWindow?: number
  maxTokens?: number
  headerKeys?: string[]
}

export interface ModelConfigProviderData {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  authHeader?: boolean
  headerKeys?: string[]
  inModelsJson: boolean
  inAuthJson: boolean
  hasApiKey: boolean
  apiKeySource?: string | null
  apiKeyHint?: string | null
  models: ModelConfigModelData[]
}

export interface ModelRow {
  /** provider/modelId, matching modelThinkingLevels keys. */
  key: string
  provider: string
  modelId: string
  /** Monospace model name shown in left column (matches design using modelId). */
  label: string
  /** Human-readable display name (from get_available_models / models.json), if available. */
  name?: string | null
  /** Thinking level label; null if unset (never fabricated). */
  thinking: string | null
  /** Auth-available = enabled (pi available list), or listed in enabledModels allow-list. */
  enabled: boolean
  /** Model definition from models.json (present if editable/deletable in settings). */
  customModel?: ModelConfigModelData | null
}

export interface ProviderRow {
  id: string
  name: string
  state: ModelProviderState
  /** Endpoint with protocol and trailing slash stripped, e.g. api.stepfun.com/v1. */
  endpoint: string | null
  /** Whether API key is configured; null if unknown. */
  configured: boolean | null
  models: ModelRow[]
  /** Provider details from get_models_config for pre-filling the edit dialog. */
  customConfig?: ModelConfigProviderData | null
}

export function modelsConfigOf(value: unknown): ModelConfigProviderData[] {
  const record = asRecord(value)
  const list = Array.isArray(record?.providers) ? record.providers : []
  const out: ModelConfigProviderData[] = []
  for (const item of list) {
    const prov = asRecord(item)
    if (!prov) continue
    const id = nonEmptyString(prov.id)
    if (!id) continue
    const rawModels = Array.isArray(prov.models) ? prov.models : []
    const models: ModelConfigModelData[] = []
    for (const rawM of rawModels) {
      const m = asRecord(rawM)
      if (!m) continue
      const mid = modelIdOf(m)
      if (!mid) continue
      const parsed: ModelConfigModelData = { id: mid }
      const mName = nonEmptyString(m.name)
      if (mName) parsed.name = mName
      const mApi = nonEmptyString(m.api)
      if (mApi) parsed.api = mApi
      const mBase = nonEmptyString(m.baseUrl)
      if (mBase) parsed.baseUrl = mBase
      if (typeof m.reasoning === "boolean") parsed.reasoning = m.reasoning
      if (Array.isArray(m.input)) parsed.input = m.input.filter((x): x is string => typeof x === "string")
      if (typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)) parsed.contextWindow = m.contextWindow
      if (typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens)) parsed.maxTokens = m.maxTokens
      if (Array.isArray(m.headerKeys)) parsed.headerKeys = m.headerKeys.filter((x): x is string => typeof x === "string")
      models.push(parsed)
    }
    const cfg: ModelConfigProviderData = {
      id,
      inModelsJson: prov.inModelsJson === true,
      inAuthJson: prov.inAuthJson === true,
      hasApiKey: prov.hasApiKey === true,
      models,
    }
    const pName = nonEmptyString(prov.name)
    if (pName) cfg.name = pName
    const pBase = nonEmptyString(prov.baseUrl)
    if (pBase) cfg.baseUrl = pBase
    const pApi = nonEmptyString(prov.api)
    if (pApi) cfg.api = pApi
    if (typeof prov.authHeader === "boolean") cfg.authHeader = prov.authHeader
    if (Array.isArray(prov.headerKeys)) cfg.headerKeys = prov.headerKeys.filter((x): x is string => typeof x === "string")
    const source = nonEmptyString(prov.apiKeySource)
    if (source) cfg.apiKeySource = source
    const hint = nonEmptyString(prov.apiKeyHint)
    if (hint) cfg.apiKeyHint = localizeServerMessage(hint)
    out.push(cfg)
  }
  return out
}

/** "https://api.stepfun.com/v1/" -> "api.stepfun.com/v1" (endpoint display format). */
export function endpointLabelOf(value: unknown): string | null {
  const raw = nonEmptyString(value)
  if (!raw) return null
  return raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "")
}

function modelIdOf(value: Record<string, unknown>): string | null {
  return nonEmptyString(value.id) ?? nonEmptyString(value.modelId)
}

interface RawModel {
  provider: string
  modelId: string
  key: string
  name?: string | null
  baseUrl: string | null
}

function modelsOf(value: unknown): RawModel[] {
  const record = asRecord(value)
  const list = Array.isArray(record?.models) ? record.models : []
  const rows: RawModel[] = []
  for (const item of list) {
    const model = asRecord(item)
    if (!model) continue
    const provider = nonEmptyString(model.provider)
    const modelId = modelIdOf(model)
    if (!provider || !modelId) continue
    rows.push({
      provider,
      modelId,
      key: `${provider}/${modelId}`,
      name: nonEmptyString(model.name),
      baseUrl: nonEmptyString(model.baseUrl),
    })
  }
  return rows
}

/** Key set for get_available_models.available; returns null when field is absent. */
function availableKeysOf(value: unknown): Set<string> | null {
  const record = asRecord(value)
  if (!Array.isArray(record?.available)) return null
  const keys = new Set<string>()
  for (const item of record.available) {
    const model = asRecord(item)
    if (!model) continue
    const provider = nonEmptyString(model.provider)
    const modelId = modelIdOf(model)
    if (provider && modelId) keys.add(`${provider}/${modelId}`)
  }
  return keys
}

interface RawAuthProvider {
  id: string
  name: string | null
  configured: boolean | null
}

function authProvidersOf(value: unknown): RawAuthProvider[] {
  const record = asRecord(value)
  const list = Array.isArray(record?.providers) ? record.providers : []
  const rows: RawAuthProvider[] = []
  for (const item of list) {
    const provider = asRecord(item)
    if (!provider) continue
    const id = nonEmptyString(provider.id)
    if (!id) continue
    rows.push({
      id,
      name: nonEmptyString(provider.displayName) ?? nonEmptyString(provider.name),
      configured: typeof provider.configured === "boolean" ? provider.configured : null,
    })
  }
  return rows
}

/**
 * Provider card data: keeps get_provider_auth order, then appends providers found only in the model list.
 * Connection state strictly trusts `configured` (true/false); missing means unknown (never guesses "connected").
 */
export function providerRowsOf(
  authData: unknown,
  modelsData: unknown,
  modelThinkingLevels: Record<string, string> = {},
  modelsConfigData?: unknown,
  enabledModels?: readonly string[] | null,
): ProviderRow[] {
  const authProviders = authProvidersOf(authData)
  const models = modelsOf(modelsData)
  const configProviders = modelsConfigOf(modelsConfigData)
  const available = availableKeysOf(modelsData)
  const authById = new Map(authProviders.map((provider) => [provider.id, provider]))
  const configById = new Map(configProviders.map((provider) => [provider.id, provider]))
  const enabledSet = Array.isArray(enabledModels) ? new Set(enabledModels) : null

  const ids: string[] = authProviders.map((provider) => provider.id)
  for (const model of models) {
    if (!ids.includes(model.provider)) ids.push(model.provider)
  }
  for (const cfg of configProviders) {
    if (!ids.includes(cfg.id)) ids.push(cfg.id)
  }

  return ids.map((id) => {
    const auth = authById.get(id) ?? null
    const config = configById.get(id) ?? null
    const ownFromAvailable = models.filter((model) => model.provider === id)
    const mergedModels: RawModel[] = [...ownFromAvailable]
    const seenModelIds = new Set(ownFromAvailable.map((m) => m.modelId))
    const customModelById = new Map<string, ModelConfigModelData>()
    if (config) {
      for (const cm of config.models) {
        customModelById.set(cm.id, cm)
        if (!seenModelIds.has(cm.id)) {
          seenModelIds.add(cm.id)
          mergedModels.push({
            provider: id,
            modelId: cm.id,
            key: `${id}/${cm.id}`,
            name: cm.name ?? null,
            baseUrl: cm.baseUrl ?? config.baseUrl ?? null,
          })
        }
      }
    }
    const configured = auth ? auth.configured : config ? config.hasApiKey : null
    const modelRows: ModelRow[] = mergedModels.map((model) => {
      const customModel = customModelById.get(model.modelId)
      const enabled = enabledSet
        ? enabledSet.has(model.key) || enabledSet.has(model.modelId)
        : available
          ? available.has(model.key) || Boolean(customModel && config?.hasApiKey)
          : true
      const displayName = model.name ?? customModel?.name ?? null
      const row: ModelRow = {
        key: model.key,
        provider: model.provider,
        modelId: model.modelId,
        label: model.modelId,
        ...(displayName ? { name: displayName } : {}),
        thinking: modelThinkingLevels[model.key] ?? null,
        enabled,
      }
      if (customModel) row.customModel = customModel
      return row
    })
    const row: ProviderRow = {
      id,
      name: auth?.name ?? config?.name ?? id,
      state: configured === null ? "unknown" : configured ? "connected" : "disconnected",
      endpoint: endpointLabelOf(mergedModels.find((model) => model.baseUrl)?.baseUrl ?? config?.baseUrl ?? null),
      configured,
      models: modelRows,
    }
    if (config) row.customConfig = config
    return row
  })
}

export type ModelCycle =
  | { kind: "all" }
  | { kind: "rules" }
  | { kind: "selected"; entries: readonly string[]; keys: ReadonlySet<string> }

/** Pi treats an empty scope as all available models. It resolves patterns,
 * short names and optional thinking suffixes against the installed runtime.
 * A filtered catalog page cannot expand those rules into matching IDs. */
export function modelCycleOf(configured: readonly string[] | null): ModelCycle {
  if (!configured?.length) return { kind: "all" }
  const keys = new Set<string>()
  for (const entry of configured) {
    const slash = entry.indexOf("/")
    const colon = entry.lastIndexOf(":")
    if (slash <= 0 || slash === entry.length - 1 || entry.includes("*") || entry.includes("?") || entry.includes("[") ||
        (colon > slash && thinkingLevelLabelOf(entry.slice(colon + 1)))) {
      return { kind: "rules" }
    }
    keys.add(entry.toLowerCase())
  }
  return { kind: "selected", entries: configured, keys }
}

export function toggledEnabledModelsOf(
  providers: readonly ProviderRow[],
  configured: readonly string[] | null,
  targetKey: string,
  nextOn: boolean,
): string[] {
  const base = configured?.length
    ? configured
    : providers.flatMap(provider => provider.models.filter(model => model.enabled).map(model => model.key))
  const key = targetKey.toLowerCase()
  if (nextOn) return base.some(entry => entry.toLowerCase() === key) ? [...base] : [...base, targetKey]
  const slash = key.indexOf("/")
  // A qualified reference can also be the ID portion of another model.
  // Only an unqualified entry may stand for the bare model ID.
  const bare = slash > 0 && slash === key.lastIndexOf("/") ? key.slice(slash + 1) : undefined
  return base.filter(entry => {
    const saved = entry.toLowerCase()
    return saved !== key && saved !== bare
  })
}

/** Don't fold unconfigured providers when fewer than this count (folding only keeps dozens of built-in empty providers manageable). */
export const MODEL_PROVIDER_FOLD_MIN = 4

/**
 * Default provider card display: folds entries flagged by `unconfigured` into a "N more" row, leaving the rest visible.
 * Does not fold when nothing is primary or too few are unconfigured.
 */
export function providerFoldOf<T>(providers: readonly T[], unconfigured: (provider: T) => boolean): { primary: T[]; folded: T[] } {
  const primary = providers.filter((provider) => !unconfigured(provider))
  const folded = providers.filter(unconfigured)
  if (primary.length === 0 || folded.length < MODEL_PROVIDER_FOLD_MIN) return { primary: [...providers], folded: [] }
  return { primary, folded }
}

/** Whether the provider has explicit user configuration in models.json or auth.json. */
export function hasUserProviderConfig(provider: ProviderRow): boolean {
  return Boolean(provider.customConfig?.inModelsJson || provider.customConfig?.inAuthJson)
}

/** Built-in catalog provider without user config or auth (foldable regardless of count so settings stay uncluttered). */
export function isBuiltInUnconfiguredProvider(provider: ProviderRow): boolean {
  if (hasUserProviderConfig(provider)) return false
  return (
    provider.state === "disconnected" ||
    (provider.state === "unknown" && provider.models.length > 0 && provider.models.every((model) => !model.enabled))
  )
}

/**
 * Split and sort Providers section on the Models page:
 * - Connected or explicitly user-configured providers appear first;
 * - Unknown-state providers with enabled models follow;
 * - Built-in unconfigured providers (>= MODEL_PROVIDER_FOLD_MIN) fold into "N more unconfigured providers",
 *   even when primary.length === 0, so dozens of empty built-ins aren't expanded at once.
 */
export function splitSettingsProviders(providers: readonly ProviderRow[]): { primary: ProviderRow[]; folded: ProviderRow[] } {
  const primaryRaw = providers.filter((provider) => !isBuiltInUnconfiguredProvider(provider))
  const folded = providers.filter(isBuiltInUnconfiguredProvider)
  const primary = [...primaryRaw].sort((a, b) => {
    const aPriority = a.state === "connected" || hasUserProviderConfig(a) ? 0 : 1
    const bPriority = b.state === "connected" || hasUserProviderConfig(b) ? 0 : 1
    return aPriority - bPriority
  })
  if (folded.length < MODEL_PROVIDER_FOLD_MIN) return { primary: [...primary, ...folded], folded: [] }
  return { primary, folded }
}

/** Default-model dropdown only lists configured/enabled provider models. */
export function isProviderModelSelectable(provider: ProviderRow, model: ModelRow): boolean {
  return provider.configured !== false && model.enabled
}

function duplicateDisplayNamesOf(models: readonly { name?: string | null }[]): Set<string> {
  const counts = new Map<string, number>()
  for (const model of models) {
    const displayName = typeof model.name === "string" && model.name.trim() ? model.name.trim().toLowerCase() : ""
    if (!displayName) continue
    counts.set(displayName, (counts.get(displayName) ?? 0) + 1)
  }
  const dupes = new Set<string>()
  for (const [name, count] of counts) {
    if (count > 1) dupes.add(name)
  }
  return dupes
}

/** Default-model option label: prefer human-readable name, appending `(modelId)` to disambiguate duplicates. */
export function defaultModelOptionLabelOf(
  model: { modelId: string; label: string; name?: string | null },
  duplicateNames?: ReadonlySet<string>,
): string {
  const displayName = typeof model.name === "string" && model.name.trim() ? model.name.trim() : ""
  if (!displayName || displayName.toLowerCase() === model.modelId.toLowerCase()) {
    return model.label || model.modelId
  }
  if (duplicateNames?.has(displayName.toLowerCase())) {
    return `${displayName} (${model.modelId})`
  }
  return displayName
}

export interface DefaultModelChoice {
  key: string
  provider: string
  modelId: string
  label: string
}

/** Collect selectable configured models; if the saved settings.json default isn't among them, prepend it alone. */
export function configuredModelChoicesOf(
  providers: readonly ProviderRow[],
  defaultProvider: string | null,
  defaultModel: string | null,
): DefaultModelChoice[] {
  const choices: DefaultModelChoice[] = []
  const seen = new Set<string>()
  for (const provider of providers) {
    const selectable = provider.models.filter((model) => isProviderModelSelectable(provider, model))
    if (!selectable.length) continue
    const dupes = duplicateDisplayNamesOf(selectable)
    for (const model of selectable) {
      if (seen.has(model.key)) continue
      seen.add(model.key)
      choices.push({
        key: model.key,
        provider: model.provider,
        modelId: model.modelId,
        label: defaultModelOptionLabelOf(model, dupes),
      })
    }
  }
  const currentKey = defaultProvider && defaultModel ? `${defaultProvider}/${defaultModel}` : ""
  if (currentKey && !seen.has(currentKey)) {
    let matchedModel: ModelRow | null = null
    for (const provider of providers) {
      const hit = provider.models.find((model) => model.key === currentKey)
      if (hit) {
        matchedModel = hit
        break
      }
    }
    choices.unshift({
      key: currentKey,
      provider: defaultProvider!,
      modelId: defaultModel!,
      label: matchedModel ? defaultModelOptionLabelOf(matchedModel) : currentKey,
    })
  }
  return choices
}

export interface DefaultModelGroup {
  label: string
  options: { value: string; label: string }[]
}

/**
 * Grouped default-model options: only configured/available models grouped by provider with readable names;
 * if the saved defaultProvider/defaultModel isn't selectable (e.g. removed or missing credentials),
 * prepend only that saved entry instead of losing selection or dumping thousands of unconfigured models.
 */
export function defaultModelGroupsOf(providers: readonly ProviderRow[], currentKey: string): DefaultModelGroup[] {
  const groups: DefaultModelGroup[] = []
  const seen = new Set<string>()
  for (const provider of providers) {
    const selectable = provider.models.filter((model) => isProviderModelSelectable(provider, model))
    if (!selectable.length) continue
    const dupes = duplicateDisplayNamesOf(selectable)
    const options = selectable
      .filter((model) => !seen.has(model.key))
      .map((model) => {
        seen.add(model.key)
        return { value: model.key, label: defaultModelOptionLabelOf(model, dupes) }
      })
    if (!options.length) continue
    groups.push({ label: provider.name, options })
  }
  if (currentKey && !seen.has(currentKey)) {
    let matchedProvider: ProviderRow | null = null
    let matchedModel: ModelRow | null = null
    for (const provider of providers) {
      const hit = provider.models.find((model) => model.key === currentKey)
      if (hit) {
        matchedProvider = provider
        matchedModel = hit
        break
      }
    }
    const groupLabel = matchedProvider
      ? matchedProvider.configured === false
        ? tpl`${matchedProvider.name} (currently saved · credentials not configured)`
        : matchedProvider.name
      : currentKey.split("/")[0] || currentKey
    groups.unshift({
      label: groupLabel,
      options: [{ value: currentKey, label: matchedModel ? defaultModelOptionLabelOf(matchedModel) : currentKey }],
    })
  }
  return groups
}

/** Show only the first N models on a provider card (one per row); remaining count appears on its own line. */
export const MODEL_PROVIDER_MODEL_LIMIT = 3

export function providerModelOverflowOf(provider: ProviderRow): number {
  return Math.max(0, provider.models.length - MODEL_PROVIDER_MODEL_LIMIT)
}

/* ------------------------------------------------------------------ */
/* Status and values                                                  */
/* ------------------------------------------------------------------ */

/** get_state.autoCompactionEnabled; returns null if unreadable (UI falls back to pi default true with badge). */
export function autoCompactionOf(value: unknown): boolean | null {
  const record = asRecord(value)
  return record && typeof record.autoCompactionEnabled === "boolean" ? record.autoCompactionEnabled : null
}

/** Thousands separator (16,384 / 20,000), locale-independent. */
export function tokenCountLabel(value: number | null): string {
  if (value === null) return "—"
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/* ------------------------------------------------------------------ */
/* New session                                                        */
/* ------------------------------------------------------------------ */

export const MODEL_NEW_SESSION_MODES = [
  { value: "agent", label: "Agent" },
  { value: "ask", label: t("Ask only") },
] as const

export type ModelNewSessionMode = (typeof MODEL_NEW_SESSION_MODES)[number]["value"]

/**
 * Default mode in design is Agent. pi 1.3's settings schema (schemas/settings.schema.json) has no
 * default new-session mode field, so this returns a read-only default rather than claiming a host value.
 */
export const MODEL_NEW_SESSION_DEFAULT: ModelNewSessionMode = "agent"

/* ------------------------------------------------------------------ */
/* Provider config payload builder                                    */
/* ------------------------------------------------------------------ */

/** A disk change and a running model registry refresh have separate results. */
export function modelChangeWarning(response: unknown): string {
  const result = settingsRecordOf(response)
  if (result.ok !== true) return t("Could not confirm the change. Reload the model list before retrying.")
  if (result.refreshError) return t("Saved. Pi could not reload the model list. Check the configuration on the computer.")
  return result.restartRequired === true ? t("Saved. Restart Pi to reload the model list.") : ""
}

/** Snapshot of the editable fields rendered when the dialog opened. */
export type OriginalProviderFields = Pick<ModelConfigProviderData, "id" | "name" | "baseUrl" | "api" | "authHeader">
export interface BuildUpsertProviderInput {
  original?: OriginalProviderFields | null
  isEdit: boolean
  inModelsJson: boolean
  id: string
  name: string
  baseUrl: string
  api: string
  apiTouched: boolean
  authHeader: boolean
  authHeaderTouched: boolean
  apiKey: string
  clearApiKey: boolean
}

export interface UpsertProviderPayloadShape {
  id: string
  name?: string
  baseUrl?: string
  api?: string
  apiKey?: string
  clearApiKey?: boolean
  authHeader?: boolean
}

/**
 * Build `upsert_model_provider` request payload:
 * - When editing/adding a built-in provider with only an API key (no baseUrl / name / api / explicit authHeader change),
 *   omit authHeader and default api so the backend updates `auth.json` instead of writing a partial `models.json` entry.
 */
export function buildUpsertProviderPayload(input: BuildUpsertProviderInput): UpsertProviderPayloadShape {
  const id = input.id.trim()
  const name = input.name.trim()
  const baseUrl = input.baseUrl.trim()
  const apiKey = input.apiKey.trim()
  const effectiveApi = input.isEdit ? input.api : baseUrl || name || input.apiTouched ? input.api : ""
  const isModelsConfig = Boolean(input.inModelsJson || baseUrl || name || effectiveApi || input.authHeaderTouched)
  const keyPart = apiKey ? { apiKey } : input.clearApiKey ? { clearApiKey: true } : {}

  if (input.isEdit && input.original) {
    // A blank field can also mean a hidden URL or an inherited default.
    // Omit unchanged fields so a key update cannot clear or override them.
    const original = input.original
    const initialName = original.name && original.name !== original.id ? original.name : ""
    return {
      id,
      ...(initialName !== name ? { name } : {}),
      ...((original.baseUrl ?? "") !== baseUrl ? { baseUrl } : {}),
      ...(input.apiTouched && (original.api ?? "") !== effectiveApi ? { api: effectiveApi } : {}),
      ...(input.authHeaderTouched && original.authHeader !== input.authHeader ? { authHeader: input.authHeader } : {}),
      ...keyPart,
    }
  }
  if (!isModelsConfig) {
    return { id, ...keyPart }
  }
  const includeAuthHeader = Boolean(input.inModelsJson || input.authHeaderTouched || baseUrl || effectiveApi)
  return {
    id,
    ...(input.isEdit
      ? { name, baseUrl, api: effectiveApi }
      : {
          ...(name ? { name } : {}),
          ...(baseUrl ? { baseUrl } : {}),
          ...(effectiveApi ? { api: effectiveApi } : {}),
        }),
    ...(includeAuthHeader ? { authHeader: input.authHeader } : {}),
    ...keyPart,
  }
}
