/**
 * Model context window & max output token preset resolver for Settings › Models (ModelConfigModal).
 *
 * Priority order (honest & Pi-first):
 *   1. Pi's own live built-in model catalog (`get_available_models.models`), matching by exact
 *      (provider, id), exact id across official providers, or normalized base model id.
 *   2. Curated official model-family caps (fallback when Pi's catalog is unavailable or a proxy
 *      alias / brand-new model ID is not yet in the host's bundled catalog).
 *   3. Custom mode: when no official spec matches, offers clean common presets PLUS a "Custom..."
 *      option that reveals manual numeric entry.
 *
 * Pure TypeScript module (zero React / DOM imports) so Node tests load it directly.
 */

import { t, tpl } from "../../../i18n/index.ts"
export interface CatalogModelSpec {
  provider: string
  id: string
  name?: string
  contextWindow?: number
  maxTokens?: number
}

export interface TokenPresetOption {
  value: string
  label: string
  tokens?: number
}

export type SpecMatchSource = "pi-catalog" | "official-family" | "custom"

export interface ModelTokenOptionPlan {
  source: SpecMatchSource
  officialMax: number | null
  matchedName?: string
  allowCustom: boolean
  options: TokenPresetOption[]
}

export const CUSTOM_TOKEN_SENTINEL = "__custom__"

/** A late catalog response can add or remove presets while a number is
 * being entered. Keep the input mounted and let the user choose a preset. */
export function tokenPresetField(plan: ModelTokenOptionPlan, value: string, editing: boolean) {
  const custom = editing || !plan.options.some(option => option.value === value)
  const options = custom && !plan.allowCustom
    ? [...plan.options, { value: CUSTOM_TOKEN_SENTINEL, label: t("Custom…") }]
    : plan.options
  return {
    options,
    value: custom ? CUSTOM_TOKEN_SENTINEL : value,
    aboveReference: plan.officialMax != null && Number(value) > plan.officialMax,
  }
}

/** Known built-in / official provider IDs shipped in Pi's model registry. */
const OFFICIAL_PROVIDERS = new Set([
  "anthropic",
  "openai",
  "openai-codex",
  "google",
  "google-gemini-cli",
  "google-antigravity",
  "google-vertex",
  "amazon-bedrock",
  "azure-openai-responses",
  "deepseek",
  "xai",
  "mistral",
  "groq",
  "cerebras",
  "openrouter",
  "qwen",
  "alibaba",
  "dashscope",
  "zhipu",
  "zai",
  "moonshot",
  "minimax",
  "stepfun",
  "siliconflow",
  "huggingface",
  "github-copilot",
  "vercel-ai-gateway",
  "kimi-coding",
  "opencode",
  "meta",
  "cohere",
  "perplexity",
  "together",
  "fireworks",
  "bedrock",
  "vertex",
])

interface OfficialFamilySpec {
  pattern: RegExp
  label: string
  contextMax: number
  contextSteps?: readonly number[]
  outputMax: number
}

/** Curated official upper bounds used ONLY when Pi's live catalog has no matching model entry. */
const OFFICIAL_MODEL_FAMILIES: readonly OfficialFamilySpec[] = [
  { pattern: /^gemini-1\.5-pro/i, label: "Gemini 1.5 Pro", contextMax: 2_000_000, contextSteps: [128_000, 256_000, 1_000_000], outputMax: 8_192 },
  { pattern: /^gemini-(?:[234]|1\.5-flash|exp|pro|flash)/i, label: "Gemini", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 65_536 },
  { pattern: /^claude-(?:opus|sonnet)-[45]/i, label: "Claude 4/5", contextMax: 1_000_000, contextSteps: [128_000, 200_000, 512_000], outputMax: 64_000 },
  { pattern: /^claude-(?:3|haiku)/i, label: "Claude", contextMax: 200_000, contextSteps: [32_000, 64_000, 128_000], outputMax: 8_192 },
  { pattern: /^gpt-4\.1/i, label: "GPT-4.1", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 32_768 },
  { pattern: /^gpt-5\.[4-9]/i, label: "GPT-5", contextMax: 1_000_000, contextSteps: [128_000, 272_000, 400_000], outputMax: 128_000 },
  { pattern: /^gpt-5/i, label: "GPT-5", contextMax: 400_000, contextSteps: [128_000, 200_000, 272_000], outputMax: 128_000 },
  { pattern: /^o[134](?:[-.]|$)/i, label: "OpenAI o-series", contextMax: 200_000, contextSteps: [32_000, 64_000, 128_000], outputMax: 100_000 },
  { pattern: /^gpt-4(?:o|-turbo)/i, label: "GPT-4o", contextMax: 128_000, contextSteps: [32_000, 64_000], outputMax: 16_384 },
  { pattern: /^grok-4.*fast/i, label: "Grok 4 Fast", contextMax: 2_000_000, contextSteps: [128_000, 256_000, 1_000_000], outputMax: 64_000 },
  { pattern: /^grok-4/i, label: "Grok 4", contextMax: 256_000, contextSteps: [64_000, 128_000], outputMax: 64_000 },
  { pattern: /^grok-3/i, label: "Grok 3", contextMax: 131_072, contextSteps: [32_000, 64_000], outputMax: 32_768 },
  { pattern: /^deepseek-v4/i, label: "DeepSeek V4", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 128_000 },
  { pattern: /^deepseek/i, label: "DeepSeek", contextMax: 128_000, contextSteps: [32_000, 64_000], outputMax: 64_000 },
  { pattern: /^qwen.*(?:long|turbo|plus)/i, label: "Qwen", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 32_768 },
  { pattern: /^(?:qwen|qwq)/i, label: "Qwen", contextMax: 256_000, contextSteps: [32_000, 64_000, 128_000], outputMax: 32_768 },
  { pattern: /^glm-(?:4\.[5-9]|5)/i, label: "GLM", contextMax: 200_000, contextSteps: [64_000, 128_000], outputMax: 96_000 },
  { pattern: /^glm/i, label: "GLM", contextMax: 128_000, contextSteps: [32_000, 64_000], outputMax: 16_384 },
  { pattern: /^kimi-k2/i, label: "Kimi K2", contextMax: 256_000, contextSteps: [64_000, 128_000], outputMax: 32_768 },
  { pattern: /^(?:moonshot|kimi)/i, label: "Kimi", contextMax: 128_000, contextSteps: [32_000, 64_000], outputMax: 16_384 },
  { pattern: /^minimax-m1/i, label: "MiniMax M1", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 80_000 },
  { pattern: /^minimax/i, label: "MiniMax", contextMax: 200_000, contextSteps: [64_000, 128_000], outputMax: 64_000 },
  { pattern: /^llama-?4/i, label: "Llama 4", contextMax: 1_000_000, contextSteps: [128_000, 256_000, 512_000], outputMax: 32_768 },
  { pattern: /^llama-?3\.[123]/i, label: "Llama 3", contextMax: 128_000, contextSteps: [32_000, 64_000], outputMax: 32_768 },
  { pattern: /^(?:mistral|codestral|devstral)/i, label: "Mistral", contextMax: 256_000, contextSteps: [32_000, 64_000, 128_000], outputMax: 32_768 },
]

const STANDARD_CONTEXT_LADDER = [32_000, 64_000, 128_000, 200_000, 256_000, 512_000, 1_000_000, 2_000_000] as const
const STANDARD_OUTPUT_LADDER = [4_096, 8_192, 16_384, 32_768, 65_536, 128_000] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** Extract official/known model specs from Pi's `get_available_models` payload. */
export function catalogModelSpecsOf(modelsData: unknown): CatalogModelSpec[] {
  const rec = isRecord(modelsData) ? modelsData : null
  if (!rec) return []
  const out: CatalogModelSpec[] = []
  const seen = new Set<string>()
  for (const list of [rec.models, rec.available]) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isRecord(item)) continue
      const provider = typeof item.provider === "string" ? item.provider.trim() : ""
      const id = typeof item.modelId === "string" ? item.modelId.trim() : typeof item.id === "string" ? item.id.trim() : ""
      if (!provider || !id) continue
      const cw = typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0 ? Math.round(item.contextWindow) : undefined
      const mt = typeof item.maxTokens === "number" && Number.isFinite(item.maxTokens) && item.maxTokens > 0 ? Math.round(item.maxTokens) : undefined
      if (cw == null && mt == null) continue
      const key = `${provider}\0${id}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        provider,
        id,
        name: typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined,
        contextWindow: cw,
        maxTokens: mt,
      })
    }
  }
  return out
}

/** Normalize a model ID for cross-provider / date-suffix matching (e.g. `anthropic/claude-sonnet-4-5-20250929` -> `claude-sonnet-4-5`). */
export function normalizeModelIdForMatch(rawId: string): string {
  let s = rawId.trim().toLowerCase()
  const slash = s.lastIndexOf("/")
  if (slash >= 0 && slash < s.length - 1) s = s.slice(slash + 1)
  s = s.replace(/:(?:free|thinking|fast|extended)$/i, "")
  s = s.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2}|\d{4})$/i, "")
  s = s.replace(/-(?:latest|preview|exp|beta|thinking|fast|1m)$/i, "")
  return s.trim()
}

/** Format token count cleanly for dropdown labels (recognizes binary exact 128K/1M/2M as well as decimal). */
export function formatTokenPresetLabel(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ""
  if (tokens === 1_048_576 || tokens === 1_000_000) return "1M"
  if (tokens === 2_097_152 || tokens === 2_000_000) return "2M"
  if (tokens === 131_072 || tokens === 128_000) return "128K"
  if (tokens === 393_216 || tokens === 384_000) return "384K"
  if (tokens === 262_144 || tokens === 256_000) return "256K"
  if (tokens === 65_536 || tokens === 64_000) return "64K"
  if (tokens === 32_768 || tokens === 32_000) return "32K"
  if (tokens === 16_384 || tokens === 16_000) return "16K"
  if (tokens === 8_192 || tokens === 8_000) return "8K"
  if (tokens === 4_096 || tokens === 4_000) return "4K"
  if (tokens >= 1_000_000) {
    const m = Math.round((tokens / 1_000_000) * 100) / 100
    return `${m}M`
  }
  if (tokens >= 1_000) {
    const k = Math.round((tokens / 1_000) * 10) / 10
    return `${k}K`
  }
  return String(Math.round(tokens))
}

interface ResolvedOfficialSpec {
  source: "pi-catalog" | "official-family"
  matchedName?: string
  contextMax: number | null
  contextVariants: number[]
  outputMax: number | null
}

function matchOfficialSpec(
  modelId: string,
  providerId: string | undefined,
  catalogModels: readonly CatalogModelSpec[] | undefined,
): ResolvedOfficialSpec | null {
  const raw = modelId.trim()
  if (!raw) return null
  const lowerRaw = raw.toLowerCase()
  const norm = normalizeModelIdForMatch(raw)
  const prov = (providerId ?? "").trim().toLowerCase()
  const catalog = catalogModels ?? []

  // Tier 1: Pi's live official built-in model catalog
  if (catalog.length > 0) {
    const officialCatalog = catalog.filter((m) => OFFICIAL_PROVIDERS.has(m.provider.toLowerCase()))
    const searchPool = officialCatalog.length > 0 ? officialCatalog : catalog.filter((m) => m.provider.toLowerCase() !== prov)

    // 1a. Exact (provider, id) in official provider
    let hits = prov && OFFICIAL_PROVIDERS.has(prov)
      ? officialCatalog.filter((m) => m.provider.toLowerCase() === prov && m.id.toLowerCase() === lowerRaw)
      : []

    // 1b. Exact id across any official provider (including stripping `provider/` prefix)
    if (hits.length === 0) {
      const bareLower = lowerRaw.includes("/") ? lowerRaw.slice(lowerRaw.lastIndexOf("/") + 1) : lowerRaw
      hits = searchPool.filter((m) => {
        const mid = m.id.toLowerCase()
        const midBare = mid.includes("/") ? mid.slice(mid.lastIndexOf("/") + 1) : mid
        return mid === lowerRaw || midBare === bareLower
      })
    }

    // 1c. Include normalized siblings (e.g. `claude-opus-4-6-1m` alongside `claude-opus-4-6`)
    // so multi-window official variants contribute their full official upper bound.
    if (norm.length >= 3) {
      const siblingHits = searchPool.filter((m) => normalizeModelIdForMatch(m.id) === norm)
      if (hits.length === 0) {
        hits = siblingHits
      } else if (siblingHits.length > 0) {
        const seenHit = new Set(hits.map((h) => `${h.provider}\0${h.id}`))
        for (const sib of siblingHits) {
          const k = `${sib.provider}\0${sib.id}`
          if (!seenHit.has(k)) {
            seenHit.add(k)
            hits.push(sib)
          }
        }
      }
    }

    if (hits.length > 0) {
      const contexts = [...new Set(hits.map((h) => h.contextWindow).filter((v): v is number => typeof v === "number" && v > 0))].sort((a, b) => a - b)
      const outputs = [...new Set(hits.map((h) => h.maxTokens).filter((v): v is number => typeof v === "number" && v > 0))].sort((a, b) => a - b)
      if (contexts.length > 0 || outputs.length > 0) {
        return {
          source: "pi-catalog",
          matchedName: hits[0].name || hits[0].id,
          contextMax: contexts.length > 0 ? contexts[contexts.length - 1] : null,
          contextVariants: contexts,
          outputMax: outputs.length > 0 ? outputs[outputs.length - 1] : null,
        }
      }
    }
  }

  // Tier 2: Official model-family reference table
  const candidates = [lowerRaw.includes("/") ? lowerRaw.slice(lowerRaw.lastIndexOf("/") + 1) : lowerRaw, norm]
  for (const fam of OFFICIAL_MODEL_FAMILIES) {
    if (candidates.some((c) => fam.pattern.test(c))) {
      return {
        source: "official-family",
        matchedName: fam.label,
        contextMax: fam.contextMax,
        contextVariants: fam.contextSteps ? [...fam.contextSteps, fam.contextMax] : [fam.contextMax],
        outputMax: fam.outputMax,
      }
    }
  }

  return null
}

/** Merge ascending candidate numbers, collapsing near-duplicates (e.g. 128000 vs 131072, or 1000000 vs 1048576). */
function dedupeNearSteps(pinned: readonly number[], ladder: readonly number[], maxVal: number, preferredVal?: number | null): { steps: number[]; maxToken: number } {
  const isNear = (a: number, b: number) => Math.abs(a - b) / Math.max(a, b) < 0.12
  // Preserve an equivalent published variant. An arbitrary saved value
  // close to the catalog limit must never become the official maximum.
  const effectiveMax = preferredVal && pinned.includes(preferredVal) &&
    formatTokenPresetLabel(preferredVal) === formatTokenPresetLabel(maxVal) ? preferredVal : maxVal

  const rawPinned = [...new Set(pinned.filter((n) => n > 0 && n <= Math.max(maxVal, effectiveMax)))].sort((a, b) => b - a)
  const cleanPinned: number[] = [effectiveMax]
  for (const p of rawPinned) {
    if (!cleanPinned.some((kept) => isNear(p, kept))) cleanPinned.push(p)
  }

  const result: number[] = [...cleanPinned]
  for (const step of ladder) {
    if (step >= effectiveMax) continue
    if (result.some((kept) => isNear(step, kept))) continue
    result.push(step)
  }
  return { steps: result.sort((a, b) => a - b), maxToken: effectiveMax }
}

/**
 * Resolve Context Window dropdown options for a model.
 * - Matched to Pi catalog / official family: capped at `officialMax`, no freeform raw typing needed.
 * - Unmatched custom model: common presets + `"__custom__"` manual entry option.
 */
export function resolveModelContextOptions(input: {
  modelId: string
  providerId?: string
  catalogModels?: readonly CatalogModelSpec[]
  currentValue?: number | null
}): ModelTokenOptionPlan {
  const { modelId, providerId, catalogModels, currentValue } = input
  const spec = matchOfficialSpec(modelId, providerId, catalogModels)
  const options: TokenPresetOption[] = [{ value: "", label: t("Use default") }]

  if (spec && spec.contextMax != null) {
    const { steps, maxToken } = dedupeNearSteps(spec.contextVariants, STANDARD_CONTEXT_LADDER, spec.contextMax, currentValue)
    for (const tokens of steps) {
      const short = formatTokenPresetLabel(tokens)
      options.push({
        value: String(tokens),
        label: tokens === maxToken ? tpl`${short} (official max)` : short,
        tokens,
      })
    }
    if (typeof currentValue === "number" && currentValue > 0 && !options.some((o) => o.tokens === currentValue)) {
      options.push({
        value: String(currentValue),
        label: tpl`${formatTokenPresetLabel(currentValue) === formatTokenPresetLabel(maxToken)
          ? String(currentValue) : formatTokenPresetLabel(currentValue)} (current)`,
        tokens: currentValue,
      })
    }
    return {
      source: spec.source,
      officialMax: maxToken,
      matchedName: spec.matchedName,
      allowCustom: false,
      options,
    }
  }

  for (const tokens of STANDARD_CONTEXT_LADDER) {
    options.push({
      value: String(tokens),
      label: formatTokenPresetLabel(tokens),
      tokens,
    })
  }
  options.push({ value: CUSTOM_TOKEN_SENTINEL, label: t("Custom…") })
  return {
    source: "custom",
    officialMax: null,
    allowCustom: true,
    options,
  }
}

/**
 * Resolve Max Output Token dropdown options for a model.
 * - Matched to Pi catalog / official family: capped at `officialMax`.
 * - Unmatched custom model: common presets + `"__custom__"` manual entry option.
 */
export function resolveModelOutputOptions(input: {
  modelId: string
  providerId?: string
  catalogModels?: readonly CatalogModelSpec[]
  currentValue?: number | null
}): ModelTokenOptionPlan {
  const { modelId, providerId, catalogModels, currentValue } = input
  const spec = matchOfficialSpec(modelId, providerId, catalogModels)
  const options: TokenPresetOption[] = [{ value: "", label: t("Use default") }]

  if (spec && spec.outputMax != null) {
    const { steps, maxToken } = dedupeNearSteps([spec.outputMax], STANDARD_OUTPUT_LADDER, spec.outputMax, currentValue)
    for (const tokens of steps) {
      const short = formatTokenPresetLabel(tokens)
      options.push({
        value: String(tokens),
        label: tokens === maxToken ? tpl`${short} (official max)` : short,
        tokens,
      })
    }
    if (typeof currentValue === "number" && currentValue > 0 && !options.some((o) => o.tokens === currentValue)) {
      options.push({
        value: String(currentValue),
        label: tpl`${formatTokenPresetLabel(currentValue) === formatTokenPresetLabel(maxToken)
          ? String(currentValue) : formatTokenPresetLabel(currentValue)} (current)`,
        tokens: currentValue,
      })
    }
    return {
      source: spec.source,
      officialMax: maxToken,
      matchedName: spec.matchedName,
      allowCustom: false,
      options,
    }
  }

  for (const tokens of STANDARD_OUTPUT_LADDER) {
    options.push({
      value: String(tokens),
      label: formatTokenPresetLabel(tokens),
      tokens,
    })
  }
  options.push({ value: CUSTOM_TOKEN_SENTINEL, label: t("Custom…") })
  return {
    source: "custom",
    officialMax: null,
    allowCustom: true,
    options,
  }
}
