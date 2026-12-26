/**
 * Browser-side helpers shared by Settings v2 Data & Privacy and About pages.
 *
 * Command suggestion counts are disposable. Drafts, attachments, offline
 * work, login records and other applications' caches are not. Keep exports
 * explicit and local. Never log their contents.
 */
import { SLASH_USAGE_EVENT, SLASH_USAGE_STORAGE_KEY } from "../../../chat/slashUsage.ts"
import { DEFAULT_SETTINGS_PREFS, normalizeSettingsPrefs } from "../model.ts"
import type { SettingsPrefs } from "../types.ts"
import { t, tpl } from "../../../i18n/index.ts"

export const CACHE_HINT = t("Clear command suggestion counts in this browser. Drafts, attachments and queued messages stay intact.")

/** Bound the file before reading it. A bundle can also contain the first
 * 500,000 characters of a conversation and a bounded title index. */
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024
export const MAX_EXPORT_SESSIONS = 2000

export interface CacheStorageLike {
  getItem(key: string): string | null
  removeItem(key: string): void
}

function cacheStorage(): CacheStorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

/** Count exactly the data the clear action owns. Never scan same-origin
 * CacheStorage buckets looking for names similar to the application. */
export function measureCacheBytes(storage: CacheStorageLike | null = cacheStorage()): number | null {
  if (!storage) return null
  try {
    const raw = storage.getItem(SLASH_USAGE_STORAGE_KEY)
    return raw == null ? 0 : new TextEncoder().encode(SLASH_USAGE_STORAGE_KEY + raw).length
  } catch {
    return null
  }
}

/** null means the operation could not be verified, false means empty. */
export function clearCacheStorage(storage: CacheStorageLike | null = cacheStorage()): boolean | null {
  if (!storage) return null
  try {
    if (storage.getItem(SLASH_USAGE_STORAGE_KEY) == null) return false
    storage.removeItem(SLASH_USAGE_STORAGE_KEY)
    if (storage.getItem(SLASH_USAGE_STORAGE_KEY) != null) return null
  } catch {
    return null
  }
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SLASH_USAGE_EVENT))
  return true
}

export function cacheNotice(removed: boolean | null) {
  if (removed === null) return t("Could not clear command counts. Check browser storage.")
  return removed ? t("Local cache cleared") : t("Local cache is already empty")
}

/** Cache size label: 0 -> "~0 KB"; <1MB -> KB; otherwise MB. Null (unknown) -> "—". */
export function formatCacheSize(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "—"
  if (bytes < 1024 * 1024) return tpl`About ${Math.round(bytes / 1024)} KB`
  return tpl`About ${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Only settings people can transfer without moving credentials,
 * device selectors, approval exemptions or permissions. */
export const PORTABLE_FIELDS = [
  "appearanceTheme", "accent", "fontSize", "density", "reducedMotion", "contentWidth", "uiFont", "monoFont",
  "language", "startView", "sidebarPersistentSearch", "sendKey", "autoScroll", "autoArchive", "newSessionAutoTitle",
  "notifyWaiting", "notifyError", "notifyComplete", "notifyOnlyWhenAway", "notifySound", "notifyBadge",
  "privacyMode", "retention", "usageMetric", "usageRange", "monthlyTokenBudget", "shortcuts",
] as const satisfies readonly (keyof SettingsPrefs)[]

export type PortableField = typeof PORTABLE_FIELDS[number]
export type PortablePrefs = Partial<Pick<SettingsPrefs, PortableField>>
export type SettingsImportResult =
  | { ok: true; prefs: PortablePrefs; omitted: boolean }
  | { ok: false; error: string }

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function portableSettings(prefs: SettingsPrefs) {
  const clean = normalizeSettingsPrefs(prefs)
  return Object.fromEntries(PORTABLE_FIELDS.map(key => [key, clean[key]]))
}

/** An import is a patch, never a replacement. Do not apply defaults for
 * missing fields, silently coerce values or import conversation contents. */
export function parseSettingsImport(text: string, base = DEFAULT_SETTINGS_PREFS): SettingsImportResult {
  if (typeof text !== "string" || text.length > MAX_IMPORT_BYTES) {
    return { ok: false, error: t("File is too large to import as a settings file") }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: t("File is not valid JSON") }
  }
  if (!record(raw)) return { ok: false, error: t("File contains no settings object") }
  let candidate: unknown
  if ("format" in raw || "app" in raw) {
    if (raw.app !== "Pi-Remote" || raw.format !== "pi-remote-data.v1") {
      return { ok: false, error: t("Settings file version is incompatible") }
    }
    candidate = raw.settings
  } else {
    if ("v" in raw && raw.v !== 1) return { ok: false, error: t("Settings file version is incompatible") }
    candidate = "prefs" in raw ? raw.prefs : raw
  }
  if (!record(candidate)) return { ok: false, error: t("File contains no settings object") }

  const normalized = normalizeSettingsPrefs(candidate, base)
  const prefs: PortablePrefs = {}
  const invalid = { ok: false, error: t("The file contains an invalid preference. No settings were changed.") } as const
  let omitted = Object.keys(candidate).some(key => !PORTABLE_FIELDS.some(field => field === key))
  for (const key of PORTABLE_FIELDS) {
    if (!Object.hasOwn(candidate, key)) continue
    const value = candidate[key]
    if (key === "shortcuts") {
      if (!record(value)) return invalid
      let accepted = false
      for (const [name, keys] of Object.entries(value)) {
        if (!Object.hasOwn(normalized.shortcuts, name)) {
          omitted = true
          continue
        }
        const clean = normalized.shortcuts[name as keyof SettingsPrefs["shortcuts"]]
        if (!Array.isArray(keys) || keys.length !== clean.length || keys.some((item, index) => item !== clean[index])) return invalid
        accepted = true
      }
      if (accepted) prefs.shortcuts = normalized.shortcuts
    } else {
      if (value !== normalized[key]) return invalid
      Object.assign(prefs, { [key]: value })
    }
  }
  if (!Object.keys(prefs).length) return { ok: false, error: t("File contains no settings to import") }
  return { ok: true, prefs, omitted }
}

export interface ExportSessionLike {
  id?: unknown
  title?: unknown
  updatedAt?: unknown
  deviceId?: unknown
  online?: unknown
}

export interface DataExportInput {
  prefs?: SettingsPrefs
  sessions?: readonly ExportSessionLike[]
  sessionText?: string | null
  sessionTruncated?: boolean
  appVersion: string
  now?: number
}

export interface DataExportFile {
  fileName: string
  mime: string
  text: string
  sessionCount: number
}

function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return ""
  let out = ""
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code >= 0x20 && code !== 0x7f) out += char
  }
  return out.trim().slice(0, max)
}

function safeSessionRow(row: ExportSessionLike): Record<string, string | number | boolean> | null {
  const id = row.id
  if (typeof id !== "string" || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/.test(id)) return null
  const out: Record<string, string | number | boolean> = { id }
  const title = cleanText(row.title, 300)
  if (title) out.title = title
  if (typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) && row.updatedAt > 0) out.updatedAt = Math.round(row.updatedAt)
  const deviceId = cleanText(row.deviceId, 200)
  if (deviceId && !/[\\/]/.test(deviceId)) out.deviceId = deviceId
  if (typeof row.online === "boolean") out.online = row.online
  return out
}

/** Only selected sections are written. In particular, leaving out the
 * index also leaves out device IDs, row counts and titles. */
export function buildDataExport(input: DataExportInput): DataExportFile {
  const now = typeof input.now === "number" && Number.isFinite(input.now) && Math.abs(input.now) < 8.64e15 ? input.now : Date.now()
  const rows = input.sessions?.slice(0, MAX_EXPORT_SESSIONS)
  const index = rows?.map(safeSessionRow).filter(row => row !== null)
  const text = input.sessionText
  if (!input.prefs && !index && typeof text !== "string") throw new Error(t("Choose what to export."))
  const payload = {
    app: "Pi-Remote",
    format: "pi-remote-data.v1",
    exportedAt: new Date(now).toISOString(),
    appVersion: input.appVersion,
    ...(input.prefs && { settings: portableSettings(input.prefs) }),
    ...(index && { sessionIndex: index, sessionIndexTruncated: index.length !== input.sessions?.length }),
    ...(typeof text === "string" && { session: { text, truncated: input.sessionTruncated === true } }),
  }
  const date = new Date(now)
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`
  return {
    fileName: `pi-remote-data-${stamp}.json`,
    mime: "application/json",
    text: JSON.stringify(payload, null, 2),
    sessionCount: index?.length ?? 0,
  }
}

/** Trigger browser download (explicit user action). Returns false when unavailable. */
export function downloadTextFile(fileName: string, text: string, mime = "application/json"): boolean {
  try {
    if (typeof document === "undefined" || typeof URL === "undefined" || typeof Blob === "undefined") return false
    const blob = new Blob([text], { type: `${mime};charset=utf-8` })
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement("a")
    anchor.href = url
    anchor.download = fileName
    anchor.rel = "noopener"
    anchor.style.display = "none"
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    return true
  } catch {
    return false
  }
}
