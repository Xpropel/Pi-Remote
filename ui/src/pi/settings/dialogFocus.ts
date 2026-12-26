/**
 * Settings v2 · dialog focus management (shared by desktop and phone).
 *
 * Settings is a full-page overlay that behaves as a modal dialog for keyboard and screen reader users:
 *   - Moves focus inside on open (desktop: first nav item; phone: back button) and restores to trigger on close;
 *   - Traps Tab / Shift+Tab inside settings so focus cannot escape to background sidebar or composer;
 *   - Closes on Esc (desktop returns to session; phone follows index -> exit hierarchy);
 *   - Nested pairing / diagnostics / menu overlays take precedence so Esc and Tab yield to them instead of closing two layers.
 *
 * DOM focus only, no business logic; triggers are remembered by aria-label so focus restores cleanly when the phone top bar remounts on exit.
 */
import { translate } from "@/i18n"
import { useEffect, useLayoutEffect, useRef } from "react"

export interface SettingsRootRef {
  readonly current: HTMLElement | null
}

/** Natively focusable controls; [tabindex="-1"] (programmatic focus targets like headings) are excluded from Tab order. */
export const SETTINGS_FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",")

/** Visible, Tab-reachable elements within settings root; excludes entire inert subtrees. */
export function focusableWithin(root: HTMLElement | null): HTMLElement[] {
  if (!root) return []
  const nodes = root.querySelectorAll<HTMLElement>(SETTINGS_FOCUSABLE_SELECTOR)
  const out: HTMLElement[] = []
  for (const node of nodes) {
    if (node.tabIndex < 0 || node.closest("[inert]")) continue
    if (node.getAttribute("aria-hidden") === "true") continue
    const style = window.getComputedStyle(node)
    if (style.display === "none" || style.visibility === "hidden") continue
    const rect = node.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) continue
    out.push(node)
  }
  return out
}

/**
 * Overlays stacked above settings: pairing / diagnostics / command palette / menus.
 * Settings root itself has role=dialog and must be excluded; any other visible modal or menu counts as a higher layer.
 */
export function hasOpenNestedOverlay(root: HTMLElement | null): boolean {
  if (typeof document === "undefined") return false
  const nodes = document.querySelectorAll<HTMLElement>(
    '[role="dialog"][aria-modal="true"], [role="menu"], [role="listbox"], [data-pi-dialog]',
  )
  for (const node of nodes) {
    // Exclude only the settings root itself; nested overlays opened inside settings still count as higher layers.
    if (node === root) continue
    if (node.getClientRects().length > 0) return true
  }
  return false
}

/** Find trigger on close: reuse connected element if visible, otherwise match aria-label after mobile top bar remounts. */
export function restoreTriggerOf(trigger: HTMLElement | null): HTMLElement | null {
  if (trigger && trigger.isConnected) {
    const rect = trigger.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return trigger
  }
  const label = trigger?.getAttribute("aria-label")
  if (!label || typeof document === "undefined") return null
  const candidates = document.querySelectorAll<HTMLElement>("button[aria-label], [role='button'][aria-label]")
  for (const candidate of candidates) {
    if (candidate.getAttribute("aria-label") !== label) continue
    const style = window.getComputedStyle(candidate)
    if (style.display === "none" || style.visibility === "hidden") continue
    const rect = candidate.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return candidate
  }
  return null
}

/**
 * Re-find the settings entry button when the mobile list top bar remounts on exit.
 * Opening settings may unmount the list and drop activeElement to body (leaving no trigger ref),
 * but the entry button reappears in the same view on exit.
 */
export function visibleSettingsTrigger(): HTMLElement | null {
  if (typeof document === "undefined") return null
  const candidates = document.querySelectorAll<HTMLElement>(`button[aria-label^="${translate("Settings")}"], [role="button"][aria-label^="${translate("Settings")}"]`)
  for (const candidate of candidates) {
    if (candidate.closest("[data-pi-settings]")) continue
    const style = window.getComputedStyle(candidate)
    if (style.display === "none" || style.visibility === "hidden") continue
    const rect = candidate.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return candidate
  }
  return null
}

/**
 * Fallback when the trigger unmounted with its view (e.g. entering from phone list and exiting to session):
 * focus the first visible control outside settings instead of dropping to body.
 */
export function firstFocusableOutsideSettings(): HTMLElement | null {
  if (typeof document === "undefined") return null
  const candidates = document.querySelectorAll<HTMLElement>(SETTINGS_FOCUSABLE_SELECTOR)
  for (const candidate of candidates) {
    if (candidate.closest("[data-pi-settings]")) continue
    if (candidate.getAttribute("aria-hidden") === "true") continue
    const style = window.getComputedStyle(candidate)
    if (style.display === "none" || style.visibility === "hidden") continue
    const rect = candidate.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0) return candidate
  }
  return null
}

export interface SettingsDialogFocusOptions {
  rootRef: SettingsRootRef
  /** Initial focus target on open; defaults to first focusable inside settings, then settings root. */
  initialFocusSelector?: string
  /** Esc / back action (desktop = return to session; phone = index or exit). */
  onEscape: () => void
  /** Extra Esc guard (e.g. host overlay state), unioned with DOM overlay detection. */
  escapeBlocked?: () => boolean
}

export function useSettingsDialogFocus({
  rootRef,
  initialFocusSelector,
  onEscape,
  escapeBlocked,
}: SettingsDialogFocusOptions): void {
  const escapeRef = useRef(onEscape)
  const blockedRef = useRef(escapeBlocked)
  escapeRef.current = onEscape
  blockedRef.current = escapeBlocked
  const restoreFrame = useRef(0)
  const returnFocus = useRef<HTMLElement | null>(null)
  /** Track in capture phase whether Esc belongs to a higher overlay (some overlays close without preventDefault). */
  const escapeClaimed = useRef(false)

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    // StrictMode runs setup -> cleanup -> setup: cancel the restore frame scheduled by the first cleanup.
    cancelAnimationFrame(restoreFrame.current)
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && !root.contains(active)) {
      returnFocus.current = active
    }
    const first =
      (initialFocusSelector ? root.querySelector<HTMLElement>(initialFocusSelector) : null) ??
      focusableWithin(root)[0] ??
      root
    first.focus({ preventScroll: true })
    return () => {
      // Wait one frame for host view switch so mobile top bar / desktop sidebar triggers have remounted.
      restoreFrame.current = window.requestAnimationFrame(() => {
        const target =
          restoreTriggerOf(returnFocus.current) ?? visibleSettingsTrigger() ?? firstFocusableOutsideSettings()
        target?.focus({ preventScroll: true })
      })
    }
  }, [rootRef, initialFocusSelector])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    // Decide in capture phase whether a higher overlay is open, and consume Esc here when settings is on top:
    //   - Some dialogs close in onKeyDown without preventDefault, leaving the DOM gone by the time window bubble runs.
    //   - Outer shells may also listen on window bubble; without stopPropagation, one Esc would close two layers.
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      const target = event.target instanceof Element ? event.target : null
      // Let controls with an open local detail handle Escape before
      // deciding to leave settings. A second Escape can close the dialog.
      if (target?.closest('.settings-keycap-capture[aria-pressed="true"], [data-settings-local-escape]') || event.isComposing) {
        escapeClaimed.current = true
        return
      }
      const claimed = blockedRef.current?.() === true || hasOpenNestedOverlay(root)
      escapeClaimed.current = claimed
      if (claimed || event.defaultPrevented) return
      event.preventDefault()
      // Prevent mobile / desktop shell bubble listeners from closing settings a second time.
      event.stopPropagation()
      escapeRef.current()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // Normal path already handled Esc in capture phase (and stopped propagation); just clear the flag
        // so closing a higher overlay doesn't also close settings in bubble phase.
        escapeClaimed.current = false
        return
      }
      if (event.key !== "Tab") return
      // Higher overlays manage their own focus (Radix dialogs trap focus internally).
      if (hasOpenNestedOverlay(root)) return
      const focusables = focusableWithin(root)
      if (focusables.length === 0) {
        event.preventDefault()
        root.focus({ preventScroll: true })
        return
      }
      const active = document.activeElement as HTMLElement | null
      const index = active ? focusables.indexOf(active) : -1
      if (event.shiftKey) {
        // Shift+Tab from first item (or outside settings) wraps to last item.
        if (index <= 0) {
          event.preventDefault()
          focusables[focusables.length - 1].focus({ preventScroll: true })
        }
        return
      }
      // Tab from last item (or outside settings) wraps to first item.
      if (index === -1 || index === focusables.length - 1) {
        event.preventDefault()
        focusables[0].focus({ preventScroll: true })
      }
    }
    window.addEventListener("keydown", onKeyDownCapture, true)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("keydown", onKeyDownCapture, true)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [rootRef])
}
