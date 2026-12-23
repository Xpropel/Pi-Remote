import { lazy, Suspense, useContext, useState, type ReactNode } from "react"
import { UserRound, UsersRound } from "lucide-react"
import { t } from "@/i18n/index"
import { PiVariantBoundary } from "../PiVariantBoundary"
import "./mode.css"

import { type Mode, ModeContext, tabPreference, isTeamPage, initialMode } from "./mode"

const TeamApp = lazy(() => import("./TeamApp"))

export function ModeGate({ children }: { children: ReactNode }) {
  const [mode, setMode] = useState(initialMode)
  const [fromTeam, setFromTeam] = useState(false)
  const [servedByTeam] = useState(isTeamPage)
  function select(value: Mode) {
    if (value === mode) return
    try { sessionStorage.setItem(tabPreference, value) } catch { /* memory only */ }
    if (servedByTeam) {
      const url = new URL(location.href)
      if (value === "personal") url.searchParams.delete("team")
      else url.searchParams.set("team", "1")
      history.replaceState(history.state, "", url)
    }
    setFromTeam(value === "personal")
    setMode(value)
  }
  // Only one adapter mounts. Team mode cannot restore a remembered personal
  // login, subscribe to personal traffic or flush a personal outbox.
  return (
    <ModeContext.Provider value={{ mode, fromTeam, select }}>
      {mode === "personal" ? children : (
        <PiVariantBoundary>
          <Suspense fallback={<div className="pi-mode-loading" role="status">{t("Connecting…")}</div>}>
            <TeamApp />
          </Suspense>
        </PiVariantBoundary>
      )}
    </ModeContext.Provider>
  )
}

export function ModePicker({ disabled = false }: { disabled?: boolean }) {
  const state = useContext(ModeContext)
  if (!state) return null
  return (
    <div className="pi-mode-picker" role="group" aria-label={t("Connection mode")}>
      <button type="button" disabled={disabled} aria-pressed={state.mode === "personal"} onClick={() => state.select("personal")}>
        <UserRound size={17} aria-hidden />{t("Personal")}
      </button>
      <button type="button" disabled={disabled} aria-pressed={state.mode === "team"} onClick={() => state.select("team")}>
        <UsersRound size={18} aria-hidden />{t("Team")}
      </button>
    </div>
  )
}
