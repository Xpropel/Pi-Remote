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

/** Import file size cap: settings JSON is normally < 100KB, so 1MB is already abnormal. */
export const SETTINGS_IMPORT_MAX_CHARS = 1_000_000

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

const KNOWN_PREF_KEYS = new Set(Object.keys(DEFAULT_SETTINGS_PREFS))

export type SettingsImportResult =
  | { ok: true; prefs: SettingsPrefs }
  | { ok: false; error: string }

/**
 * Settings file -> valid preferences.
 * Accepts either the exported envelope { v:1, prefs, updatedAt } or a bare prefs object.
 * Explicitly rejects version mismatch, zero known fields, or oversized files instead of silently applying defaults.
 */
export function parseSettingsImport(text: string): SettingsImportResult {
  if (typeof text !== "string" || text.length > SETTINGS_IMPORT_MAX_CHARS) {
    return { ok: false, error: t("File is too large to import as a settings file") }
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { ok: false, error: t("File is not valid JSON") }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: t("File contains no settings object") }
  }
  const record = raw as Record<string, unknown>
  if ("prefs" in record && "v" in record && record.v !== 1) {
    return { ok: false, error: t("Settings file version is incompatible") }
  }
  const candidate = "prefs" in record ? record.prefs : record
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, error: t("File contains no settings object") }
  }
  const keys = Object.keys(candidate as Record<string, unknown>)
  if (!keys.some((key) => KNOWN_PREF_KEYS.has(key))) {
    return { ok: false, error: t("File contains no settings to import") }
  }
  return { ok: true, prefs: normalizeSettingsPrefs(candidate) }
}

export interface ExportSessionLike {
  id?: unknown
  title?: unknown
  updatedAt?: unknown
  deviceId?: unknown
  online?: unknown
}

export interface DataExportInput {
  prefs: SettingsPrefs
  sessions: readonly ExportSessionLike[]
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
  const id = cleanText(row.id, 200)
  if (!id) return null
  const out: Record<string, string | number | boolean> = { id }
  const title = cleanText(row.title, 300)
  if (title) out.title = title
  if (typeof row.updatedAt === "number" && Number.isFinite(row.updatedAt) && row.updatedAt > 0) out.updatedAt = Math.round(row.updatedAt)
  const deviceId = cleanText(row.deviceId, 200)
  if (deviceId) out.deviceId = deviceId
  if (typeof row.online === "boolean") out.online = row.online
  return out
}

/**
 * "Export my data" payload: local prefs + session index + current session body (included only on explicit export).
 * Session rows keep allowlisted fields only; never cwd / paths / credentials / raw logs.
 */
export function buildDataExport(input: DataExportInput): DataExportFile {
  const now = typeof input.now === "number" && Number.isFinite(input.now) ? input.now : Date.now()
  const sessions = input.sessions
    .slice(0, 2000)
    .map(safeSessionRow)
    .filter((row): row is Record<string, string | number | boolean> => row != null)
  const text = typeof input.sessionText === "string" && input.sessionText.length > 0 ? input.sessionText : null
  const payload = {
    app: "Pi-Remote",
    format: "pi-remote-data.v1",
    exportedAt: new Date(now).toISOString(),
    appVersion: input.appVersion,
    settings: input.prefs,
    sessionIndex: sessions,
    session: text ? { text, truncated: input.sessionTruncated === true } : null,
  }
  const date = new Date(now)
  const stamp = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, "0")}${String(date.getDate()).padStart(2, "0")}`
  return {
    fileName: `pi-remote-data-${stamp}.json`,
    mime: "application/json",
    text: JSON.stringify(payload, null, 2),
    sessionCount: sessions.length,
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
