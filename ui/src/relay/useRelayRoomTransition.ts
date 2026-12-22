import { useCallback, useEffect, useRef, type RefObject } from "react"
import { settlePendingStarts, type Device, type PendingStart, type RoomInfo } from "./devices"
import type { PendingBackfill } from "./relayTypes"

type RoomTransition = {
  roomRef: RefObject<string>
  roomsRef: RefObject<RoomInfo[]>
  devicesRef: RefObject<Device[]>
  onlineRef: RefObject<boolean>
  expectedSessionFile: RefObject<string | null>
  expectedRoomId: RefObject<string | null>
  pendingSwitchRef: RefObject<boolean>
  switchTicketRef: RefObject<number>
  pendingBackfillRef: RefObject<PendingBackfill | null>
  switchDeviceRef: RefObject<string | null>
  pendingWatchRef: RefObject<Record<string, PendingStart & { seen: Set<string> }>>
  armingRef: RefObject<Record<string, PendingStart & { seen: Set<string> }>>
  resolvedArmingAt: RefObject<Set<number>>
  onOffline: () => void
  onSwitching: () => void
}

/** A late roster or acknowledgement can belong to the previous selection.
 * Keep pending starts and the offline debounce tied to the same room refs. */
export function useRelayRoomTransition({
  roomRef, roomsRef, devicesRef, onOffline, onSwitching, onlineRef, expectedSessionFile: expectedSessionFileRef, expectedRoomId: expectedRoomIdRef,
  pendingSwitchRef, switchTicketRef, pendingBackfillRef, switchDeviceRef, pendingWatchRef, armingRef, resolvedArmingAt: resolvedArmingAtRef,
}: RoomTransition) {
  const resetRoomSwitch = useCallback(() => {
    switchTicketRef.current++
    switchDeviceRef.current = null
    pendingSwitchRef.current = false
    expectedRoomIdRef.current = null
    expectedSessionFileRef.current = null
    pendingBackfillRef.current = null
  }, [expectedRoomIdRef, expectedSessionFileRef, pendingBackfillRef, pendingSwitchRef, switchDeviceRef, switchTicketRef])
  /** Offline debounce timer: during session replacement old room goes offline before new room comes up,
   *  so an immediate red bar would flicker. Wait 2.5s and cancel if recovered; composer disables immediately anyway. */
  const offlineTimer = useRef<number | null>(null)
  const scheduleOffline = useCallback((roomId: string) => {
    if (offlineTimer.current) window.clearTimeout(offlineTimer.current)
    offlineTimer.current = window.setTimeout(() => {
      offlineTimer.current = null
      if (roomRef.current !== roomId) return
      if (roomsRef.current.find((room) => room.id === roomId)?.online) return
      // Switching sessions briefly drops the old room before the new room registers; ignore during grace window.
      if (expectedRoomIdRef.current || expectedSessionFileRef.current || pendingSwitchRef.current) {
        onSwitching()
        return
      }
      onlineRef.current = false
      onOffline()
    }, 2500)
  }, [roomRef, roomsRef, onOffline, onSwitching, onlineRef, expectedRoomIdRef, expectedSessionFileRef, pendingSwitchRef])
  const cancelOffline = useCallback(() => {
    if (offlineTimer.current) {
      window.clearTimeout(offlineTimer.current)
      offlineTimer.current = null
    }
  }, [])

  useEffect(() => cancelOffline, [cancelOffline])

  const takePendingRooms = useCallback((list: RoomInfo[]) => settlePendingStarts(
    list, devicesRef.current, armingRef.current, pendingWatchRef.current, resolvedArmingAtRef.current,
  ), [devicesRef, pendingWatchRef, armingRef, resolvedArmingAtRef])

  return { resetRoomSwitch, scheduleOffline, cancelOffline, takePendingRooms }
}
