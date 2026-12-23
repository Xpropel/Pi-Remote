import { createContext, useContext } from "react"

export type Mode = "personal" | "team"
export const tabPreference = "pi_remote_mode_v1"
export const ModeContext = createContext<{ mode: Mode; fromTeam: boolean; select: (mode: Mode) => void } | null>(null)

export function isTeamPage() {
  return new URLSearchParams(location.search).get("team") === "1"
}
export function initialMode(): Mode {
  // Existing personal QR and pairing links have their own fragment scrubber.
  if (/(?:^#|&)(?:t|token|pair)=/.test(location.hash)) return "personal"
  if (isTeamPage()) return "team"
  try { if (sessionStorage.getItem(tabPreference) === "team") return "team" } catch { /* private tab */ }
  return "personal"
}

export function useFromTeam() {
  return !!useContext(ModeContext)?.fromTeam
}
