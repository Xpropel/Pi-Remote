import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
// Dev gallery entry point (plan P2.4, D6): loaded by gallery.html, included only when PI_GALLERY=1, excluded from prod builds.
// Shares the same stylesheet stack as the new UI (src/pi/main.tsx), ordered like replica's src/main.tsx: local kit tokens -> official tokens (official wins on conflicts) -> Tailwind + theme mappings + base styles
import "../styles/tokens.local.css"
import "../styles/tokens.css"
import "../styles/index.css"
import { PiGallery } from "./PiStage"
import { UsagePreview } from "./usage/UsagePreview"
import { usagePreviewParamsOf } from "./usage/preview"
import { SidebarPreview } from "./sidebar/SidebarPreview"
import { MobilePreviewEntry } from "./sidebar/MobilePreviewPage"
import { p11PreviewParamsOf } from "./sidebar/fixtures"
import { piErrors, piGalleryExpose } from "./registry"

// Exposed for screenshot script (R2/tools/ui-pi-shots.mjs) to enumerate screens; registry issues warn here and fail in the script
window.__PI_GALLERY__ = piGalleryExpose()
for (const e of piErrors) console.warn(`[pi registry] ${e.where}: ${e.message}`)

// The bundled gallery contains no /src/ tree. Load the same HTML entry in
// the isolated viewport so media queries and preview parameters still work.
function content() {
  const query = new URLSearchParams(window.location.search)
  const frame = query.get("piFrame")
  if (frame === "usage") {
    const params = usagePreviewParamsOf(query)
    document.documentElement.dataset.piTheme = params.theme
    return <UsagePreview params={params} fill={false} />
  }
  if (frame === "sidebar" || frame === "sidebar-mobile") {
    if (frame === "sidebar-mobile") query.set("surface", "mobile")
    const params = p11PreviewParamsOf(query)
    document.documentElement.dataset.piTheme = params.theme
    return frame === "sidebar" ? <SidebarPreview params={params} /> : <MobilePreviewEntry params={params} />
  }
  return <PiGallery />
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{content()}</StrictMode>,
)
