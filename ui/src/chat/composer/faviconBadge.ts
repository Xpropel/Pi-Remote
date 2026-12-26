/** Tab badge: completion badge when the page is unfocused/hidden, plus persistent "waiting for your response" indicator.
 *  Sound chime is a separate module (sound.ts) sharing the same turnEnd signal and pageAway definition.
 *
 *  done = "● " + blue dot; error = "! " + red circle with white !; waiting = "? " + blue circle with white ? (P9 fix line W, review-1 P2-2).
 *  The "? " title prefix is owned by usePageTitle (it writes the title first); when waiting, this hook only draws the favicon and leaves the title alone
 *  to prevent MutationObserver from stacking "? ?" / "? ●"; other titles strip known prefixes first to avoid "● ●".
 *  The favicon inlines the original SVG and draws the badge on top, restoring the original href without refetching.
 *
 *  Pure logic (badge shapes / title prefix / priority) lives in ./badgeMarks.ts with zero dependencies for node --test.
 */

import { useEffect, useRef } from "react"
import {
  BADGE_COLOR,
  BADGE_MARK,
  badgeKindOf,
  badgeTitle,
  completionBadgeSvg,
  stripTitleMark,
  svgDataUri,
  type CompletionBadgeKind,
} from "./badgeMarks"

export * from "./badgeMarks"

export type BadgeRelay = {
  roomId: string
  turnEnd: {
    seq: number
    at: number
    roomId: string
    error: boolean
  } | null
}

/** Page is away: tab is hidden or window is unfocused. Shared by badges and sound chimes. */
export function pageAway(): boolean {
  if (typeof document === "undefined") return false
  if (document.visibilityState === "hidden") return true
  return typeof document.hasFocus === "function" && !document.hasFocus()
}

function faviconLink(): HTMLLinkElement | null {
  return (document.getElementById("app-favicon") as HTMLLinkElement | null) ?? null
}

/** Capture the original href / SVG source once on first badge apply; restore writes this original back. */
let originalFaviconHref: string | null = null
let originalFaviconSource: Promise<string> | null = null
let faviconToken = 0

function rememberFavicon(link: HTMLLinkElement) {
  if (originalFaviconHref !== null) return
  const href = link.getAttribute("href") || link.href || "/favicon.svg"
  originalFaviconHref = href
  originalFaviconSource = fetch(link.href || href)
    .then((response) => (response.ok ? response.text() : ""))
    .catch(() => "")
}

function paintFavicon(kind: CompletionBadgeKind) {
  const link = faviconLink()
  if (!link) return
  rememberFavicon(link)
  const token = ++faviconToken
  const source = originalFaviconSource
  if (!source) return
  void source.then((svg) => {
    // Badge was already restored or switched while loading: discard this async result
    if (token !== faviconToken) return
    if (!svg || !link.isConnected) return
    link.setAttribute("type", "image/svg+xml")
    link.setAttribute("href", svgDataUri(completionBadgeSvg(svg, kind, BADGE_COLOR[kind])))
  })
}

function restoreFavicon() {
  faviconToken += 1
  const link = faviconLink()
  if (!link || originalFaviconHref === null) return
  link.setAttribute("href", originalFaviconHref)
  link.setAttribute("type", "image/svg+xml")
}

/**
 * Tab badge hook. Must be called after usePageTitle: usePageTitle writes the title first,
 * and this hook adds/removes prefixes on top and watches subsequent changes via MutationObserver.
 *
 *  - Completion badge: activates when page is unfocused or hidden; clears when visible and refocused; each turnEnd is consumed once;
 *  - Waiting for response (waiting > 0): **persistent** (regardless of focus) blue circle question mark on the favicon, overriding done/error;
 *    usePageTitle writes the "? " title prefix, so this hook leaves the title alone to avoid duplicate prefixes;
 *  - Another turn finishing while badged: done/error overwrite each other instead of stacking.
 *
 * @param waiting Number of kind==="waiting" entries in attentionItemsOf (including waiting / waitingPrompt from other rooms)
 */
export interface UseCompletionBadgeOptions {
  /** Master switch (Settings > Notifications "Tab unread badge"). false = skip favicon and completion title. */
  enabled?: boolean
  /** When waiting for your confirmation ("?" badge). */
  waitingEnabled?: boolean
  /** When a task completes. */
  doneEnabled?: boolean
  /** On error. */
  errorEnabled?: boolean
  /** true = only when page is away; false = always notify (lights up even when focused, clears on next interaction/focus). */
  onlyWhenAway?: boolean
}

export function useCompletionBadge(relay: BadgeRelay, waiting = 0, options: UseCompletionBadgeOptions = {}) {
  const { enabled = true, waitingEnabled = true, doneEnabled = true, errorEnabled = true, onlyWhenAway = true } = options
  const signal = relay.turnEnd?.roomId === relay.roomId ? relay.turnEnd : null
  const waitingCount = enabled && waitingEnabled ? waiting : 0
  const consumedRef = useRef(0)
  const pending = useRef(false)

  // A tab badge only affects browser chrome. Focus and interaction events
  // should not cause the entire application to render again.
  useEffect(() => {
    const seen = signal && signal.seq === consumedRef.current
    if (signal && !seen) {
      consumedRef.current = signal.seq
      pending.current = true
    }
    const allowed = enabled && signal && (signal.error ? errorEnabled : doneEnabled)
    let kind: CompletionBadgeKind | null = null
    let restore: (() => void) | undefined
    const detach = () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
      window.removeEventListener("pointerdown", update)
      window.removeEventListener("keydown", update)
    }
    const update = (event?: Event) => {
      const acknowledged = event?.type === "focus" || event?.type === "pointerdown" || event?.type === "keydown"
      if (!allowed || (!pageAway() && (onlyWhenAway || acknowledged))) pending.current = false
      if (event && !pending.current) detach()
      const completionKind = pending.current ? (signal?.error ? "error" : "done") : null
      const next = badgeKindOf({ waiting: waitingCount, completion: completionKind })
      if (next === kind) return
      restore?.()
      kind = next
      restore = kind ? displayBadge(kind) : undefined
    }
    update()
    if (!pending.current) return restore
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    if (!onlyWhenAway) {
      window.addEventListener("pointerdown", update)
      window.addEventListener("keydown", update)
    }
    return () => {
      detach()
      restore?.()
    }
  }, [signal, enabled, doneEnabled, errorEnabled, onlyWhenAway, waitingCount])
}

function displayBadge(kind: CompletionBadgeKind) {
  paintFavicon(kind)
  if (kind === "waiting") {
    // usePageTitle owns the question mark, including while switching tabs.
    return restoreFavicon
  }
  let baseTitle = stripTitleMark(document.title) || "pi"
  let lastApplied = ""
  const apply = () => {
    // The title can change before the old observer is disconnected.
    if (document.title.startsWith(BADGE_MARK.waiting)) return
    baseTitle = stripTitleMark(document.title) || baseTitle
    const desired = badgeTitle(baseTitle, kind)
    if (document.title !== desired) {
      document.title = desired
      lastApplied = desired
    }
  }
  const observer = new MutationObserver(apply)
  const titleEl = document.querySelector("title")
  if (titleEl) observer.observe(titleEl, { childList: true, characterData: true, subtree: true })
  apply()
  return () => {
    observer.disconnect()
    if (lastApplied && document.title === lastApplied) document.title = baseTitle
    restoreFavicon()
  }
}
