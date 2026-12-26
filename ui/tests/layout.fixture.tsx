import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { UnifiedSidebar } from "../src/pi/sidebar/UnifiedSidebar"
import type { PiSidebarActions, PiSidebarData } from "../src/pi/sidebar/types"
import { MobileDrawerNav } from "../src/pi/mobile/MobileDrawerNav"
import { MobileListHome } from "../src/pi/mobile/MobileListHome"
import { useFormFactor } from "../src/pi/tablet/useFormFactor"

const view = location.search.slice(1)
const widths: number[] = []
const dismissals: boolean[] = []
Object.assign(window, { widths, dismissals })

export function Layout() {
  const { formFactor, snapshot } = useFormFactor()
  const [open, setOpen] = useState(true)
  const [width, setWidth] = useState(270)
  const [collapsed, collapse] = useState(false)
  const data: PiSidebarData = {
    style: "cursor", theme: "light", online: true, groups: [], serverName: "Relay",
    width, collapsed, search: { open: false, query: "" }, selectedDeviceId: "a",
    devices: [{ id: "a", name: "Desk", current: true, online: true }],
  }
  const actions = {
    resize(next: number) { widths.push(next); setWidth(next) },
    toggleDeviceMenu(next: boolean) { dismissals.push(next) },
  } as PiSidebarActions
  const nav = { data, actions, page: "list" as const, onOpenSession() {}, onBackToList() {} }
  return <>
    <button id="exit" onClick={() => setOpen(false)}>Leave</button>
    <button id="collapse" onClick={() => collapse(true)}>Collapse</button>
    <output id="metrics">{snapshot.width}-{formFactor}</output>
    {view === "sidebar" && open && <UnifiedSidebar data={data} actions={actions} />}
    {view === "list" && <MobileListHome {...nav} mode="list" />}
    {view === "drawer" && <MobileDrawerNav {...nav} mode="drawer" open={open} onClose={() => setOpen(false)} />}
  </>
}

createRoot(document.getElementById("root")!).render(<StrictMode><Layout /></StrictMode>)
