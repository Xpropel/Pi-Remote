/**
 * Browser-side helpers shared by Settings v2 Data & Privacy and About pages.
 *
 * Boundaries:
 *   - Touches **local caches only** (draft cache, command usage counts, this app's CacheStorage entries);
 *   - Never touches tokens, accounts, legacy pref keys, `pi_remote_pi_settings_v2`, or outbox (pending offline sends are not cache);
 *   - Data export runs only on explicit user click, never logs or uploads; session index keeps only id / title / timestamp / device / online state,
 *     never cwd, paths, body content, or credentials;
 *   - Pure functions (parse / pack / measure) have zero React or DOM deps and load directly in node --test.
 */
import { DEFAULT_SETTINGS_PREFS, normalizeSettingsPrefs } from "../model.ts"
import type { SettingsPrefs } from "../types.ts"
import { t, tpl } from "../../../i18n/index.ts"

/** Clearable cache keys in localStorage; excludes settings, tokens, outbox, and sidebar pins/archives. */
export const LOCAL_CACHE_KEYS = ["pi_remote_drafts_v1", "pi_remote_slash_usage_v1"] as const

/** Clearable cache keys in sessionStorage. */
export const SESSION_CACHE_KEYS = ["pi_remote_draft_images_v1", "pi_remote_tab_drafts_v1"] as const

/** Import file size cap: settings JSON is normally < 100KB, so 1MB is already abnormal. */
export const SETTINGS_IMPORT_MAX_CHARS = 1_000_000

export interface CacheStorageLike {
  getItem(key: string): string | null
  removeItem(key: string): void
}

function storageGet(storage: CacheStorageLike | null | undefined, key: string): string | null {
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

function storageRemove(storage: CacheStorageLike | null | undefined, key: string): boolean {
  if (!storage) return false
  try {
    if (storage.getItem(key) == null) return false
    storage.removeItem(key)
    return true
  } catch {
    return false
  }
}

/** Approximate UTF-8 byte length; localStorage stores UTF-16 internally, normalized to UTF-8 to match file sizes. */
function byteLength(text: string): number {
  try {
    return new TextEncoder().encode(text).length
  } catch {
    return text.length
  }
}

/** Total local cache size (excludes settings / tokens / outbox). */
export function measureCacheBytes(
  local: CacheStorageLike | null | undefined,
  session: CacheStorageLike | null | undefined,
): number {
  let total = 0
  for (const key of LOCAL_CACHE_KEYS) {
    const value = storageGet(local, key)
    if (value != null) total += byteLength(key) + byteLength(value)
  }
  for (const key of SESSION_CACHE_KEYS) {
    const value = storageGet(session, key)
    if (value != null) total += byteLength(key) + byteLength(value)
  }
  return total
}

/** Clear local caches; returns whether at least one entry was removed. */
export function clearCacheStorage(
  local: CacheStorageLike | null | undefined,
  session: CacheStorageLike | null | undefined,
): boolean {
  let removed = false
  for (const key of LOCAL_CACHE_KEYS) removed = storageRemove(local, key) || removed
  for (const key of SESSION_CACHE_KEYS) removed = storageRemove(session, key) || removed
  return removed
}

/** CacheStorage buckets owned by this app (names containing pi-remote / pi_remote); leaves other origins untouched. */
function isOwnedCacheName(name: string): boolean {
  return /pi[-_]?remote/i.test(name)
}

/** Total size of this app's CacheStorage buckets; returns 0 if unavailable (no API / read error). */
export async function measureBrowserCacheBytes(): Promise<number> {
  try {
    if (typeof caches === "undefined") return 0
    let total = 0
    for (const name of await caches.keys()) {
      if (!isOwnedCacheName(name)) continue
      const cache = await caches.open(name)
      for (const request of await cache.keys()) {
        const response = await cache.match(request)
        if (!response) continue
        total += (await response.clone().blob()).size
      }
    }
    return total
  } catch {
    return 0
  }
}

/** Delete this app's CacheStorage buckets; returns whether at least one bucket was deleted. */
export async function clearBrowserCaches(): Promise<boolean> {
  try {
    if (typeof caches === "undefined") return false
    const names = (await caches.keys()).filter(isOwnedCacheName)
    if (names.length === 0) return false
    const results = await Promise.all(names.map((name) => caches.delete(name)))
    return results.some(Boolean)
  } catch {
    // CacheStorage may be unavailable in private browsing: ignore.
    return false
  }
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
