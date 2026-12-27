import { StrictMode, useLayoutEffect, useRef, useState } from "react"
import { useRelaySwitchSync } from "../src/relay/useRelaySwitchSync"
import { LEGACY_STYLE_EVENT, LEGACY_STYLE_KEY } from "../src/pi/model/legacyStyle"
import { createRoot } from "react-dom/client"
import { useCompletionBadge, type BadgeRelay } from "../src/chat/composer/faviconBadge"
import { PiLiveCapsule } from "../src/components/pi/shell/PiLiveCapsule"
import { clearLiveCapsule, publishLiveCapsule } from "../src/platform/liveActivity"
import { CommandPaletteContainer } from "../src/pi/containers/CommandPaletteContainer"
import type { PiContainerProps } from "../src/pi/containers/types"

let focused = true
document.hasFocus = () => focused
document.title = "Studio"
const favicon = document.createElement("link")
favicon.id = "app-favicon"
favicon.rel = "icon"
favicon.href = "/base.svg"
document.head.append(favicon)
const intervals = new Map<number, number>()
const schedule = window.setInterval.bind(window)
const clear = window.clearInterval.bind(window)
window.setInterval = ((fn: TimerHandler, delay: number, ...args: unknown[]) => {
  const id = schedule(fn, delay, ...args)
  intervals.set(id, delay)
  return id
}) as typeof window.setInterval
window.clearInterval = id => {
  clear(id)
  if (typeof id === "number") intervals.delete(id)
}

function Badge({ turnEnd, enabled, awayOnly, waiting }: {
  turnEnd: BadgeRelay["turnEnd"]; enabled: boolean; awayOnly: boolean; waiting: number
}) {
  useCompletionBadge({ roomId: "room", turnEnd }, waiting, { enabled, onlyWhenAway: awayOnly })
  return null
}

export function Presence() {
  const [turnEnd, setTurn] = useState<BadgeRelay["turnEnd"]>(null)
  const [enabled, enable] = useState(true)
  const [mounted, show] = useState(true)
  const [waiting, setWaiting] = useState(0)
  const [awayOnly, onlyWhenAway] = useState(false)
  const finish = (error: boolean) => setTurn(prev => ({ seq: (prev?.seq ?? 0) + 1, at: 1, roomId: "room", error }))
  const focus = (value: boolean) => {
    focused = value
    window.dispatchEvent(new Event(value ? "focus" : "blur"))
  }
  return <>
    <button onClick={() => finish(false)}>Complete</button>
    <button onClick={() => finish(true)}>Fail</button>
    <button onClick={() => show(false)}>Unmount</button>
    <button onClick={() => enable(!enabled)}>Toggle notifications</button>
    <button onClick={() => onlyWhenAway(!awayOnly)}>Toggle away</button>
    <button onClick={() => focus(false)}>Blur tab</button>
    <button onClick={() => focus(true)}>Focus tab</button>
    <button onClick={() => { document.title = "? Studio"; setWaiting(1) }}>Wait</button>
    <button onClick={() => { document.title = "Studio"; setWaiting(0) }}>Stop waiting</button>
    {mounted && <Badge {...{ turnEnd, enabled, awayOnly, waiting }} />}
  </>
}

export function Activity() {
  return <>
    {["Desk", "Laptop"].map(roomId =>
      <button key={roomId} onClick={() => publishLiveCapsule({ phase: "working", roomId, title: roomId })}>{roomId}</button>)}
    <button onClick={clearLiveCapsule}>Idle</button>
    <PiLiveCapsule />
  </>
}

export function ClosedPalette() {
  const props = { ui: { paletteOpen: false }, act: {}, relay: {}, variant: "desktop" } as PiContainerProps
  return <><CommandPaletteContainer {...props} /><span>Ready</span></>
}

const reports: string[] = []
const persisted: unknown[] = []
const roster = [{ id: "a" }, { id: "b" }]
function SwitchReports() {
  const [room, change] = useState("a")
  const [login, reset] = useState("1")
  const current = useRef(room)
  useLayoutEffect(() => { current.current = room }, [room])
  const { switchSyncView: view, adoptedSwitches, noteSwitchReport, retireSwitches } = useRelaySwitchSync(room, current, roster, login)
  const snapshot = [login, room, view.mode, view.approvalGateEnabled, adoptedSwitches?.approvalGateEnabled].join("|")
  useLayoutEffect(() => { reports.push(snapshot) })
  const report = (target: string, enabled: boolean) => noteSwitchReport(target, { switches: {
    dialogRemoteAnswer: !enabled, askUserEnabled: !enabled, approvalGate: { enabled, tier: enabled ? "list" : "high-risk" },
  } })
  return <>
    <button onClick={() => change(room === "a" ? "b" : "a")}>Room</button>
    <button onClick={() => reset("2")}>Login</button>
    <button onClick={() => report(room, true)}>Enabled</button>
    <button onClick={() => report(room, false)}>Disabled</button>
    <button onClick={() => report("a", false)}>Late from A</button>
    <button onClick={() => retireSwitches(new Set([room]))}>Revoke</button>
    <output id="switches">{snapshot}</output>
  </>
}

Object.assign(window, { intervals, reports, persisted })
window.addEventListener(LEGACY_STYLE_EVENT, () => persisted.push(JSON.parse(localStorage.getItem(LEGACY_STYLE_KEY) ?? "{}")))
const scenario = location.search.slice(1)
createRoot(document.getElementById("root")!).render(
  <StrictMode>{scenario === "switches" ? <SwitchReports /> : scenario === "activity" ? <Activity /> : scenario === "closed" ? <ClosedPalette /> : <Presence />}</StrictMode>,
)
