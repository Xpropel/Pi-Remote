import { StrictMode, useState } from "react"
import { createRoot } from "react-dom/client"
import { UnifiedSidebar } from "../src/pi/sidebar/UnifiedSidebar"
import type { PiSidebarActions, PiSidebarData } from "../src/pi/sidebar/types"
import { MobileDrawerNav } from "../src/pi/mobile/MobileDrawerNav"
import { MobileListHome } from "../src/pi/mobile/MobileListHome"
import { SettingsColorDots, SettingsHoverTitle } from "../src/pi/settings/ui"
import { useDualPaneDrawer } from "../src/pi/hooks/useSidebarDrawer"
import { useFormFactor } from "../src/pi/tablet/useFormFactor"

const view = location.search.slice(1)
const widths: number[] = []
const dismissals: boolean[] = []
Object.assign(window, { widths, dismissals })

function Preferences() {
  const [enabled, enable] = useState(true)
  const [value, select] = useState("blue")
  return <>
    <button onClick={() => enable(previous => !previous)}>Change access</button>
    <SettingsHoverTitle tooltip={enabled ? "More information" : undefined}>Details</SettingsHoverTitle>
    <SettingsColorDots label="Accent" value={value} disabled={!enabled} onChange={select} options={[
      { value: "blue", label: "Blue", color: "blue" }, { value: "green", label: "Green", color: "green" },
    ]} />
    <button>Next</button>
  </>
}

function DualControls() {
  const [active, setActive] = useState(true)
  const [room, setRoom] = useState("first")
  const [login, setLogin] = useState("home")
  const drawer = useDualPaneDrawer(active, room, login)
  return <>
    <button onClick={() => setActive(!active)}>Change layout</button>
    <button onClick={() => setRoom(room === "first" ? "second" : "first")}>Change room</button>
    <button onClick={() => setLogin(login === "home" ? "work" : "home")}>Change account</button>
    <button onClick={drawer.toggle} aria-expanded={drawer.open}>Drawer</button>
  </>
}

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
    {view === "settings" && <Preferences />}
    {view === "dual" && <DualControls />}
    {view === "sidebar" && open && <UnifiedSidebar data={data} actions={actions} />}
    {view === "list" && <MobileListHome {...nav} mode="list" />}
    {view === "drawer" && <MobileDrawerNav {...nav} mode="drawer" open={open} onClose={() => setOpen(false)} />}
  </>
}

createRoot(document.getElementById("root")!).render(<StrictMode><Layout /></StrictMode>)
