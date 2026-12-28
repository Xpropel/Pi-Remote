import { createContext, useContext } from "react"

export type Mode = "personal" | "team"
export const tabPreference = "pi_remote_mode_v1"
export const ModeContext = createContext<{ mode: Mode; fromTeam: boolean; select: (mode: Mode, focusPicker: boolean) => void } | null>(null)

export function landingMode(): Mode | undefined {
  const value = new URLSearchParams(location.search).get("team")
  if (value === "1") return "team"
  if (value === "0") return "personal"
}
export function isTeamPage() {
  return landingMode() === "team"
}
export function personalLink() {
  return /(?:^#|&)(?:t|token|pair)=/.test(location.hash)
}

export function initialMode(): Mode {
  // Existing personal QR and pairing links have their own fragment scrubber.
  if (personalLink()) return "personal"
  const choice = landingMode()
  if (choice) return choice
  try { if (sessionStorage.getItem(tabPreference) === "team") return "team" } catch { /* private tab */ }
  return "personal"
}

export function useFromTeam() {
  return !!useContext(ModeContext)?.fromTeam
}

export function preloadAllowed() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  return navigator.onLine && !connection?.saveData && (!connection?.effectiveType || connection.effectiveType === "4g")
}
