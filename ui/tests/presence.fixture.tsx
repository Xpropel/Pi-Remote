import { StrictMode, useState } from "react"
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
window.clearInterval = (id?: number) => {
  clear(id)
  if (id !== undefined) intervals.delete(id)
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

Object.assign(window, { intervals })
const scenario = location.search.slice(1)
createRoot(document.getElementById("root")!).render(
  <StrictMode>{scenario === "activity" ? <Activity /> : scenario === "closed" ? <ClosedPalette /> : <Presence />}</StrictMode>,
)
