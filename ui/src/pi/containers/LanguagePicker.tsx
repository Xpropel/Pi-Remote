import { useState } from "react"
import { ChevronDown, Globe } from "lucide-react"
import { loadSettingsLocal, saveSettingsLocal, setSettingsPref } from "../settings/model.ts"
import { translate } from "../../i18n/index.ts"
import { getLanguage, LANGUAGE_LABELS, LANGUAGE_SETTINGS_EVENT, SUPPORTED_LANGUAGES, type Language } from "../../i18n/locale.ts"

/** Available before authentication on both phone and desktop. */
export function LanguagePicker() {
  const [error, setError] = useState(false)
  const change = (language: Language) => {
    if (language === getLanguage()) return
    try {
      const prefs = setSettingsPref(loadSettingsLocal(window.localStorage).prefs, "language", language)
      if (!saveSettingsLocal(window.localStorage, prefs)) { setError(true); return }
      window.dispatchEvent(new Event(LANGUAGE_SETTINGS_EVENT))
    } catch { setError(true) }
  }
  return (
    <div
      className="absolute right-4 z-10 flex flex-col items-end gap-1 text-sm"
      style={{ top: "calc(var(--cw-pi-safe-top, 0px) + 14px)" }}
    >
      <div className="relative inline-flex h-8 items-center rounded-full border border-solid border-(--cw-border) bg-(--cw-surface)/90 pl-2.5 pr-2 text-(length:--cw-text-sm) text-(--cw-text-2) shadow-(--cw-shadow-card) backdrop-blur-md">
        <Globe size={13} strokeWidth={1.8} aria-hidden className="pointer-events-none shrink-0 text-(--cw-pi-text-secondary)" />
        <select
          aria-label={translate("Interface language")}
          value={getLanguage()}
          onChange={(event) => change(event.target.value as Language)}
          className="cursor-pointer appearance-none bg-transparent pl-1.5 pr-5 text-(length:--cw-text-sm) font-medium text-(--cw-text) focus:outline-none"
        >
          {SUPPORTED_LANGUAGES.map((language) => (
            <option key={language} value={language}>
              {LANGUAGE_LABELS[language]}
            </option>
          ))}
        </select>
        <ChevronDown
          size={13}
          strokeWidth={1.8}
          aria-hidden
          className="pointer-events-none absolute right-2.5 shrink-0 text-(--cw-pi-text-secondary)"
        />
      </div>
      {error && (
        <span role="alert" className="text-(length:--cw-text-xs) text-(--cw-pi-error)">
          {translate("Unable to save language setting. Please allow browser storage.")}
        </span>
      )}
    </div>
  )
}
