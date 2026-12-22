import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
// Order matches replica src/main.tsx: local kit tokens -> official tokens (official wins on collision) -> Tailwind + theme map + base styles
import "./styles/tokens.local.css"
import "./styles/tokens.css"
import "./styles/index.css"
import { loadCatalog } from "../i18n/index.ts"
import { installLanguageSync } from "../i18n/locale.ts"

installLanguageSync()

async function boot() {
  try {
    await loadCatalog()
  } catch {
    // Catalog chunk load failed; continue with source strings.
  }
  const { default: PiApp } = await import("./PiApp")
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <PiApp />
    </StrictMode>,
  )
  window.dispatchEvent(new Event("pi-boot-ready"))
}

void boot().catch(() => window.dispatchEvent(new Event("pi-boot-error")))
