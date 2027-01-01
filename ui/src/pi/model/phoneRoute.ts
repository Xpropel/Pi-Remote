/**
 * Mobile navigation (PLAN 6.2, lane a; design §4.1, J08; R2/p6-lanes.md §2.5): maps pages to browser history stack. Pure functions loaded directly by node --test.
 * - Only two routes exist (MobileRoute in mobile/model.ts: index / conversation, URL ?device=&session=); useMobileNavigation manages
 *   pushState / popstate and overlay sentinels.
 * - Pushed pages (new session, settings, terminal / changes / file) don't change URL: they enter history as an overlay layer (overlayCount) like sheets and command palette;
 *   system back closes the topmost layer first (sheet -> command palette -> pushed page).
 * - Rendering still uses phonePage / view / pane in usePiUiState; this computes "which page now", "how history moves", and "how UI follows".
 */
import { mobileRouteUrl, parseMobileRoute, routeSession, type MobileRoute } from "../../mobile/model.ts"

/** Mobile pages: list page, chat page, and pushed pages (new session / settings / inbox / right pane) */
export type PiPhonePageKey = "list" | "chat" | "new" | "settings" | "pane" | "inbox"
/** Page underneath a pushed page */
export type PiPhoneBase = "list" | "chat"
/** Overlays on the history stack */
export type PiPhoneLayer = "push" | "palette" | "sheet"

/** Same as PiBootView.kind in model/boot.ts */
export type PiPhoneBoot = "connecting" | "no-devices" | "all-offline" | "ready"

export interface PiPhonePageInput {
  boot: PiPhoneBoot
  view: "session" | "new" | "settings" | "inbox"
  pane: string | null
  phonePage: "list" | "chat"
  search: string | null
  roomId: string
  /** Navigation is searching for a deep-link / forward target session (relay hasn't switched yet): show chat page "Opening session..." / "Session unavailable" */
  opening?: boolean
}

/**
 * Which page is active (P5 PhoneApp branches copied verbatim, plus opening).
 *
 * P12 fix (review overall-high-5): **pushed pages (new / settings) are unaffected by connection state** -- when cold-starting offline on mobile,
 * `boot=connecting/no-devices` must still allow entering settings/new; connecting suppresses only chat page (falls back to list),
 * without swallowing pushed pages. pane is a layer of chat page and remains suppressed by connecting.
 */
export function phonePageOf(i: PiPhonePageInput): PiPhonePageKey {
  if (i.view === "new") return "new"
  if (i.view === "settings") return "settings"
  if (i.view === "inbox") return "inbox"
  if (i.boot !== "connecting" && !i.opening && i.pane && i.roomId && i.phonePage === "chat") return "pane"
  if (i.opening) return "chat"
  if (i.boot === "connecting" || i.boot === "no-devices" || !i.roomId || i.phonePage === "list" || i.search != null) return "list"
  return "chat"
}

export function isPhonePushPage(page: PiPhonePageKey): page is "new" | "settings" | "pane" | "inbox" {
  return page === "new" || page === "settings" || page === "pane" || page === "inbox"
}

/** Page depth: determines transition direction (deeper = push, shallower = back) */
export function phonePageDepth(page: PiPhonePageKey): number {
  return page === "list" ? 0 : page === "chat" ? 1 : 2
}

/** Page underneath a pushed page inferred from UI state (used when dev route starts directly on a pushed page with no prior page drawn) */
export function phoneBaseOf(i: Pick<PiPhonePageInput, "boot" | "phonePage" | "roomId">): PiPhoneBase {
  return i.phonePage === "chat" && !!i.roomId && i.boot !== "connecting" && i.boot !== "no-devices" ? "chat" : "list"
}

/** Open overlays in the history stack, bottom to top: pushed page -> command palette -> sheet (system back closes topmost) */
export function phoneLayersOf(i: { page: PiPhonePageKey; paletteOpen: boolean; sheet: boolean }): PiPhoneLayer[] {
  const out: PiPhoneLayer[] = []
  if (isPhonePushPage(i.page)) out.push("push")
  if (i.paletteOpen) out.push("palette")
  if (i.sheet) out.push("sheet")
  return out
}

/** Route corresponding to current UI: chat page = current session, otherwise list */
export function phoneRouteOf(base: PiPhoneBase, roomId: string, deviceId?: string | null): MobileRoute {
  if (base !== "chat" || !roomId) return { screen: "index" }
  return deviceId ? { screen: "conversation", sessionId: roomId, deviceId } : { screen: "conversation", sessionId: roomId }
}

/** Device-less links may be resolved while connecting. Two explicitly
 * addressed copies of a session are distinct destinations. */
export function samePhoneRoute(a: MobileRoute, b: MobileRoute): boolean {
  if (a.screen === "index" || b.screen === "index") return a.screen === b.screen
  return a.sessionId === b.sessionId && (!a.deviceId || !b.deviceId || a.deviceId === b.deviceId)
}

/** How URL and UI reconcile when entering the mobile shell (first render) */
export type PiPhoneNavInit =
  /** Route is list: stay pinned on list page (subsequent auto-attached relay session won't hijack navigation, matching legacy mobile shell) */
  | { kind: "list" }
  /** UI is already on a session chat page (dev route start, tablet rotated back to portrait): rewrite current history entry, then build [list, conversation] as usual */
  | { kind: "rewrite"; route: MobileRoute; keepState: boolean }
  /** Route points to a session (deep link, refresh): locate it */
  | { kind: "open"; sessionId: string; deviceId?: string }

/**
 * ownConversation: current history entry is a conversation entry written by useMobileNavigation itself (history.state.__piMobile === "conversation"),
 * i.e. refresh / shell remount rather than an external deep link. If UI already moved to another session (e.g. switched in desktop shell while landscape on tablet), UI wins.
 */
export function phoneNavInit(i: { route: MobileRoute; ownConversation: boolean; base: PiPhoneBase; roomId: string; deviceId?: string | null }): PiPhoneNavInit {
  if (i.route.screen === "index") {
    return i.base === "chat" && i.roomId ? { kind: "rewrite", route: phoneRouteOf("chat", i.roomId, i.deviceId), keepState: false } : { kind: "list" }
  }
  if (i.ownConversation && i.base === "chat" && i.roomId) {
    const current = phoneRouteOf("chat", i.roomId, i.deviceId)
    if (!samePhoneRoute(current, i.route)) return { kind: "rewrite", route: current, keepState: true }
  }
  return i.route.deviceId ? { kind: "open", sessionId: i.route.sessionId, deviceId: i.route.deviceId } : { kind: "open", sessionId: i.route.sessionId }
}

/**
 * Desktop shell address bar (same ?device=&session= as mobile deep links, written via history.replaceState in usePiAddressSync without adding entries).
 * moved = room just changed: write current session (or list URL if none). When unchanged (just mounted, device id just populated), update only conversation URLs pointing to another session / device;
 * leave list URLs untouched (widening mobile list to desktop and shrinking back keeps list). Returns null when no write is needed.
 */
export function desktopAddressOf(at: { pathname: string; search: string; hash: string }, roomId: string, deviceId: string | null | undefined, moved: boolean): string | null {
  const now = parseMobileRoute(at.search)
  if (!moved && (now.screen === "index" || !roomId)) return null
  const want: MobileRoute = roomId ? phoneRouteOf("chat", roomId, deviceId) : deviceId ? { screen: "index", deviceId } : { screen: "index" }
  if (now.screen === want.screen && routeSession(now) === routeSession(want) && (now.deviceId ?? "") === (want.deviceId ?? "")) return null
  return mobileRouteUrl(at.pathname, at.search, at.hash, want)
}

/** How UI follows after system back / forward (popstate changed the route) */
export type PiPhoneRouteStep = { kind: "none" } | { kind: "list" } | { kind: "chat" } | { kind: "open"; sessionId: string; deviceId?: string }

export function phoneRouteStep(route: MobileRoute, base: PiPhoneBase, roomId: string): PiPhoneRouteStep {
  if (route.screen === "index") return base === "chat" ? { kind: "list" } : { kind: "none" }
  if (route.sessionId === roomId) return base === "chat" ? { kind: "none" } : { kind: "chat" }
  return route.deviceId ? { kind: "open", sessionId: route.sessionId, deviceId: route.deviceId } : { kind: "open", sessionId: route.sessionId }
}

/** How history follows after UI switches page (clicked session row, ‹, switched session): push = openConversation, back = goIndex (history.back) */
export type PiPhoneHistoryStep = { kind: "none" } | { kind: "push"; deviceId?: string; sessionId: string } | { kind: "back" }

export function phoneHistoryStep(route: MobileRoute, want: MobileRoute): PiPhoneHistoryStep {
  if (samePhoneRoute(route, want)) return { kind: "none" }
  if (want.screen === "index") return { kind: "back" }
  return want.deviceId ? { kind: "push", deviceId: want.deviceId, sessionId: want.sessionId } : { kind: "push", sessionId: want.sessionId }
}

/**
 * After a pushed page is closed by UI (‹, first message sent; not system back):
 * - New session started (session changed, returning to chat page): forward into that session's chat page (pop sentinel first, then push conversation entry);
 * - Page below was list while UI landed on chat (new session / settings ‹ called act.openSession, and newSession also sets phonePage to chat): return to list page;
 * - Otherwise: stay on the page below.
 */
export type PiPhonePushClose = { kind: "none" } | { kind: "list" } | { kind: "forward"; sessionId: string }

export function phonePushClosed(i: {
  base: PiPhoneBase; roomAtOpen: string; deviceAtOpen?: string; roomId: string; deviceId?: string; phonePage: PiPhoneBase
}): PiPhonePushClose {
  if (i.phonePage === "chat" && i.roomId &&
      !samePhoneRoute(phoneRouteOf("chat", i.roomAtOpen, i.deviceAtOpen), phoneRouteOf("chat", i.roomId, i.deviceId))) {
    return { kind: "forward", sessionId: i.roomId }
  }
  if (i.base === "list" && i.phonePage === "chat") return { kind: "list" }
  return { kind: "none" }
}

/** 240ms page transition keyframes (matching legacy mobile.css L0 / L1: push enters from right slightly faded; back brings underlying page back from -24% brightening) */
export const PHONE_PAGE_EASING = "cubic-bezier(0.32, 0.72, 0, 1)"

export function phonePageFrames(direction: "forward" | "back"): Keyframe[] {
  return direction === "forward"
    ? [
        { transform: "translateX(100%)", opacity: 0.82 },
        { transform: "translateX(0)", opacity: 1 },
      ]
    : [
        { transform: "translateX(-24%)", filter: "brightness(0.92)" },
        { transform: "translateX(0)", filter: "brightness(1)" },
      ]
}

/** Whether to animate transition from from to to and in which direction (skipped for same page and initial entry) */
export function phonePageTransition(from: PiPhonePageKey | null, to: PiPhonePageKey): "forward" | "back" | null {
  if (from == null || from === to) return null
  return phonePageDepth(to) >= phonePageDepth(from) ? "forward" : "back"
}
