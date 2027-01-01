/**
 * Tablet-tier (viewport 768-1023px) sidebar overlay drawer for the desktop shell.
 *
 * At this width the sidebar collapses to a 56px rail and expands over the content, closing on outside click / Esc / opening a session.
 * Drawer open state is transient UI state (not persisted in prefs); the desktop (>= 1024px) collapsed pref
 * (prefs.sidebarCollapsed) is neither read nor written on tablet, preserving the user's choice when returning to desktop width.
 *
 * active = true while DesktopApp is in tablet tier. Every "toggle sidebar" entry point (button, Cmd+B,
 * command palette, customized shortcut) routes through toggleSidebarOrDrawer so the check happens in one place.
 */
import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import { bpOf } from "../../shell/breakpoints.ts"

export interface SidebarDrawerState {
  /** Desktop shell is currently in tablet tier (rail + overlay drawer) */
  active: boolean
  /** Overlay drawer is open */
  open: boolean
}

/** Drawer control passed to containers: only provided on tablet; omitted on desktop where sidebar follows prefs */
export interface SidebarDrawerControl {
  open: boolean
  toggle: () => void
  close: () => void
}

/** A drawer belongs to one continuous visit to a dual-pane session. Leaving
 * the layout and later returning to the same room must not reopen it. */
export function useDualPaneDrawer(active: boolean, roomId: string, loginId?: string): SidebarDrawerControl {
  const visit = useMemo(() => active ? { loginId, roomId } : null, [active, loginId, roomId])
  const [opened, setOpened] = useState<typeof visit>(null)
  const open = visit !== null && opened === visit
  const toggle = useCallback(() => setOpened(prev => prev === visit ? null : visit), [visit])
  const close = useCallback(() => setOpened(null), [])
  return useMemo(() => ({ open, toggle, close }), [open, toggle, close])
}

const IDLE: SidebarDrawerState = Object.freeze({ active: false, open: false })
let state: SidebarDrawerState = IDLE
const listeners = new Set<() => void>()

function commit(next: SidebarDrawerState): void {
  if (next.active === state.active && next.open === state.open) return
  state = next.active || next.open ? Object.freeze(next) : IDLE
  for (const listener of [...listeners]) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function sidebarDrawerState(): SidebarDrawerState {
  return state
}

/** Tablet tier: viewport width 768-1023px (breakpoint sm). */
export function isTabletWidth(width: number): boolean {
  return bpOf(width) === "sm"
}

/** Enter / leave tablet tier; closes the overlay drawer on exit. */
export function setSidebarDrawerActive(active: boolean): void {
  commit({ active, open: active && state.open })
}

/** Open / close overlay drawer; no-op outside tablet tier. */
export function setSidebarDrawerOpen(open: boolean): void {
  if (state.active) commit({ active: true, open })
}

/** Toggle sidebar: toggles overlay drawer on tablet, otherwise delegates to desktop pref toggleDesktop. */
export function toggleSidebarOrDrawer(toggleDesktop: () => void): void {
  if (state.active) commit({ active: true, open: !state.open })
  else toggleDesktop()
}

export function useSidebarDrawer(): SidebarDrawerState {
  return useSyncExternalStore(subscribe, sidebarDrawerState, () => IDLE)
}
