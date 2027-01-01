export const SUPPORTED_LANGUAGES = ["en", "zh-CN", "ja", "ko", "es", "fr"] as const
export type Language = (typeof SUPPORTED_LANGUAGES)[number]
export const LANGUAGE_LABELS: Record<Language, string> = { "zh-CN": "简体中文", en: "English", ja: "日本語", ko: "한국어", es: "Español", fr: "Français" }
export const LANGUAGE_STORAGE_KEY = "pi_remote_pi_settings_v2"
export const LANGUAGE_SETTINGS_EVENT = "pi-remote:settings-prefs"

export const DEFAULT_LANGUAGE: Language = "en"

/** Normalize a BCP-47 or POSIX locale tag to a supported app language, or null if unsupported. */
export function matchLanguageTag(tag: unknown): Language | null {
  if (typeof tag !== "string") return null
  const primary = tag.trim().toLowerCase().replace(/_/g, "-").split("-")[0]
  if (primary === "zh") return "zh-CN"
  if (primary === "ja") return "ja"
  if (primary === "ko") return "ko"
  if (primary === "es") return "es"
  if (primary === "fr") return "fr"
  if (primary === "en") return "en"
  return null
}

/** Detect the best supported language from navigator.languages (in order), then navigator.language, else English. */
export function detectSystemLanguage(nav?: { languages?: readonly unknown[]; language?: unknown } | null): Language {
  try {
    const source = nav === undefined ? (typeof navigator !== "undefined" ? navigator : null) : nav
    if (!source) return DEFAULT_LANGUAGE
    if (Array.isArray(source.languages)) {
      for (const entry of source.languages) {
        const matched = matchLanguageTag(entry)
        if (matched) return matched
      }
    }
    return matchLanguageTag(source.language) ?? DEFAULT_LANGUAGE
  } catch {
    return DEFAULT_LANGUAGE
  }
}

function savedLanguage(stored: unknown): Language | null {
  return typeof stored === "string"
    ? (SUPPORTED_LANGUAGES.find((language) => language === stored) ?? null)
    : null
}

/** A new installation and an explicit reset both start in English. */
export function resolveLanguage(stored: unknown): Language {
  return savedLanguage(stored) ?? DEFAULT_LANGUAGE
}

function storedLanguage(): Language | null | undefined {
  try {
    if (typeof window === "undefined") return undefined
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
    if (raw === null) return null
    const envelope = JSON.parse(raw)
    if (envelope?.v !== 1 || !envelope.prefs || typeof envelope.prefs !== "object" || Array.isArray(envelope.prefs)) return null
    return savedLanguage(envelope.prefs.language)
  } catch { return undefined }
}

export function readLanguage(): Language { return resolveLanguage(storedLanguage()) }

/** A recognition fallback can follow the device independently of first paint. */
export function readSpeechLanguage(): Language { return storedLanguage() ?? detectSystemLanguage() }

// Module-level option lists are localized once. Keep all surfaces in the same
// language until a saved language change reloads the app (drafts stay persisted).
const activeLanguage = readLanguage()
export function getLanguage(): Language { return activeLanguage }

export function installLanguageSync(): () => void {
  if (typeof window === "undefined") return () => {}
  document.documentElement.lang = activeLanguage
  const update = () => {
    const saved = storedLanguage()
    if (saved === undefined) return
    if (resolveLanguage(saved) !== activeLanguage) window.location.reload()
  }
  const storage = (event: StorageEvent) => {
    if (event.key === LANGUAGE_STORAGE_KEY || event.key === null) update()
  }
  window.addEventListener(LANGUAGE_SETTINGS_EVENT, update)
  window.addEventListener("storage", storage)
  return () => {
    window.removeEventListener(LANGUAGE_SETTINGS_EVENT, update)
    window.removeEventListener("storage", storage)
  }
}
