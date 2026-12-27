import { StrictMode, useRef, useState } from "react"
import { PhoneNavigation } from "./navigation.fixture"
import { Folders } from "./folders.fixture"
import { createRoot } from "react-dom/client"
import {
  AGENT_STATUS_MARKERS, AgentStatusMarker, Sidebar, SidebarNavRow,
  SyntaxTokens, tokenize, tokenizeLines, resolveMarks,
} from "../src/components/kit"
import { AgentPlaneIcon, KitIcon } from "../src/components/kit/icons"
import { SuggestionPills } from "../src/components/kit/composer/SuggestionPills"
import { RUN_ON_SUGGESTIONS } from "../src/components/kit/composer/suggestions"
import { PiPlatformIcon } from "../src/components/pi/shared/PiMark"
import { SessionInfoContainer } from "../src/pi/containers/SessionInfoContainer"
import type { PiContainerProps, Relay } from "../src/pi/containers/types"
import { makeFakeRelay } from "../src/pi/dev/fakeRelay"
import { UnifiedSidebar } from "../src/pi/sidebar/UnifiedSidebar"
import type { PiSidebarActions, PiSidebarData } from "../src/pi/sidebar/types"
import { MobileDrawerNav } from "../src/pi/mobile/MobileDrawerNav"
import { MobileListHome } from "../src/pi/mobile/MobileListHome"
import { SettingsPage } from "../src/pi/settings/SettingsPage"
import { MobileSettingsPage } from "../src/pi/settings/mobile/MobileSettingsPage"
import { rememberSettingsPage, rememberMobileSettingsPage } from "../src/pi/settings/rememberPage"
import { SettingsColorDots, SettingsHoverTitle } from "../src/pi/settings/ui"
import { usePiUiState } from "../src/pi/hooks/usePiUiState"
import { useDualPaneDrawer } from "../src/pi/hooks/useSidebarDrawer"
import { PiHeadlessRoot, usePiFrame, usePiRootGeometry } from "../src/pi/headless"
import { TabletTabletopDock } from "../src/pi/tablet/TabletTabletopDock"
import { useFormFactor } from "../src/pi/tablet/useFormFactor"
import { useMobileViewport } from "../src/mobile/useMobileViewport"

const view = location.search.slice(1)
const widths: number[] = []
const dismissals: boolean[] = []
const shortcuts: string[] = []

const branchQueries: string[] = []
const queryBranch = async (name: string) => {
  branchQueries.push(name)
  return { branch: "stable-" + branchQueries.length, detached: false }
}

Object.assign(window, { widths, dismissals, branchQueries, shortcuts })

function FrameValues() {
  const { mode, safeTop, keyboardH } = usePiFrame()
  return <output id="frame">{mode}-{safeTop}-{keyboardH}</output>
}

function Viewport() {
  const { width, height, keyboard, compactHeight, shortHeight } = useMobileViewport()
  return <>
    <output id="viewport">{[width, height, keyboard, compactHeight, shortHeight].join("-")}</output>
    <input aria-label="Title" autoFocus={view === "viewport-auto"} />
    <textarea aria-label="Body" />
  </>
}

function MeasuredLayout() {
  const [dark, toggle] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const props = {
    viewport: "phone", theme: dark ? "dark" : "light",
    device: { height: 508, layoutHeight: 844, offsetTop: 96, keyboard: true },
  } as const
  const preset = usePiRootGeometry({ ...props, device: view === "preset" ? props.device : undefined })
  return <PiHeadlessRoot {...props} {...(view === "preset" ? preset : { probeRef: ref })}>
    <button onClick={() => toggle(!dark)}>Theme</button>
    <FrameValues />
  </PiHeadlessRoot>
}

function SessionTitle() {
  const [seq, complete] = useState(1)
  const relay = makeFakeRelay({
    roomId: "active", draftKey: "local", authed: true, online: true,
    turnEnd: { roomId: "active", seq, at: seq, error: false },
    rooms: [{ id: "active", name: "Workspace", label: "Workspace", online: true, busy: false, viewers: 1, lastActivity: 10 }] as Relay["rooms"],
    runCommand: queryBranch as Relay["runCommand"],
  })
  const props = { relay, ui: {}, act: {}, variant: "desktop", keyboardOpen: false } as PiContainerProps
  return <>
    <button onClick={() => complete(n => n + 1)}>Finish turn {seq}</button>
    <SessionInfoContainer {...props} />
  </>
}

function KitSamples() {
  const [version, update] = useState(0)
  const code = "const sum = 1"
  const marks = resolveMarks(code, ["sum"])
  return <>
    <SuggestionPills />
    <SuggestionPills items={RUN_ON_SUGGESTIONS} />
    <Sidebar defaultSelectedId="first" header={null}>
      <SidebarNavRow rowId="first" icon={AgentPlaneIcon} label="Start" />
      <SidebarNavRow rowId="second" label="Review" />
    </Sidebar>
    <button onClick={() => update(n => n + 1)}>Update {version}</button>
    {["darwin", "macOS", "Mac", "linux", "win32", "other"].map(platform =>
      <PiPlatformIcon platform={platform} key={platform} />)}
    <div id="plane"><KitIcon icon={AgentPlaneIcon} /></div>
    <div id="markers">{AGENT_STATUS_MARKERS.map(variant =>
      <AgentStatusMarker key={variant} variant={variant} time="1m" />)}</div>
    <code id="tokens"><SyntaxTokens tokens={tokenize(code, "ts")[0]} marks={marks} /></code>
    <code id="lines"><SyntaxTokens tokens={tokenizeLines([code], "ts")[0]} marks={["sum"]} /></code>
  </>
}

function SettingsNavigation() {
  const [visit, mount] = useState({ id: 1, choice: "default" })
  const phone = view === "settings-phone"
  const [ui, act] = usePiUiState({ seed: { view: "settings" }, persist: false })
  const [relay] = useState(() => makeFakeRelay({}))
  const p: PiContainerProps = { relay, ui, act, variant: phone ? "phone" : "desktop", keyboardOpen: false }
  const props = {
    p,
    initialPage: visit.choice === "initial" || visit.choice === "controlled" ? "appearance" : undefined,
    page: visit.choice === "controlled" ? "shortcuts" : undefined,
  } as const
  const revisit = (choice: string) => {
    if (choice === "link") {
      rememberMobileSettingsPage("privacy")
      rememberSettingsPage("privacy")
    }
    mount({ choice, id: visit.id + 1 })
  }
  return <>
    {["default", "initial", "controlled", "link"].map(choice =>
      <button key={choice} id={choice} onClick={() => revisit(choice)}>{choice}</button>)}
    {phone ? <MobileSettingsPage key={visit.id} {...props} /> : <SettingsPage key={visit.id} {...props} />}
  </>
}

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
  const [device, selectDevice] = useState("a")
  const data: PiSidebarData = {
    style: "cursor", theme: "light", online: true, groups: [], serverName: "Relay",
    width, collapsed, search: { open: false, query: "" }, selectedDeviceId: device,
    devices: [
      { id: "a", name: "Desk", current: device === "a", online: true },
      { id: "b", name: "Office", current: device === "b", online: false },
    ],
  }
  const actions = {
    resize(next: number) { widths.push(next); setWidth(next) },
    selectDevice,
    toggleDeviceMenu(next: boolean) { dismissals.push(next) },
  } as PiSidebarActions
  const nav = { data, actions, page: "list" as const, onOpenSession() {}, onBackToList() {} }
  return <>
    <button id="exit" onClick={() => setOpen(false)}>Leave</button>
    <button id="collapse" onClick={() => collapse(true)}>Collapse</button>
    <output id="metrics">{snapshot.width}-{formFactor}</output>
    {(view === "probe" || view === "preset") && open && <MeasuredLayout />}
    {view.startsWith("viewport") && open && <Viewport />}
    {view === "dock" && <TabletTabletopDock
      onSendKey={(data, key) => shortcuts.push(key + "=" + data)}
      onSlashCommand={command => shortcuts.push(command)} />}
    {view.startsWith("nav") && open && <PhoneNavigation />}
    {view === "folders" && <Folders />}
    {view === "head" && <SessionTitle />}
    {view === "kit" && <KitSamples />}
    {view === "settings" && <Preferences />}
    {view.startsWith("settings-") && <SettingsNavigation />}
    {view === "dual" && <DualControls />}
    {view === "sidebar" && open && <UnifiedSidebar data={data} actions={actions} />}
    {view === "list" && <MobileListHome {...nav} mode="list" />}
    {view === "drawer" && <MobileDrawerNav {...nav} mode="drawer" open={open} onClose={() => setOpen(false)} />}
  </>
}

createRoot(document.getElementById("root")!).render(<StrictMode><Layout /></StrictMode>)
