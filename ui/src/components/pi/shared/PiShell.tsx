import { useEffect, useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { phoneDockLayout } from "@/pi/model/phoneDock"
import { PiDockLayoutContext, usePiFrame } from "./frame"
import { t } from "../../../i18n/index.ts"

/* ======================= Desktop 1440x900 ======================= */

/** Targets that should not dismiss the tablet floating pane on pointerdown: notice card and self-toggling controls (Terminal/Changes pills, file links, top-bar toggles). */
const PANE_DISMISS_SKIP =
  "[data-pi-notice-slot], button, a[href], summary, select, [role='button'], [role='link'], [role='tab'], [role='menuitem'], [role='switch'], [role='checkbox']"

export interface PiDesktopShellProps {
  /** Left sidebar (PiSidebar variant expanded / rail). */
  sidebar: ReactNode
  /** Main top bar (PiTopBar variant desktop). */
  topBar?: ReactNode
  /** Connection status bar below the top bar (PiStatusLine); shown only when abnormal. */
  statusLine?: ReactNode
  /** Notice card (PiNoticeCard): floats 12px above main body, centered horizontally without shifting layout or overlapping dock; raised layer under menus/sheets/dialogs. */
  notice?: ReactNode
  /** Main content (transcript etc.) in a full-height relative box managing its own scroll. Uses var(--cw-pi-chat-w) and var(--cw-pi-chat-gutter). */
  children?: ReactNode
  /** Bottom-pinned dock (PiComposerDock): matches transcript width, 16px from bottom edge. */
  dock?: ReactNode
  /** Right pane (terminal / changes / file); omitted = closed. */
  pane?: ReactNode
  /** Quick-action rail floating top-right when the right pane is closed (production mode). */
  paneRail?: ReactNode
  /** Right pane width (CSS px), default 460 (--cw-pi-pane-w). */
  paneWidth?: number
  /** Fullscreen overlay slot (PiDialog, command palette, etc.) covering the entire shell. */
  overlay?: ReactNode
  /**
   * Tablet tier (viewport 768-1023): sidebar sits as a narrow rail and floats over content when expanded; right pane also floats so transcript lays out as if closed.
   * Omitted = desktop tier (sidebar and pane occupy layout flow).
   */
  tablet?: boolean
  /** Landscape compact-tablet mode (e.g. iPad 1024-1319px): collapse sidebar to rail + overlay drawer while keeping right pane in-flow side-by-side. */
  sidebarOverlayOnly?: boolean
  /** Tablet floating sidebar is open: covers main content with a transparent click-to-dismiss scrim. */
  sidebarOverlay?: boolean
  /** Called when clicking outside the tablet floating sidebar. */
  onSidebarOverlayClose?: () => void
  /** Tablet: called on pointer press outside the floating pane (body / narrow rail); excludes buttons, links, and notice cards. */
  onPaneDismiss?: () => void
  /** Physical vertical dual-screen hinge (Surface Duo / Duo 2): left = rail + conversation, middle = blank hinge, right = files/changes/terminal pane. */
  dualPane?: boolean
  dualSidebar?: ReactNode
  dualSidebarOverlay?: boolean
  onDualSidebarOverlayClose?: () => void
  className?: string
}

/**
 * 1440 three-column shell (design §3.1): left sidebar 256 -> main column (top bar 44 -> status line -> body -> dock) -> optional right pane 460.
 * Sets --cw-pi-chat-w (768 when pane closed, full width when open) and --cw-pi-chat-gutter (40 / 24) on root for body and dock.
 * Tablet tier: sidebar slot locks to narrow rail (--cw-pi-tablet-rail-w); floating sidebar (sheet layer) and pane (raised layer) do not squeeze main column.
 * Scrim sits at popover layer over main + pane and below sidebar. Floating pane caps at half body width (--cw-pi-pane-float-max-w)
 * without a scrim so body stays scrollable/clickable; notice card centers in visible area left of pane.
 */
export function PiDesktopShell({
  sidebar,
  topBar,
  statusLine,
  notice,
  children,
  dock,
  pane,
  paneRail,
  paneWidth,
  overlay,
  tablet = false,
  sidebarOverlayOnly = false,
  sidebarOverlay = false,
  onSidebarOverlayClose,
  onPaneDismiss,
  dualPane = false,
  dualSidebar,
  dualSidebarOverlay = false,
  onDualSidebarOverlayClose,
  className,
}: PiDesktopShellProps) {
  const paneOpen = pane != null
  const sidebarAsDrawer = tablet || sidebarOverlayOnly
  const paneInFlow = paneOpen && !tablet
  const drawerOpen = sidebarAsDrawer && sidebarOverlay
  const paneFloatW = `min(${paneWidth != null ? `${paneWidth}px` : "var(--cw-pi-pane-w)"}, var(--cw-pi-pane-float-max-w))`
  const rootRef = useRef<HTMLDivElement>(null)
  const dismissPane = useRef(onPaneDismiss)
  useLayoutEffect(() => {
    dismissPane.current = onPaneDismiss
  })
  const paneDismissable = paneOpen && tablet && !drawerOpen && onPaneDismiss != null
  useEffect(() => {
    const root = rootRef.current
    if (!root || !paneDismissable) return
    let pendingTap: (() => void) | null = null
    const dropPendingTap = () => {
      if (pendingTap) root.removeEventListener("click", pendingTap, true)
      pendingTap = null
    }
    const onPointerDown = (event: PointerEvent) => {
      dropPendingTap()
      const target = event.target instanceof Element ? event.target : null
      // Only match body and narrow rail: pane itself, dialog slot, and portaled menus live outside.
      if (!target?.closest("[data-pi-main], [data-pi-sidebar-slot]") || target.closest(PANE_DISMISS_SKIP)) return
      if (event.pointerType === "mouse") {
        dismissPane.current?.()
        return
      }
      // Touch/pen press may be a scroll gesture: wait for a real click before dismissing.
      pendingTap = () => {
        pendingTap = null
        dismissPane.current?.()
      }
      root.addEventListener("click", pendingTap, { capture: true, once: true })
    }
    root.addEventListener("pointerdown", onPointerDown, true)
    return () => {
      dropPendingTap()
      root.removeEventListener("pointerdown", onPointerDown, true)
    }
  }, [paneDismissable])
  const vars = {
    "--cw-pi-chat-w": paneInFlow ? "100%" : "var(--cw-pi-chat-max-w)",
    "--cw-pi-chat-gutter": paneInFlow ? "24px" : "40px",
  } as CSSProperties
  if (dualPane) {
    const leftOverlayOpen = dualSidebar != null ? dualSidebarOverlay : sidebarOverlay
    const closeLeftOverlay = dualSidebar != null ? onDualSidebarOverlayClose : onSidebarOverlayClose
    return (
      <div
        ref={rootRef}
        data-pi-shell="desktop"
        data-pi-dual-pane=""
        data-pane-open={paneOpen ? "" : undefined}
        className={cn("pi-dual-pane-shell absolute inset-0 grid overflow-hidden bg-(--cw-bg)", className)}
        style={{
          "--cw-pi-chat-w": "100%",
          "--cw-pi-chat-gutter": "16px",
          gridTemplateColumns: "var(--pi-fold-x, calc(50% - var(--pi-fold-w, 0px) / 2)) var(--pi-fold-w, 0px) minmax(0, 1fr)",
          gridTemplateRows: "minmax(0, 1fr)",
        } as CSSProperties}
      >
        <div
          data-pi-dual-left=""
          className="pi-dual-pane-left relative col-start-1 flex h-full min-w-0 overflow-hidden bg-(--cw-bg)"
        >
          <div data-pi-sidebar-slot="" className="relative h-full w-(--cw-pi-tablet-rail-w) shrink-0">
            <div
              data-pi-sidebar-float=""
              data-open={leftOverlayOpen ? "" : undefined}
              className={cn("absolute inset-y-0 left-0 z-(--cw-pi-z-sheet) flex", leftOverlayOpen && "shadow-(--cw-shadow-popover)")}
            >
              {dualSidebar ?? sidebar}
            </div>
          </div>
          <main data-pi-main="" className="relative flex h-full min-w-0 flex-1 flex-col bg-(--cw-bg)">
            {topBar}
            {statusLine}
            <div data-pi-main-body="" className="relative flex min-h-0 flex-1 flex-col">
              <div data-pi-main-content="" className="relative min-h-0 flex-1">
                {children}
              </div>
              {dock != null && (
                <div data-pi-dock="" className="relative shrink-0 px-(--cw-pi-chat-gutter) pb-4">
                  <div className="mx-auto w-full max-w-(--cw-pi-chat-w)">{dock}</div>
                </div>
              )}
              {notice != null && (
                <div
                  data-pi-notice-slot=""
                  className="pointer-events-none absolute inset-x-0 bottom-20 z-(--cw-pi-z-raised) flex justify-center px-(--cw-pi-chat-gutter)"
                >
                  <div className="pointer-events-auto max-w-full">{notice}</div>
                </div>
              )}
            </div>
          </main>
          {leftOverlayOpen && (
            <div data-pi-sidebar-scrim="" aria-hidden className="absolute inset-0 z-(--cw-pi-z-popover)" onClick={closeLeftOverlay} />
          )}
        </div>
        <div
          data-pi-dual-hinge=""
          aria-hidden="true"
          className="pi-dual-pane-hinge pointer-events-none col-start-2 h-full w-full bg-(--cw-bg)"
        />
        <aside
          data-pi-pane=""
          className="pi-dual-pane-right col-start-3 flex h-full min-w-0 flex-col bg-(--cw-surface-pane)"
        >
          {pane}
        </aside>
        {overlay != null && (
          <div data-pi-overlay="" className="absolute inset-0 z-(--cw-pi-z-modal) empty:hidden">
            {overlay}
          </div>
        )}
      </div>
    )
  }
  return (
    <div
      ref={rootRef}
      data-pi-shell="desktop"
      data-pane-open={paneOpen ? "" : undefined}
      data-pi-tablet={tablet ? "" : undefined}
      className={cn("absolute inset-0 flex overflow-hidden bg-(--cw-bg)", className)}
      style={vars}
    >
      {sidebarAsDrawer ? (
        <div data-pi-sidebar-slot="" className="relative h-full w-(--cw-pi-tablet-rail-w) shrink-0">
          <div
            data-pi-sidebar-float=""
            data-open={drawerOpen ? "" : undefined}
            className={cn("absolute inset-y-0 left-0 z-(--cw-pi-z-sheet) flex", drawerOpen && "shadow-(--cw-shadow-popover)")}
          >
            {sidebar}
          </div>
        </div>
      ) : (
        sidebar
      )}
      <main data-pi-main="" className="relative flex h-full min-w-0 flex-1 flex-col bg-(--cw-bg)">
        {topBar}
        {statusLine}
        <div data-pi-main-body="" className="relative flex min-h-0 flex-1 flex-col">
          <div data-pi-main-content="" className="relative min-h-0 flex-1">
            {children}
          </div>
          {dock != null && (
            <div data-pi-dock="" className="relative shrink-0 px-(--cw-pi-chat-gutter) pb-4">
              <div className="mx-auto w-full max-w-(--cw-pi-chat-w)">{dock}</div>
            </div>
          )}
          {notice != null && (
            <div
              data-pi-notice-slot=""
              className="pointer-events-none absolute inset-x-0 top-3 z-(--cw-pi-z-raised) flex justify-center px-(--cw-pi-chat-gutter)"
              style={paneOpen && tablet ? { right: paneFloatW } : undefined}
            >
              <div className="pointer-events-auto max-w-full">{notice}</div>
            </div>
          )}
          {!paneOpen && paneRail != null && (
            <div data-pi-pane-rail-slot="" className="pointer-events-none absolute top-2 right-3 z-(--cw-pi-z-raised)">
              <div className="pointer-events-auto">{paneRail}</div>
            </div>
          )}
        </div>
      </main>
      {paneOpen && (
        <aside
          data-pi-pane=""
          data-floating={tablet ? "" : undefined}
          className={cn(
            "flex h-full shrink-0 flex-col border-l border-(--cw-divider) bg-(--cw-surface-pane)",
            tablet ? "absolute inset-y-0 right-0 z-(--cw-pi-z-raised) max-w-full shadow-(--cw-shadow-popover)" : "relative",
          )}
          style={{ width: tablet ? paneFloatW : (paneWidth ?? "var(--cw-pi-pane-w)") }}
        >
          {pane}
        </aside>
      )}
      {drawerOpen && (
        <div data-pi-sidebar-scrim="" aria-hidden className="absolute inset-0 z-(--cw-pi-z-popover)" onClick={onSidebarOverlayClose} />
      )}
      {overlay != null && (
        // Render nothing when interactive overlay is closed: empty slot uses display:none so it never blocks shell clicks.
        <div data-pi-overlay="" className="absolute inset-0 z-(--cw-pi-z-modal) empty:hidden">
          {overlay}
        </div>
      )}
    </div>
  )
}

/* ======================= Phone 390x844 ======================= */

/** Neutral status bar placeholder: shows time only with a placeholder label on the right (design §3.1; no signal/battery icons). */
export function PiStatusBarPlaceholder() {
  return (
    <div
      data-pi-statusbar=""
      data-cw-placeholder="status-bar"
      aria-hidden
      className="flex shrink-0 items-end justify-between px-[30px] pb-[9px]"
      style={{ height: "var(--cw-pi-safe-top)" }}
    >
      <span className="text-[16px] leading-[20px] font-semibold tracking-[-0.2px] text-(--cw-text)">9:41</span>
      <span className="text-[11px] leading-[14px] text-(--cw-text-4)">{t("Status bar placeholder")}</span>
    </div>
  )
}

/** Home indicator placeholder: 134x5, 8px from bottom (design §3.1). */
export function PiHomeIndicator() {
  return (
    <div
      data-pi-home-indicator=""
      data-cw-placeholder="home-indicator"
      aria-hidden
      className="pointer-events-none absolute inset-x-0 bottom-0 z-(--cw-pi-z-chrome) flex justify-center"
      style={{ height: "var(--cw-pi-safe-bottom)" }}
    >
      <span className="absolute bottom-2 h-[5px] w-[134px] rounded-full bg-(--cw-pi-home-indicator)" />
    </div>
  )
}

/** In production (P6.1), reserve only safe-area height at the status bar slot: system draws its own bar; "9:41 / placeholder" is stage-only. */
function PiSafeTopSpacer() {
  return <div aria-hidden data-pi-safe-top="" className="shrink-0" style={{ height: "var(--cw-pi-safe-top)" }} />
}

export interface PiPhonePageProps {
  /**
   * Current page (P6.1): written to data-pi-page. On tablets (width >= 768), `chat` caps transcript and dock at 768px centered (pi-theme.css);
   * list / push span full width. Omitted = unlabeled.
   */
  page?: "list" | "chat" | "push"
  /** Top bar (PiTopBar phone-list / phone-chat / phone-page). */
  topBar?: ReactNode
  /** Connection status line under the top bar. */
  statusLine?: ReactNode
  /** Sticky strip pinned between top bar/status line and scroll area (push-page toolbar, breadcrumbs). */
  subHeader?: ReactNode
  /** Notice card: top offset = safe area + top bar 52 + 8, 16px side margin; raised layer below menus/sheets. */
  notice?: ReactNode
  /** Single scroll container. */
  children?: ReactNode
  /** Chat page dock (PiComposerDock). */
  dock?: ReactNode
  /** List page account footer (PiAccountFooter phone). */
  footer?: ReactNode
  /**
   * Keyboard open: reserves --cw-pi-keyboard-h at root bottom (stage 844 - 336 = 508), hides home indicator, sets 8px bottom padding on dock/footer.
   * Defaults to PiRoot viewport frame (`usePiFrame().keyboardOpen`: stage flag or live `useMobileViewport`).
   */
  keyboardOpen?: boolean
  /** Bottom sheet (PiSheet / phone PiDialog): rendered inside this page tree covering the page. */
  sheet?: ReactNode
  /** Fullscreen overlay slot. */
  overlay?: ReactNode
  /** Initial scroll offset: "bottom" = pinned at bottom (chat page), number = scrollTop. */
  scrollTop?: number | "bottom"
  /** Class applied to the scroll container content box. */
  contentClassName?: string
  /**
   * Children manage their own scroll (e.g. h-full containers like PiTranscript / kit ChatColumn): skip outer page scroll
   * and mount directly in a full-height relative box. Default false.
   */
  selfScroll?: boolean
  /**
   * Embedded inside the shared mobile shell (MobileNavShell): shell provides top bar and safe area, so omit status bar placeholder/top padding
   * and measure notice offset from this container's top. Parent must be relative. Default false.
   */
  embedded?: boolean
  className?: string
}

/**
 * 390 single-page shell (design §3.1, §4): status bar placeholder 47 -> top bar 52 -> status line -> (subHeader) -> single scroll area -> dock / account footer -> home indicator 34.
 * When keyboard opens, root bottom reserves --cw-pi-keyboard-h so dock sits 8px above the keyboard.
 * P6: keyboard defaults to PiRoot viewport frame; dock/footer bottom = max(safe area, 8) (§4.3, stage stays 34);
 * dock max height comes from phoneDockLayout (usePiDockLayout); production omits status bar / home indicator placeholders.
 */
export function PiPhonePage({
  page,
  topBar,
  statusLine,
  subHeader,
  notice,
  children,
  dock,
  footer,
  keyboardOpen: keyboardProp,
  sheet,
  overlay,
  scrollTop,
  contentClassName,
  selfScroll = false,
  embedded = false,
  className,
}: PiPhonePageProps) {
  const frame = usePiFrame()
  const keyboardOpen = keyboardProp ?? frame.keyboardOpen
  const product = frame.mode === "product"
  const dockLayout = dock != null ? phoneDockLayout(frame.vvHeight, keyboardOpen, null) : null
  const dockVars = dockLayout
    ? ({ "--cw-pi-dock-max": `${dockLayout.dockMax}px`, "--cw-pi-approval-max": `${dockLayout.approvalMax}px` } as CSSProperties)
    : undefined
  // Keyboard open: 8px bottom gap (keyboard covers home indicator); closed: max(safe area, 8), or safe area only when no dock/footer.
  const bottomPad = keyboardOpen ? { paddingBottom: 8 } : undefined
  const bottomSpace = dock != null || footer != null ? "max(var(--cw-pi-safe-bottom), 8px)" : "var(--cw-pi-safe-bottom)"
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el || scrollTop === undefined) return
    const apply = () => {
      el.scrollTop = scrollTop === "bottom" ? el.scrollHeight : scrollTop
    }
    apply()
    const ro = new ResizeObserver(apply)
    if (contentRef.current) ro.observe(contentRef.current)
    const stop = () => ro.disconnect()
    el.addEventListener("touchstart", stop, { passive: true, once: true })
    el.addEventListener("wheel", stop, { passive: true, once: true })
    return () => ro.disconnect()
  }, [scrollTop])
  return (
    <div
      data-pi-shell="phone"
      data-pi-page={page}
      data-keyboard-open={keyboardOpen ? "" : undefined}
      className={cn(
        "absolute inset-0 flex flex-col overflow-hidden bg-(--cw-bg)",
        // When embedded in the mobile shell, restore PiRoot typography/colors so shell root overrides do not bleed in.
        embedded && "font-(family-name:--cw-font-sans) text-(length:--cw-text-base) leading-(--cw-leading-base) text-(--cw-text)",
        className,
      )}
      style={keyboardOpen ? { paddingBottom: "var(--cw-pi-keyboard-h)" } : undefined}
    >
      {embedded ? null : product ? <PiSafeTopSpacer /> : <PiStatusBarPlaceholder />}
      {topBar}
      {statusLine}
      {subHeader != null && (
        <div data-pi-subheader="" className="relative shrink-0">
          {subHeader}
        </div>
      )}
      <div data-pi-phone-body="" className="relative min-h-0 flex-1">
        {selfScroll ? (
          <div className={cn("absolute inset-0", contentClassName)}>{children}</div>
        ) : (
          <div
            ref={scrollerRef}
            data-pi-scroller=""
            className="absolute inset-0 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          >
            <div ref={contentRef} className={cn("flow-root", contentClassName)}>
              {children}
            </div>
          </div>
        )}
      </div>
      {dock != null && (
        <div
          data-pi-dock=""
          data-pi-dock-max={dockLayout?.dockMax}
          className="relative shrink-0"
          style={bottomPad ? { ...dockVars, ...bottomPad } : dockVars}
        >
          <PiDockLayoutContext.Provider value={dockLayout}>{dock}</PiDockLayoutContext.Provider>
        </div>
      )}
      {dock == null && footer != null && (
        <div data-pi-footer="" className="relative shrink-0" style={bottomPad}>
          {footer}
        </div>
      )}
      {!keyboardOpen && <div aria-hidden data-pi-safe-bottom="" className="shrink-0" style={{ height: bottomSpace }} />}
      {notice != null && (
        <div
          data-pi-notice-slot=""
          className="pointer-events-none absolute inset-x-4 z-(--cw-pi-z-raised) flex justify-center"
          style={{ top: embedded ? 8 : "calc(var(--cw-pi-safe-top) + var(--cw-pi-topbar-h-phone) + 8px)" }}
        >
          <div className="pointer-events-auto w-full">{notice}</div>
        </div>
      )}
      {sheet}
      {overlay != null && (
        <div data-pi-overlay="" className="absolute inset-0 z-(--cw-pi-z-modal) empty:hidden">
          {overlay}
        </div>
      )}
      {!keyboardOpen && !product && <PiHomeIndicator />}
    </div>
  )
}
