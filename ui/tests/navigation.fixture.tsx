import { useMemo, useState } from "react"
import type { Relay } from "../src/pi/containers/types"
import { makeFakeRelay } from "../src/pi/dev/fakeRelay"
import { usePiPhoneNav } from "../src/pi/hooks/usePiPhoneNav"
import { usePiUiState } from "../src/pi/hooks/usePiUiState"

const visited: string[] = []
const directory: Relay["sessionDirectory"] = {
  devices: [],
  sessions: ["target", "second"].map(id => ({
    deviceId: "desk", id, openable: true, accessRevision: "grant", title: id, cwd: "/work",
    online: true, busy: false, viewers: 1, messageCount: 2, updatedAt: 1,
  })),
}
Object.assign(window, { visited })

export function PhoneNavigation() {
  const [ui, act] = usePiUiState({ seed: { view: "session", phonePage: "list" }, persist: false })
  const [epoch, revoke] = useState(1)
  const [room, enter] = useState("")
  const [render, update] = useState(0)
  const relay = useMemo(() => makeFakeRelay({
    authed: true, online: true, selectedDeviceId: "desk", deviceMode: true, roomId: room, historyEpoch: epoch,
    rooms: [{ id: "background", deviceId: "desk", name: "Other work", label: "Other work",
      busy: true, online: true, viewers: 1, lastActivity: render }] as Relay["rooms"],
    sessionDirectory: directory,
    selectRoom: id => { visited.push(epoch + ":" + id) },
  }), [epoch, room, render])
  const { opening, page, back, openFromInbox, anchorRef } = usePiPhoneNav({ ui, act, relay, keyboardOpen: false }, "ready")
  return <>
    <output id="route">{page}-{opening?.sessionId ?? "none"}</output>
    <output id="opening">{!opening ? "closed" : opening.unavailable ? "unavailable" : "loading"}</output>
    <button onClick={() => { revoke(n => n + 1); act.clearSessionViews() }}>Revoke</button>
    <button onClick={() => enter("target")}>Arrive</button>
    <button onClick={() => { enter("target"); act.setPhonePage("chat") }}>Select target</button>
    <button onClick={() => act.setSearch("")}>Search</button>
    <button onClick={() => act.setPaletteOpen(true)}>Palette</button>
    <button onClick={() => act.openSheet({ id: "test" })}>Sheet</button>
    <output id="layers">{String(ui.search != null)}-{String(ui.paletteOpen)}-{String(!!ui.sheet)}</output>
    <button onClick={() => enter("second")}>Second</button>
    <button onClick={() => act.setView("settings")}>Settings</button>
    <button onClick={() => act.openInbox()}>Pending</button>
    <button onClick={() => openFromInbox("target", "desk")}>Open pending</button>
    <button onClick={() => act.openSession()}>Done</button>
    <button onClick={() => update(n => n + 1)}>Refresh {render}</button>
    <button onClick={back}>List</button>
    <span ref={anchorRef} />
  </>
}
