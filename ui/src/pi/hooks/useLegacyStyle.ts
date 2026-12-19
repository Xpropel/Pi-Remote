/**
 * Three items in legacy key pi_remote_style still used by the new UI (sound, web answer confirm dialog, queued "send now" mode; read/write logic in pi/model/legacyStyle.ts).
 * P7 B4: moved verbatim from pi/containers/cShared.ts (which still re-exports useLegacyStyle / saveLegacyStyle),
 * because after removing style/prefs.ts, relay/useRelay.ts (remote dialog answer toggle) and chat/composer/sound.ts (sound toggle) read here too.
 * Cross-tab edits arrive via storage event; same-tab writes dispatch "pi-style".
 */
import { useSyncExternalStore } from "react"
import { ASK_GATE_DEFAULTS, LEGACY_STYLE_DEFAULTS, LEGACY_STYLE_EVENT, LEGACY_STYLE_KEY, askGatePrefsOf, legacyPrefsOf, legacyStyleOf, legacyStyleWrite, type PiAskGatePrefs, type PiLegacyStyle } from "@/pi/model/legacyStyle"
import type { PiLegacyStylePrefs } from "@/pi/model/settingsView"
let legacyRaw: string | null | undefined
let legacyValue: PiLegacyStyle = { ...LEGACY_STYLE_DEFAULTS }
function readLegacyRaw(): string | null {
  try {
    return localStorage.getItem(LEGACY_STYLE_KEY)
  } catch {
    return null
  }
}
/** Current effective value (non-hook; read once by sound.ts on turn end) */
export function loadLegacyStyle(): PiLegacyStyle {
  const raw = readLegacyRaw()
  if (raw !== legacyRaw) {
    legacyRaw = raw
    legacyValue = legacyStyleOf(raw)
  }
  return legacyValue
}
function subscribeLegacy(listener: () => void) {
  window.addEventListener("storage", listener)
  window.addEventListener(LEGACY_STYLE_EVENT, listener)
  return () => {
    window.removeEventListener("storage", listener)
    window.removeEventListener(LEGACY_STYLE_EVENT, listener)
  }
}
const legacyServer = () => LEGACY_STYLE_DEFAULTS as PiLegacyStyle

/** Effective values of the three legacy-key items (sound, web answer confirm dialog, queued "send now" mode) */
export function useLegacyStyle(): PiLegacyStyle {
  return useSyncExternalStore(subscribeLegacy, loadLegacyStyle, legacyServer)
}

let askGateRaw: string | null | undefined
let askGateValue: PiAskGatePrefs = { ...ASK_GATE_DEFAULTS }
const askGateServer = () => ASK_GATE_DEFAULTS as PiAskGatePrefs

/** Effective values of G1/G2 switches (same legacy key and event; read live by useRelay when pushing to bridge, cached alongside useLegacyStyle) */
export function useAskGatePrefs(): PiAskGatePrefs {
  return useSyncExternalStore(
    subscribeLegacy,
    () => {
      const raw = readLegacyRaw()
      if (raw !== askGateRaw) {
        askGateRaw = raw
        askGateValue = askGatePrefsOf(raw)
      }
      return askGateValue
    },
    askGateServer,
  )
}

let legacyPrefsRaw: string | null | undefined
let legacyPrefsValue: Required<PiLegacyStylePrefs> = { ...LEGACY_STYLE_DEFAULTS, ...ASK_GATE_DEFAULTS }
const legacyPrefsServer = () => ({ ...LEGACY_STYLE_DEFAULTS, ...ASK_GATE_DEFAULTS }) as Required<PiLegacyStylePrefs>

/**
 * The full legacy-key preference set for settings surfaces (legacy
 * three + G1/G2 switches, every field resolved). Settings display must
 * read the switch fields from here: adoption rewrites this key, so
 * this is the copy that follows the device state.
 */
export function useLegacyPrefs(): Required<PiLegacyStylePrefs> {
  return useSyncExternalStore(
    subscribeLegacy,
    () => {
      const raw = readLegacyRaw()
      if (raw !== legacyPrefsRaw) {
        legacyPrefsRaw = raw
        legacyPrefsValue = legacyPrefsOf(raw)
      }
      return legacyPrefsValue
    },
    legacyPrefsServer,
  )
}

/** Write the three legacy-key items (matches style/prefs.ts saveStyle: skips persistence when storage is unavailable, still dispatches event) */
export function saveLegacyStyle(patch: PiLegacyStylePrefs) {
  try {
    localStorage.setItem(LEGACY_STYLE_KEY, legacyStyleWrite(readLegacyRaw(), patch))
  } catch {
    // Private mode / quota exceeded: skip persistence for this write
  }
  window.dispatchEvent(new Event(LEGACY_STYLE_EVENT))
}

