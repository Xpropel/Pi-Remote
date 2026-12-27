import { createRoot } from "react-dom/client"
import { UsagePreview } from "./UsagePreview.tsx"
import { usagePreviewParamsOf } from "./preview.ts"

/** dev-only standalone full-window preview: `/src/pi/dev/usage/dev-preview.html?usage=…&fixture=…&theme=…&metric=…&view=…&reason=…` */
const params = usagePreviewParamsOf(new URLSearchParams(window.location.search))
document.documentElement.dataset.piTheme = params.theme
createRoot(document.getElementById("root")!).render(<UsagePreview params={params} fill={false} />)
