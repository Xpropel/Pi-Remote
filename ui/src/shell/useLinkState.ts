/**
 * Link display state (§2.7.2): instant 3-state + 30s offline degradation + 1.6s recovery banner.
 *
 * Relay `status` holds transient copy (connecting/authenticating/disconnected) and is ignored here; inputs are only
 * the three stable fields authed / everConnected / retryAt. Never-connected initial loads
 * hide the offline bar and leave feedback to the boot skeleton and composer loading state.
 */
import { useEffect, useRef, useState } from "react"
import type { Relay } from "@/relay/useRelay"
import {
  LINK_RECOVERED_FADE_MS,
  LINK_RECOVERED_MS,
  degradedLinkState,
  linkStateOf,
  type LinkState,
} from "./shellModel"

export type OfflineBannerKind = "disconnected" | "reconnecting" | "recovered"

export type LinkInfo = {
  /** Display state after 30s degradation: shared by pill / sidebar dot / connection page. */
  state: LinkState
  /** Offline bar content; null = hidden. */
  banner: OfflineBannerKind | null
  /** Recovery state is running its 200ms collapse; CSS transitions height. */
  closing: boolean
  /** Milliseconds elapsed while disconnected; 0 when connected. */
  downFor: number
}

type LinkInput = Pick<Relay, "authed" | "everConnected" | "retryAt">

export function useLinkState(relay: LinkInput): LinkInfo {
  const base = linkStateOf(relay)
  const [now, setNow] = useState(() => Date.now())
  const [recovered, setRecovered] = useState(false)
  const [closing, setClosing] = useState(false)
  const downSince = useRef<number | null>(base === "connected" ? null : Date.now())
  const wasDown = useRef(base !== "connected" && relay.everConnected)
  const prevBase = useRef(base)
  const recoveryTimers = useRef<number[]>([])

  // Tick every second while disconnected for 30s degradation; stop timer once recovered.
  useEffect(() => {
    if (base === "connected") return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [base])

  useEffect(() => {
    const previous = prevBase.current
    prevBase.current = base

    if (base !== "connected") {
      if (relay.everConnected) wasDown.current = true
      if (downSince.current == null) downSince.current = Date.now()
      // Dropped again during recovery window: dismiss green bar immediately and return to offline bar.
      if (recovered || recoveryTimers.current.length) {
        for (const timer of recoveryTimers.current) window.clearTimeout(timer)
        recoveryTimers.current = []
        setRecovered(false)
        setClosing(false)
      }
      return
    }

    downSince.current = null
    if (previous === base || !wasDown.current) return
    wasDown.current = false
    setRecovered(true)
    setClosing(false)
    for (const timer of recoveryTimers.current) window.clearTimeout(timer)
    recoveryTimers.current = [
      window.setTimeout(() => setClosing(true), LINK_RECOVERED_MS),
      window.setTimeout(() => {
        recoveryTimers.current = []
        setRecovered(false)
        setClosing(false)
      }, LINK_RECOVERED_MS + LINK_RECOVERED_FADE_MS),
    ]
  }, [base, recovered, relay.everConnected])

  useEffect(
    () => () => {
      for (const timer of recoveryTimers.current) window.clearTimeout(timer)
      recoveryTimers.current = []
    },
    [],
  )

  // downSince is seeded in ref init if already offline on first frame; guard lazy init again for non-connected state.
  if (base !== "connected" && downSince.current == null) downSince.current = Date.now()
  const downFor = base === "connected" || downSince.current == null ? 0 : Math.max(0, now - downSince.current)
  const state = degradedLinkState(base, downFor)

  let banner: OfflineBannerKind | null = null
  if (recovered) banner = "recovered"
  else if (base !== "connected" && relay.everConnected) {
    // Just disconnected with no reconnect scheduled yet: show static "Connection lost", then "Reconnecting..." after 600ms.
    if (state === "offline") banner = "disconnected"
    else banner = downFor >= 600 ? "reconnecting" : "disconnected"
  }

  return { state, banner, closing: recovered ? closing : false, downFor }
}
