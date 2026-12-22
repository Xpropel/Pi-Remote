/**
 * JS branch of reduced-motion (PLAN 4.5, design §4.7 "Reduced motion").
 *
 * When the OS sets `prefers-reduced-motion: reduce`, useReducedMotion() is true and JS disables four animations
 * (callers read motionOf(reduced) instead of checking independently):
 *   1. 240ms page transition (mobile list <-> chat push/pop): instant switch, pageTransitionMs = 0
 *   2. PiSheet slide-in: skipped, sheetSlide = false (appears directly at end position)
 *   3. Auto-expiring toast fade-out (e.g. "Reconnected"): vanishes immediately, fadeOut = false (duration unchanged)
 *   4. Stick-to-bottom / "Jump to bottom": scrollIntoView / scrollTo uses behavior "auto", scrollBehavior = "auto"
 * Handled in CSS instead (pi-theme.css `@media (prefers-reduced-motion: reduce)`): spinner pause (static semicircle),
 * CSS transitions and fades.
 *
 * Implementation: matchMedia + useSyncExternalStore; defaults to false without window/matchMedia (SSR, Node tests).
 * Falls back to addListener for legacy Safari (< 14) MediaQueryList lacking addEventListener.
 *
 * In-app source (settings v2 `reducedMotion`): useReducedMotion() returns the OR of the
 * OS preference above and the in-app setting, so every consumer of usePiMotion() follows
 * both rails. The settings store is watched through its same-tab broadcast
 * (SETTINGS_PREFS_EVENT) plus cross-tab "storage" events, so toggling the setting in the
 * Appearance page applies live, without a reload. The CSS half of the in-app setting is
 * in pi-theme.css, keyed on the <html data-pi-reduced-motion="on"> attribute that
 * PiSettingsHost mirrors from the same pref.
 */
import { useSyncExternalStore } from "react"
import { useAppReducedMotion } from "./usePiSettingsPrefs.ts"

export const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/** Normal-motion page transition duration (design §4.7) */
export const PAGE_TRANSITION_MS = 240

type MediaQueryListLike = {
  matches: boolean
  addEventListener?: (type: "change", listener: () => void) => void
  removeEventListener?: (type: "change", listener: () => void) => void
  addListener?: (listener: () => void) => void
  removeListener?: (listener: () => void) => void
}

export type MatchMediaLike = (query: string) => MediaQueryListLike

function defaultMatchMedia(): MatchMediaLike | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return null
  return (query) => window.matchMedia(query)
}

/** Whether reduced motion is requested; false when matchMedia is unavailable */
export function readReducedMotion(matchMedia: MatchMediaLike | null = defaultMatchMedia()): boolean {
  if (!matchMedia) return false
  try {
    return matchMedia(REDUCED_MOTION_QUERY).matches === true
  } catch {
    return false
  }
}

/** Subscribe to OS setting changes; returns unsubscribe function */
export function subscribeReducedMotion(
  onChange: () => void,
  matchMedia: MatchMediaLike | null = defaultMatchMedia(),
): () => void {
  if (!matchMedia) return () => {}
  const mql = matchMedia(REDUCED_MOTION_QUERY)
  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", onChange)
    return () => mql.removeEventListener?.("change", onChange)
  }
  if (typeof mql.addListener === "function") {
    mql.addListener(onChange)
    return () => mql.removeListener?.(onChange)
  }
  return () => {}
}

export interface PiMotion {
  /** Page transition duration; 0 = instant switch */
  pageTransitionMs: number
  /** Whether sheets slide in */
  sheetSlide: boolean
  /** Whether auto-dismissing notices fade out */
  fadeOut: boolean
  /** scroll behavior for stick-to-bottom */
  scrollBehavior: "smooth" | "auto"
}

/** reduced -> values for the four motion knobs (see file header) */
export function motionOf(reduced: boolean): PiMotion {
  return reduced
    ? { pageTransitionMs: 0, sheetSlide: false, fadeOut: false, scrollBehavior: "auto" }
    : { pageTransitionMs: PAGE_TRANSITION_MS, sheetSlide: true, fadeOut: true, scrollBehavior: "smooth" }
}

const subscribe = (onChange: () => void) => subscribeReducedMotion(onChange)
const getSnapshot = () => readReducedMotion()
const getServerSnapshot = () => false

/** Whether the OS requests reduced motion; re-renders on change */
export function useReducedMotion(): boolean {
  const system = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
  // OR with the in-app setting (see the file header): either source reduces motion app-wide.
  const inApp = useAppReducedMotion()
  return system || inApp
}

const MOTION_FULL = motionOf(false)
const MOTION_REDUCED = motionOf(true)

/** Primary hook for components: current motion values (= motionOf(useReducedMotion()), stable ref) */
export function usePiMotion(): PiMotion {
  return useReducedMotion() ? MOTION_REDUCED : MOTION_FULL
}
