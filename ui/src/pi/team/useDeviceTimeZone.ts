import { useEffect, useState } from "react"
import { deviceTimeZone } from "@/relay/schedule"

// Phones can change zones while the team app is in the background. Refresh
// the local clock on return without polling or rebuilding it per keystroke.
export function useDeviceTimeZone(enabled = true) {
  const [zone, setZone] = useState(deviceTimeZone)
  useEffect(() => {
    if (!enabled) return
    const update = () => { if (!document.hidden) setZone(deviceTimeZone()) }
    update()
    window.addEventListener("focus", update)
    document.addEventListener("visibilitychange", update)
    return () => {
      window.removeEventListener("focus", update)
      document.removeEventListener("visibilitychange", update)
    }
  }, [enabled])
  return [zone, setZone] as const
}
