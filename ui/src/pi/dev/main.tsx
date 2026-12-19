import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
// Dev gallery entry point (plan P2.4, D6): loaded by gallery.html, included only when PI_GALLERY=1, excluded from prod builds.
// Shares the same stylesheet stack as the new UI (src/pi/main.tsx), ordered like replica's src/main.tsx: local kit tokens -> official tokens (official wins on conflicts) -> Tailwind + theme mappings + base styles
import "../styles/tokens.local.css"
import "../styles/tokens.css"
import "../styles/index.css"
import { PiGallery } from "./PiStage"
import { piErrors, piGalleryExpose } from "./registry"

// Exposed for screenshot script (R2/tools/ui-pi-shots.mjs) to enumerate screens; registry issues warn here and fail in the script
window.__PI_GALLERY__ = piGalleryExpose()
for (const e of piErrors) console.warn(`[pi registry] ${e.where}: ${e.message}`)

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PiGallery />
  </StrictMode>,
)
