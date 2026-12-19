import { createContext, useContext } from "react"

/**
 * Privacy mode context (P13 settings v2 host consumer) -- context / hook only; Provider lives in sibling privacy.tsx.
 *
 * Settings v2 stores privacy mode in local pref `pi_remote_pi_settings_v2.privacyMode`; host reads it in
 * PiApp / gallery #/live and provides it to the root. Root only sets `data-pi-privacy="on"` (mirrored to `<html>`),
 * leaving redaction to CSS; **real data is untouched**.
 */
export const PiPrivacyContext = createContext(false)

export function usePiPrivacy(): boolean {
  return useContext(PiPrivacyContext)
}
