import { useEffect, useState } from "react"

const currentZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

// Phones can change zones while the team app is in the background. Refresh
// the local clock on return without polling or rebuilding it per keystroke.
export function useDeviceTimeZone(enabled = true) {
  const [zone, setZone] = useState(currentZone)
  useEffect(() => {
    if (!enabled) return
    const update = () => { if (!document.hidden) setZone(currentZone()) }
    update()
    window.addEventListener("focus", update)
    document.addEventListener("visibilitychange", update)
    return () => {
      window.removeEventListener("focus", update)
      document.removeEventListener("visibilitychange", update)
    }
  }, [enabled])
  return zone
}
