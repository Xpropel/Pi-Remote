import { useEffect, useState, useSyncExternalStore } from "react"
import { nextUnseen, pageTitle } from "@/relay/presence"
import { roomTitle } from "@/relay/titleText"
import type { Relay } from "@/relay/useRelay"

/** Visual viewport offset and height when the mobile soft keyboard is open (iOS does not shrink the layout viewport); null when closed. */
export function useKeyboardFrame() {
  const [frame, setFrame] = useState<{ top: number; height: number } | null>(null)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!viewport) return
    const update = () => {
      const layout = document.documentElement.clientHeight
      const gap = Math.max(0, Math.round(layout - viewport.offsetTop - viewport.height))
      if (gap > 80) {
        setFrame({ top: viewport.offsetTop, height: viewport.height })
        window.scrollTo(0, 0)
      } else {
        setFrame(null)
      }
    }
    update()
    viewport.addEventListener("resize", update)
    viewport.addEventListener("scroll", update)
    return () => {
      viewport.removeEventListener("resize", update)
      viewport.removeEventListener("scroll", update)
    }
  }, [])
  return frame
}

function pageHidden() {
  return document.visibilityState === "hidden"
}

export interface UsePageTitleOptions {
  /** Whether to show the background-completion checkmark prefix (Settings > Notifications: task completion / badge). Defaults to true to preserve legacy behavior. */
  completion?: boolean
  /** Privacy mode: omit session title from document.title (keep marker prefix). */
  privacy?: boolean
  /** Settings > Notifications "Always notify": show completion prefix even while foregrounded; clears on focus return / after 8s. */
  always?: boolean
}

/**
 * When the UI is not rendering relay's active session (e.g. mobile deep link "Opening session... / Session unavailable"), use this text for the tab title
 * instead of the previous session's name and running/done prefix; null = normal. document.title is global, so the override is module-level too.
 */
let titleStandIn: string | null = null
const standInListeners = new Set<() => void>()

export function setPageTitleStandIn(text: string | null) {
  if (titleStandIn === text) return
  titleStandIn = text
  for (const listener of standInListeners) listener()
}

function subscribeTitleStandIn(listener: () => void) {
  standInListeners.add(listener)
  return () => {
    standInListeners.delete(listener)
  }
}

const readTitleStandIn = () => titleStandIn

/**
 * Keeps the tab title synced with the session: running bullet, background turn completion checkmark (clears on return), disconnected label.
 * P9 fix W (review-1 P2-2): when waiting > 0 (any "awaiting your reply"), prefix "? ", overriding running and done markers;
 * both "? " and favicon badge are driven by this waiting count; favicon hook (useCompletionBadge) only draws and never mutates the title.
 * P13 Settings v2: completion / privacy / always are passed by the host from prefs.notifications and prefs.privacyMode;
 * omitting them preserves legacy behavior.
 */
export function usePageTitle(relay: Relay, waiting = 0, options: UsePageTitleOptions = {}) {
  const { completion = true, privacy = false, always = false } = options
  const standIn = useSyncExternalStore(subscribeTitleStandIn, readTitleStandIn)
  const room = relay.rooms.find((item) => item.id === relay.roomId) || null
  const [hidden, setHidden] = useState(pageHidden)
  const [track, setTrack] = useState({ busy: relay.busy, roomId: relay.roomId, unseen: false })
  if (track.busy !== relay.busy || track.roomId !== relay.roomId) {
    setTrack({
      busy: relay.busy,
      roomId: relay.roomId,
      unseen: completion ? nextUnseen(track, { busy: relay.busy, roomId: relay.roomId, hidden: hidden || always }) : false,
    })
  }
  useEffect(() => {
    const onChange = () => {
      const now = pageHidden()
      setHidden(now)
      // With "Always notify", do not clear a newly appeared completion mark on page return; let the 8s / interaction timer handle it.
      if (!now && !always) setTrack((prev) => (prev.unseen ? { ...prev, unseen: false } : prev))
    }
    document.addEventListener("visibilitychange", onChange)
    return () => document.removeEventListener("visibilitychange", onChange)
  }, [always])
  useEffect(() => {
    if (!always || hidden || !track.unseen) return
    const clear = () => setTrack((prev) => (prev.unseen ? { ...prev, unseen: false } : prev))
    const timer = window.setTimeout(clear, 8000)
    window.addEventListener("pointerdown", clear)
    window.addEventListener("keydown", clear)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener("pointerdown", clear)
      window.removeEventListener("keydown", clear)
    }
  }, [always, hidden, track.unseen])
  const linkLost = !!relay.token && relay.everConnected && !relay.authed
  const title = standIn
    ? pageTitle({ room: standIn, busy: false, unseenDone: false, linkLost, waiting: waiting > 0 })
    : pageTitle({
        room: privacy ? "" : room ? roomTitle(room) : "",
        busy: relay.busy && relay.online,
        unseenDone: completion && track.unseen,
        linkLost,
        waiting: waiting > 0,
      })
  useEffect(() => {
    document.title = title
  }, [title])
  useEffect(() => () => {
    document.title = "pi"
  }, [])
}
