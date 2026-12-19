/**
 * Shell-level shortcut wiring (PLAN 4.2; design B14, §1.10, K06): usePiShortcuts + overlay registry.
 *
 * Desktop shell (P4 interactive route, P5 DesktopApp) calls this once inside PiLayerProvider:
 *   - escState.menuOpen / overlayOpen come from usePiLayerState() (interactive PiMenu, PiSheet, PiDialog, and hover cards register automatically;
 *     custom menus / panels register via usePiLayer);
 *   - Esc layer 1 / 2 = close last opened menu / overlay (closeTop); Radix primitives close first and preventDefault so this won't close a second layer;
 *   - Esc layer 3 = onStop, only when canStop (computed by caller via composerBlockOf(state, blockedBy): button.variant === "stop" or ghostStop);
 *   - The five Cmd combos do not trigger while a menu / overlay is open (piShortcutAllowed in shortcuts.ts).
 * Not attached on mobile: pass enabled = false.
 */
import { createContext, createElement, useContext, useEffect, type ReactNode } from "react"
import { usePiLayerState } from "@/components/pi/shared/layers"
import { isXtermTarget, usePiShortcuts, type PiShortcutHandlers } from "./usePiShortcuts.ts"
import type { PiPlatform } from "../model/shortcuts.ts"

const PiSettingsShortcutsContext = createContext(false)

/** Notifies the shell to skip duplicate default bindings when PiSettingsHost enables custom shortcut dispatch. */
export function PiSettingsShortcutsProvider({ value, children }: { value: boolean; children: ReactNode }) {
  return createElement(PiSettingsShortcutsContext.Provider, { value }, children)
}

export interface UsePiShellShortcutsOptions extends Omit<PiShortcutHandlers, "onCloseMenu" | "onCloseOverlay"> {
  enabled: boolean
  /** Whether generation can currently be stopped (S3 black circle stop, S4 bare stop) */
  canStop: boolean
  platform?: PiPlatform
  isComposerElement?: (element: Element) => boolean
}

export function usePiShellShortcuts({ enabled, canStop, platform, isComposerElement, ...handlers }: UsePiShellShortcutsOptions): void {
  const layers = usePiLayerState()
  const settingsHostHandlesGlobal = useContext(PiSettingsShortcutsContext)
  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isXtermTarget(event.target)) return
      // Stop Ctrl combos inside .xterm from bubbling to window (prevents global settings shortcuts from hijacking Ctrl+B / Ctrl+K / Ctrl+.)
      if (event.ctrlKey && !event.metaKey && !event.altKey) {
        event.stopPropagation()
      }
    }
    document.addEventListener("keydown", onKeyDown)
    return () => document.removeEventListener("keydown", onKeyDown)
  }, [enabled])
  const resolvedHandlers: PiShortcutHandlers = settingsHostHandlesGlobal
    ? {
        ...handlers,
        onNewSession: undefined,
        onCommandPalette: undefined,
        onToggleSidebar: undefined,
        onOpenSettings: undefined,
      }
    : handlers
  usePiShortcuts({
    ...resolvedHandlers,
    enabled,
    platform,
    isComposerElement,
    escState: { menuOpen: layers.menuOpen, overlayOpen: layers.overlayOpen, canStop },
    onCloseMenu: () => {
      layers.closeTop("menu")
    },
    onCloseOverlay: () => {
      layers.closeTop("overlay")
    },
  })
}
