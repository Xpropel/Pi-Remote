import type { ReactNode } from "react"
import { PiPrivacyContext } from "./privacyContext"

/**
 * Privacy mode Provider (P13 settings v2 host consumption line).
 *
 * Placed in headless so cursor (PiRoot / PiHeadlessRoot) shares the same path
 * without visual variants depending on settings modules. Real data is untouched; only passes the boolean to root data attribute.
 */
export interface PiPrivacyProviderProps {
  value: boolean
  children: ReactNode
}

export function PiPrivacyProvider({ value, children }: PiPrivacyProviderProps) {
  return <PiPrivacyContext.Provider value={value}>{children}</PiPrivacyContext.Provider>
}
