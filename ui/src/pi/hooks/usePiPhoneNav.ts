import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { setPageTitleStandIn } from "@/chat/hooks"
import type { PiAppProps } from "@/pi/containers/types"
import { usePiMotion } from "@/pi/hooks/useReducedMotion"
import {
  isPhonePushPage,
  PHONE_PAGE_EASING,
  phoneBaseOf,
  phoneHistoryStep,
  phoneLayersOf,
  phoneNavInit,
  phonePageFrames,
  phonePageOf,
  phonePageTransition,
  phonePushClosed,
  phoneRouteOf,
  phoneRouteStep,
  samePhoneRoute,
  type PiPhoneBase,
  type PiPhoneBoot,
  type PiPhoneLayer,
  type PiPhonePageKey,
} from "@/pi/model/phoneRoute"
import { entryForAddress, openSessionRow } from "@/pi/model/sidebarSource"
import { mobileRouteUrl, parseMobileRoute, type MobileRoute } from "@/mobile/model"
import { useMobileNavigation } from "@/mobile/useMobileNavigation"
import { translate as __piT } from "../../i18n/index.ts"

/*
 * Mobile navigation (PLAN 6.2, line a; design §4.1, J08; R2/p6-lanes.md §2.5). Called once by interactive PhoneApp (skipped in static/gallery/#live: no history or transitions).
 * - List <-> conversation: useMobileNavigation (pushState / popstate, overlay sentinels, 350ms transition lock; mobile/*.ts reused verbatim).
 *   UI state changes (usePiUiState phonePage, relay.roomId) -> openConversation / goIndex; OS back/forward -> update phonePage.
 *   Who changed first is determined by routeRef (re-read from location.search on popstate) using pure rules in model/phoneRoute.ts.
 * - Search, pushed pages (new session, settings, terminal/changes/files), command palette, and sheets each push an overlay sentinel (overlayCount);
 *   OS back pops the topmost layer (closeTopOverlay: sheet -> command palette -> pushed page -> search). Closing a pushed page from UI returns to the prior page
 *   (new session / settings back arrow calls act.openSession); starting a new session opens its chat page.
 *   Search does not swap pages (covers current page in both list and drawer modes); opening a session from search waits for its sentinel to pop before pushing chat.
 * - Deep link ?device=&session=: resolve the real room (openSessionRow: selectDevice for other device, local select for unloaded);
 *   if room, current session, and manifest don't change for 5s without finding it -> "Session unavailable" (matches legacy MobileApp).
 * - 240ms transition (usePiMotion().pageTransitionMs, 0 when reduced motion): new page slides in via Web Animations (legacy keyframes);
 *   skipped if OS already played a back gesture animation (PopStateEvent.hasUAVisualTransition, iOS edge swipe).
 * Uses only existing usePiUiState fields/actions (P5B contract unchanged); navigation-local state ("session unavailable" timer, underlying page) lives here.
 */

/** Matches useMobileNavigation transition lock: retry once it expires if blocked */
const ROUTE_LOCK_MS = 350
/** Max wait for popstate triggered by history.back() */
const POP_WAIT_MS = 600
/** 5-second timeout rule from design J08 */
export const PHONE_UNAVAILABLE_MS = 5000
/** Window after popstate during which a page switch counts as triggered by OS back */
const UA_TRANSITION_WINDOW_MS = 400

type Target = { sessionId: string; deviceId?: string }
type NavLayer = PiPhoneLayer | "search"
type NavHistoryState = { __piMobile?: "index" | "conversation"; __piMobileLayer?: boolean } | null

const historyState = (): NavHistoryState => (window.history.state ?? null) as NavHistoryState

const routeOfTarget = (t: Target): MobileRoute => phoneRouteOf("chat", t.sessionId, t.deviceId)

const targetOf = (x: { sessionId: string; deviceId?: string }): Target => (x.deviceId ? { sessionId: x.sessionId, deviceId: x.deviceId } : { sessionId: x.sessionId })

export interface PiPhoneNav {
  /** Which page renders this frame (when closing a pushed page back to list from UI, render list immediately) */
  page: PiPhonePageKey
  /** Deep-linked / navigated session not yet found: chat renders "Opening session...", then "Session unavailable" after 5s */
  opening: { sessionId: string; unavailable: boolean } | null
  /** Back arrow and "Back to sessions" on "Opening session" / "Session unavailable" screens */
  back: () => void
  /** Hidden sentinel marker after page (transition animates the page root preceding it, skipping notice portal in between) */
  anchorRef: RefObject<HTMLSpanElement | null>
}

export function usePiPhoneNav({ relay, ui, act }: PiAppProps, boot: PiPhoneBoot): PiPhoneNav {
  const roomId = relay.roomId
  const deviceId = relay.lazySession?.deviceId ?? relay.rooms.find((r) => r.id === roomId)?.deviceId ?? relay.selectedDeviceId ?? undefined
  /** Active pushed page state: underlying page, initial session, page kind, and initial draft in that session's composer */
  const [push, setPush] = useState<{ base: PiPhoneBase; room: string; page: PiPhonePageKey; draft: string } | null>(null)
  /** Whether the pushed page was dismissed by OS back (closeTopOverlay already returned to underlying page) */
  const [pushByBack, setPushByBack] = useState(false)
  const [opening, setOpening] = useState<Target | null>(null)
  const [unavailable, setUnavailable] = useState(false)
  // Re-reconcile on popstate or transition-lock expiry
  const [tick, setTick] = useState(0)
  const rerun = useCallback(() => setTick((t) => t + 1), [])

  // Search is an overlay (layers.search below), not a page swap: opening search from chat in drawer mode stays on chat without touching history
  const raw = phonePageOf({ boot, view: ui.view, pane: ui.pane, phonePage: ui.phonePage, search: null, roomId, opening: opening != null })
  const pushClose = push && !isPhonePushPage(raw) && !pushByBack ? phonePushClosed({ base: push.base, roomAtOpen: push.room, roomId, phonePage: ui.phonePage }) : null
  // New session collided with a running session in the same cwd that was already active: room didn't change, but the draft was moved into its composer
  // (NewSessionContainer existing; back arrow keeps draft) -> also enter its chat page so user sees the draft and "Switched" notice
  const closed =
    pushClose?.kind === "list" && push?.page === "new" && roomId && relay.draft !== push.draft
      ? ({ kind: "forward", sessionId: roomId } as const)
      : pushClose
  const closedKind = closed?.kind ?? null
  const closedSession = closed?.kind === "forward" ? closed.sessionId : null
  const page: PiPhonePageKey = closedKind === "list" ? "list" : raw
  const overlays = phoneLayersOf({ page, paletteOpen: ui.paletteOpen, sheet: ui.sheet != null })
  // Search covers the whole list/chat screen as the lowest overlay layer: OS back closes higher layers first, search last
  const layers: NavLayer[] = ui.search != null ? ["search", ...overlays] : overlays

  const latest = useRef({ layers, page, base: null as PiPhoneBase | null, draft: relay.draft })
  useLayoutEffect(() => {
    latest.current = { layers, page, base: push?.base ?? null, draft: relay.draft }
  })
  const closeTopOverlay = useCallback(() => {
    const s = latest.current
    const top = s.layers[s.layers.length - 1]
    if (top === "sheet") act.closeSheet()
    else if (top === "palette") act.setPaletteOpen(false)
    else if (top === "push") {
      setPushByBack(true)
      if (s.page === "pane") act.setPane(null)
      else {
        act.setView("session")
        act.setPhonePage(s.base ?? "list")
      }
    } else if (top === "search") act.setSearch(null)
  }, [act])
  const { openConversation, goIndex } = useMobileNavigation({ overlayCount: layers.length, closeTopOverlay })

  /** Route mirror: re-read from location.search on popstate; updated directly on openConversation */
  const routeRef = useRef<MobileRoute>({ screen: "index" })
  const startedRef = useRef(false)
  const seenRef = useRef<{ page: PiPhonePageKey; roomId: string; deviceId?: string } | null>(null)
  const lastBaseRef = useRef<PiPhoneBase | null>(null)
  const userPopRef = useRef(false)
  const waitBackRef = useRef(false)
  const waitOpenRef = useRef<Target | null>(null)
  const lockUntilRef = useRef(0)
  const popAtRef = useRef<{ at: number; ua: boolean } | null>(null)
  const timers = useRef(new Set<number>())
  const later = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timers.current.delete(id)
      fn()
    }, ms)
    timers.current.add(id)
  }, [])
  useEffect(() => {
    const set = timers.current
    return () => {
      for (const id of set) window.clearTimeout(id)
      set.clear()
    }
  }, [])

  const pushConversation = useCallback(
    (to: Target) => {
      openConversation(to.deviceId, to.sessionId)
      routeRef.current = routeOfTarget(to)
      lockUntilRef.current = Date.now() + ROUTE_LOCK_MS
    },
    [openConversation],
  )
  /** Recently closed overlay sentinel still unwinding: wait for useMobileNavigation's history.back() popstate before pushing chat (or push on timeout) */
  const pushAfterSentinel = useCallback(
    (to: Target) => {
      waitOpenRef.current = to
      later(() => {
        if (waitOpenRef.current !== to) return
        waitOpenRef.current = null
        pushConversation(to)
        rerun()
      }, POP_WAIT_MS)
    },
    [later, pushConversation, rerun],
  )

  const show = useCallback(
    (to: Target) => {
      if (ui.phonePage !== "chat") act.setPhonePage("chat")
      if (to.sessionId === roomId && (!to.deviceId || to.deviceId === deviceId)) {
        setOpening(null)
      } else {
        setOpening(to)
        setUnavailable(false)
      }
    },
    [act, roomId, deviceId, ui.phonePage],
  )

  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      // Still unwinding stale sentinels left over from reload: ignore those popstates as OS back
      if (!startedRef.current) return
      const next = parseMobileRoute(window.location.search)
      const changed = !samePhoneRoute(next, routeRef.current)
      routeRef.current = next
      popAtRef.current = { at: performance.now(), ua: (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true }
      if (changed) {
        // Route changed: either our own goIndex or OS back/forward
        if (waitBackRef.current) waitBackRef.current = false
        else userPopRef.current = true
        waitOpenRef.current = null
      } else if (waitOpenRef.current) {
        // Sentinel popped (URL unchanged), push chat entry now
        const to = waitOpenRef.current
        waitOpenRef.current = null
        pushConversation(to)
      }
      rerun()
    }
    window.addEventListener("popstate", onPop)
    return () => window.removeEventListener("popstate", onPop)
  }, [pushConversation, rerun])

  // First render: align URL and UI (layout effect, rewrites current history entry before useMobileNavigation mount effect reads location)
  const drainRef = useRef<"draining" | "done" | null>(null)
  useLayoutEffect(() => {
    if (startedRef.current || drainRef.current === "draining") return
    // Stale overlay sentinels (same URL) left on stack from before reload: pop them one by one first so OS back doesn't waste presses (same-document popstate)
    if (drainRef.current === null && historyState()?.__piMobileLayer && layers.length === 0) {
      drainRef.current = "draining"
      const finish = () => {
        if (drainRef.current !== "draining") return
        window.removeEventListener("popstate", onDrainPop)
        drainRef.current = "done"
        rerun()
      }
      const onDrainPop = () => {
        if (historyState()?.__piMobileLayer) window.history.back()
        else finish()
      }
      window.addEventListener("popstate", onDrainPop)
      window.history.back()
      later(finish, POP_WAIT_MS)
      return
    }
    startedRef.current = true
    const route = parseMobileRoute(window.location.search)
    const base = isPhonePushPage(page) ? phoneBaseOf({ boot, phonePage: ui.phonePage, roomId }) : (page as PiPhoneBase)
    const init = phoneNavInit({ route, ownConversation: historyState()?.__piMobile === "conversation", base, roomId, deviceId })
    if (init.kind === "rewrite") {
      window.history.replaceState(init.keepState ? window.history.state : null, "", mobileRouteUrl(location.pathname, location.search, location.hash, init.route))
      routeRef.current = init.route
    } else {
      routeRef.current = route
      if (init.kind === "list") {
        if (ui.phonePage !== "list") act.setPhonePage("list")
      } else show(targetOf(init))
    }
    seenRef.current = { page, roomId, deviceId }
    // Run on first render only (re-runs while unwinding stale sentinels)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  const triedRef = useRef("")
  const grant = useRef(relay.historyEpoch)
  const arrived = !!opening && roomId === opening.sessionId && (!opening.deviceId || opening.deviceId === deviceId)
  // Every commit: sync pushed page toggle, OS back/forward, and UI navigation to history
  useLayoutEffect(() => {
    if (!startedRef.current) return
    if (grant.current !== relay.historyEpoch) {
      grant.current = relay.historyEpoch
      for (const timer of timers.current) window.clearTimeout(timer)
      timers.current.clear()
      setOpening(null)
      setUnavailable(false)
      setPush(null)
      setPushByBack(false)
      waitOpenRef.current = null
      waitBackRef.current = false
      userPopRef.current = false
      triedRef.current = ""
      lockUntilRef.current = 0
      lastBaseRef.current = "list"
      seenRef.current = null
      routeRef.current = { screen: "index" }
      window.history.replaceState(null, "", mobileRouteUrl(location.pathname, location.search, location.hash, routeRef.current))
      return
    }
    if (arrived) {
      setOpening(null)
      setUnavailable(false)
    }
    if (isPhonePushPage(page)) {
      if (!push) setPush({ base: lastBaseRef.current ?? phoneBaseOf({ boot, phonePage: ui.phonePage, roomId }), room: roomId, page, draft: latest.current.draft })
      seenRef.current = { page, roomId, deviceId }
      return
    }
    lastBaseRef.current = page === "chat" ? "chat" : "list"
    if (push) {
      if (closedKind === "list") act.setPhonePage("list")
      else if (closedKind === "forward" && closedSession) {
        const to: Target = deviceId ? { sessionId: closedSession, deviceId } : { sessionId: closedSession }
        if (historyState()?.__piMobileLayer) pushAfterSentinel(to)
        else pushConversation(to)
      }
      setPush(null)
      setPushByBack(false)
      seenRef.current = { page, roomId, deviceId }
      return
    }
    const waiting = waitOpenRef.current
    if (waiting) {
      const selected = opening ?? { sessionId: roomId, deviceId }
      if (page === "chat" && waiting.sessionId === selected.sessionId &&
          (!waiting.deviceId || waiting.deviceId === selected.deviceId)) return
      // A newer navigation owns the pending pop, even on another device
      // using a copy of the same Pi session.
      waitOpenRef.current = null
      seenRef.current = null
    }
    if (waitBackRef.current) return
    const route = routeRef.current
    const base: PiPhoneBase = page === "chat" ? "chat" : "list"
    if (userPopRef.current) {
      userPopRef.current = false
      const matching = route.screen === "conversation" && route.deviceId && route.deviceId !== deviceId ? "" : roomId
      const step = phoneRouteStep(route, base, opening ? opening.sessionId : matching)
      if (step.kind === "list") {
        act.setPhonePage("list")
        setOpening(null)
        setUnavailable(false)
      } else if (step.kind === "chat") {
        act.setPhonePage("chat")
        setOpening(null)
      } else if (step.kind === "open") show(targetOf(step))
      seenRef.current = { page, roomId, deviceId }
      return
    }
    const seen = seenRef.current
    if (seen && seen.page === page && seen.roomId === roomId && seen.deviceId === deviceId) return
    const want = opening ? routeOfTarget(opening) : phoneRouteOf(base, roomId, deviceId)
    const step = phoneHistoryStep(route, want)
    if (step.kind !== "none") {
      const wait = lockUntilRef.current - Date.now()
      if (wait > 0) {
        // Inside transition lock: retry after expiry (seen stays stale so comparison reruns)
        later(rerun, wait + 20)
        return
      }
      if (step.kind === "push") {
        // A command can close a sheet one commit before its destination
        // arrives. Until popstate runs, the browser's current history entry
        // still belongs to that sheet.
        if (layers.length > 0) return
        if (historyState()?.__piMobileLayer) pushAfterSentinel(targetOf(step))
        else pushConversation(targetOf(step))
      } else {
        waitBackRef.current = true
        goIndex()
        lockUntilRef.current = Date.now() + ROUTE_LOCK_MS
        later(() => {
          if (!waitBackRef.current) return
          // popstate never arrived (goIndex locked or already on list): re-read URL and stop chasing
          waitBackRef.current = false
          routeRef.current = parseMobileRoute(window.location.search)
        }, POP_WAIT_MS)
      }
    }
    seenRef.current = { page, roomId, deviceId }
  }, [tick, relay.historyEpoch, arrived, page, roomId, deviceId, boot, ui.phonePage, push, closedKind, closedSession, opening, layers.length, act, show, later, rerun, pushConversation, pushAfterSentinel, goIndex])

  // Deep link / forward: resolve real room (matches legacy MobileApp; cross-device rows use sidebarSessionsOf + openSessionRow)
  const { authed, deviceMode, selectedDeviceId, devices, rooms, sessionDirectory, sessionPages, locateSession, selectListedSession } = relay
  const address = opening?.deviceId
  const windowPage = address ? sessionPages[address] : undefined
  const row = opening && !arrived ? entryForAddress(sessionDirectory.sessions, opening.sessionId, address) : null
  useEffect(() => {
    if (!opening || !authed || arrived || grant.current !== relay.historyEpoch) return
    const wantDevice = opening.deviceId
    if (wantDevice && deviceMode && selectedDeviceId !== wantDevice) {
      if (devices.some((d) => d.id === wantDevice)) relay.selectDevice(wantDevice)
      return
    }
    if (row) {
      const key = `${row.deviceId}:${row.id}:${row.openable ? 1 : 0}:${row.accessRevision ?? ""}`
      if (triedRef.current === key) return
      triedRef.current = key
      openSessionRow(relay, row, () => {})
      return
    }
    if (!deviceMode && rooms.some((r) => r.id === opening.sessionId)) relay.selectRoom(opening.sessionId)
    // relay method references are stable; relay itself is a fresh object every render, omit from deps
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opening, authed, arrived, relay.historyEpoch, roomId, deviceMode, selectedDeviceId, devices, rooms, row])

  const beyondPage = !!windowPage && (windowPage.hasMore || !!windowPage.error)
  const epoch = relay.historyEpoch
  const needsLookup = !row && !arrived && authed && !!address && address === selectedDeviceId && beyondPage
  useEffect(() => {
    if (!needsLookup || !opening || !address || grant.current !== epoch) return
    const controller = new AbortController()
    const active = () => !controller.signal.aborted && grant.current === epoch &&
      samePhoneRoute(routeRef.current, routeOfTarget(opening))
    void locateSession(address, opening.sessionId, controller.signal).then(found => {
      if (!active()) return
      if (!found) setUnavailable(true)
      else selectListedSession(found)
    }, () => { if (active()) setUnavailable(true) })
    return () => controller.abort()
  }, [needsLookup, opening, address, epoch, windowPage?.accessRevision, windowPage?.searchVersion, locateSession, selectListedSession])

  // 5s rule: no change to room, current session, or manifest for 5s without finding it -> unavailable (resets on change; cleared when found)
  const { sessionsLoading } = relay
  useEffect(() => {
    if (!opening || arrived) return
    const id = window.setTimeout(() => setUnavailable(true), PHONE_UNAVAILABLE_MS)
    return () => window.clearTimeout(id)
  }, [opening, arrived, roomId, rooms, sessionsLoading])

  // Tab title: we are not displaying the previous active room in relay, so omit it from title
  const titleStandIn = opening ? (unavailable ? __piT("Session unavailable") : __piT("Opening session…")) : null
  useEffect(() => setPageTitleStandIn(titleStandIn), [titleStandIn])
  useEffect(() => () => setPageTitleStandIn(null), [])

  const back = useCallback(() => {
    setOpening(null)
    setUnavailable(false)
    act.setPhonePage("list")
  }, [act])

  // 240ms transition: animate only the incoming page (previous page is already unmounted)
  const { pageTransitionMs } = usePiMotion()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const lastPageRef = useRef<PiPhonePageKey | null>(null)
  const animRef = useRef<Animation | null>(null)
  useLayoutEffect(() => {
    const from = lastPageRef.current
    lastPageRef.current = page
    const direction = phonePageTransition(from, page)
    if (!direction || pageTransitionMs <= 0) return
    const pop = popAtRef.current
    if (pop?.ua && performance.now() - pop.at < UA_TRANSITION_WINDOW_MS) return
    // Notice portal (PhoneApp [data-pi-notice-slot]) may sit between page and marker; skip it to find the page root
    let el = anchorRef.current?.previousElementSibling ?? null
    while (el?.hasAttribute("data-pi-notice-slot")) el = el.previousElementSibling
    if (!(el instanceof HTMLElement) || typeof el.animate !== "function") return
    animRef.current?.cancel()
    animRef.current = el.animate(phonePageFrames(direction), { duration: pageTransitionMs, easing: PHONE_PAGE_EASING })
  }, [page, pageTransitionMs])

  return { page, opening: opening ? { sessionId: opening.sessionId, unavailable } : null, back, anchorRef }
}
