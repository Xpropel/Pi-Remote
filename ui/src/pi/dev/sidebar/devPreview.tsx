import { createRoot } from "react-dom/client"
import { SidebarPreview } from "./SidebarPreview.tsx"
import { p11PreviewParamsOf } from "./fixtures.ts"

/** dev-only: P11 unified sidebar preview (light / dark board / interactive single). `/src/pi/dev/sidebar/dev-preview.html?...` */
const params = p11PreviewParamsOf(new URLSearchParams(window.location.search))
document.documentElement.dataset.piTheme = params.theme
createRoot(document.getElementById("root")!).render(<SidebarPreview params={params} />)
