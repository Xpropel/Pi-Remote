import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode, type Ref } from "react"
// Dialog.Title / Dialog.Description / Dialog.Close in components are also imported from here (radix-ui package, same Dialog primitive as PiOverlay)
import { ContextMenu, Dialog, DropdownMenu } from "radix-ui"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { cn } from "@/lib/utils"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"
import { X } from "@/components/kit/icons"
import { usePiMotion } from "@/pi/hooks/useReducedMotion"
import { sheetLayout, type PiSheetLayout } from "@/pi/model/phoneDock"
import { usePiFrame } from "./frame"
import {
  PiMenuSurfaceContext,
  usePiControllableOpen,
  usePiDialogFocus,
  usePiInertOthers,
  usePiLayer,
  usePiStatic,
  type PiMenuSurfaceOptions,
  type PiOverlayControl,
  type PiReturnFocus,
} from "./layers"
import { t } from "../../../i18n/index.ts"

/*
 * Overlay primitives (design §3.1, §4.7; PLAN 4.1 / 4.5). Each has two render modes:
 *   - Static (gallery screenshots, usePiStatic is true): pixel-identical to frozen version, plain DOM, no Radix;
 *   - Interactive: PiSheet / PiDialog build on PiOverlay (Radix Dialog: focus trap, Esc, backdrop click, inert background, focus return);
 *     PiMenu uses Radix DropdownMenu / ContextMenu. Fullscreen overlays (command palette, lightbox) also use PiOverlay directly.
 * Z-index uses only the five --cw-pi-z-* tiers in pi-theme.css (R2/p4-lanes.md §2).
 */

/* ======================= Modal layer (PiOverlay) ======================= */

/** data-* attributes written onto the overlay element */
export type PiDataAttributes = { [key: `data-${string}`]: string | undefined }

export interface PiOverlayProps {
  /** Controlled open state; omit = open on render (parent renders conditionally and unmounts on onOpenChange(false)) */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Accessible name for role="dialog": required when there is no visible Dialog.Title, e.g. "Command palette" */
  label?: string
  /**
   * Initial focus target on open (design §4.7 focus table): dialog = [data-pi-autofocus] -> input -> primary button [data-pi-primary] -> first focusable;
   * sheet = same without primary button; content = overlay container itself (lightbox). Falls back to the container if none found.
   */
  focus?: "dialog" | "sheet" | "content"
  /** Focus return target on close (default = previously focused element, falling back to [data-pi-focus-fallback] top bar title) */
  returnFocus?: PiReturnFocus
  /** true (default) = portal to body, fixed over viewport; false = render in place, absolute over nearest positioned ancestor (PiPhonePage sheet slot) */
  portal?: boolean
  /** Layer tier: modal (default, --cw-pi-z-modal); sheet (--cw-pi-z-sheet, phone sheet) */
  tier?: "modal" | "sheet"
  /** Dimming backdrop --cw-overlay (default true; pass false if lightbox draws its own background). Clicking closes overlay */
  backdrop?: boolean
  /** Class / style / data-* for the outer full-coverage layer, e.g. "flex items-center justify-center p-10" for centered cards */
  layerClassName?: string
  layerStyle?: CSSProperties
  layerData?: PiDataAttributes
  backdropClassName?: string
  backdropData?: PiDataAttributes
  /** Class / style / data-* for content (Radix Dialog.Content, role="dialog" aria-modal) */
  className?: string
  style?: CSSProperties
  contentData?: PiDataAttributes
  /** May contain Radix Dialog.Title / Dialog.Description / Dialog.Close (from radix-ui Dialog) */
  children?: ReactNode
}

/**
 * Interactive modal layer (static mode is drawn by each component): Radix Dialog (modal) + design §4.7 focus rules.
 *   - Focus: remembers active element before open; moves in per focus prop; traps Tab inside; restores to returnFocus -> previous element -> top bar title on close (Esc / backdrop / Dialog.Close / onOpenChange).
 *   - Background: marks sibling trees up to body as inert; Radix adds aria-hidden.
 *   - Registered as "overlay" layer: shell Cmd shortcuts are suppressed while open; Esc closes via Radix (preventDefault stops propagation to generation abort).
 */
export function PiOverlay({
  open: openProp,
  onOpenChange,
  label,
  focus = "dialog",
  returnFocus,
  portal = true,
  tier = "modal",
  backdrop = true,
  layerClassName,
  layerStyle,
  layerData,
  backdropClassName,
  backdropData,
  className,
  style,
  contentData,
  children,
}: PiOverlayProps) {
  const [open, setOpen] = usePiControllableOpen(openProp, onOpenChange, true)
  const { contentRef, onOpenAutoFocus, onCloseAutoFocus } = usePiDialogFocus(open, focus, returnFocus)
  // Callback ref (useState setter): Radix Portal mounts content into body on the next render, which a ref object misses
  const [layer, setLayer] = useState<HTMLDivElement | null>(null)
  usePiLayer(open, "overlay", () => setOpen(false))
  usePiInertOthers(layer, open)
  const node = (
    <div
      ref={setLayer}
      data-pi-overlay-layer={tier}
      {...layerData}
      className={cn(portal ? "fixed" : "absolute", "inset-0", tier === "sheet" ? "z-(--cw-pi-z-sheet)" : "z-(--cw-pi-z-modal)", layerClassName)}
      style={layerStyle}
    >
      {backdrop && (
        <Dialog.Overlay asChild>
          <div aria-hidden {...backdropData} className={cn("absolute inset-0 bg-(--cw-overlay)", backdropClassName)} />
        </Dialog.Overlay>
      )}
      <Dialog.Content
        ref={contentRef}
        aria-modal="true"
        aria-label={label}
        // Omit aria-describedby when no Dialog.Description exists; Radix attaches it automatically when present (radix-ui 1.2 concatAriaDescribedby)
        aria-describedby={undefined}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={onCloseAutoFocus}
        {...contentData}
        className={cn("outline-none", className)}
        style={style}
      >
        {children}
      </Dialog.Content>
    </div>
  )
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      {portal ? <Dialog.Portal>{node}</Dialog.Portal> : open && node}
    </Dialog.Root>
  )
}

/* ======================= Phone bottom sheet ======================= */

export interface PiSheetProps extends PiOverlayControl {
  title?: ReactNode
  /** Accessible name for role="dialog" when there is no visible title (ui-a11y N6); unnecessary when title is set (aria-labelledby) */
  label?: string
  /** Muted line below the title */
  subtitle?: ReactNode
  /** auto = fit content (max 773); half = half height; full = full height (844 - 47 - 24 = 773) */
  size?: "auto" | "half" | "full"
  /** Drag handle 36x5, default true */
  handle?: boolean
  /** Top-right close button in header (used by full-height phone PiDialog) */
  closeButton?: boolean
  /** Bottom-pinned button row */
  footer?: ReactNode
  /** Body class (default horizontal padding 8, aligning with row inner padding 8 for 16px page margins) */
  bodyClassName?: string
  className?: string
  children?: ReactNode
  /**
   * v1.2 (D-05, design §4.3 sheetLayout): an input inside the sheet is focused and the keyboard is open.
   * Positions sheet against the visual viewport: bottom edge flush with keyboard top (= root bottom - --cw-pi-keyboard-h),
   * height from pure function sheetLayout (pi/model/phoneDock.ts):
   * min(handle + header + content + footer, vvHeight - safeTop - 24); full stays at the cap (stage 508 - 47 - 24 = 437).
   * Footer pins to the sheet bottom above the keyboard (paddingBottom 34 -> 8); body scrolls internally and calls scrollIntoView({ block: "nearest" }) on focused input.
   * Compact mode when result < 160 (hides handle, keeps header sr-only); restores normal sizing on keyboard close without replaying transition. Keyboard area is not dimmed.
   * Omitted = follows PiRoot viewport frame (usePiFrame().keyboardOpen from useMobileViewport).
   */
  keyboardOpen?: boolean
  /** Interactive: focus return target on close (default = previously focused element, else top bar title) */
  returnFocus?: PiReturnFocus
}

/**
 * Exit duration of the sheet closing phase (anim audit B2); the enter stays
 * 240ms. The exit animation classes in PiSheetInteractive hardcode the same
 * 200ms (Tailwind arbitrary values cannot read this constant) — keep in sync.
 */
const SHEET_CLOSE_MS = 200

const SHEET_LAYER = "absolute inset-x-0 top-0 z-(--cw-pi-z-sheet) flex flex-col justify-end"
const SHEET_CARD = "relative flex min-h-0 flex-col rounded-t-(--cw-pi-sheet-radius) bg-(--cw-surface) shadow-(--cw-shadow-palette)"
const SHEET_TITLE = "text-[17px] leading-[22px] font-semibold text-(--cw-text)"
const SHEET_SUBTITLE = "mt-0.5 text-[13px] leading-[18px] text-(--cw-pi-text-secondary)"
const SHEET_BODY = "min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"

function sheetStyle(size: PiSheetProps["size"], keyboardOpen: boolean): CSSProperties {
  // With keyboard open, outer bottom edge = keyboard top, so 100% here equals visual viewport height
  const maxH = "calc(100% - var(--cw-pi-safe-top) - 24px)"
  return {
    maxHeight: maxH,
    height: size === "full" ? maxH : size === "half" ? "50%" : undefined,
    paddingBottom: keyboardOpen ? 8 : "max(var(--cw-pi-safe-bottom), 8px)",
  }
}

/** Natural height of body contents: child vertical bounds (including margins) + body vertical padding, independent of clamped body height */
function contentHeightOf(body: HTMLElement): number {
  const kids = Array.from(body.children) as HTMLElement[]
  if (kids.length === 0) return body.scrollHeight
  let top = Infinity
  let bottom = -Infinity
  for (const el of kids) {
    const r = el.getBoundingClientRect()
    const cs = getComputedStyle(el)
    if (cs.position === "absolute" || cs.position === "fixed") continue
    top = Math.min(top, r.top - parseFloat(cs.marginTop || "0"))
    bottom = Math.max(bottom, r.bottom + parseFloat(cs.marginBottom || "0"))
  }
  if (!Number.isFinite(top) || !Number.isFinite(bottom)) return body.scrollHeight
  const bs = getComputedStyle(body)
  return Math.ceil(bottom - top + parseFloat(bs.paddingTop || "0") + parseFloat(bs.paddingBottom || "0"))
}

function sameLayout(a: PiSheetLayout | null, b: PiSheetLayout | null) {
  return a === b || (!!a && !!b && a.top === b.top && a.height === b.height && a.bodyHeight === b.bodyHeight && a.compact === b.compact)
}

/**
 * Keyboard handling for interactive PiSheet (P6.3, design §4.3): measures handle + header, body, and footer -> sheetLayout (pi/model/phoneDock.ts, single source).
 * Recomputes on viewport frame changes (visualViewport resize/scroll via useMobileViewport -> PiRoot) and content resizes (ResizeObserver); returns null when keyboard is closed.
 * Reuses the last measured header height while compact because the hidden header can't be measured (prevents compact/non-compact oscillation).
 */
function useSheetKeyboardLayout(keyboardOpen: boolean, size: PiSheetProps["size"], open: boolean) {
  const frame = usePiFrame()
  const handleRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const footerRef = useRef<HTMLDivElement>(null)
  const lastHeader = useRef(0)
  const compactRef = useRef(false)
  const [layout, setLayout] = useState<PiSheetLayout | null>(null)
  const { vvHeight, vvOffsetTop, safeTop } = frame
  useLayoutEffect(() => {
    const body = bodyRef.current
    if (!keyboardOpen || !body) {
      compactRef.current = false
      setLayout(null)
      return
    }
    const measure = () => {
      const shown = (handleRef.current?.offsetHeight ?? 0) + (headerRef.current?.offsetHeight ?? 0)
      const headerHeight = compactRef.current ? lastHeader.current : shown
      if (!compactRef.current) lastHeader.current = shown
      // Reserve 8px bottom padding on card itself when there is no footer
      const footerHeight = footerRef.current ? footerRef.current.offsetHeight : 8
      const next = sheetLayout({ vvHeight, vvOffsetTop, headerHeight, contentHeight: contentHeightOf(body), footerHeight, safeTop, size })
      compactRef.current = !!next?.compact
      setLayout((prev) => (sameLayout(prev, next) ? prev : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    const observe = () => {
      for (const el of [...Array.from(body.children), footerRef.current, headerRef.current]) if (el) ro.observe(el)
    }
    observe()
    // Child elements replaced inside body (e.g. clicking "Edit" on a queued item swaps in an input): re-measure and observe new children
    const mo = new MutationObserver(() => {
      observe()
      measure()
    })
    mo.observe(body, { childList: true })
    return () => {
      ro.disconnect()
      mo.disconnect()
    }
  }, [keyboardOpen, open, size, vvHeight, vvOffsetTop, safeTop])
  // Scroll focused input into view within body only (not the whole page)
  useEffect(() => {
    if (!layout) return
    const active = document.activeElement
    if (active instanceof HTMLElement && bodyRef.current?.contains(active)) active.scrollIntoView({ block: "nearest" })
  }, [layout])
  return [layout, handleRef, headerRef, bodyRef, footerRef] as const
}

/**
 * Phone bottom sheet (design J04, §3.1): --cw-overlay scrim, 16px top radius, 36x5 handle, bottom padding = 34px safe area.
 * Rendered inside the screen tree (PiPhonePage sheet slot), absolutely positioned over the page without a portal (both modes).
 * `keyboardOpen`: bottom edge snaps to keyboard top, bottom padding 8px (§4.3 sheetLayout).
 * Interactive: Radix Dialog primitive (focuses first input / first enabled item, traps Tab, closes on Esc / backdrop click, background inert);
 * slides up 240ms normally, or appears immediately with reduced motion (useReducedMotion).
 */
export function PiSheet(props: PiSheetProps) {
  const isStatic = usePiStatic(props.static)
  return isStatic ? <PiSheetStatic {...props} /> : <PiSheetInteractive {...props} />
}

function PiSheetStatic({ title, label, subtitle, size = "auto", handle = true, closeButton = false, footer, bodyClassName, className, children, keyboardOpen = false, open }: PiSheetProps) {
  const titleId = useId()
  if (open === false) return null
  return (
    <div
      data-pi-sheet={size}
      data-keyboard-open={keyboardOpen ? "" : undefined}
      className={SHEET_LAYER}
      style={{ bottom: keyboardOpen ? "var(--cw-pi-keyboard-h)" : 0 }}
    >
      <div aria-hidden data-pi-sheet-backdrop="" className="absolute inset-0 bg-(--cw-overlay)" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={title != null ? titleId : undefined}
        aria-label={title == null ? label : undefined}
        data-pi-sheet-card=""
        className={cn(SHEET_CARD, className)}
        style={sheetStyle(size, keyboardOpen)}
      >
        {handle && <SheetHandle />}
        {(title != null || subtitle != null || closeButton) && (
          // Header inset 16 = page margin (design §3.1), aligned with body default 8 + menu row 8
          <header className={cn("flex shrink-0 items-start gap-3 px-4 pb-2", handle ? "pt-2" : "pt-4")}>
            <div className="min-w-0 flex-1">
              {title != null && (
                <div id={titleId} className={SHEET_TITLE}>
                  {title}
                </div>
              )}
              {subtitle != null && <div className={SHEET_SUBTITLE}>{subtitle}</div>}
            </div>
            {closeButton && (
              <GhostIconButton
                label={t("Close")}
                icon={<X />}
                data-pi-dialog-close=""
                className="relative -mt-0.5 -mr-1 after:absolute after:-inset-2.5 after:content-['']"
              />
            )}
          </header>
        )}
        <div className={cn(SHEET_BODY, bodyClassName)}>{children}</div>
        {footer != null && <SheetFooter>{footer}</SheetFooter>}
      </div>
    </div>
  )
}

function SheetHandle({ ref }: { ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} aria-hidden className="flex shrink-0 justify-center pt-2 pb-1">
      <span className="h-[4px] w-10 rounded-full bg-(--cw-pi-sheet-handle)" />
    </div>
  )
}

/** keyboard: when keyboard is open, 8px bottom padding moves onto the footer itself (removed from card) so footer sits flush against keyboard top (design §4.3) */
function SheetFooter({ children, keyboard = false, ref }: { children: ReactNode; keyboard?: boolean; ref?: Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} data-pi-sheet-footer="" className={cn("flex shrink-0 items-center gap-2 px-4 pt-3", keyboard && "pb-2")}>
      {children}
    </div>
  )
}

function PiSheetInteractive({
  title,
  label,
  subtitle,
  size = "auto",
  handle = true,
  closeButton = false,
  footer,
  bodyClassName,
  className,
  children,
  keyboardOpen: keyboardProp,
  open,
  onOpenChange,
  returnFocus,
}: PiSheetProps) {
  const { sheetSlide } = usePiMotion()
  const frame = usePiFrame()
  const keyboardOpen = keyboardProp ?? frame.keyboardOpen
  /*
   * Closing phase (anim audit B2): a close request no longer unmounts the
   * sheet on the spot. This wrapper always drives PiOverlay as a controlled
   * overlay whose open value stays true while the phase is "closing", plays
   * the exit (card slides down, scrim fades; SHEET_CLOSE_MS on the shared
   * sheet easing), and only then reports onOpenChange(false) and lets the
   * layer unmount. It mirrors PiFeedback's "leaving" pattern, except the
   * sheet owns the delay because callers unmount it as soon as
   * onOpenChange(false) lands. Reduced motion (sheetSlide === false) skips
   * the phase entirely, so closes are immediate: no slide in either
   * direction, matching the enter gate.
   */
  const [phase, setPhase] = useState<"open" | "closing" | "closed">(open === false ? "closed" : "open")
  const phaseRef = useRef(phase)
  const onOpenChangeRef = useRef(onOpenChange)
  const sheetSlideRef = useRef(sheetSlide)
  useLayoutEffect(() => {
    onOpenChangeRef.current = onOpenChange
    sheetSlideRef.current = sheetSlide
  })
  const closeTimerRef = useRef<number | null>(null)
  const finishClose = useCallback(() => {
    closeTimerRef.current = null
    phaseRef.current = "closed"
    setPhase("closed")
    onOpenChangeRef.current?.(false)
  }, [])
  const beginClose = useCallback(() => {
    if (phaseRef.current !== "open") return
    if (!sheetSlideRef.current) {
      finishClose()
      return
    }
    phaseRef.current = "closing"
    setPhase("closing")
    closeTimerRef.current = window.setTimeout(finishClose, SHEET_CLOSE_MS)
  }, [finishClose])
  const handleOpenChange = useCallback(
    (next: boolean) => {
      if (next) onOpenChangeRef.current?.(true)
      else beginClose()
    },
    [beginClose],
  )
  /*
   * Parent-driven changes ride the same phase machine: open=false is a close
   * request too (a no-op when the flip is the parent answering finishClose,
   * which already moved the phase past "open"), and open=true (re)opens,
   * cancelling a pending close.
   */
  useEffect(() => {
    if (open === true && phaseRef.current !== "open") {
      if (closeTimerRef.current != null) {
        clearTimeout(closeTimerRef.current)
        closeTimerRef.current = null
      }
      phaseRef.current = "open"
      setPhase("open")
    } else if (open === false && phaseRef.current === "open") {
      beginClose()
    }
  }, [open, beginClose])
  useEffect(
    () => () => {
      if (closeTimerRef.current != null) clearTimeout(closeTimerRef.current)
    },
    [],
  )
  const closing = phase === "closing"
  const [kbLayout, handleRef, headerRef, bodyRef, footerRef] = useSheetKeyboardLayout(keyboardOpen, size, open !== false)
  const layout = keyboardOpen ? kbLayout : null
  const compact = !!layout?.compact
  // Keyboard open: height comes from sheetLayout (no longer CSS max-height), 8px bottom padding moves to footer; animation class stays unchanged so transition won't replay
  const style: CSSProperties = layout
    ? { maxHeight: "none", height: layout.height, paddingBottom: footer != null ? 0 : 8 }
    : sheetStyle(size, keyboardOpen)
  return (
    // No portal: stays in PiPhonePage sheet slot, absolute over the whole page (same position as static mode)
    <PiOverlay
      open={phase !== "closed"}
      onOpenChange={handleOpenChange}
      returnFocus={returnFocus}
      focus="sheet"
      portal={false}
      tier="sheet"
      label={title == null ? label : undefined}
      layerData={{
        "data-pi-sheet": size,
        "data-keyboard-open": keyboardOpen ? "" : undefined,
        "data-pi-sheet-compact": compact ? "" : undefined,
        "data-pi-sheet-h": layout ? String(layout.height) : undefined,
      }}
      layerClassName="flex flex-col justify-end"
      layerStyle={{ bottom: keyboardOpen ? "var(--cw-pi-keyboard-h)" : 0 }}
      backdropData={{ "data-pi-sheet-backdrop": "" }}
      backdropClassName={
        closing
          ? "animate-[pi-fade-out_200ms_var(--pi-ease-sheet)_both]"
          : sheetSlide
            ? "animate-[pi-fade-in_240ms_ease-out]"
            : undefined
      }
      className={cn(
        SHEET_CARD,
        closing
          ? // The enter keyframes (pi-sheet-in in pi-theme.css) played in
            // reverse are the exact mirror of the slide-in: down and out.
            "animate-[pi-sheet-in_200ms_var(--pi-ease-sheet)_reverse_both]"
          : sheetSlide && "animate-[pi-sheet-in_240ms_cubic-bezier(0.32,0.72,0,1)]",
        className,
      )}
      style={style}
      contentData={{ "data-pi-sheet-card": "" }}
    >
      {handle && !compact && <SheetHandle ref={handleRef} />}
      {(title != null || subtitle != null || closeButton) && (
        // compact: hide header visually but keep it for screen readers (sheet accessible name comes from it)
        <header ref={headerRef} className={compact ? "sr-only" : cn("flex shrink-0 items-start gap-3 px-4 pb-2", handle ? "pt-2" : "pt-4")}>
          <div className="min-w-0 flex-1">
            {title != null && (
              <Dialog.Title asChild>
                <div className={SHEET_TITLE}>{title}</div>
              </Dialog.Title>
            )}
            {subtitle != null && (
              <Dialog.Description asChild>
                <div className={SHEET_SUBTITLE}>{subtitle}</div>
              </Dialog.Description>
            )}
          </div>
          {closeButton && !compact && (
            <Dialog.Close asChild>
              <GhostIconButton
                label={t("Close")}
                icon={<X />}
                data-pi-dialog-close=""
                className="relative -mt-0.5 -mr-1 after:absolute after:-inset-2.5 after:content-['']"
              />
            </Dialog.Close>
          )}
        </header>
      )}
      <div ref={bodyRef} data-pi-sheet-body="" className={cn(SHEET_BODY, bodyClassName)}>
        {children}
      </div>
      {footer != null && (
        <SheetFooter ref={footerRef} keyboard={keyboardOpen}>
          {footer}
        </SheetFooter>
      )}
    </PiOverlay>
  )
}

/* ======================= Dialog (desktop centered card / phone full-height sheet) ======================= */

export interface PiDialogProps extends PiOverlayControl {
  title: ReactNode
  viewport: PiLayout
  /** Desktop card width, default 480 */
  width?: 360 | 480 | 560
  /** Bottom button row (right-aligned) */
  footer?: ReactNode
  /** Destructive action (delete, revoke): red title. Interactive focus goes to [data-pi-autofocus] (place on Cancel in destructive confirms) */
  danger?: boolean
  /** Desktop: muted line below the title */
  subtitle?: ReactNode
  bodyClassName?: string
  className?: string
  children?: ReactNode
  /** Interactive: focus return target on close (default = previously focused element, else top bar title) */
  returnFocus?: PiReturnFocus
  /** Phone (PiSheet full): keyboard open (P6.3, design §4.3); omitted = follows PiRoot viewport frame. Ignored on desktop */
  keyboardOpen?: boolean
}

const DIALOG_CARD = "relative flex max-h-full min-h-0 flex-col rounded-(--cw-radius-bubble) bg-(--cw-surface) shadow-(--cw-shadow-palette)"
const DIALOG_TITLE = "m-0 text-(length:--cw-text-lg) leading-[22px] font-semibold"
const DIALOG_SUBTITLE = "mt-0.5 text-(length:--cw-text-md) leading-[19px] text-(--cw-pi-text-secondary)"

/**
 * Dialog (design G19): 1440 = fullscreen --cw-overlay scrim + centered card (radius 12, --cw-shadow-palette); 390 = PiSheet(full).
 * Static mode sits in PiDesktopShell's overlay slot (--cw-pi-z-modal). Interactive mode portals to body (fixed, --cw-pi-z-modal) to cover the whole app and
 * any open hover card / menu without bleed-through from sticky headers (ui-audit §2.2): Radix Dialog focus trap, close on Esc / backdrop / X, background inert.
 * Focuses first input, else primary button (PiButton primary), or [data-pi-autofocus] for destructive confirms.
 */
export function PiDialog(props: PiDialogProps) {
  const isStatic = usePiStatic(props.static)
  const { title, viewport, footer, danger = false, subtitle, bodyClassName, className, children } = props
  if (viewport === "phone") {
    return (
      <PiSheet
        static={isStatic}
        open={props.open}
        onOpenChange={props.onOpenChange}
        returnFocus={props.returnFocus}
        keyboardOpen={props.keyboardOpen}
        size="full"
        closeButton
        title={<span className={danger ? "text-(--cw-pi-error)" : undefined}>{title}</span>}
        subtitle={subtitle}
        footer={footer}
        bodyClassName={cn("px-4", bodyClassName)}
        className={className}
      >
        {children}
      </PiSheet>
    )
  }
  return isStatic ? <PiDialogStatic {...props} /> : <PiDialogInteractive {...props} />
}

function PiDialogStatic({ title, width = 480, footer, danger = false, subtitle, bodyClassName, className, children, open }: PiDialogProps) {
  const titleId = useId()
  if (open === false) return null
  return (
    <div data-pi-dialog="" className="absolute inset-0 z-(--cw-pi-z-modal) flex items-center justify-center p-10">
      <div aria-hidden className="absolute inset-0 bg-(--cw-overlay)" />
      <div role="dialog" aria-modal="true" aria-labelledby={titleId} className={cn(DIALOG_CARD, className)} style={{ width }}>
        <header className="flex shrink-0 items-start gap-3 pt-4 pr-3 pb-2 pl-5">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className={cn(DIALOG_TITLE, danger ? "text-(--cw-pi-error)" : "text-(--cw-text)")}>
              {title}
            </h2>
            {subtitle != null && <div className={DIALOG_SUBTITLE}>{subtitle}</div>}
          </div>
          <GhostIconButton label={t("Close")} icon={<X />} />
        </header>
        <div className={cn("min-h-0 flex-1 overflow-y-auto px-5 pb-4", bodyClassName)}>{children}</div>
        {footer != null && <footer className="flex shrink-0 items-center justify-end gap-2 px-5 pt-1 pb-4">{footer}</footer>}
      </div>
    </div>
  )
}

function PiDialogInteractive({
  title,
  width = 480,
  footer,
  danger = false,
  subtitle,
  bodyClassName,
  className,
  children,
  open,
  onOpenChange,
  returnFocus,
}: PiDialogProps) {
  return (
    // Portal to body (fixed, --cw-pi-z-modal): covers the whole app and prior hover cards / menus (ui-audit §2.2 bleed-through)
    <PiOverlay
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      focus="dialog"
      layerData={{ "data-pi-dialog": "" }}
      layerClassName="flex items-center justify-center p-10"
      // Shared overlay motion (pi/styles/motion.css): the scrim fades in and
      // the card settles from 98% scale; the pi-theme reduced-motion rails
      // disable both automatically (portal content sits under <html data-pi-theme>).
      backdropClassName="animate-[pi-fade-in_var(--pi-motion-in)_var(--pi-ease-out)]"
      className={cn(DIALOG_CARD, "animate-[pi-dialog-in_var(--pi-motion-in)_var(--pi-ease-out)_both]", className)}
      style={{ width }}
    >
      <header className="flex shrink-0 items-start gap-3 pt-4 pr-3 pb-2 pl-5">
        <div className="min-w-0 flex-1">
          <Dialog.Title className={cn(DIALOG_TITLE, danger ? "text-(--cw-pi-error)" : "text-(--cw-text)")}>{title}</Dialog.Title>
          {subtitle != null && (
            <Dialog.Description asChild>
              <div className={DIALOG_SUBTITLE}>{subtitle}</div>
            </Dialog.Description>
          )}
        </div>
        <Dialog.Close asChild>
          <GhostIconButton label={t("Close")} icon={<X />} data-pi-dialog-close="" />
        </Dialog.Close>
      </header>
      <div className={cn("min-h-0 flex-1 overflow-y-auto px-5 pb-4", bodyClassName)}>{children}</div>
      {footer != null && <footer className="flex shrink-0 items-center justify-end gap-2 px-5 pt-1 pb-4">{footer}</footer>}
    </PiOverlay>
  )
}

/* ======================= Anchored menus (session menu, + menu, model / device / folder / delivery menus, display options) ======================= */

export interface PiMenuProps extends PiOverlayControl {
  /** dropdown = click trigger to open (row ..., +, pickers, sliders button); context = right-click / long-press trigger (session row) */
  kind?: "dropdown" | "context"
  /** Trigger element: single ref-forwarding element (asChild). Rendered as-is in static mode while menu content is placed by the screen */
  trigger: ReactElement
  /** Menu contents: inner MenuSurface uses usePiMenuSurface() */
  children?: ReactNode
  /** Position for dropdown (kit MenuSurface Radix positioning props); context follows pointer */
  side?: PiMenuSurfaceOptions["side"]
  align?: PiMenuSurfaceOptions["align"]
  sideOffset?: number
  alignOffset?: number
}

/**
 * Root for anchored menus (design §4.7 focus table row 1): Radix DropdownMenu / ContextMenu, non-modal (no focus trap, background not inert).
 * Moves focus to first enabled item (keyboard) or menu itself (pointer); ArrowUp/Down move, Enter selects, Esc / click outside closes; returns focus to trigger.
 * Registers as "menu" layer while open (usePiShellShortcuts blocks Cmd shortcuts). ContextMenu does not support controlled open; open prop is ignored and only onOpenChange fires.
 */
export function PiMenu({
  kind = "dropdown",
  trigger,
  children,
  open: openProp,
  onOpenChange,
  static: staticProp,
  side,
  align,
  sideOffset = 4,
  alignOffset,
}: PiMenuProps) {
  const isStatic = usePiStatic(staticProp)
  const [open, setOpen] = usePiControllableOpen(kind === "context" ? undefined : openProp, onOpenChange)
  const triggerRef = useRef<HTMLElement | null>(null)
  const setTrigger = (el: HTMLElement | null) => {
    triggerRef.current = el
  }
  usePiLayer(!isStatic && open, "menu", kind === "dropdown" ? () => setOpen(false) : undefined)
  const surface = useMemo<PiMenuSurfaceOptions>(
    () =>
      kind === "context"
        ? {
            kind,
            alignOffset,
            loop: true,
            // Trigger may not have focus on right-click: restore it only if focus fell back to body (don't steal from a newly clicked focusable element)
            onCloseAutoFocus: (event) => {
              event.preventDefault()
              const active = document.activeElement
              if (!active || active === document.body) triggerRef.current?.focus({ preventScroll: true })
            },
          }
        : { kind, side, align, sideOffset, alignOffset, loop: true },
    [kind, side, align, sideOffset, alignOffset],
  )
  if (isStatic) return trigger
  // Menu content (MenuSurface -> Radix Content) handles its own Presence: unmounted while closed
  const content = <PiMenuSurfaceContext.Provider value={surface}>{children}</PiMenuSurfaceContext.Provider>
  if (kind === "context") {
    return (
      <ContextMenu.Root modal={false} onOpenChange={setOpen}>
        <ContextMenu.Trigger asChild ref={setTrigger}>
          {trigger}
        </ContextMenu.Trigger>
        {content}
      </ContextMenu.Root>
    )
  }
  return (
    <DropdownMenu.Root modal={false} open={open} onOpenChange={setOpen}>
      <DropdownMenu.Trigger asChild ref={setTrigger}>
        {trigger}
      </DropdownMenu.Trigger>
      {content}
    </DropdownMenu.Root>
  )
}
