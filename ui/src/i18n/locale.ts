export const SUPPORTED_LANGUAGES = ["en", "zh-CN", "ja", "ko", "es", "fr"] as const
export type Language = (typeof SUPPORTED_LANGUAGES)[number]
export const LANGUAGE_LABELS: Record<Language, string> = { "zh-CN": "简体中文", en: "English", ja: "日本語", ko: "한국어", es: "Español", fr: "Français" }
export const LANGUAGE_STORAGE_KEY = "pi_remote_pi_settings_v2"
export const LANGUAGE_SETTINGS_EVENT = "pi-remote:settings-prefs"

export const DEFAULT_LANGUAGE: Language = "en"

/** Use English on every device until the user saves a supported language. */
export function resolveLanguage(stored: unknown): Language {
  return SUPPORTED_LANGUAGES.find((language) => language === stored) ?? DEFAULT_LANGUAGE
}

function storedLanguage(): Language | null {
  try {
    const raw = window.localStorage.getItem(LANGUAGE_STORAGE_KEY)
    if (raw === null) return DEFAULT_LANGUAGE
    const envelope = JSON.parse(raw)
    if (envelope?.v !== 1 || !envelope.prefs || typeof envelope.prefs !== "object" || Array.isArray(envelope.prefs)) return null
    return resolveLanguage(envelope.prefs.language)
  } catch { return null }
}

export function readLanguage(): Language { return storedLanguage() ?? DEFAULT_LANGUAGE }

// Module-level option lists are localized once. Keep all surfaces in the same
// language until a saved language change reloads the app (drafts stay persisted).
const activeLanguage = readLanguage()
export function getLanguage(): Language { return activeLanguage }

export function installLanguageSync(): () => void {
  if (typeof window === "undefined") return () => {}
  document.documentElement.lang = activeLanguage
  const update = () => {
    const saved = storedLanguage()
    if (saved && saved !== activeLanguage) window.location.reload()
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
