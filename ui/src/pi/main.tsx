import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
// Order matches replica src/main.tsx: local kit tokens -> official tokens (official wins on collision) -> Tailwind + theme map + base styles
import "./styles/tokens.local.css"
import "./styles/tokens.css"
import "./styles/index.css"
import { loadCatalog } from "../i18n/index.ts"
import { initialMode } from "./team/mode"
import { prepareReturningLogin } from "./personalEntry"
import { installLanguageSync } from "../i18n/locale.ts"

installLanguageSync()

async function boot() {
  try {
    await loadCatalog()
  } catch {
    // Catalog chunk load failed; continue with source strings.
  }
  const mode = initialMode()
  const entry = Promise.all([
    import("./team/ModeGate"),
    mode === "team" ? import("./team/TeamApp") : import("./PiApp"),
  ])
  if (mode === "personal") prepareReturningLogin()
  const [{ ModeGate }, { default: Entry }] = await entry
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ModeGate initial={mode} entry={Entry} />
    </StrictMode>,
  )
  window.dispatchEvent(new Event("pi-boot-ready"))
}

void boot().catch(() => window.dispatchEvent(new Event("pi-boot-error")))
