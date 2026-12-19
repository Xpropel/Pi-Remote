/**
 * Desktop keyboard shortcut hook for the new Pi UI (PLAN 4.2). Bindings and rules live in `pi/model/shortcuts.ts`; this hook only wires them up:
 * listens to window keydown (bubble phase), dispatches via piShortcutOf / escTargetOf, and invokes provided callbacks.
 *
 * - Component-agnostic: actions arrive as callbacks; omitted callbacks do not intercept or preventDefault, preserving browser defaults.
 * - Bubble phase + skip defaultPrevented: Radix Dialog / DropdownMenu handle Esc in document capture phase and preventDefault,
 *   so they close themselves first without closing another layer or aborting generation. Non-Radix controlled menus (slash / @)
 *   should also preventDefault if they handle Esc; otherwise escState.menuOpen -> onCloseMenu catches it.
 * - Not attached on phone: callers pass enabled = true on desktop layout.
 * - Legacy shell/useShortcuts.ts is untouched (removed in P7.3).
 */
import { useEffect, useLayoutEffect, useRef } from "react"
import {
  escTargetOf,
  piPlatformOf,
  piShortcutAllowed,
  piShortcutOf,
  type PiEscState,
  type PiPlatform,
} from "../model/shortcuts.ts"

export interface PiShortcutHandlers {
  /** ⇧⌘O */
  onNewSession?: () => void
  /** ⌘K: opens command palette only (D-01) */
  onCommandPalette?: () => void
  /** ⌘B */
  onToggleSidebar?: () => void
  /** ⌘. */
  onTogglePane?: () => void
  /** ⌘, */
  onOpenSettings?: () => void
  /** Esc layer 1 */
  onCloseMenu?: () => void
  /** Esc layer 2 */
  onCloseOverlay?: () => void
  /** Esc layer 3 (K06) */
  onStop?: () => void
}

export interface UsePiShortcutsOptions extends PiShortcutHandlers {
  enabled: boolean
  /** Current menu / overlay / stoppable state; focus kind is derived from event.target */
  escState: Omit<PiEscState, "focus">
  /** Defaults to navigator detection */
  platform?: PiPlatform
  /** Predicate for composer elements; defaults to data-slot of PiFollowUpComposer / PiEmptyComposer */
  isComposerElement?: (element: Element) => boolean
}

const COMPOSER_SELECTOR = '[data-slot="pi-follow-up-composer"], [data-slot="pi-empty-composer"]'

type ElementLike = {
  tagName?: string
  isContentEditable?: boolean
  closest?: (selector: string) => unknown
}

function hasXtermAncestor(node: unknown): boolean {
  if (!node || typeof node !== "object") return false
  if (typeof Element !== "undefined" && !(node instanceof Element)) return false
  const el = node as ElementLike
  return typeof el.closest === "function" && Boolean(el.closest(".xterm"))
}

/** Whether the event target or active element is inside an interactive terminal (.xterm). */
export function isXtermTarget(target: EventTarget | null): boolean {
  if (hasXtermAncestor(target)) return true
  return typeof document !== "undefined" && hasXtermAncestor(document.activeElement)
}

/** Whether the focused element accepts text input (input / textarea / select / contenteditable). Duck-typed for Node unit tests. */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false
  const element = target as ElementLike
  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : ""
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  if (element.isContentEditable === true) return true
  return typeof element.closest === "function" && !!element.closest('[contenteditable="true"]')
}

function defaultIsComposer(element: Element): boolean {
  return !!(element as ElementLike).closest?.(COMPOSER_SELECTOR)
}

/** Classify focus into 3 buckets for escTargetOf. */
export function focusKindOf(
  target: unknown,
  isComposerElement: (element: Element) => boolean = defaultIsComposer,
): PiEscState["focus"] {
  if (!isEditableTarget(target)) return "other"
  return isComposerElement(target as Element) ? "composer" : "editable"
}

export function usePiShortcuts(options: UsePiShortcutsOptions): void {
  const latest = useRef(options)
  // Sync latest callbacks and state after every commit; key events always arrive after commit
  useLayoutEffect(() => {
    latest.current = options
  })
  const { enabled } = options

  useEffect(() => {
    if (!enabled) return
    const platform = latest.current.platform ?? piPlatformOf(typeof navigator === "undefined" ? null : navigator)

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const current = latest.current
      const inXterm = isXtermTarget(event.target)
      // Inside .xterm: do not steal Ctrl shortcuts (tmux Ctrl+B prefix, Ctrl+K kill line, Ctrl+., and other shell/emacs bindings)
      if (inXterm && event.ctrlKey && !event.metaKey && !event.altKey) return
      const action = piShortcutOf(
        {
          key: event.key,
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          shiftKey: event.shiftKey,
          altKey: event.altKey,
          isComposing: event.isComposing,
          keyCode: event.keyCode,
          repeat: event.repeat,
        },
        current.platform ?? platform,
      )
      if (!action || !piShortcutAllowed(action, current.escState)) return

      let handler: (() => void) | undefined
      if (action === "escape") {
        // Inside .xterm with no menu/overlay open, let Escape pass through to vim/htop/readline instead of aborting generation
        if (inXterm && !current.escState.menuOpen && !current.escState.overlayOpen) return
        const target = escTargetOf({
          ...current.escState,
          focus: focusKindOf(event.target, current.isComposerElement),
        })
        handler =
          target === "menu"
            ? current.onCloseMenu
            : target === "overlay"
              ? current.onCloseOverlay
              : target === "stop"
                ? current.onStop
                : undefined
      } else {
        handler = {
          "new-session": current.onNewSession,
          "command-palette": current.onCommandPalette,
          "toggle-sidebar": current.onToggleSidebar,
          "toggle-pane": current.onTogglePane,
          settings: current.onOpenSettings,
        }[action]
      }
      if (!handler) return
      event.preventDefault()
      handler()
    }

    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [enabled])
}
