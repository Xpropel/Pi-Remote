import { StrictMode, useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { SettingsProvider } from "../src/pi/settings/SettingsContext"
import type { SettingsContextValue } from "../src/pi/settings/types"
import { useHostCommand } from "../src/pi/settings/mobile/data"
import { usePreventSleepToggle } from "../src/pi/settings/pages/deviceBehaviorHook"
import type { SettingsRelayLike } from "../src/pi/settings/pages/settingsWrite"

type Reply = { finish: () => void; reject: () => void }
const saved = new Map<string, boolean>()
const pending = new Map<string, Reply>()
const counts = new Map<string, number>()
const gate: { hold?: boolean; release?: () => void } = {}

function connection(owner: string): SettingsRelayLike {
  return {
    authed: true, browserOnline: true, selectedDeviceId: "laptop",
    devices: [{ id: "laptop", online: true }],
    sidebarOwner: { relayId: owner, accountId: "admin" },
    settingsSession: { id: owner, current: () => true },
    runDeviceCommand: async (deviceId, command, args) => {
      if (deviceId !== "laptop") throw new Error("Unexpected computer")
      if (command === "get_prevent_sleep") {
        counts.set(owner, (counts.get(owner) ?? 0) + 1)
        const enabled = saved.get(owner) ?? false
        if (gate.hold) {
          gate.hold = false
          await new Promise<void>(resolve => { gate.release = resolve })
        }
        return { enabled }
      }
      if (command !== "set_prevent_sleep") throw new Error("Unexpected command")
      const enabled = args?.enabled === true
      return new Promise((resolve, reject) => {
        pending.set(owner, {
          finish() {
            saved.set(owner, enabled)
            resolve({ enabled })
          },
          reject: () => reject(new Error("Old request failed")),
        })
      })
    },
  }
}

function Computer({ relay }: { relay: SettingsRelayLike }) {
  const read = useHostCommand(relay, "get_prevent_sleep", relay.browserOnline, "laptop")
  const toggle = usePreventSleepToggle(relay, relay.browserOnline === true, read)
  return <button disabled={toggle.disabled} aria-pressed={toggle.checked}
    onClick={() => void toggle.toggle(!toggle.checked)}>Prevent sleep</button>
}

export function Settings() {
  const [owner, choose] = useState("First")
  const [notice, notify] = useState("")
  const [login, setLogin] = useState(0)
  const [online, setOnline] = useState(true)
  const [mounted, setMounted] = useState(true)
  const relay = useMemo(() => ({
    ...connection(owner), browserOnline: online,
    settingsSession: { id: String(login), current: () => true },
  }), [owner, login, online])
  const context = { act: { notify } } as unknown as SettingsContextValue
  return <SettingsProvider {...context}>
    <button onClick={() => choose(owner === "First" ? "Second" : "First")}>Switch server</button>
    <output id="owner">{owner}</output>
    <button onClick={() => setLogin(n => n + 1)}>New login</button>
    <button onClick={() => setOnline(v => !v)}>{online ? "Disconnect" : "Reconnect"}</button>
    <button onClick={() => setMounted(v => !v)}>{mounted ? "Leave settings" : "Open settings"}</button>
    {mounted && <Computer relay={relay} />}
    <output id="notice">{notice}</output>
  </SettingsProvider>
}

Object.assign(window, { pending, counts, gate })
createRoot(document.getElementById("root")!).render(<StrictMode><Settings /></StrictMode>)
