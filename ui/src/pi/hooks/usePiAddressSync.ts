import { useEffect, useRef } from "react"
import { usePiStatic } from "@/components/pi/shared"
import type { PiAppProps } from "@/pi/containers/types"
import { desktopAddressOf } from "@/pi/model/phoneRoute"

/*
 * Syncs desktop shell URL bar with the active session (called once by DesktopApp): updates `?device=&session=` via `history.replaceState` on room switch without pushing history.
 * Without this, resizing to phone width or sharing the URL would reopen the stale session via phoneNavInit.
 * Static mode (gallery) never touches history; preserves existing `history.state` (mobile nav's `__piMobile` marker).
 */
export function usePiAddressSync(relay: PiAppProps["relay"]): void {
  const isStatic = usePiStatic()
  const roomId = relay.roomId
  const deviceId = relay.lazySession?.deviceId ?? relay.rooms.find((r) => r.id === roomId)?.deviceId ?? relay.selectedDeviceId ?? undefined
  const lastRoomRef = useRef<string | null>(null)
  useEffect(() => {
    if (isStatic) return
    const owner = roomId ? JSON.stringify([deviceId, roomId]) : ""
    const moved = lastRoomRef.current !== null && lastRoomRef.current !== owner
    lastRoomRef.current = owner
    const url = desktopAddressOf(window.location, roomId, deviceId, moved)
    if (url != null) window.history.replaceState(window.history.state, "", url)
  }, [isStatic, roomId, deviceId])
}
