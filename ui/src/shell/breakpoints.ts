/**
 * Chapter 2 breakpoints: matches --bp-* in design-tokens.css (test/shell.test.mjs compares both).
 *
 * Since P11 layout breakpoint = **768** (design book: <=767 mobile / >=768 desktop); `bpOf` tiers 768/1024/1280...
 * stay for tuning widths/dialogs. Legacy mobile page / old mobile model constant 1023 no longer represents product layout.
 */
import { useCallback, useSyncExternalStore } from "react"

export const BREAKPOINTS = [768, 1024, 1280, 1600, 1920] as const

export type Breakpoint = "xs" | "sm" | "md" | "lg" | "xl" | "2xl"
export type DesktopBreakpoint = Extract<Breakpoint, "md" | "lg" | "xl" | "2xl">

export function bpOf(width: number): Breakpoint {
  if (width < 768) return "xs"
  if (width < 1024) return "sm"
  if (width < 1280) return "md"
  if (width < 1600) return "lg"
  if (width < 1920) return "xl"
  return "2xl"
}

/** P11 product layout breakpoint: >=768 desktop, <=767 mobile (design book convention; for tests/docs). */
export const PI_LAYOUT_BREAKPOINT = 768

/** Minimum serving width for desktop shell: 768 (since P11; migrated from 1024). */
export function isDesktop(width: number): boolean {
  return width >= PI_LAYOUT_BREAKPOINT
}

export function isDesktopBreakpoint(bp: Breakpoint): bp is DesktopBreakpoint {
  return bp === "md" || bp === "lg" || bp === "xl" || bp === "2xl"
}

const WIDTH_SUBSCRIBE = (listener: () => void) => {
  window.addEventListener("resize", listener)
  return () => window.removeEventListener("resize", listener)
}

const COMPACT_HEIGHT_QUERY = "(max-height: 559px)"

const HEIGHT_SUBSCRIBE = (listener: () => void) => {
  const query = window.matchMedia(COMPACT_HEIGHT_QUERY)
  query.addEventListener("change", listener)
  return () => query.removeEventListener("change", listener)
}

/**
 * Viewport width + compact height (<560px). Width includes scrollbar, matching matchMedia
 * width breakpoints; height uses one matchMedia so every resize avoids triggering two subscriptions.
 */
export function useViewport(): { width: number; bp: Breakpoint; desktop: boolean; compactHeight: boolean } {
  const width = useSyncExternalStore(
    WIDTH_SUBSCRIBE,
    () => window.innerWidth,
    () => 1280,
  )
  const compactHeight = useSyncExternalStore(
    HEIGHT_SUBSCRIBE,
    () => window.matchMedia(COMPACT_HEIGHT_QUERY).matches,
    () => false,
  )
  const bp = bpOf(width)
  return { width, bp, desktop: isDesktop(width), compactHeight }
}

/** Use when only "is desktop shell now" matters; one fewer height subscription than useViewport. */
export function useDesktop(): boolean {
  const desktop = useSyncExternalStore(
    WIDTH_SUBSCRIBE,
    () => isDesktop(window.innerWidth),
    () => true,
  )
  return desktop
}

/** Derived value depending only on width; refreshes snapshot when dependency changes. */
export function useWidthValue<T>(read: (width: number) => T): T {
  const getSnapshot = useCallback(() => read(window.innerWidth), [read])
  return useSyncExternalStore(WIDTH_SUBSCRIBE, getSnapshot, () => read(1280))
}
