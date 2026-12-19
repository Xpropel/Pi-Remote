/**
 * P11 desktop unified sidebar dev preview (task-37 M1, dev-only).
 * Data from ./fixtures.ts (PiSidebarData + pure reducer actions), rendering shared UnifiedSidebar.
 *
 * URL params (search or hash):
 * - `view=board` (default, light / dark board) | `single` (interactive single instance)
 * - `theme=dark|light`
 * - `scenario=base|states-all|devices-3|long-titles|widths|pin-archive|empty|busy-many|menu|search|hover|folders|identity-long`
 * - `width=220|272|360`, `collapsed=1`, `deviceMenuOpen=1`, `searchOpen=1`, `hoverRow=<index>` (initial hovered row simulated via DOM event in dev preview)
 */
import { useEffect, useMemo, useRef, useState } from "react"
import { UnifiedSidebar } from "../../sidebar/UnifiedSidebar.tsx"
import { PI_SIDEBAR_GALLERY_PRESETS, p11DevActions, p11SidebarDataOf, type P11PreviewParams } from "./fixtures.ts"

const noopActions = p11DevActions(() => {})

function hoverRow(rowIndex: number | null): void {
  if (rowIndex == null || typeof document === "undefined") return
  let tries = 0
  const apply = () => {
    tries += 1
    const rows = document.querySelectorAll("[data-pi-sidebar] .sb-rowwrap")
    const target = rows[rowIndex]
    if (!target) {
      if (tries < 20) window.setTimeout(apply, 50)
      return
    }
    target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }))
  }
  window.requestAnimationFrame(apply)
}

/** Single sidebar instance (interactive: pin/archive/group/device/search/width/collapse routed through dev reducer) */
export function SidebarPreviewSingle({ params }: { params: P11PreviewParams }) {
  const [data, setData] = useState(() => p11SidebarDataOf(params))
  const actions = useMemo(() => p11DevActions((updater) => setData(updater)), [])
  const boxRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    hoverRow(params.hoverRow)
  }, [params.hoverRow, data.groups])
  return (
    <div
      ref={boxRef}
      className="p11-preview"
      data-p11-preview="sidebar"
      data-p11-preview-scenario={params.scenario}
      data-p11-preview-preset={`${params.style}-${params.theme}`}
      data-p11-preview-width={data.collapsed ? 56 : data.width}
      style={{ width: data.collapsed ? 56 : data.width, height: "100%", background: params.theme === "dark" ? "#101012" : "#e8e8eb" }}
    >
      <UnifiedSidebar data={data} actions={actions} />
    </div>
  )
}

/** Light / dark board (D1 default): independent fixed data per panel, non-interactive */
export function SidebarPreviewBoard({ params }: { params: P11PreviewParams }) {
  const panels = useMemo(
    () =>
      PI_SIDEBAR_GALLERY_PRESETS.filter((preset) => preset.style === "cursor").map((preset) => ({
        preset,
        data: p11SidebarDataOf(params, { style: preset.style, theme: preset.theme }),
      })),
    [params],
  )
  return (
    <div className="p11-board" data-p11-preview="sidebar-board" style={{ display: "grid", gridTemplateColumns: "repeat(2, 272px)", gap: 22, padding: 22, background: "#101012" }}>
      {panels.map(({ preset, data }) => (
        <section key={preset.id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <p style={{ margin: 0, color: "#8f8b82", font: "11px/16px -apple-system, sans-serif" }}>{preset.label}</p>
          <div style={{ height: 700, overflow: "hidden", borderRadius: 12, outline: "1px solid rgba(255,255,255,.06)" }}>
            <UnifiedSidebar data={data} actions={noopActions} />
          </div>
        </section>
      ))}
    </div>
  )
}

export function SidebarPreview({ params }: { params: P11PreviewParams }) {
  return params.view === "single" ? <SidebarPreviewSingle params={params} /> : <SidebarPreviewBoard params={params} />
}
