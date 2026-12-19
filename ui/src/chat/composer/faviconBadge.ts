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

import { useEffect, useRef, useState } from "react"
import {
  BADGE_COLOR,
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
  const [away, setAway] = useState(pageAway)
  const [completionKind, setCompletionKind] = useState<Exclude<CompletionBadgeKind, "waiting"> | null>(null)
  const consumedRef = useRef(0)
  const activeRef = useRef<CompletionBadgeKind | null>(null)
  const baseTitleRef = useRef("")
  /** Last full document.title string written by this hook: only overwrite our own version when restoring. */
  const lastAppliedRef = useRef("")

  useEffect(() => {
    const update = () => setAway(pageAway())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])

  const signal = relay.turnEnd && relay.turnEnd.roomId === relay.roomId ? relay.turnEnd : null

  // Keep the completion signal state machine inside an effect (never read ref during render):
  // Light up when unfocused/hidden; consume immediately when visible so refocus/blur later won't show a stale badge.
  // P13: "Always notify" lights up even when focused and consumes immediately; disabled prefs/event types consume silently.
  useEffect(() => {
    if (!signal) {
      setCompletionKind(null)
      return
    }
    if (signal.seq === consumedRef.current) return
    const eventEnabled = signal.error ? errorEnabled : doneEnabled
    const visible = enabled && eventEnabled && (away || !onlyWhenAway)
    if (!visible) {
      consumedRef.current = signal.seq
      setCompletionKind(null)
      return
    }
    setCompletionKind(signal.error ? "error" : "done")
    if (!away) consumedRef.current = signal.seq
  }, [signal, away, enabled, doneEnabled, errorEnabled, onlyWhenAway])

  // Clear badges lit while focused under "Always notify" on the next click / keydown / focus (user has seen it).
  useEffect(() => {
    if (!completionKind || away || onlyWhenAway) return
    const clear = () => setCompletionKind(null)
    window.addEventListener("pointerdown", clear)
    window.addEventListener("keydown", clear)
    window.addEventListener("focus", clear)
    return () => {
      window.removeEventListener("pointerdown", clear)
      window.removeEventListener("keydown", clear)
      window.removeEventListener("focus", clear)
    }
  }, [completionKind, away, onlyWhenAway])

  // Effective badge kind: waiting always wins (highest priority); otherwise use the completion badge behavior.
  const waitingCount = enabled && waitingEnabled ? waiting : 0
  const kind = badgeKindOf({ waiting: waitingCount, completion: completionKind })

  useEffect(() => {
    if (kind) {
      if (activeRef.current !== kind) {
        // Re-baseline from the clean title: usePageTitle may have just written a ● / ✓ / ? prefix
        baseTitleRef.current = stripTitleMark(document.title) || "pi"
        paintFavicon(kind)
      }
      activeRef.current = kind
      if (kind === "waiting") {
        // usePageTitle owns the "? " prefix (it runs first): leave document.title alone to avoid "? ?" / "? ●" duplicates
        lastAppliedRef.current = ""
        return
      }
      const desired = badgeTitle(baseTitleRef.current, kind)
      if (document.title !== desired) {
        document.title = desired
        lastAppliedRef.current = desired
      }
      return
    }
    if (activeRef.current) {
      activeRef.current = null
      const current = document.title
      // usePageTitle may have switched to a new session title while badged: only overwrite the exact version we wrote,
      // never reverting a new title back to an old room name. Keep any title we didn't write (including new busy / ? prefixes).
      if (lastAppliedRef.current && current === lastAppliedRef.current) {
        document.title = baseTitleRef.current || stripTitleMark(current) || "pi"
      }
      lastAppliedRef.current = ""
      restoreFavicon()
    }
  }, [kind])

  // usePageTitle also rewrites the title on busy / waiting changes; re-apply the completion prefix from the clean title.
  // Do not observe while waiting (usePageTitle exclusively owns the title to avoid stacking).
  useEffect(() => {
    if (!kind || kind === "waiting") return
    const titleEl = document.querySelector("title")
    if (!titleEl) return
    const apply = () => {
      const clean = stripTitleMark(document.title)
      if (clean) baseTitleRef.current = clean
      const desired = badgeTitle(baseTitleRef.current, kind)
      if (document.title !== desired) {
        document.title = desired
        lastAppliedRef.current = desired
      }
    }
    const observer = new MutationObserver(apply)
    observer.observe(titleEl, { childList: true, characterData: true, subtree: true })
    apply()
    return () => observer.disconnect()
  }, [kind])

  useEffect(
    () => () => {
      activeRef.current = null
      restoreFavicon()
    },
    [],
  )
}
