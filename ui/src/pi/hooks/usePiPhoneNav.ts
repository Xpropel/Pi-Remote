import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react"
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
  type PiPhonePushClose,
} from "@/pi/model/phoneRoute"
import { entryForAddress, openSessionRow } from "@/pi/model/sidebarSource"
import { MOBILE_BACK_EVENT, mobileRouteUrl, parseMobileRoute, type MobileRoute } from "@/mobile/model"
import { useMobileNavigation } from "@/mobile/useMobileNavigation"
import { translate as __piT } from "../../i18n/index.ts"

/*
 * Mobile navigation (PLAN 6.2, line a; design §4.1, J08; R2/p6-lanes.md §2.5). Called once by interactive PhoneApp (skipped in static/gallery/#live: no history or transitions).
 * - List <-> conversation: useMobileNavigation (pushState / popstate, overlay sentinels). This controller owns the transition lock and retries.
 *   UI state changes (usePiUiState phonePage, relay.roomId) -> openConversation / goIndex; OS back/forward -> update phonePage.
 *   Who changed first is determined by routeRef (re-read from location.search on popstate) using pure rules in model/phoneRoute.ts.
 * - Search, pushed pages (new session, settings, terminal/changes/files), command palette, and sheets each push an overlay sentinel (overlayCount);
 *   OS back pops the topmost layer (closeTopOverlay: sheet -> command palette -> pushed page -> search). Closing a pushed page from UI returns to the prior page
 *   (new session / settings back arrow calls act.openSession); starting a new session opens its chat page.
 *   Search does not swap pages (covers current page in both list and drawer modes); opening a session from search waits for its sentinel to pop before pushing chat.
 * - Deep link ?device=&session=: resolve the real room (openSessionRow: selectDevice for other device, local select for unloaded);
 *   if the target makes no progress for 5s, allow a fresh attempt or a return to the list.
 * - 240ms transition (usePiMotion().pageTransitionMs, 0 when reduced motion): new page slides in via Web Animations (legacy keyframes);
 *   skipped if OS already played a back gesture animation (PopStateEvent.hasUAVisualTransition, iOS edge swipe).
 * A list choice can survive a trip to Device Center. Navigation timers,
 * visits and the page beneath a sheet belong to this mounted shell.
 */

/** Debounce duplicate list and chat gestures, retrying when the transition finishes. */
const ROUTE_LOCK_MS = 350
/** Max wait for popstate triggered by history.back() */
const POP_WAIT_MS = 600
/** 5-second timeout rule from design J08 */
export const PHONE_UNAVAILABLE_MS = 5000
/** Window after popstate during which a page switch counts as triggered by OS back */
const UA_TRANSITION_WINDOW_MS = 400

type Target = { sessionId: string; deviceId?: string }
type Visit = {
  epoch: number
  base: PiPhoneBase
  push?: { page: PiPhonePageKey; room: string; device?: string; draft: string; back?: boolean; picked?: Target }
  returned?: { action: PiPhonePushClose; room: string; page: PiPhonePageKey; phonePage: string }
}

type NavLayer = PiPhoneLayer | "search" | (() => void)
type NavHistoryState = { __piMobile?: "index" | "conversation"; __piMobileLayer?: boolean } | null

const historyState = (): NavHistoryState => (window.history.state ?? null) as NavHistoryState

const routeOfTarget = (t: Target): MobileRoute => phoneRouteOf("chat", t.sessionId, t.deviceId)

const targetOf = (x: { sessionId: string; deviceId?: string }): Target => (x.deviceId ? { sessionId: x.sessionId, deviceId: x.deviceId } : { sessionId: x.sessionId })

export interface PiPhoneNav {
  /** Which page renders this frame (when closing a pushed page back to list from UI, render list immediately) */
  page: PiPhonePageKey
  /** Deep-linked / navigated session not yet found: chat renders "Opening session...", then "Session unavailable" after 5s */
  opening: { sessionId: string; unavailable: boolean; timedOut: boolean; retry?: () => void } | null
  /** Back arrow and "Back to sessions" on "Opening session" / "Session unavailable" screens */
  back: () => void
  /** Pending rows can point to the active room or to an unloaded catalog page. */
  openFromInbox: (sessionId: string, deviceId?: string) => void
  /** Hidden sentinel marker after page (transition animates the page root preceding it, skipping notice portal in between) */
  anchorRef: RefObject<HTMLSpanElement | null>
}

export function usePiPhoneNav({ relay, ui, act }: PiAppProps, boot: PiPhoneBoot, local: readonly (() => void)[] = []): PiPhoneNav {
  const roomId = relay.roomId
  const deviceId = relay.lazySession?.deviceId ?? relay.rooms.find((r) => r.id === roomId)?.deviceId ?? relay.selectedDeviceId ?? undefined
  const listDevice = ui.phonePage === "list" && ui.phoneListDevice === relay.selectedDeviceId ? ui.phoneListDevice : undefined
  const epoch = relay.historyEpoch
  const [pending, setPending] = useState<{ epoch: number; target: Target } | null>(null)
  const [failure, setFailure] = useState<{ target: Target; timedOut: boolean } | null>(null)
  const target = pending?.epoch === epoch ? pending.target : null
  const arrived = target && target.sessionId === roomId && (!target.deviceId || target.deviceId === deviceId)
  const opening = arrived ? null : target
  const unavailable = !!opening && failure?.target === opening
  if (pending && !opening) setPending(null)
  // Re-reconcile on popstate or transition-lock expiry
  const [tick, setTick] = useState(0)
  const rerun = useCallback(() => setTick((t) => t + 1), [])

  // Search is an overlay (layers.search below), not a page swap: opening search from chat in drawer mode stays on chat without touching history
  const raw = phonePageOf({ boot, view: ui.view, pane: ui.pane, phonePage: ui.phonePage, search: null, roomId, opening: opening != null })
  // Record the underlying page only when we enter a pushed page. A return is
  // consumed once by history reconciliation and never retains the old draft.
  const [visit, setVisit] = useState<Visit>(() => ({
    epoch, base: phoneBaseOf({ boot, phonePage: ui.phonePage, roomId }),
  }))
  const { base, push, returned } = visit
  const pushed = isPhonePushPage(raw)
  if (visit.epoch !== epoch) {
    setVisit({ epoch, base: "list" })
  } else if (pushed && !push) {
    setVisit({ epoch, base, push: { page: raw, room: roomId, device: deviceId, draft: relay.draft } })
  } else if (!pushed && push) {
    let action: PiPhonePushClose = push.back ? { kind: "none" }
      : push.picked ? { kind: "forward", sessionId: push.picked.sessionId }
      : phonePushClosed({ base, roomAtOpen: push.room, deviceAtOpen: push.device, roomId, deviceId, phonePage: ui.phonePage })
    // An existing session in the same folder received the new prompt.
    if (action.kind === "list" && push.page === "new" && roomId && relay.draft !== push.draft) {
      action = { kind: "forward", sessionId: roomId }
    }
    setVisit({
      epoch, base: action.kind === "list" ? "list" : raw,
      returned: { action, room: roomId, page: raw, phonePage: ui.phonePage },
    })
  } else if (!pushed && (returned
    ? returned.page !== raw || returned.room !== roomId || returned.phonePage !== ui.phonePage
    : base !== raw)) {
    setVisit({ epoch, base: raw })
  }
  const page: PiPhonePageKey = returned?.action.kind === "list" ? "list" : raw
  const overlays = phoneLayersOf({ page, paletteOpen: ui.paletteOpen, sheet: ui.sheet != null })
  // Search covers the whole list/chat screen as the lowest overlay layer: OS back closes higher layers first, search last
  const layers: NavLayer[] = ui.search != null ? ["search", ...overlays] : overlays
  // Search, a pushed page or an app sheet replaces the local surface.
  if (!layers.length) layers.push(...local)

  const latest = useRef({ layers, page, base })
  useLayoutEffect(() => {
    latest.current = { layers, page, base }
  })
  const closeTopOverlay = useCallback(() => {
    const s = latest.current
    const top = s.layers[s.layers.length - 1]
    if (typeof top === "function") top()
    else if (top === "sheet") act.closeSheet()
    else if (top === "palette") act.setPaletteOpen(false)
    else if (top === "push") {
      setVisit(previous => previous.push ? { ...previous, push: { ...previous.push, back: true } } : previous)
      if (s.page === "pane") act.setPane(null)
      else {
        act.setView("session")
        act.setPhonePage(s.base)
      }
    } else if (top === "search") act.setSearch(null)
  }, [act, setVisit])
  const { openConversation, goIndex, resetIndex, replaceIndexDevice } = useMobileNavigation({ overlayCount: layers.length, closeTopOverlay })

  /** Route mirror: re-read from location.search on popstate; updated directly on openConversation */
  const routeRef = useRef<MobileRoute>({ screen: "index" })
  const startedRef = useRef(false)
  const seenRef = useRef<{ page: PiPhonePageKey; roomId: string; deviceId?: string } | null>(null)
  const handledReturn = useRef<Visit["returned"]>(undefined)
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
    return () => {
      window.clearTimeout(id)
      timers.current.delete(id)
    }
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

  const show = useEffectEvent((to: Target) => {
    if (ui.phonePage !== "chat") act.setPhonePage("chat")
    const current = to.sessionId === roomId && (!to.deviceId || to.deviceId === deviceId)
    setPending(current ? null : { target: to, epoch })
  })

  const followHistory = useEffectEvent((route: MobileRoute) => {
    if (route.screen === "index" && route.deviceId && route.deviceId !== relay.selectedDeviceId &&
        relay.devices.some(device => device.id === route.deviceId)) relay.selectDevice(route.deviceId)
    const matching = route.screen === "conversation" && route.deviceId && route.deviceId !== deviceId ? "" : roomId
    const visible = opening ? (samePhoneRoute(route, routeOfTarget(opening)) ? opening.sessionId : "") : matching
    const step = phoneRouteStep(route, page === "chat" ? "chat" : "list", visible)
    if (step.kind === "list" || step.kind === "chat") {
      act.setPhonePage(step.kind)
      setPending(null)
    } else if (step.kind === "open") show(targetOf(step))
  })

  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      // Still unwinding stale sentinels left over from reload: ignore those popstates as OS back
      if (!startedRef.current) return
      // Forward can return to the same-URL entry of a dismissed menu.
      // There is no longer a surface to restore or close on the next Back.
      if (historyState()?.__piMobileLayer && !latest.current.layers.length) {
        window.history.back()
        return
      }
      const next = parseMobileRoute(window.location.search)
      const changed = !samePhoneRoute(next, routeRef.current)
      routeRef.current = next
      popAtRef.current = { at: performance.now(), ua: (event as PopStateEvent & { hasUAVisualTransition?: boolean }).hasUAVisualTransition === true }
      if (changed) {
        // Route changed: either our own goIndex or OS back/forward
        if (waitBackRef.current) waitBackRef.current = false
        else {
          userPopRef.current = true
          followHistory(next)
        }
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
  const restore = useEffectEvent(() => {
    startedRef.current = true
    const route = parseMobileRoute(window.location.search)
    // Device Center replaces the phone shell. Its explicit choice must win
    // over the chat address left behind by the previous mount. Leave seenRef
    // unset so normal reconciliation pops the chat, then updates the list.
    if (listDevice && route.screen === "conversation" && historyState()?.__piMobile === "conversation") {
      routeRef.current = route
      return
    }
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
  })
  const grant = useRef(epoch)
  const drainRef = useRef<"draining" | "done" | null>(null)
  useLayoutEffect(() => {
    if (startedRef.current || drainRef.current === "draining") return
    // Revocation may interrupt an asynchronous back traversal. Let the grant
    // reset below own the URL and never restore the old session in that case.
    if (grant.current !== epoch) {
      startedRef.current = true
      return
    }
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
      let live = true
      // Strict Mode may dispose the first mount before the browser traverses.
      queueMicrotask(() => { if (live && drainRef.current === "draining") window.history.back() })
      const cancel = later(finish, POP_WAIT_MS)
      return () => {
        live = false
        cancel()
        window.removeEventListener("popstate", onDrainPop)
        if (drainRef.current === "draining") drainRef.current = null
      }
    }
    restore()
  }, [tick, epoch, layers.length, rerun, later])

  const triedRef = useRef<{ target: Target; key: string } | null>(null)
  // Every commit: sync pushed page toggle, OS back/forward, and UI navigation to history
  useLayoutEffect(() => {
    if (!startedRef.current) return
    if (grant.current !== epoch) {
      grant.current = epoch
      for (const timer of timers.current) window.clearTimeout(timer)
      timers.current.clear()
      handledReturn.current = undefined
      waitOpenRef.current = null
      waitBackRef.current = false
      userPopRef.current = false
      triedRef.current = null
      lockUntilRef.current = 0
      if (ui.phonePage !== "list") act.setPhonePage("list")
      seenRef.current = null
      routeRef.current = { screen: "index" }
      resetIndex()
      return
    }
    if (isPhonePushPage(page)) {
      seenRef.current = { page, roomId, deviceId }
      return
    }
    if (returned && handledReturn.current !== returned) {
      handledReturn.current = returned
      const closed = returned.action
      if (closed.kind === "list") act.setPhonePage("list")
      else if (closed.kind === "forward") {
        const closedSession = closed.sessionId
        const to = opening ?? targetOf({ sessionId: closedSession, deviceId })
        if (historyState()?.__piMobileLayer) pushAfterSentinel(to)
        else pushConversation(to)
      }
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
    // Consume a deliberate switch only after arriving at the real index,
    // never on an overlay sentinel or on the previous chat's history entry.
    if (ui.phoneListDevice && !listDevice) act.setPhonePage(ui.phonePage)
    if (listDevice && page === "list" && route.screen === "index" && !layers.length && !historyState()?.__piMobileLayer) {
      if (route.deviceId !== listDevice) {
        replaceIndexDevice(listDevice)
        routeRef.current = { screen: "index", deviceId: listDevice }
      }
      act.setPhonePage("list")
    }
    if (userPopRef.current) {
      userPopRef.current = false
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
        // A device switch can close the drawer and its menu together.
        // Wait for their entries to unwind before popping the chat itself.
        if (layers.length || historyState()?.__piMobileLayer) return
        waitBackRef.current = true
        goIndex()
        lockUntilRef.current = Date.now() + ROUTE_LOCK_MS
        later(() => {
          if (!waitBackRef.current) return
          // popstate never arrived (already on list): re-read URL and stop chasing
          waitBackRef.current = false
          routeRef.current = parseMobileRoute(window.location.search)
        }, POP_WAIT_MS)
      }
    }
    seenRef.current = { page, roomId, deviceId }
  }, [tick, epoch, page, roomId, deviceId, ui.phonePage, returned, opening, layers.length, act, later, rerun,
    pushConversation, pushAfterSentinel, goIndex, resetIndex, replaceIndexDevice, listDevice, ui.phoneListDevice])

  // Deep link / forward: resolve real room (matches legacy MobileApp; cross-device rows use sidebarSessionsOf + openSessionRow)
  const { authed, deviceMode, selectedDeviceId, devices, rooms, sessionDirectory, sessionPages,
    locateSession, selectDevice, selectRoom, selectListedSession } = relay
  const address = opening?.deviceId
  const windowPage = address ? sessionPages[address] : undefined
  const row = opening ? entryForAddress(sessionDirectory.sessions, opening.sessionId, address) : null
  useEffect(() => {
    if (!opening || !authed || grant.current !== epoch) return
    const wantDevice = opening.deviceId
    if (wantDevice && deviceMode && selectedDeviceId !== wantDevice) {
      if (devices.some((d) => d.id === wantDevice)) selectDevice(wantDevice)
      return
    }
    if (row) {
      const key = JSON.stringify([row.deviceId, row.id, row.openable, row.accessRevision, row.clearedAt])
      if (triedRef.current?.target === opening && triedRef.current.key === key) return
      triedRef.current = { target: opening, key }
      openSessionRow({ roomId, selectedDeviceId, selectDevice, selectRoom, selectListedSession }, row, () => {})
      return
    }
    if (!deviceMode && rooms.some((r) => r.id === opening.sessionId)) selectRoom(opening.sessionId)
  }, [opening, authed, epoch, roomId, deviceMode, selectedDeviceId, devices, rooms, row, selectDevice, selectRoom, selectListedSession])

  const beyondPage = !!windowPage && (windowPage.hasMore || !!windowPage.error)
  const needsLookup = !row && authed && !!address && address === selectedDeviceId && beyondPage
  useEffect(() => {
    if (!needsLookup || !opening || !address || grant.current !== epoch) return
    const controller = new AbortController()
    const active = () => !controller.signal.aborted && grant.current === epoch &&
      (waitOpenRef.current === opening || samePhoneRoute(routeRef.current, routeOfTarget(opening)))
    void locateSession(address, opening.sessionId, controller.signal).then(found => {
      if (!active()) return
      if (!found) setFailure({ target: opening, timedOut: false })
      else selectListedSession(found)
    }, () => { if (active()) setFailure({ target: opening, timedOut: false }) })
    return () => controller.abort()
  }, [needsLookup, opening, address, epoch, windowPage?.accessRevision, windowPage?.searchVersion, locateSession, selectListedSession])

  // Only progress toward this address can renew its deadline. Other
  // sessions may publish a fresh room array on every streamed update.
  const attempt = authed && (needsLookup || !!row)
  useEffect(() => {
    if (!opening || unavailable) return
    const id = window.setTimeout(() => setFailure({ target: opening, timedOut: attempt }), PHONE_UNAVAILABLE_MS)
    return () => window.clearTimeout(id)
  }, [opening, unavailable, attempt, roomId, selectedDeviceId, row?.openable, row?.accessRevision, row?.clearedAt])

  const retry = useCallback(() => {
    // A new target identity cancels the old read and allows one new
    // selection, without adding an entry or replaying a retired grant.
    setPending(previous => previous?.epoch === epoch && previous.target === failure?.target
      ? { epoch, target: { ...previous.target } } : previous)
  }, [epoch, failure])

  // Tab title: we are not displaying the previous active room in relay, so omit it from title
  const titleStandIn = opening ? (unavailable ? __piT("Session unavailable") : __piT("Opening session…")) : null
  useEffect(() => setPageTitleStandIn(titleStandIn), [titleStandIn])
  useEffect(() => () => setPageTitleStandIn(null), [])

  const back = useCallback(() => {
    setPending(null)
    act.setPhonePage("list")
  }, [act])

  const openFromInbox = useCallback((sessionId: string, deviceId?: string) => {
    const picked = targetOf({ sessionId, deviceId })
    setVisit(previous => previous.push ? { ...previous, push: { ...previous.push, picked } } : previous)
    // A resolved row arrives immediately. Otherwise use the same scoped,
    // cancellable lookup as a deep link, even before the inbox entry pops.
    setPending({ epoch, target: picked })
    act.openSession()
  }, [act, epoch, setVisit])

  const top = layers.at(-1)
  const localBack = typeof top === "function" ? top : !top && opening ? back : null
  useLayoutEffect(() => {
    if (!localBack) return
    const handle = (event: Event) => {
      event.preventDefault()
      localBack()
    }
    window.addEventListener(MOBILE_BACK_EVENT, handle)
    return () => window.removeEventListener(MOBILE_BACK_EVENT, handle)
  }, [localBack])

  // 240ms transition: animate only the incoming page (previous page is already unmounted)
  const { pageTransitionMs } = usePiMotion()
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const lastPageRef = useRef<PiPhonePageKey | null>(null)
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
    const animation = el.animate(phonePageFrames(direction), { duration: pageTransitionMs, easing: PHONE_PAGE_EASING })
    return () => animation.cancel()
  }, [page, pageTransitionMs])

  return {
    page, back, openFromInbox, anchorRef,
    opening: opening ? {
      sessionId: opening.sessionId, unavailable,
      timedOut: unavailable && failure.timedOut, retry: unavailable && attempt ? retry : undefined,
    } : null,
  }
}
