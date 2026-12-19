/**
 * Mobile settings · pure data derivation (no React, no DOM; directly loadable via node --test).
 *
 * Covers three areas:
 *   1. 26-week calendar (heatmap) and day-key arithmetic;
 *   2. Permissive parsing of `get_settings` / `get_provider_auth` / `get_mcp_servers` / `get_commands` responses
 *      (missing host fields yield empty arrays / null so pages fall back to defaults without faking saved values);
 *   3. Minor display formatting (cache size, connection status).
 *
 * Strict rule: unreadable means absent -- never invent values or guess objects from strings.
 */

/* ------------------------------------------------------------------ */
/* Day keys / 26-week heatmap                                           */
/* ------------------------------------------------------------------ */

import { t } from "../../../i18n/index.ts"
const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/

/** Valid calendar day key (YYYY-MM-DD, real calendar date; rejects rollover like Feb 31). */
export function isDayKey(value: unknown): value is string {
  if (typeof value !== "string") return false
  const match = DAY_KEY_RE.exec(value)
  if (!match) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  if (month < 1 || month > 12 || day < 1) return false
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function dayKeyFromUtc(date: Date): string {
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`
}

/** Day key +/- n days (UTC math to avoid DST issues). */
export function addDayKeys(dayKey: string, delta: number): string {
  if (!isDayKey(dayKey)) return dayKey
  const [year, month, day] = dayKey.split("-").map(Number)
  const next = new Date(Date.UTC(year, month - 1, day) + Math.trunc(delta) * 86_400_000)
  return dayKeyFromUtc(next)
}

/** Day of week: 0=Sun ... 6=Sat; returns NaN for invalid day keys. */
export function weekdayOf(dayKey: string): number {
  if (!isDayKey(dayKey)) return Number.NaN
  const [year, month, day] = dayKey.split("-").map(Number)
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

/**
 * Recent N-week heatmap window: starts on the Sunday (weeks-1) weeks before anchor's week,
 * returning a weeks x 7 matrix (columns = weeks, rows = Sun->Sat, including future dates after today).
 * Phone passes 26; desktop usage page computes its own 52-week window.
 */
export function heatmapWeekDates(anchorDayKey: string, weeks = 26): string[][] {
  const anchor = isDayKey(anchorDayKey) ? anchorDayKey : dayKeyFromUtc(new Date())
  const count = Math.max(1, Math.trunc(weeks))
  const weekday = weekdayOf(anchor)
  const currentSunday = addDayKeys(anchor, -weekday)
  const firstSunday = addDayKeys(currentSunday, -(count - 1) * 7)
  const columns: string[][] = []
  for (let week = 0; week < count; week += 1) {
    const weekStart = addDayKeys(firstSunday, week * 7)
    const days: string[] = []
    for (let day = 0; day < 7; day += 1) days.push(addDayKeys(weekStart, day))
    columns.push(days)
  }
  return columns
}

/* ------------------------------------------------------------------ */
/* Permissive get_settings / get_state parsing                          */
/* ------------------------------------------------------------------ */

type Loose = Record<string, unknown>

function recordOf(value: unknown): Loose | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Loose) : null
}

/** Settings object from `get_settings` (`{settings}` or the object directly). */
export function hostSettingsOf(data: unknown): Loose {
  const record = recordOf(data)
  if (!record) return {}
  return recordOf(record.settings) ?? record
}

/** Dot-path lookup; returns undefined if any intermediate level is not an object. */
export function settingAt(source: unknown, path: string): unknown {
  let current: unknown = source
  for (const key of path.split(".")) {
    const record = recordOf(current)
    if (!record || !(key in record)) return undefined
    current = record[key]
  }
  return current
}

/** First non-empty string/number across candidate paths (converts numbers to strings); returns fallback if none. */
export function settingText(source: unknown, paths: readonly string[], fallback = "—"): string {
  for (const path of paths) {
    const value = settingAt(source, path)
    if (typeof value === "string" && value.trim()) return value.trim()
    if (typeof value === "number" && Number.isFinite(value)) return String(value)
  }
  return fallback
}

/** First boolean across candidate paths; returns fallback if none. */
export function settingBool(source: unknown, paths: readonly string[], fallback: boolean): boolean {
  for (const path of paths) {
    const value = settingAt(source, path)
    if (typeof value === "boolean") return value
  }
  return fallback
}

/** First finite non-negative number across candidate paths; returns null if none (never fakes 0 for missing). */
export function settingNumber(source: unknown, paths: readonly string[]): number | null {
  for (const path of paths) {
    const value = settingAt(source, path)
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value
  }
  return null
}

/** List fields (packages / extensions etc.): accepts strings or objects with `name`, returning deduplicated string array. */
export function nameListAt(source: unknown, paths: readonly string[]): string[] {
  for (const path of paths) {
    const value = settingAt(source, path)
    if (!Array.isArray(value)) continue
    const names = value.flatMap((item) => {
      if (typeof item === "string" && item.trim()) return [item.trim()]
      const record = recordOf(item)
      if (!record) return []
      for (const key of ["name", "id", "package"]) {
        const name = record[key]
        if (typeof name === "string" && name.trim()) return [name.trim()]
      }
      return []
    })
    return [...new Set(names)]
  }
  return []
}

/** `get_available_models.models` -> selectable default models (`provider/modelId` pairs). */
export interface MobileModelChoice {
  key: string
  provider: string
  modelId: string
  label: string
}

export function modelChoicesOf(data: unknown): MobileModelChoice[] {
  const record = recordOf(data)
  const list = Array.isArray(record?.available) ? record.available : Array.isArray(record?.models) ? record.models : []
  const seen = new Set<string>()
  const choices: MobileModelChoice[] = []
  for (const item of list) {
    const row = recordOf(item)
    if (!row) continue
    const provider = typeof row.provider === "string" ? row.provider.trim() : ""
    const modelId =
      typeof row.id === "string" && row.id.trim()
        ? row.id.trim()
        : typeof row.modelId === "string" && row.modelId.trim()
          ? row.modelId.trim()
          : ""
    if (!provider || !modelId) continue
    const key = `${provider}/${modelId}`
    if (seen.has(key)) continue
    seen.add(key)
    const displayName = typeof row.name === "string" && row.name.trim() ? row.name.trim() : modelId
    choices.push({ key, provider, modelId, label: displayName })
  }
  return choices
}

export interface MobileModelGroup {
  label: string
  options: { value: string; label: string }[]
}

/**
 * Grouped default-model options for phone: includes only models from configured providers (excludes providers with `configured === false`),
 * grouped by provider without mixing in unconfigured built-in catalog entries.
 */
export function modelGroupsOf(choices: readonly MobileModelChoice[], providers: readonly MobileProviderRow[]): MobileModelGroup[] {
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  const groups: MobileModelGroup[] = []
  const index = new Map<string, MobileModelGroup>()
  for (const choice of choices) {
    const row = byId.get(choice.provider)
    if (row && !row.configured) continue
    let group = index.get(choice.provider)
    if (!group) {
      const name = row?.name ?? choice.provider
      group = { label: name, options: [] }
      index.set(choice.provider, group)
      groups.push(group)
    }
    group.options.push({ value: choice.key, label: choice.label })
  }
  return groups
}

/** Default model key (`provider/model`) in `get_settings`; null if either part is missing. */
export function defaultModelKeyOf(settings: unknown): string | null {
  const provider = settingText(settings, ["defaultProvider"], "")
  const model = settingText(settings, ["defaultModel"], "")
  return provider && model ? `${provider}/${model}` : null
}

/** `modelThinkingLevels` -> per-model default thinking level (read-only; names and levels come from host settings). */
export function modelThinkingRowsOf(source: unknown): { model: string; level: string }[] {
  const value = settingAt(source, "modelThinkingLevels")
  const record = recordOf(value)
  if (!record) return []
  return Object.entries(record).flatMap(([model, level]) => {
    if (!model.trim() || typeof level !== "string" || !level.trim()) return []
    return [{ model: model.trim(), level: level.trim() }]
  })
}

/* ------------------------------------------------------------------ */
/* Host read-only lists                                                 */
/* ------------------------------------------------------------------ */

export interface MobileProviderRow {
  id: string
  name: string
  connected: boolean
  configured: boolean
  models: number
  authSource: string | null
}

function numberAt(record: Loose, keys: readonly string[]): number {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value)
  }
  return 0
}

/** `get_provider_auth` -> provider rows (no secrets; reads only id / displayName / configured / authSource / models). */
export function providersOf(data: unknown): MobileProviderRow[] {
  const record = recordOf(data)
  const list = Array.isArray(record?.providers) ? record.providers : []
  return list.flatMap((item) => {
    const row = recordOf(item)
    if (!row) return []
    const id = typeof row.id === "string" ? row.id.trim() : ""
    if (!id) return []
    const displayName = typeof row.displayName === "string" && row.displayName.trim() ? row.displayName.trim() : id
    const configured = row.configured === true || row.connected === true
    return [
      {
        id,
        name: displayName,
        connected: row.connected === true || configured,
        configured,
        models: numberAt(row, ["models", "modelCount"]),
        authSource: typeof row.authSource === "string" && row.authSource.trim() ? row.authSource.trim() : null,
      },
    ]
  })
}

/** Known values of pi `getProviderAuthStatus().source`; unknown values display verbatim. */
const AUTH_SOURCE_LABELS: Record<string, string> = {
  stored: t("Login saved"),
  runtime: t("Passed at runtime"),
  environment: t("Environment variables"),
  models_json_key: "models.json",
  models_json_command: t("models.json command"),
  fallback: t("Provided by extension"),
}

export function authSourceLabelOf(source: string): string {
  return AUTH_SOURCE_LABELS[source] ?? source
}

export interface MobileMcpRow {
  name: string
  connected: boolean
  enabled: boolean
  transport: string | null
  exposure: string | null
  toolCount: number
}

/** Available model count from `get_available_models` (prefers `available`; falls back to `models`). */
export function availableModelCountOf(data: unknown): number {
  const record = recordOf(data)
  if (Array.isArray(record?.available)) return record.available.length
  return Array.isArray(record?.models) ? record.models.length : 0
}

/** `get_mcp_servers` -> MCP rows (read-only; does not edit config). */
export function mcpServersOf(data: unknown): MobileMcpRow[] {
  const record = recordOf(data)
  const list = Array.isArray(record?.servers) ? record.servers : []
  return list.flatMap((item) => {
    const row = recordOf(item)
    if (!row) return []
    const name = typeof row.name === "string" ? row.name.trim() : typeof row.id === "string" ? row.id.trim() : ""
    if (!name) return []
    return [
      {
        name,
        connected: row.connected === true,
        enabled: row.enabled !== false,
        transport: typeof row.transport === "string" && row.transport.trim() ? row.transport.trim() : null,
        exposure: typeof row.exposure === "string" && row.exposure.trim() ? row.exposure.trim() : null,
        toolCount: numberAt(row, ["toolCount", "tools"]),
      },
    ]
  })
}

export interface MobileCommandRow {
  name: string
  description: string
  source: string
  /** Real `disable-model-invocation` frontmatter field from skill file (manual invoke only). */
  manualOnly: boolean
}

/** `get_commands` -> command rows; `kind` filters `source` (skill / prompt, case-insensitive). */
export function commandsOf(data: unknown, kind?: "skill" | "prompt"): MobileCommandRow[] {
  const record = recordOf(data)
  const list = Array.isArray(record?.commands) ? record.commands : []
  const rows = list.flatMap((item) => {
    const row = recordOf(item)
    if (!row) return []
    const name = typeof row.name === "string" ? row.name.trim() : ""
    if (!name) return []
    const source = typeof row.source === "string" ? row.source.trim() : ""
    const sourceInfo = recordOf(row.sourceInfo)
    const manualOnly =
      row.manualOnly === true ||
      row.disableModelInvocation === true ||
      sourceInfo?.disableModelInvocation === true ||
      sourceInfo?.["disable-model-invocation"] === true
    return [
      {
        name,
        description: typeof row.description === "string" ? row.description.trim() : "",
        source,
        manualOnly,
      },
    ]
  })
  if (!kind) return rows
  return rows.filter((row) => row.source.toLowerCase().includes(kind))
}

/* ------------------------------------------------------------------ */
/* Display helpers                                                      */
/* ------------------------------------------------------------------ */

/** Honest local cache size display (measures localStorage string bytes only, not host session disk usage). */
export function cacheSizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB"
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** Total UTF-16 byte estimate of localStorage keys and values (2 bytes per code unit). */
export function localStorageBytesOf(storage: { length: number; key(index: number): string | null; getItem(key: string): string | null } | null | undefined): number {
  if (!storage) return 0
  let total = 0
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index)
    if (!key) continue
    const value = storage.getItem(key)
    total += (key.length + (value?.length ?? 0)) * 2
  }
  return total
}

/** One-line connection status summary. */
export function connectionLabel(input: { authed?: boolean; browserOnline?: boolean }): string {
  if (input.browserOnline === false) return t("Browser offline")
  return input.authed === true ? t("Connected") : t("Not connected")
}
