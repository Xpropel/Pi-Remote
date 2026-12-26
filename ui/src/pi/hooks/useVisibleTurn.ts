import { useEffect } from "react"
import { pageAway } from "@/chat/composer/faviconBadge"
import type { Relay } from "@/relay/useRelay"
import { useTranscriptStick } from "./useTranscriptStick"

/** A connection, subscription or cached history is not proof the user
 * saw the result. Wait for the focused transcript to paint at its tail.
 * Switching sessions or scrolling away invalidates that pending read. */
export function useVisibleTurn(relay: Relay, ready: boolean): void {
  const { scrollDown } = useTranscriptStick()
  const { roomId, dismissInbox } = relay
  const entry = ready && !relay.lazySession && !scrollDown && roomId && relay.authed && relay.serverCaps.includes("room.inbox")
    ? relay.inbox.find(row => row.roomId === roomId && row.subkind === "turn" && (!row.deviceId || row.deviceId === relay.selectedDeviceId))
    : undefined
  const key = entry?.key
  const receiptId = entry?.receiptId
  useEffect(() => {
    if (!key || !receiptId) return
    let timer: number | undefined
    const update = () => {
      window.clearTimeout(timer)
      if (pageAway()) return
      timer = window.setTimeout(() => {
        if (!pageAway()) dismissInbox(key, receiptId, roomId)
      }, 200)
    }
    update()
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [receiptId, key, roomId, dismissInbox])
}
