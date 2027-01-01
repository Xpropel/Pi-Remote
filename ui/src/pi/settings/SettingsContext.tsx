import { useMemo, type ReactNode } from "react"
import { SettingsContext } from "./useSettings.ts"
import type { SettingsContextValue } from "./types.ts"

export interface SettingsProviderProps extends SettingsContextValue {
  children: ReactNode
}

export function SettingsProvider({ p, theme, page, setPage, prefs, act, children }: SettingsProviderProps) {
  const value = useMemo<SettingsContextValue>(
    () => ({ p, theme, page, setPage, prefs, act }),
    [p, theme, page, setPage, prefs, act],
  )
  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>
}
