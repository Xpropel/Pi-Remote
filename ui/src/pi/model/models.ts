/**
 * Model menu and thinking levels (plan §7.3 model-menu, P5.5 line c; mirrors HEAD chat/dialogs.tsx ModelDialog / ThinkingDialog).
 * Pure functions, loaded directly by node --test. Driven by get_available_models / get_available_thinking_levels replies; omit missing fields (design §1.9).
 * Cost note (G12) comes from costNoteOf; omitted on older pi without tiers.
 */
import { costNoteOf } from "./costNote.ts"
import { t, tpl } from "../../i18n/index.ts"

/** Single menu row (matches components/pi/composer CModel) */
export type PiModelRow = {
  key: string
  provider: string
  modelId: string
  name: string
  /** Spec: "200k · Images" / "128k"; "" when reply lacks context window and input types */
  spec: string
  current?: boolean
  /** Unconfigured provider (in models, not in available): muted "Not configured", unselectable */
  unconfigured?: boolean
  /** Tiered input cost note (G12): e.g. "2x rate above 200k input" */
  costNote?: string
  /** Context window in tokens, when the reply carries it (redesign: variant grouping and the facts line) */
  contextWindow?: number
  /** Thinking levels this model supports, when the bridge reply carries them per model (redesign section 2.3) */
  thinkingLevels?: string[]
  /** Whether the model supports thinking at all, when the catalog says so; absent means unknown */
  reasoning?: boolean
  /** Whether the model accepts image input, when the reply carries the input list */
  supportsImage?: boolean
  /** Per-model saved or default thinking level from host settings.json (modelThinkingLevels / defaultThinkingLevel) */
  defaultThinkingLevel?: string
  /** True when the model explicitly advertises fast mode / serviceTier="fast" */
  fast?: boolean
}

/** Current model: useRelay model (id or name) + modelMeta (provider / modelId / name) */
export type PiCurrentModel = { model?: string | null; modelMeta?: { provider?: string; modelId?: string; name?: string } | null }

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

/** Compact context window string: "200k", "1M", "1.05M", "128k" */
export function contextWindowLabel(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round((n / 1000) * 10) / 10}k`
  return `${Math.round((n / 1_000_000) * 100) / 100}M`
}

/** Uppercase compact window badge for menu rows and spec cards: "128K", "200K", "300K", "1M", "1.05M" */
export function contextWindowBadge(n: number): string {
  if (n < 1000) return String(Math.round(n))
  if (n < 1_000_000) return `${Math.round((n / 1000) * 10) / 10}K`
  return `${Math.round((n / 1_000_000) * 100) / 100}M`
}

function specOf(item: Record<string, unknown>): string {
  const parts: string[] = []
  if (typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0) parts.push(contextWindowLabel(item.contextWindow))
  if (Array.isArray(item.input) && item.input.includes("image")) parts.push(t("Image sending supported"))
  return parts.join(" · ")
}

function idOf(item: Record<string, unknown>): string {
  return typeof item.modelId === "string" ? item.modelId : typeof item.id === "string" ? item.id : ""
}

function isCurrent(provider: string, modelId: string, name: string, current: PiCurrentModel): boolean {
  const meta = current.modelMeta ?? {}
  if (meta.provider && meta.modelId) return meta.provider === provider && meta.modelId === modelId
  const label = (current.model ?? "").trim()
  return !!label && (label === name || label === modelId || label === `${provider}/${modelId}`)
}

/**
 * get_available_models reply -> menu rows. Shape is `{ models: all, available: configured }` (chat/dialogs.tsx):
 * list all models in reply order; when available is non-empty, mark models outside it as unconfigured; single-list replies list unmarked.
 * Sort configured first and unconfigured after (preserving relative order): real pi 1.3 ships 1000+ built-in models
 * with user-configured ones at the tail, otherwise requiring scrolling past a thousand muted rows (lane-real F-R3; matches design model-menu mock).
 */
const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"]

/** Clamp a configured thinking level to the highest supported level <= chosen (matching Pi's runtime clamping). */
function clampThinkingToModel(chosen: string, supported: readonly string[] | undefined): string | undefined {
  if (!supported || supported.length === 0) return chosen
  if (supported.includes(chosen)) return chosen
  const idx = THINKING_ORDER.indexOf(chosen)
  if (idx < 0) return undefined
  for (let i = idx - 1; i >= 0; i--) {
    if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  }
  return supported[0]
}

/** Per-model thinking levels from a reply item; absent or malformed means the field is not carried */
function thinkingLevelsOf(item: Record<string, unknown>): string[] | undefined {
  if (!Array.isArray(item.thinkingLevels)) return undefined
  const levels = item.thinkingLevels.filter((level): level is string => typeof level === "string" && level.length > 0)
  return levels.length ? [...new Set(levels)] : undefined
}

export function modelRowsOf(data: unknown, current: PiCurrentModel = {}): PiModelRow[] {
  const rec = isRecord(data) ? data : {}
  const models = Array.isArray(rec.models) ? rec.models : []
  const available = Array.isArray(rec.available) ? rec.available : []
  const list = models.length ? models : available
  const defaultThinking = typeof rec.defaultThinkingLevel === "string" && rec.defaultThinkingLevel.trim() ? rec.defaultThinkingLevel.trim() : undefined
  const modelThinkingMap = isRecord(rec.modelThinkingLevels) ? rec.modelThinkingLevels : null
  const configured = new Set(
    available.flatMap((item) => (isRecord(item) && typeof item.provider === "string" && idOf(item) ? [`${item.provider}/${idOf(item)}`] : [])),
  )
  // Per-model thinking levels live on the available entries; when the menu lists the full
  // catalog (models), borrow the levels from the configured twin of the same model.
  const availableByKey = new Map<string, Record<string, unknown>>()
  for (const item of available) {
    if (!isRecord(item) || typeof item.provider !== "string") continue
    const modelId = idOf(item)
    if (modelId) availableByKey.set(`${item.provider}/${modelId}`, item)
  }
  const rows: PiModelRow[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!isRecord(item) || typeof item.provider !== "string") continue
    const modelId = idOf(item)
    if (!modelId) continue
    const key = `${item.provider}/${modelId}`
    if (seen.has(key)) continue
    seen.add(key)
    const name = String(item.name || modelId)
    const row: PiModelRow = { key, provider: item.provider, modelId, name, spec: specOf(item) }
    if (isCurrent(item.provider, modelId, name, current)) row.current = true
    if (models.length && available.length && !configured.has(key)) row.unconfigured = true
    const note = costNoteOf(item.cost)
    if (note) row.costNote = note
    if (typeof item.contextWindow === "number" && Number.isFinite(item.contextWindow) && item.contextWindow > 0) row.contextWindow = item.contextWindow
    const levels = thinkingLevelsOf(item) ?? (availableByKey.has(key) ? thinkingLevelsOf(availableByKey.get(key)!) : undefined)
    if (levels) row.thinkingLevels = levels
    if (typeof item.reasoning === "boolean") row.reasoning = item.reasoning
    if (Array.isArray(item.input)) row.supportsImage = item.input.includes("image")
    if (item.fast === true || item.serviceTier === "fast") row.fast = true
    if (row.reasoning !== false) {
      const rawPerModel = modelThinkingMap ? modelThinkingMap[key] ?? modelThinkingMap[modelId] : undefined
      const perModel = typeof rawPerModel === "string" && rawPerModel.trim() ? rawPerModel.trim() : undefined
      const chosen = perModel ?? defaultThinking
      const effective = chosen ? clampThinkingToModel(chosen, row.thinkingLevels) : undefined
      if (effective) {
        row.defaultThinkingLevel = effective
      }
    }
    rows.push(row)
  }
  return [...rows.filter((r) => !r.unconfigured), ...rows.filter((r) => r.unconfigured)]
}

/**
 * The device default model from a get_available_models reply (redesign section 2.5):
 * the bridge may carry `defaultModel: { provider, id }` (models.json defaultProvider /
 * defaultModel). Returns null when the field is missing or malformed -- callers must
 * hide the Auto row then, never guess a default. The display name is resolved from the
 * reply's own model entries when one matches, and falls back to the model id.
 */
export function modelDefaultOf(data: unknown): { provider: string; modelId: string; key: string; name: string } | null {
  const rec = isRecord(data) ? data : {}
  const raw = isRecord(rec.defaultModel) ? rec.defaultModel : null
  if (!raw || typeof raw.provider !== "string" || !raw.provider) return null
  const modelId = idOf(raw)
  if (!modelId) return null
  const key = `${raw.provider}/${modelId}`
  let name = modelId
  for (const list of [rec.available, rec.models]) {
    if (!Array.isArray(list)) continue
    const hit = list.find((item) => isRecord(item) && item.provider === raw.provider && idOf(item) === modelId)
    if (hit && typeof hit.name === "string" && hit.name) {
      name = hit.name
      break
    }
  }
  return { provider: raw.provider, modelId, key, name }
}

/** One rendered entry of the redesigned model menu (redesign section 2.2) */
export interface PiModelMenuEntry<T> {
  /** Stable entry key: the representative row's key */
  key: string
  /** Display name with trailing "Fast" stripped when folded as a standard/fast pair */
  displayName?: string
  /** The row the list renders for this entry */
  representative: T
  /** One row per distinct context window, ascending by size; longer than 1 only for a real variant group */
  variants: T[]
  /** True when this entry folds two or more distinct context windows of one (provider, name) group */
  hasContextVariants: boolean
  /** True when this entry folds both a standard and a Fast variant in the same provider */
  hasFastOption?: boolean
  /** True when the active representative is the Fast variant */
  isFast?: boolean
  /** Key of the opposite speed variant (standard <-> fast) for the Fast switch */
  fastToggleKey?: string
}

type ModelEntryRow = { key: string; provider?: string; modelId?: string; name: string; contextWindow?: number; current?: boolean; fast?: boolean }

function isFastModelRow(row: ModelEntryRow): boolean {
  if (row.fast === true) return true
  if (row.modelId && /[-:_]fast$/i.test(row.modelId)) return true
  return /(?:\s+|\()fast\)?$/i.test(row.name.trim())
}

function stripFastName(name: string): string {
  return name
    .trim()
    .replace(/\s*\(fast\)$/i, "")
    .replace(/\s+fast$/i, "")
    .replace(/[-:_]fast$/i, "")
    .trim()
}

function stripFastId(id: string | undefined): string {
  return (id ?? "").replace(/[-:_]fast$/i, "")
}

/**
 * Fold model rows into menu entries (redesign section 2.2, viewer-side only):
 * - rows sharing (provider, name) with two or more distinct context windows collapse
 *   into one entry whose representative is the current row when one is in the group,
 *   else the first row; the entry's variants hold one row per distinct window size.
 * - rows where a provider carries both a standard model and a matching Fast variant
 *   (fast: true, -fast id suffix, or "Fast" name suffix) fold into one entry exposing
 *   hasFastOption / isFast / fastToggleKey so the Edit panel renders a real Fast switch.
 * Rows without a context window, duplicate rows of an already-kept window size, and
 * groups with a single window size & no fast twin stay individual entries -- nothing
 * is merged on a guess. Entry order follows the first member row's position.
 */
export function modelMenuEntriesOf<T extends ModelEntryRow>(rows: readonly T[]): PiModelMenuEntry<T>[] {
  const standardByProvName = new Set<string>()
  const standardByProvId = new Map<string, string>()
  for (const row of rows) {
    if (isFastModelRow(row)) continue
    const prov = row.provider ?? ""
    const normName = stripFastName(row.name).toLowerCase()
    standardByProvName.add(`${prov}\n${normName}`)
    if (row.modelId) standardByProvId.set(`${prov}\n${row.modelId.toLowerCase()}`, row.name)
  }

  const buckets = new Map<string, { firstIndex: number; rows: T[]; baseName: string }>()
  rows.forEach((row, index) => {
    const prov = row.provider ?? ""
    let groupName = row.name
    if (isFastModelRow(row)) {
      const strippedName = stripFastName(row.name)
      const matchedById = row.modelId ? standardByProvId.get(`${prov}\n${stripFastId(row.modelId).toLowerCase()}`) : undefined
      if (matchedById) groupName = matchedById
      else if (strippedName && standardByProvName.has(`${prov}\n${strippedName.toLowerCase()}`)) groupName = strippedName
    }
    const bucketKey = `${prov}\n${groupName.toLowerCase()}`
    const bucket = buckets.get(bucketKey)
    if (bucket) bucket.rows.push(row)
    else buckets.set(bucketKey, { firstIndex: index, rows: [row], baseName: groupName })
  })

  const distinctVariantsOf = (pool: T[]): T[] => {
    const windows = [...new Set(pool.map((row) => row.contextWindow).filter((w): w is number => typeof w === "number" && w > 0))].sort((a, b) => a - b)
    if (windows.length < 2) return []
    return windows.map((windowSize) => {
      const candidates = pool.filter((row) => row.contextWindow === windowSize)
      return candidates.find((row) => row.current) ?? candidates[0]
    })
  }

  const placed: { index: number; entry: PiModelMenuEntry<T> }[] = []
  const indexOfRow = new Map<T, number>()
  rows.forEach((row, index) => indexOfRow.set(row, index))

  for (const bucket of buckets.values()) {
    const standardRows = bucket.rows.filter((row) => !isFastModelRow(row))
    const fastRows = bucket.rows.filter((row) => isFastModelRow(row))
    if (standardRows.length > 0 && fastRows.length > 0) {
      const currentRow = bucket.rows.find((row) => row.current)
      const isFast = currentRow ? fastRows.includes(currentRow) : false
      const activePool = isFast ? fastRows : standardRows
      const otherPool = isFast ? standardRows : fastRows
      const activeVariants = distinctVariantsOf(activePool)
      const representative = currentRow ?? (activeVariants[0] ?? activePool[0])
      const toggleRow =
        otherPool.find((row) => representative.contextWindow != null && row.contextWindow === representative.contextWindow) ??
        otherPool[0]
      const folded = new Set<T>([
        representative,
        ...activeVariants,
        ...otherPool.filter((row) => row === toggleRow || activeVariants.some((v) => v.contextWindow != null && v.contextWindow === row.contextWindow)),
      ])
      placed.push({
        index: bucket.firstIndex,
        entry: {
          key: representative.key,
          displayName: stripFastName(bucket.baseName) || representative.name,
          representative,
          variants: activeVariants.length >= 2 ? activeVariants : [representative],
          hasContextVariants: activeVariants.length >= 2,
          hasFastOption: true,
          isFast,
          fastToggleKey: toggleRow.key,
        },
      })
      for (const row of bucket.rows) {
        if (!folded.has(row)) {
          placed.push({
            index: indexOfRow.get(row) ?? bucket.firstIndex,
            entry: { key: row.key, representative: row, variants: [row], hasContextVariants: false },
          })
        }
      }
      continue
    }

    const variants = distinctVariantsOf(bucket.rows)
    if (variants.length >= 2) {
      const representative = variants.find((row) => row.current) ?? variants[0]
      placed.push({ index: bucket.firstIndex, entry: { key: representative.key, representative, variants, hasContextVariants: true } })
      const folded = new Set(variants)
      for (const row of bucket.rows) {
        if (!folded.has(row)) placed.push({ index: indexOfRow.get(row) ?? bucket.firstIndex, entry: { key: row.key, representative: row, variants: [row], hasContextVariants: false } })
      }
    } else {
      for (const row of bucket.rows) {
        placed.push({
          index: indexOfRow.get(row) ?? bucket.firstIndex,
          entry: { key: row.key, representative: row, variants: [row], hasContextVariants: false, ...(isFastModelRow(row) ? { isFast: true } : {}) },
        })
      }
    }
  }
  return placed.sort((a, b) => a.index - b.index).map((placedEntry) => placedEntry.entry)
}

/** Thinking options for one model's parameter panel: raw level values mapped to Chinese labels, deduplicated */
export function modelThinkingOptionsOf(levels: readonly string[] | undefined): { value: string; label: string }[] {
  if (!levels) return []
  const out: { value: string; label: string }[] = []
  for (const level of levels) {
    if (level && !out.some((option) => option.value === level)) out.push({ value: level, label: thinkingLevelZh(level) })
  }
  return out
}

/**
 * The facts line for the intro card and the phone parameter page (redesign section 2.4):
 * only facts the data carries -- context size, image input, thinking support -- joined
 * with " · ". Rows that predate the per-model fields fall back to their spec string.
 */
export function modelFactsLineOf(row: { contextWindow?: number; supportsImage?: boolean; reasoning?: boolean; spec?: string }): string {
  const parts: string[] = []
  if (typeof row.contextWindow === "number" && row.contextWindow > 0) parts.push(tpl`Context ${contextWindowLabel(row.contextWindow)}`)
  if (row.supportsImage) parts.push(t("Image input supported"))
  if (row.reasoning) parts.push(t("Thinking supported"))
  if (parts.length) return parts.join(" · ")
  return row.spec ?? ""
}

/** Unconfigured models beyond this count are folded out of the menu
 *  (F-R4); at or below it they are listed row by row as before. */
export const PI_MODEL_MENU_UNCONFIGURED_MAX = 5
/**
 * The rows the model menu actually lists (F-R4): a real pi model list is
 * the whole built-in catalog (1619 entries, only a few configured), and
 * listing all of them pushes the menu off screen.
 * - No search query: unconfigured rows up to PI_MODEL_MENU_UNCONFIGURED_MAX
 *   are listed as-is; past that only configured rows are listed and the
 *   rest are folded away (hiddenUnconfigured reports how many, for tests
 *   and diagnostics -- the menu itself renders no count line; the full
 *   catalog lives on the settings page).
 * - With a search query: every hit is listed, configured first, then the
 *   unconfigured hits (each in its original order); nothing is folded.
 * matches is the component's filter (paletteMatches: name / model id /
 * provider).
 */
export function modelMenuListOf<T extends { unconfigured?: boolean }>(
  rows: readonly T[],
  query: string,
  matches: (row: T) => boolean,
): { list: T[]; hiddenUnconfigured: number } {
  if (query.trim()) {
    const hit = rows.filter(matches)
    return { list: [...hit.filter((r) => !r.unconfigured), ...hit.filter((r) => r.unconfigured)], hiddenUnconfigured: 0 }
  }
  const unconfigured = rows.filter((r) => r.unconfigured).length
  if (unconfigured <= PI_MODEL_MENU_UNCONFIGURED_MAX) return { list: [...rows], hiddenUnconfigured: 0 }
  return { list: rows.filter((r) => !r.unconfigured), hiddenUnconfigured: unconfigured }
}
/** English thinking-level label (Off / Minimal / Low / Medium / High / XHigh / Max); unknown levels pass through verbatim */
const THINKING_LABEL: Record<string, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
}

export function thinkingLevelZh(level: string): string {
  return THINKING_LABEL[level.trim().toLowerCase()] ?? level
}

/** get_available_thinking_levels reply ({ levels: string[] } or {id|name|level}[]) -> segmented control levels */
export function thinkingSegmentsOf(data: unknown): { value: string; label: string }[] {
  if (!isRecord(data) || !Array.isArray(data.levels)) return []
  const out: { value: string; label: string }[] = []
  for (const item of data.levels) {
    const value = typeof item === "string" ? item : isRecord(item) ? String(item.id || item.name || item.level || "") : ""
    if (value && !out.some((x) => x.value === value)) out.push({ value, label: thinkingLevelZh(value) })
  }
  return out
}

/** Model selector label in composer: strip "Claude " prefix (design: Sonnet 4.5); null when no model */
export function modelPillName(current: PiCurrentModel): string | null {
  const name = (current.modelMeta?.name || current.modelMeta?.modelId || current.model || "").trim()
  if (!name) return null
  return name.replace(/^Claude\s+/i, "")
}

/**
 * Desktop ModelExplainerCard data: title, context window, two-line cost note, provider/modelId.
 * Tagline has no pi source so stays empty (§1.9). Splits cost note into two lines after threshold phrase; omits cost section when absent.
 */
export function modelExplainerOf(row: PiModelRow, contextWindow?: number | null): { title: string; tagline: string[]; context?: string; cost?: string[]; version: string[] } {
  const out: { title: string; tagline: string[]; context?: string; cost?: string[]; version: string[] } = { title: row.name, tagline: [], version: [row.key] }
  // Facts only (redesign section 2.4): window size plus the capabilities the row
  // actually carries; fields the data does not carry add nothing.
  const facts: string[] = []
  if (typeof contextWindow === "number" && contextWindow > 0) facts.push(tpl`Context window ${contextWindowLabel(contextWindow)}`)
  if (row.supportsImage) facts.push(t("Image input supported"))
  if (row.reasoning) facts.push(t("Thinking supported"))
  if (facts.length) out.context = facts.join(" · ")
  if (row.costNote) {
    const i = row.costNote.indexOf(" when ")
    if (i > 0) out.cost = [row.costNote.slice(0, i), row.costNote.slice(i + 1)]
    else out.cost = [row.costNote]
  }
  return out
}

/** Context window of a specific model from the reply (for explainer card); null if absent */
export function modelContextWindowOf(data: unknown, key: string): number | null {
  const rec = isRecord(data) ? data : {}
  const list = [...(Array.isArray(rec.models) ? rec.models : []), ...(Array.isArray(rec.available) ? rec.available : [])]
  for (const item of list) {
    if (!isRecord(item) || typeof item.provider !== "string") continue
    if (`${item.provider}/${idOf(item)}` === key && typeof item.contextWindow === "number") return item.contextWindow
  }
  return null
}
