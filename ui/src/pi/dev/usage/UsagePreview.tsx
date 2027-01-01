/**
 * P10 dev-only "Usage activity" preview shell (excluded from production builds).
 *
 * URL params (search or gallery hash):
 * - `fixture=design|realistic|short|empty|longtail` (data source; group A screenshot diff uses design, B–F use realistic)
 * - `usage=normal|short|empty|error|unavailable|loading` (page state; `normal/short/empty` map to snapshots;
 *   `error/unavailable/loading` use `previewState` prop)
 * - `theme=light|dark`, `vp=1440x900|420x844`
 * - `metric=tokens|messages|sessions`, `view=daily|weekly|cumulative` (applied on the first render)
 * - `overrides=0`: disable displayOverrides (compare production path vs diff path; enabled by default for design)
 *
 * **design -> displayOverrides mapping** (dev diff only; omitted in production):
 * Page overrides replace the entire label string; include suffixes here to match the hybrid mockup verbatim:
 * - `tokenDeltaText`: "↑38% vs prev 30d" (page normally appends "vs prev 30d")
 * - `yearTokensText`: "18.9M" (page renders "Local total 18.9M")
 * - `monthShareText`: "67%"
 * - `peakTokensText`: "214K · 10/19 · Mon" (page normally renders "value · date")
 */
import { useEffect, useMemo, type CSSProperties } from "react"
import { UsageActivityPage } from "@/pi/usage"
import { sizeOfVp, usagePreviewPageInputOf, type UsagePreviewParams } from "./preview"

export interface UsagePreviewProps {
  params: UsagePreviewParams
  fill?: boolean
}

/** Dev preview body (shared by devPreview.tsx and PiStage usage route) */
export function UsagePreview({ params, fill = true }: UsagePreviewProps) {
  const input = useMemo(() => usagePreviewPageInputOf(params), [params])
  const size = sizeOfVp(params.vp)
  useEffect(() => {
    if (typeof document !== "undefined") document.documentElement.dataset.piTheme = params.theme
  }, [params.theme])
  const outerStyle: CSSProperties = fill
    ? { width: size.width, height: size.height, overflow: "hidden", background: params.theme === "light" ? "#f6f4f1" : "#0e0e10" }
    : { width: "100%", height: "100%", overflow: "auto" }
  return (
    <div
      className="pi-usage-preview"
      data-pi-usage="preview"
      data-pi-usage-fixture={params.fixture}
      data-pi-usage-mode={params.mode}
      data-pi-usage-metric={params.metric}
      data-pi-usage-view={params.view}
      data-pi-usage-preview=""
      data-pi-ready=""
      style={outerStyle}
    >
      <UsageActivityPage
        key={`${params.metric}/${params.view}`}
        theme={params.theme}
        initialMetric={params.metric}
        initialView={params.view}
        {...input}
      />
    </div>
  )
}
