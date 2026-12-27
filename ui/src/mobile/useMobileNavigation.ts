import { useCallback, useEffect, useRef, useState } from "react"
import { mobileRouteUrl, parseMobileRoute, routeSession, type MobileRoute } from "./model"

type OverlayOptions = {
  /** Count of currently open overlays: UiProvider dialog stack + mobile shell Sheet/menu. */
  overlayCount: number
  /** Close one layer from highest to lowest (dialog → menu → Sheet). */
  closeTopOverlay: () => void
}

export type MobileNavigation = {
  route: MobileRoute
  openConversation: (deviceId: string | undefined, sessionId: string) => void
  goIndex: () => void
  resetIndex: () => void
  replaceIndexDevice: (deviceId: string | undefined) => void
}

type HistoryState = {
  __piMobile?: "index" | "conversation"
  __piMobileLayer?: boolean
}

function state(): HistoryState {
  return (window.history.state || {}) as HistoryState
}

function currentUrl(route: MobileRoute): string {
  return mobileRouteUrl(location.pathname, location.search, location.hash, route)
}

/**
 * Chapter 3 §3.1.1 L0/L1 navigation stack.
 *
 * - List is root; opening a session from list calls pushState, switching on conversation page calls replaceState; back uses browser history, no second stack.
 * - On deep-link initial entry, rewrite current history entry as index first, then push conversation,
 *   so after refresh/share pressing back once returns to that device list instead of exiting the site.
 * - Opening an overlay pushes a same-URL sentinel; popstate closes top layer first, then returns to list, then exits.
 * - URL writes only device/session query params; preserve all other params verbatim.
 */
export function useMobileNavigation({ overlayCount, closeTopOverlay }: OverlayOptions): MobileNavigation {
  const [route, setRoute] = useState<MobileRoute>(() => parseMobileRoute(location.search))
  const routeRef = useRef(route)
  const overlayRef = useRef(overlayCount)
  const closeRef = useRef(closeTopOverlay)
  const prevOverlayRef = useRef(0)
  const ignorePopRef = useRef(0)
  const poppedRef = useRef(false)
  const initRef = useRef(false)
  /** Lock second navigation during transition (350ms timeout guard, §3.1.4). */
  const routeLockRef = useRef(0)

  useEffect(() => {
    routeRef.current = route
  }, [route])

  useEffect(() => {
    overlayRef.current = overlayCount
  }, [overlayCount])

  useEffect(() => {
    closeRef.current = closeTopOverlay
  }, [closeTopOverlay])

  const applyRoute = useCallback((next: MobileRoute) => {
    routeRef.current = next
    setRoute((prev) => (routeSession(prev) === routeSession(next) && prev.screen === next.screen && prev.deviceId === next.deviceId ? prev : next))
  }, [])

  // First mount: normalize history stack to [index, conversation?].
  useEffect(() => {
    if (initRef.current) return
    initRef.current = true
    const initial = parseMobileRoute(location.search)
    const saved = state()
    if (initial.screen === "conversation") {
      if (saved.__piMobile !== "conversation") {
        const indexUrl = currentUrl({ screen: "index", deviceId: initial.deviceId })
        window.history.replaceState({ __piMobile: "index" }, "", indexUrl)
        window.history.pushState({ __piMobile: "conversation" }, "", currentUrl(initial))
      }
    } else if (saved.__piMobile !== "index") {
      window.history.replaceState({ __piMobile: "index" }, "", currentUrl(initial))
    }
    applyRoute(initial)
  }, [applyRoute])

  useEffect(() => {
    const onPop = () => {
      if (ignorePopRef.current > 0) {
        ignorePopRef.current -= 1
        return
      }
      if (overlayRef.current > 0) {
        // User pressed back: close top overlay, keep current route.
        poppedRef.current = true
        closeRef.current()
        return
      }
      applyRoute(parseMobileRoute(location.search))
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [applyRoute])

  // One sentinel per overlay; consume it when a close button dismisses a layer so no empty history entry lingers.
  useEffect(() => {
    const prev = prevOverlayRef.current
    prevOverlayRef.current = overlayCount
    if (overlayCount > prev) {
      for (let index = prev; index < overlayCount; index += 1) {
        window.history.pushState({ ...(window.history.state || {}), __piMobileLayer: true }, "", location.href)
      }
      return
    }
    if (overlayCount < prev) {
      if (poppedRef.current) {
        poppedRef.current = false
        return
      }
      for (let index = overlayCount; index < prev; index += 1) {
        if (!state().__piMobileLayer) continue
        ignorePopRef.current += 1
        window.history.back()
      }
    }
  }, [overlayCount])

  const openConversation = useCallback(
    (deviceId: string | undefined, sessionId: string) => {
      if (Date.now() < routeLockRef.current) return
      const current = routeRef.current
      if (current.screen === "conversation" && current.sessionId === sessionId && (current.deviceId || undefined) === (deviceId || undefined)) return
      routeLockRef.current = Date.now() + 350
      const next: MobileRoute = { screen: "conversation", sessionId, ...(deviceId ? { deviceId } : {}) }
      const saved = state()
      if (saved.__piMobile === "conversation" && !saved.__piMobileLayer) {
        // Switching sessions while already on conversation entry (drawer, command palette, newly started session): replace in place so stack stays [index, conversation].
        window.history.replaceState({ __piMobile: "conversation" }, "", currentUrl(next))
      } else {
        // Stamp device onto the list entry about to become the lower layer so refresh after back stays on the same device.
        window.history.replaceState({ __piMobile: "index" }, "", currentUrl({ screen: "index", deviceId }))
        window.history.pushState({ __piMobile: "conversation" }, "", currentUrl(next))
      }
      applyRoute(next)
    },
    [applyRoute],
  )

  const goIndex = useCallback(() => {
    if (routeRef.current.screen === "index") return
    if (Date.now() < routeLockRef.current) return
    routeLockRef.current = Date.now() + 350
    window.history.back()
  }, [])

  /** A retired grant cannot leave the previous address or transition lock
   * active when the user explicitly chooses the same session again. */
  const resetIndex = useCallback(() => {
    routeLockRef.current = 0
    ignorePopRef.current = 0
    poppedRef.current = false
    const index: MobileRoute = { screen: "index" }
    window.history.replaceState({ __piMobile: "index" }, "", currentUrl(index))
    applyRoute(index)
  }, [applyRoute])

  const replaceIndexDevice = useCallback(
    (deviceId: string | undefined) => {
      const current = routeRef.current
      if (current.screen !== "index") return
      const next: MobileRoute = { screen: "index", ...(deviceId ? { deviceId } : {}) }
      window.history.replaceState({ __piMobile: "index" }, "", currentUrl(next))
      applyRoute(next)
    },
    [applyRoute],
  )

  return { route, openConversation, goIndex, resetIndex, replaceIndexDevice }
}
