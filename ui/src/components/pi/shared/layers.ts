import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import type { MenuKind } from "@/components/kit"
import { createPiLayerStore, PI_LAYERS_EMPTY, type PiLayerKind, type PiLayerSnapshot, type PiLayerStore } from "@/pi/model/layers"

/*
 * Shared contract for P4 interactive layers (R2/p4-lanes.md section 1). Logic, contexts, and hooks only (no JSX so component files stay clean):
 *   1. Static mode: component `static` prop wins; otherwise read PiStaticContext (gallery stage provides true; product and interactive routes default to false).
 *      In static mode components must match frozen screenshots pixel-for-pixel: no Radix, no portal, no listeners, no focus capture.
 *   2. Controlled open: if `open` is provided it is controlled; otherwise managed internally (usePiControllableOpen); changes always notify onOpenChange.
 *   3. Layer registration: interactive menus/overlays register via usePiLayer so shell shortcuts (usePiShellShortcuts) can layer Esc and Cmd toggles.
 *   4. Inert background for modals: usePiInertOthers marks siblings outside the overlay (walking ancestors up to body) inert (design section 4.7).
 *   5. Focus: enters the element selected by piInitialFocusOf on open, returns to trigger on close; falls back to [data-pi-focus-fallback] (topbar title) if trigger is gone.
 *   6. Menu behavior layer: contents inside PiMenu call usePiMenuSurface() to get kit MenuSurface kind (dropdown / context); everything else gets static.
 */

/* ======================= 1. Static Mode ======================= */

const PiStaticContext = createContext(false)

/** Renders the entire subtree in static mode by default (for gallery stages); value = false locally restores interactivity inside a static subtree */
export function PiStaticProvider({ value = true, children }: { value?: boolean; children?: ReactNode }) {
  return createElement(PiStaticContext.Provider, { value }, children)
}

/** Whether this component renders statically: explicit prop wins, otherwise reads context (default false = interactive) */
export function usePiStatic(explicit?: boolean): boolean {
  const fromContext = useContext(PiStaticContext)
  return explicit ?? fromContext
}

/** Three shared props across all overlay components (P4 contract) */
export interface PiOverlayControl {
  /** Controlled open state; omitted = self-managed (PiSheet / PiDialog treat omission as open-on-render) */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** true = static mode (gallery screenshot): pixel-identical to frozen version, non-interactive. Defaults to PiStaticContext */
  static?: boolean
}

/* ======================= 2. Controlled / Uncontrolled ======================= */

/** Controlled when `open` is provided; otherwise internal state (initial defaultOpen). Returned setter calls onOpenChange in both cases */
export function usePiControllableOpen(
  open: boolean | undefined,
  onOpenChange: ((open: boolean) => void) | undefined,
  defaultOpen = false,
): [boolean, (next: boolean) => void] {
  const [inner, setInner] = useState(defaultOpen)
  const controlled = open !== undefined
  const onChange = useRef(onOpenChange)
  useLayoutEffect(() => {
    onChange.current = onOpenChange
  })
  const set = useCallback(
    (next: boolean) => {
      if (!controlled) setInner(next)
      onChange.current?.(next)
    },
    [controlled],
  )
  return [controlled ? open : inner, set]
}

/* ======================= 3. Layer Registration ======================= */

const PiLayerContext = createContext<PiLayerStore | null>(null)

/** Mount once at shell root; without a provider, usePiLayer no-ops and usePiLayerState is always empty */
export function PiLayerProvider({ children }: { children?: ReactNode }) {
  const [store] = useState(createPiLayerStore)
  return createElement(PiLayerContext.Provider, { value: store }, children)
}

/** Registers a layer while active; close is called when Esc hits this layer (always invokes the latest callback) */
export function usePiLayer(active: boolean, kind: PiLayerKind, close?: () => void): void {
  const store = useContext(PiLayerContext)
  const latest = useRef(close)
  useLayoutEffect(() => {
    latest.current = close
  })
  const hasClose = close != null
  useEffect(() => {
    if (!store || !active) return
    const handle = store.open(kind, hasClose ? () => latest.current?.() : undefined)
    return () => handle.dispose()
  }, [store, active, kind, hasClose])
}

const noSubscribe = () => () => {}
const emptySnapshot = () => PI_LAYERS_EMPTY

export interface PiLayerState extends PiLayerSnapshot {
  /** Closes the topmost open layer of the given kind; returns whether anything closed */
  closeTop: (kind: PiLayerKind) => boolean
}

/** Read by shell: whether any menu/overlay is open, plus close-by-layer helper */
export function usePiLayerState(): PiLayerState {
  const store = useContext(PiLayerContext)
  const snapshot = useSyncExternalStore(store ? store.subscribe : noSubscribe, store ? store.getSnapshot : emptySnapshot, emptySnapshot)
  const closeTop = useCallback((kind: PiLayerKind) => store?.closeTop(kind) ?? false, [store])
  return { ...snapshot, closeTop }
}

/* ======================= 4. Background Inert for Modals ======================= */

/** Nodes left untouched: script/style elements and Radix focus guards (FocusScope uses them to trap focus inside overlays) */
function keepLive(el: Element): boolean {
  const tag = el.tagName
  return tag === "SCRIPT" || tag === "STYLE" || tag === "LINK" || tag === "TEMPLATE" || tag === "NOSCRIPT" || el.hasAttribute("data-radix-focus-guard")
}

/** Number of modal layers marking each element inert (nested modals restore independently; removed only when the last closes) */
const inertCount = new WeakMap<Element, number>()

/**
 * Marks siblings outside target inert, walking up ancestors to boundary (default body).
 * Leaves elements that were already inert untouched. Returns a cleanup function.
 */
export function piInertOthers(target: Element, boundary: Element = target.ownerDocument.body): () => void {
  const marked: Element[] = []
  let node: Element = target
  while (node !== boundary && node.parentElement) {
    const parent: Element = node.parentElement
    for (const sibling of Array.from(parent.children)) {
      if (sibling === node || keepLive(sibling)) continue
      const n = inertCount.get(sibling) ?? 0
      if (n === 0) {
        if (sibling.hasAttribute("inert")) continue
        sibling.setAttribute("inert", "")
      }
      inertCount.set(sibling, n + 1)
      marked.push(sibling)
    }
    node = parent
  }
  return () => {
    for (const el of marked) {
      const n = (inertCount.get(el) ?? 1) - 1
      if (n > 0) {
        inertCount.set(el, n)
      } else {
        inertCount.delete(el)
        el.removeAttribute("inert")
      }
    }
  }
}

/**
 * Applies background inert while active. Pass the element itself (use a useState setter as callback ref):
 * Radix Portal mounts content into body on the render after mount, so a ref object misses that timing.
 */
export function usePiInertOthers(el: Element | null, active: boolean): void {
  useEffect(() => {
    if (!active || !el) return
    return piInertOthers(el)
  }, [el, active])
}

/* ======================= 5. Focus ======================= */

const TABBABLE =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'
const TEXT_INPUT = 'input:not([disabled]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]), textarea:not([disabled]), [contenteditable="true"]'

const shown = (el: HTMLElement) => el.getClientRects().length > 0 && !el.closest("[inert]")
const first = (root: HTMLElement, selector: string, skip?: (el: HTMLElement) => boolean) =>
  Array.from(root.querySelectorAll<HTMLElement>(selector)).find((el) => shown(el) && !skip?.(el)) ?? null

/**
 * Initial focus target when an overlay opens (design section 4.7 focus table):
 *   [data-pi-autofocus] (caller-designated, e.g. Cancel on destructive confirm) -> first text input -> (dialog) primary button [data-pi-primary]
 *   -> first focusable element (dialog close button last) -> null (caller falls back to overlay container itself)
 */
export function piInitialFocusOf(root: HTMLElement, kind: "dialog" | "sheet"): HTMLElement | null {
  const isClose = (el: HTMLElement) => el.hasAttribute("data-pi-dialog-close")
  return (
    first(root, "[data-pi-autofocus]") ??
    first(root, TEXT_INPUT) ??
    (kind === "dialog" ? first(root, "[data-pi-primary]:not([disabled])") : null) ??
    first(root, TABBABLE, isClose) ??
    first(root, "[data-pi-dialog-close]")
  )
}

/** Fallback focus target if trigger is no longer in the DOM: topbar title (PiTopBar marks [data-pi-focus-fallback]) */
export function piFocusFallback(doc: Document = document): HTMLElement | null {
  return Array.from(doc.querySelectorAll<HTMLElement>("[data-pi-focus-fallback]")).find(shown) ?? null
}

/** Where focus returns on close: an element, or a callback resolved at close time */
export type PiReturnFocus = HTMLElement | null | (() => HTMLElement | null)

const usable = (el: HTMLElement | null | undefined): el is HTMLElement => !!el && el.isConnected && !el.closest("[inert]")

/**
 * Focus management for PiOverlay (PiDialog / PiSheet / command palette / lightbox) via Radix Dialog onOpenAutoFocus / onCloseAutoFocus:
 * saves the active element before opening; enters via piInitialFocusOf on open (container itself when kind = content); restores returnFocus -> saved element -> piFocusFallback on close.
 * Controlled opens without a Radix Trigger cannot locate the trigger automatically, so this handles it.
 */
export function usePiDialogFocus(open: boolean, kind: "dialog" | "sheet" | "content", returnFocus?: PiReturnFocus) {
  const contentRef = useRef<HTMLDivElement>(null)
  const opener = useRef<HTMLElement | null>(null)
  const returnTo = useRef(returnFocus)
  const isOpen = useRef(open)
  useLayoutEffect(() => {
    returnTo.current = returnFocus
    isOpen.current = open
  })
  // Still restore focus if parent unmounts overlay directly without setting open=false first
  useLayoutEffect(
    () => () => {
      isOpen.current = false
    },
    [],
  )
  useLayoutEffect(() => {
    if (!open) return
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && !contentRef.current?.contains(active)) opener.current = active
  }, [open])
  const onOpenAutoFocus = useCallback(
    (event: Event) => {
      event.preventDefault()
      const root = contentRef.current
      if (!root) return
      // content: focus lands on overlay container itself (lightbox, design section 4.7 focus table); otherwise piInitialFocusOf, falling back to container
      ;((kind === "content" ? null : piInitialFocusOf(root, kind)) ?? root).focus({ preventScroll: true })
    },
    [kind],
  )
  const onCloseAutoFocus = useCallback((event: Event) => {
    event.preventDefault()
    // Radix FocusScope fires unmount cleanup in setTimeout; StrictMode's simulated unmount triggers it while still open, so leave focus alone then
    if (isOpen.current) return
    const given = returnTo.current
    const explicit = typeof given === "function" ? given() : given
    const target = [explicit, opener.current].find(usable) ?? piFocusFallback()
    opener.current = null
    target?.focus({ preventScroll: true })
  }, [])
  return { contentRef, onOpenAutoFocus, onCloseAutoFocus }
}

/* ======================= 6. Menu Behavior Layer ======================= */

/** Behavior layer passed to menu contents for kit MenuSurface (`<MenuSurface {...usePiMenuSurface()} ...>`) */
export interface PiMenuSurfaceOptions {
  kind: MenuKind
  side?: "top" | "right" | "bottom" | "left"
  align?: "start" | "center" | "end"
  sideOffset?: number
  alignOffset?: number
  /** Wrap arrow navigation at ends (true inside PiMenu) */
  loop?: boolean
  onCloseAutoFocus?: (event: Event) => void
}

export const PI_STATIC_SURFACE: PiMenuSurfaceOptions = Object.freeze({ kind: "static" as MenuKind })
export const PiMenuSurfaceContext = createContext<PiMenuSurfaceOptions>(PI_STATIC_SURFACE)

/** Menu content components use this for MenuSurface kind: dropdown/context inside PiMenu; static everywhere else (static mode, gallery, reused inside sheets) */
export function usePiMenuSurface(): PiMenuSurfaceOptions {
  return useContext(PiMenuSurfaceContext)
}

/** Resets a subtree back to static when menu content should not act as Radix Content (e.g. embedded inside another menu or sheet) */
export function PiMenuStatic({ children }: { children?: ReactNode }) {
  return createElement(PiMenuSurfaceContext.Provider, { value: PI_STATIC_SURFACE }, children)
}
