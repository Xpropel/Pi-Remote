import { createContext, useContext } from "react"
import { t } from "../../i18n/index.ts"
import type { SettingsContextValue } from "./types.ts"

export const SettingsContext = createContext<SettingsContextValue | null>(null)

/** Single entry point for settings sub-pages; throwing outside Provider catches coding bugs rather than silently degrading. */
export function useSettings(): SettingsContextValue {
  const value = useContext(SettingsContext)
  if (!value) throw new Error(t("useSettings must be used inside <SettingsProvider>"))
  return value
}

/** Optional entry point for shared feedback/utility components; allows fallback without Provider in tests or standalone renders. */
export function useOptionalSettings(): SettingsContextValue | null {
  return useContext(SettingsContext)
}
