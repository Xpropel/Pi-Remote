/**
 * React context passing the send-key preference to composers (headless).
 *
 * `PiSettingsHost` reads `prefs.sendKey` from `pi_remote_pi_settings_v2` and provides it
 * to all 3 desktop / 3 mobile composers; updates in settings take effect immediately without reload.
 * Static galleries / standalone widgets without a Provider keep legacy behavior (Enter sends).
 */
import { createContext, useContext } from "react"
import { PI_SEND_KEY_DEFAULT, type PiSendKey } from "./composerSendKey"

export const PiSendKeyContext = createContext<PiSendKey>(PI_SEND_KEY_DEFAULT)

/** Send key consumed by the current composer; defaults to "enter" (legacy behavior) without a Provider. */
export function usePiSendKey(): PiSendKey {
  return useContext(PiSendKeyContext)
}
