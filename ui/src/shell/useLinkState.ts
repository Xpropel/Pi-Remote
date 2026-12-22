/**
 * Link display state (§2.7.2): instant 3-state + 30s offline degradation + 1.6s recovery banner.
 *
 * Relay `status` holds transient copy (connecting/authenticating/disconnected) and is ignored here; inputs are only
 * authentication, browser connectivity and retry state. Never-connected initial loads
 * hide the offline bar and leave feedback to the boot skeleton and composer loading state.
 */
import { useEffect, useState } from "react"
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

type LinkInput = Pick<Relay, "authed" | "everConnected" | "retryAt" | "browserOnline">
type Period = {
  phase: "first" | "down" | "up"
  since: number
  recovery: "open" | "closing" | null
}

/** Use the same display tick as the retry countdown. A browser can become
 * offline before its WebSocket closes, so both signals matter here. */
export function useLinkState(relay: LinkInput, now: number): LinkInfo {
  const base = linkStateOf({
    authed: relay.authed && relay.browserOnline,
    everConnected: relay.everConnected,
    retryAt: relay.retryAt,
  })
  const phase = base === "connected" ? "up" : relay.everConnected ? "down" : "first"
  const [period, setPeriod] = useState<Period>(() => ({ phase, since: now, recovery: null }))
  if (period.phase !== phase) {
    setPeriod({
      phase,
      since: now,
      recovery: phase === "up" && period.phase === "down" ? "open" : null,
    })
  }

  useEffect(() => {
    if (!period.recovery) return
    const opening = period.recovery === "open"
    const timer = window.setTimeout(() => {
      // Ignore an old fade if the link dropped again before the next frame.
      setPeriod(current => current !== period ? current : { ...period, recovery: opening ? "closing" : null })
    }, opening ? LINK_RECOVERED_MS : LINK_RECOVERED_FADE_MS)
    return () => window.clearTimeout(timer)
  }, [period])

  const downFor = phase === "up" ? 0 : Math.max(0, now - period.since)
  const state = degradedLinkState(base, downFor)
  let banner: OfflineBannerKind | null = null
  if (period.recovery && phase === "up") banner = "recovered"
  else if (phase === "down") banner = state === "offline" || downFor < 600 ? "disconnected" : "reconnecting"
  return { state, banner, closing: period.recovery === "closing", downFor }
}
