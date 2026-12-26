import { useContext, useState, type ComponentType } from "react"
import { UserRound, UsersRound } from "lucide-react"
import { t } from "@/i18n/index"
import { PiVariantBoundary } from "../PiVariantBoundary"
import { type Mode, ModeContext, tabPreference, landingMode, preloadAllowed } from "./mode"
import "./mode.css"

type Screen = { mode: Mode; entry?: ComponentType; failed?: boolean }

// On a deliberate move toward Personal, the browser can fetch and compile
// its entry without evaluating any personal modules or opening a connection.
function preparePersonal() {
  if (!preloadAllowed()) return
  const path = document.querySelector<HTMLMetaElement>('meta[name="pi-personal-entry"]')?.content
  if (!path || !/^assets\/PiApp-[\w-]+\.js$/.test(path) || document.head.querySelector("[data-pi-prepare]")) return
  const link = document.createElement("link")
  link.dataset.piPrepare = "personal"
  link.rel = "modulepreload"
  link.href = new URL(path, document.baseURI).href
  link.crossOrigin = "anonymous"
  link.fetchPriority = "low"
  document.head.append(link)
}

export function LoadFailure() {
  return (
    <div className="pi-mode-issue" role="alert">
      <p>{t("This view couldn’t load. Check your connection and reload.")}</p>
      <button type="button" onClick={() => location.reload()}>{t("Reload")}</button>
    </div>
  )
}

export function ModeGate({ initial, entry }: { initial: Mode; entry: ComponentType }) {
  const [{ mode, entry: Active, failed }, show] = useState<Screen>({ mode: initial, entry })
  const [fromTeam, setFromTeam] = useState(() => landingMode() === "personal")
  const [servedByTeam] = useState(() => landingMode() !== undefined)
  function select(value: Mode) {
    if (value === mode) return
    try { sessionStorage.setItem(tabPreference, value) } catch { /* memory only */ }
    if (servedByTeam) {
      // On the team origin, reloading a bare / redirects to ?team=1. Keep
      // an explicit Personal selection across reloads and asset upgrades.
      try {
        const url = new URL(location.href)
        url.searchParams.set("team", value === "personal" ? "0" : "1")
        history.replaceState(history.state, "", url)
      } catch { /* the in-memory selection remains available */ }
    }
    setFromTeam(value === "personal")
    show({ mode: value })
    const chunk = value === "personal" ? import("../PiApp") : import("./TeamApp")
    void chunk.then(module => show(current => current.mode === value ? { mode: value, entry: module.default } : current))
      .catch(() => show(current => current.mode === value ? { mode: value, failed: true } : current))
  }
  // Only one adapter mounts. Team mode cannot restore a remembered personal
  // login, subscribe to personal traffic or flush a personal outbox.
  return (
    <ModeContext.Provider value={{ mode, fromTeam, select }}>
      <PiVariantBoundary key={mode}>
        {Active ? <Active /> : (
          <div className="pi-mode-loading">
            {failed ? <LoadFailure /> : <span role="status">{t("Connecting…")}</span>}
          </div>
        )}
      </PiVariantBoundary>
    </ModeContext.Provider>
  )
}

export function ModePicker({ disabled = false }: { disabled?: boolean }) {
  const state = useContext(ModeContext)
  if (!state) return null
  const prepare = state.mode === "team" && !disabled ? preparePersonal : undefined
  return (
    <div className="pi-mode-picker" role="group" aria-label={t("Connection mode")}>
      <button type="button" disabled={disabled} aria-pressed={state.mode === "personal"}
        onPointerEnter={prepare} onPointerDown={prepare} onFocus={prepare} onClick={() => state.select("personal")}>
        <UserRound size={17} aria-hidden />{t("Personal")}
      </button>
      <button type="button" disabled={disabled} aria-pressed={state.mode === "team"} onClick={() => state.select("team")}>
        <UsersRound size={18} aria-hidden />{t("Team")}
      </button>
    </div>
  )
}
