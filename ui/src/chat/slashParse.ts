/** Slash command draft parsing (pure functions, no React dependency, unit-test friendly). */

import { t } from "../i18n/index.ts"
export function withoutSlash(draft: string) {
  return draft.replace(/^\/[^\s]*(?:\s[\s\S]*)?$/, "").trimEnd()
}

/**
 * Parsed result preserving original casing. Besides letters/hyphens, command names allow `skill:name` (colon)
 * and digits/underscores/dots in template names: pi command names are the entire whitespace-delimited token, not just `[a-zA-Z-]`.
 */
export function parseSlashDetailed(draft: string) {
  const match = /^\/([^\s]*)(?:\s([\s\S]*))?$/.exec(draft)
  if (!match) return null
  return { name: match[1].toLowerCase(), raw: match[1], arg: match[2] !== undefined ? match[2] : null }
}

/**
 * Only match `/` at the **start of the entire input**: `"/tools command usage"` in the middle of prose is plain text;
 * a final line starting with `/` in a multiline message (e.g. quoting command docs) must not execute as a command and swallow prior text.
 */
export function parseSlash(draft: string) {
  const parsed = parseSlashDetailed(draft)
  return parsed ? { name: parsed.name, arg: parsed.arg } : null
}

/** Composer hint after a successful fork: the new branch retains the forked message; edit and send to continue from it. */
export const FORK_BACKFILL_COPY = t("This message has been moved back to the input box; edit and send it to continue from a new branch")
export const FORK_APPEND_HINT = t("Existing draft; added on a new line at the end")

/**
 * Fork prefill: put text directly into an empty draft; append on a new line if a draft already exists.
 * `appended` in the return value controls whether to show an "appended" hint.
 */
export function mergeForkDraft(current: string, incoming: string): { text: string; appended: boolean } {
  const draft = typeof current === "string" ? current : ""
  // Preserve indentation, intentional trailing newlines and any text the
  // user typed while the new branch was being prepared.
  const text = typeof incoming === "string" ? incoming : ""
  if (!text.trim()) return { text: draft, appended: false }
  if (!draft) return { text, appended: false }
  if (draft === text || draft.endsWith("\n" + text)) return { text: draft, appended: false }
  return { text: draft + (draft.endsWith("\n") ? "" : "\n") + text, appended: true }
}

/** Executable resource commands from `get_commands` (extension commands / prompt templates / skills). */
export type ResourceCommand = {
  name: string
  description: string
  source: string
  executable: boolean
}

const RESOURCE_SOURCES = new Set(["extension", "prompt", "skill"])

export function resourceSourceLabel(source: string): string {
  if (source === "extension") return t("Extension commands")
  if (source === "prompt") return t("Templates")
  if (source === "skill") return t("Skills")
  return source || t("Resources")
}

/** Built-in commands are not in `get_commands`; even if source=builtin (or kind=builtin) appears, treat as info only and do not execute. */
export function isExecutableResource(source: unknown, kind?: unknown): boolean {
  if (typeof kind === "string" && kind.trim().toLowerCase() === "builtin") return false
  return typeof source === "string" && RESOURCE_SOURCES.has(source.trim().toLowerCase())
}

/** Normalize a `get_commands` response into a menu-ready list: deduplicate, drop malformed entries, and preserve original casing. */
export function parseResourceCommands(data: unknown): ResourceCommand[] {
  const raw =
    data && typeof data === "object" && Array.isArray((data as { commands?: unknown }).commands)
      ? ((data as { commands: unknown[] }).commands)
      : []
  const seen = new Set<string>()
  const out: ResourceCommand[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === "string" ? rec.name.trim().replace(/^\/+/, "") : ""
    if (!name || /\s/.test(name)) continue
    const key = name.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const source = typeof rec.source === "string" ? rec.source.trim().toLowerCase() : ""
    const kind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : ""
    // Built-in commands are outside `get_commands` semantics; skip even if an old/new host mixes them in.
    if (source === "builtin" || kind === "builtin") continue
    out.push({
      name,
      description: typeof rec.description === "string" ? rec.description.trim() : "",
      source,
      executable: isExecutableResource(source, kind),
    })
  }
  return out
}

/**
 * Exact command name match in the list (case-sensitive first, then case-insensitive fallback).
 * Full name only: `/review extra` has name `review`; prefixes do not match, unknown names return null, and normal prose never triggers.
 */
export function matchResourceCommand(commands: readonly ResourceCommand[] | unknown, rawName: unknown): ResourceCommand | null {
  if (!Array.isArray(commands) || typeof rawName !== "string") return null
  const name = rawName.trim().replace(/^\/+/, "")
  if (!name) return null
  const list = commands as ResourceCommand[]
  const exact = list.find((item) => item && item.name === name)
  if (exact) return exact
  const folded = name.toLowerCase()
  return list.find((item) => item && item.name.toLowerCase() === folded) ?? null
}

/** Execute using the canonical list name (pi is case-sensitive); keep args verbatim (quotes, $1, etc. are expanded by the host). */
export function resourceCommandText(name: unknown, arg: unknown): string {
  const clean = typeof name === "string" ? name.trim().replace(/^\/+/, "") : ""
  if (!clean) return ""
  const rest = typeof arg === "string" ? arg : ""
  return rest ? `/${clean} ${rest}` : `/${clean}`
}

/**
 * Frame params for resource command execution: sent via `prompt` asking pi to expand templates/skills (`expandPromptTemplates`).
 * Only explicitly selected list commands reach this path; plain prose never sets this flag.
 * While busy, queues per the composer delivery mode; extensions that do not recognize this param treat it as `steer`.
 */
export function resourceExecArgs(text: string, options?: { busy?: boolean; followUp?: boolean }): Record<string, unknown> {
  const args: Record<string, unknown> = { message: text, expandPromptTemplates: true }
  if (options?.busy) args.streamingBehavior = options.followUp ? "followUp" : "steer"
  return args
}

/**
 * Exact thinking-level match. Trim `written`; compare case-insensitively only against non-empty strings in `levels`.
 * Returns the original string from the list on match (first item if tied). Prefixes do not match; returns null on miss.
 */
export function matchThinkingLevel(levels: unknown, written: unknown): string | null {
  if (typeof written !== "string" || !Array.isArray(levels)) return null
  const needle = written.trim().toLowerCase()
  if (!needle) return null
  for (const item of levels) {
    if (typeof item !== "string" || item.length === 0) continue
    if (item.toLowerCase() === needle) return item
  }
  return null
}

type ModelIdentity = { provider: string; modelId: string; name: string }

function modelIdentity(item: unknown): ModelIdentity | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null
  const rec = item as Record<string, unknown>
  if (typeof rec.provider !== "string" || rec.provider.length === 0) return null
  const modelId =
    typeof rec.modelId === "string" && rec.modelId.length > 0
      ? rec.modelId
      : typeof rec.id === "string" && rec.id.length > 0
        ? rec.id
        : ""
  if (!modelId) return null
  const name = typeof rec.name === "string" && rec.name.length > 0 ? rec.name : ""
  return { provider: rec.provider, modelId, name }
}

/**
 * Exact model match. Trim `written`; return null if empty or `models` is not an array.
 * Only object entries count: non-empty string `provider`, model id from non-empty `modelId` else non-empty `id`.
 * Comparison is case-insensitive; returns original `provider` and model id. Display names and prefixes do not match.
 * First compare full `provider/modelId`: return if unique, return null (without checking bare id) if >1 match.
 * If 0 matches and `written` contains `/`, split on the first `/` only, trim both sides, require both non-empty, and compare separately; return if unique, null if >1.
 * Finally compare bare model id against full `written`: return if unique, else null.
 */
export function matchExactModel(models: unknown, written: unknown): { provider: string; modelId: string } | null {
  if (typeof written !== "string" || !Array.isArray(models)) return null
  const needle = written.trim()
  if (!needle) return null
  const folded = needle.toLowerCase()
  const entries: { provider: string; modelId: string }[] = []
  for (const item of models) {
    const id = modelIdentity(item)
    if (id) entries.push({ provider: id.provider, modelId: id.modelId })
  }
  const full = entries.filter((entry) => `${entry.provider}/${entry.modelId}`.toLowerCase() === folded)
  if (full.length === 1) return full[0]
  if (full.length > 1) return null
  if (needle.includes("/")) {
    const cut = needle.indexOf("/")
    const provider = needle.slice(0, cut).trim()
    const modelId = needle.slice(cut + 1).trim()
    if (provider && modelId) {
      const split = entries.filter(
        (entry) => entry.provider.toLowerCase() === provider.toLowerCase() && entry.modelId.toLowerCase() === modelId.toLowerCase(),
      )
      if (split.length === 1) return split[0]
      if (split.length > 1) return null
    }
  }
  const bare = entries.filter((entry) => entry.modelId.toLowerCase() === folded)
  if (bare.length === 1) return bare[0]
  return null
}

function modelSearchText(item: unknown): string | null {
  const id = modelIdentity(item)
  if (!id) return null
  let text = `${id.provider} ${id.provider}/${id.modelId} ${id.provider} ${id.modelId}`
  if (id.name) text += ` ${id.name}`
  return text.toLowerCase()
}

function isSearchBoundary(ch: string): boolean {
  return /\s/.test(ch) || ch === "-" || ch === "_" || ch === "." || ch === "/" || ch === ":"
}

/** Left-to-right subsequence match of a lowercase term in lowercase text: indexOf takes the first match after the previous one. Returns score or null. */
function scoreModelWord(haystack: string, word: string): number | null {
  if (!word || word.length > haystack.length) return null
  let from = 0
  let prev = -1
  let consecutive = 0
  let score = 0
  for (let i = 0; i < word.length; i++) {
    const pos = haystack.indexOf(word[i]!, from)
    if (pos < 0) return null
    if (prev >= 0 && pos === prev + 1) {
      consecutive += 1
      score -= consecutive * 5
    } else {
      consecutive = 0
      if (prev >= 0) score += (pos - prev - 1) * 2
    }
    if (pos === 0 || isSearchBoundary(haystack[pos - 1]!)) score -= 10
    score += pos * 0.1
    prev = pos
    from = pos + 1
  }
  if (word === haystack) score -= 100
  return score
}

export const SLASH_GROUP_FREQUENT = t("Common")
export const SLASH_GROUP_RESOURCES = t("Resource commands")

/** A menu section for empty-query browsing; sections with title === null render no header (primary built-in group). */
export type SlashBrowseGroup<T> = { title: string | null; rows: T[] }

function slashRowKey(name: string): string {
  return name.replace(/^\/+/, "").toLowerCase()
}

/**
 * Empty-query browsing groups (P3-5): split built-in and resource commands into "Frequent / Built-in / Resource commands".
 *  - Frequent: pick rows in `usageOrder` (sorted by frequency/recency), mixing built-in and resource commands;
 *    pulled rows are removed from their original group to avoid duplicates; capped at `frequentLimit`; omitted if empty.
 *  - Built-in precedence matches prose matching: resource commands colliding with built-in names are excluded from both resource and frequent groups.
 *  - Resource group carries the "Resource commands" header; built-in primary group has no header to preserve the flat look.
 * Names in `usageOrder` absent from the current list (other rooms, deleted commands) are silently skipped.
 */
export function groupSlashBrowse<T extends { name: string }>(
  builtins: readonly T[],
  resources: readonly T[],
  usageOrder: readonly string[],
  frequentLimit: number,
): SlashBrowseGroup<T>[] {
  const builtinKeys = new Set(builtins.map((row) => slashRowKey(row.name)))
  const taken = new Set<string>()
  const frequent: T[] = []
  for (const raw of usageOrder) {
    if (frequent.length >= Math.max(0, frequentLimit)) break
    const key = typeof raw === "string" ? slashRowKey(raw) : ""
    if (!key || taken.has(key)) continue
    const builtin = builtins.find((row) => slashRowKey(row.name) === key)
    if (builtin) {
      frequent.push(builtin)
      taken.add(key)
      continue
    }
    if (builtinKeys.has(key)) continue
    const resource = resources.find((row) => slashRowKey(row.name) === key)
    if (resource) {
      frequent.push(resource)
      taken.add(key)
    }
  }
  const restBuiltins = builtins.filter((row) => !taken.has(slashRowKey(row.name)))
  const restResources = resources.filter((row) => {
    const key = slashRowKey(row.name)
    return !taken.has(key) && !builtinKeys.has(key)
  })
  const groups: SlashBrowseGroup<T>[] = []
  if (frequent.length) groups.push({ title: SLASH_GROUP_FREQUENT, rows: frequent })
  if (restBuiltins.length) groups.push({ title: null, rows: restBuiltins })
  if (restResources.length) groups.push({ title: SLASH_GROUP_RESOURCES, rows: restResources })
  return groups
}

/** Swap halves when a whole token is letters followed by digits, or digits followed by letters. */
function swapAlphaNumWord(word: string): string | null {
  const lettersThenDigits = /^([a-z]+)(\d+)$/.exec(word)
  if (lettersThenDigits) return lettersThenDigits[2] + lettersThenDigits[1]
  const digitsThenLetters = /^(\d+)([a-z]+)$/.exec(word)
  if (digitsThenLetters) return digitsThenLetters[2] + digitsThenLetters[1]
  return null
}

function scoreModelQueryWord(haystack: string, word: string): number | null {
  const direct = scoreModelWord(haystack, word)
  if (direct != null) return direct
  const swapped = swapAlphaNumWord(word)
  if (!swapped) return null
  const again = scoreModelWord(haystack, swapped)
  if (again == null) return null
  return again + 5
}

/**
 * Filter models by picker search query. Returns original order if `query` is not a string, empty after trim, or yields no tokens split by whitespace/`/`.
 * Search text is "provider provider/modelId provider modelId", appending display name if non-empty.
 * Every token must match; lower score sorts first, ties preserve original order.
 */
export function filterModelsBySelectorQuery<T>(models: readonly T[] | unknown, query: unknown): T[] {
  if (!Array.isArray(models)) return []
  const list = models as T[]
  if (typeof query !== "string" || !query.trim()) return list
  const words = query
    .trim()
    .split(/[\s/]+/)
    .map((word) => word.toLowerCase())
    .filter((word) => word.length > 0)
  if (words.length === 0) return list
  const ranked: { item: T; score: number; index: number }[] = []
  list.forEach((item, index) => {
    const text = modelSearchText(item)
    if (text == null) return
    let score = 0
    for (const word of words) {
      const part = scoreModelQueryWord(text, word)
      if (part == null) return
      score += part
    }
    ranked.push({ item, score, index })
  })
  ranked.sort((a, b) => a.score - b.score || a.index - b.index)
  return ranked.map((row) => row.item)
}
