/** Send-key preference Provider (same pattern as privacy.tsx: context in .ts, component in .tsx so Fast Refresh avoids mixed exports). */
import type { ReactNode } from "react"
import { normalizeSendKey, type PiSendKey } from "./composerSendKey"
import { PiSendKeyContext } from "./sendKeyContext"

export interface PiSendKeyProviderProps {
  value: PiSendKey | string | null | undefined
  children: ReactNode
}

export function PiSendKeyProvider({ value, children }: PiSendKeyProviderProps) {
  return <PiSendKeyContext.Provider value={normalizeSendKey(value)}>{children}</PiSendKeyContext.Provider>
}
