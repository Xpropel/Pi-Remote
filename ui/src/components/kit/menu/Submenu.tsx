/**
 * Submenu (parent row + child card attached on the right): copied verbatim in P9 C from the Cursor replica project
 * `.agents/tasks/cursor-replica-2026-10-24/replica/src/components/kit/menu/Submenu.tsx`.
 * Only change: `@/app/types` -> `@/components/kit/types` (renamed in ui; only contains the Forced type).
 * import-replica.mjs is frozen, so this file and its kit/index.ts export were added manually (see header comment there).
 */
import { useCallback, useEffect, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react"
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"
import { MenuItemContent } from "./MenuItem"
import { menuItemClass } from "./styles"
import { useMenuContext } from "./context"
import { MenuSurfaceImpl, type MenuSurfaceProps } from "./MenuSurface"

export interface SubmenuProps extends Omit<ComponentProps<"div">, "children" | "onSelect"> {
  /** Parent row label */
  label: ReactNode
  /** Parent row icon */
  icon?: ReactNode
  /** Parent row inline secondary text */
  detail?: ReactNode
  weak?: boolean
  disabled?: boolean
  size?: "md" | "lg"
  /** Force-highlight the parent row in frame state (already highlighted while open, usually unnecessary) */
  highlighted?: boolean
  forced?: Forced
  /** Controlled open state */
  open?: boolean
  /** Initially open (for frame routes: parent highlighted + sub-card expanded) */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /**
   * Horizontal offset of the sub-card's left edge relative to the parent row's right edge (Radix semantics).
   * Parent row right edge = parent card right edge - 4px padding,
   * so 0 overlaps parent card by 4px (#17), 2 overlaps by 2px (default), 5.5 leaves a 1.5px gap (#18).
   */
  sideOffset?: number
  /** Vertical offset of the sub-card top (or bottom when align="end") relative to parent row top (or bottom); positive moves down. Default 0 (#17 top-aligned). */
  alignOffset?: number
  /** start = align sub-card top to parent row top (default); end = align bottoms (#18: shift whole card up if no room below). */
  align?: "start" | "end"
  /** Radix mode only: shift automatically on collision, default true */
  avoidCollisions?: boolean
  /** Sub-card props: width className, dimInactive, data-cw-id, elevation, etc. */
  contentProps?: Omit<MenuSurfaceProps, "kind" | "children">
  /** Sub-card contents (MenuItem / MenuLabel / MenuSearch / MenuSeparator...) */
  children: ReactNode
}

function useOpenState(open: boolean | undefined, defaultOpen: boolean | undefined, onOpenChange?: (o: boolean) => void) {
  const [inner, setInner] = useState(defaultOpen ?? false)
  const controlled = open !== undefined
  const value = controlled ? open : inner
  const set = useCallback(
    (next: boolean) => {
      if (!controlled) setInner(next)
      onOpenChange?.(next)
    },
    [controlled, onOpenChange],
  )
  return [value, set] as const
}

/**
 * Submenu: parent row (highlighted + ›) + sub-card attached to the parent card's right edge.
 * - Radix mode (inside a dropdown / context MenuSurface): DropdownMenu.Sub / ContextMenu.Sub; open on hover or ->, close on <- / Esc.
 * - static mode: open on hover, close 120ms after pointer leave; sub-card absolutely positioned to the right of the parent row.
 * Extra props (data-cw-id, etc.) are applied to the parent row.
 */
export function Submenu({
  label,
  icon,
  detail,
  weak,
  disabled,
  size,
  highlighted,
  forced,
  open,
  defaultOpen,
  onOpenChange,
  sideOffset = 2,
  alignOffset = 0,
  align = "start",
  avoidCollisions,
  contentProps,
  className,
  children,
  ...rest
}: SubmenuProps) {
  const { kind, portal, dim, interacted } = useMenuContext()
  const forcedOn = (!!highlighted || forced != null) && !interacted
  const triggerClass = cn(menuItemClass({ kind, size, weak, dim, forcedOn, twoLine: false }), className)
  const triggerContent = (
    <MenuItemContent
      icon={icon}
      label={label}
      detail={detail}
      chevron
      weak={weak}
      dim={dim}
      forcedOn={forcedOn}
    />
  )
  const data = { "data-slot": "submenu-trigger", "data-forced": forcedOn ? "hover" : undefined }

  if (kind === "dropdown" || kind === "context") {
    return (
      <RadixSubmenu
        kind={kind}
        portal={portal}
        triggerClass={triggerClass}
        triggerContent={triggerContent}
        data={data}
        disabled={disabled}
        open={open}
        defaultOpen={defaultOpen}
        onOpenChange={onOpenChange}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        align={align}
        avoidCollisions={avoidCollisions}
        contentProps={contentProps}
        triggerProps={rest}
      >
        {children}
      </RadixSubmenu>
    )
  }

  return (
    <StaticSubmenu
      triggerClass={triggerClass}
      triggerContent={triggerContent}
      data={data}
      disabled={disabled}
      open={open}
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
      sideOffset={sideOffset}
      alignOffset={alignOffset}
      align={align}
      contentProps={contentProps}
      triggerProps={rest}
    >
      {children}
    </StaticSubmenu>
  )
}

/** First occurrence of these events on the page counts as user interaction (ends pre-open guard). */
const INTERACTION_EVENTS = ["pointerdown", "pointermove", "keydown"] as const

interface RadixSubmenuProps {
  kind: "dropdown" | "context"
  portal: boolean
  triggerClass: string
  triggerContent: ReactNode
  data: Record<string, string | undefined>
  disabled?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  sideOffset: number
  alignOffset: number
  align: "start" | "end"
  avoidCollisions?: boolean
  contentProps?: Omit<MenuSurfaceProps, "kind" | "children">
  triggerProps: Omit<ComponentProps<"div">, "children" | "onSelect">
  children: ReactNode
}

/**
 * Radix-mode submenu. When pre-opened (uncontrolled + defaultOpen, frame state), ignore Radix's
 * "close submenu" signals until the user first presses a key, clicks, or moves the pointer:
 * - After the parent card mounts, Radix moves focus to the parent card itself, causing the sub-card's focus-outside handler to close it (also happens in production builds, making the sub-card vanish in screenshots).
 * - Under dev StrictMode simulated unmount, MenuSub's effect cleanup calls onOpenChange(false).
 * After the user interacts, open/close follows Radix defaults (hover other parent rows, <- / Esc, click outside).
 * Controlled usage forwards directly to the caller (RowContextMenu and RepoPicker have their own matching guards).
 */
function RadixSubmenu({
  kind,
  portal,
  triggerClass,
  triggerContent,
  data,
  disabled,
  open: openProp,
  defaultOpen,
  onOpenChange,
  sideOffset,
  alignOffset,
  align,
  avoidCollisions,
  contentProps,
  triggerProps,
  children,
}: RadixSubmenuProps) {
  const [open, setOpen] = useOpenState(openProp, defaultOpen, onOpenChange)
  const preopened = useRef(openProp === undefined && !!defaultOpen)
  useEffect(() => {
    if (!preopened.current) return
    function release() {
      preopened.current = false
      stop()
    }
    function stop() {
      for (const type of INTERACTION_EVENTS) document.removeEventListener(type, release, true)
    }
    // Capture phase on document: runs before Radix handles the same event (e.g. moving focus when hovering another row)
    for (const type of INTERACTION_EVENTS) document.addEventListener(type, release, true)
    return stop
  }, [])
  const onRadixOpenChange = useCallback(
    (next: boolean) => {
      if (!next && preopened.current) return
      setOpen(next)
    },
    [setOpen],
  )
  const P = kind === "dropdown" ? DropdownMenuPrimitive : ContextMenuPrimitive
  return (
    <P.Sub open={open} onOpenChange={onRadixOpenChange}>
      <P.SubTrigger {...data} disabled={disabled} className={triggerClass} {...triggerProps}>
        {triggerContent}
      </P.SubTrigger>
      <MenuSurfaceImpl
        {...contentProps}
        kind={kind}
        portal={portal}
        layer="sub-content"
        subAlign={align}
        sideOffset={sideOffset}
        alignOffset={alignOffset}
        avoidCollisions={avoidCollisions}
      >
        {children}
      </MenuSurfaceImpl>
    </P.Sub>
  )
}

interface StaticSubmenuProps {
  triggerClass: string
  triggerContent: ReactNode
  data: Record<string, string | undefined>
  disabled?: boolean
  open?: boolean
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  sideOffset: number
  alignOffset: number
  align: "start" | "end"
  contentProps?: Omit<MenuSurfaceProps, "kind" | "children">
  triggerProps: Omit<ComponentProps<"div">, "children" | "onSelect">
  children: ReactNode
}

function StaticSubmenu({
  triggerClass,
  triggerContent,
  data,
  disabled,
  open: openProp,
  defaultOpen,
  onOpenChange,
  sideOffset,
  alignOffset,
  align,
  contentProps,
  triggerProps,
  children,
}: StaticSubmenuProps) {
  const [open, setOpen] = useOpenState(openProp, defaultOpen, onOpenChange)
  const closeTimer = useRef<number | undefined>(undefined)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const cancelClose = () => window.clearTimeout(closeTimer.current)
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])

  // While the sub-card is open, close it when the pointer moves onto another row in the parent card (defaultOpen frame state has no pointerenter).
  // Only count other rows in the same card; padding, dividers, and group headers don't count so crossing a gap toward the sub-card won't close it.
  useEffect(() => {
    if (!open) return
    const wrapper = wrapperRef.current
    const surfaceSel = '[data-slot="menu-surface"],[data-slot="menu-sub-surface"]'
    const surface = wrapper?.closest(surfaceSel)
    if (!wrapper || !surface) return
    const onMove = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (!target || wrapper.contains(target) || typeof target.closest !== "function") return
      const row = target.closest('[data-slot="menu-item"],[data-slot="submenu-trigger"]')
      if (row && row.closest(surfaceSel) === surface) setOpen(false)
    }
    document.addEventListener("pointermove", onMove)
    return () => document.removeEventListener("pointermove", onMove)
  }, [open, setOpen])

  const { onClick, ...triggerRest } = triggerProps
  const position: CSSProperties = {
    left: `calc(100% + ${sideOffset}px)`,
    ...(align === "end" ? { bottom: -alignOffset } : { top: alignOffset }),
  }
  const { className: contentClass, style: contentStyle, ...contentRest } = contentProps ?? {}

  return (
    <div
      ref={wrapperRef}
      data-slot="submenu"
      className="relative shrink-0"
      onPointerEnter={() => {
        cancelClose()
        if (!disabled && !open) setOpen(true)
      }}
      onPointerLeave={() => {
        cancelClose()
        closeTimer.current = window.setTimeout(() => setOpen(false), 120)
      }}
    >
      <div
        role="menuitem"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? undefined : -1}
        data-state={open ? "open" : "closed"}
        data-disabled={disabled ? "" : undefined}
        {...data}
        className={triggerClass}
        onClick={(event) => {
          onClick?.(event)
          if (!disabled) setOpen(!open)
        }}
        {...triggerRest}
      >
        {triggerContent}
      </div>
      {open && (
        <MenuSurfaceImpl
          {...contentRest}
          kind="static"
          layer="sub-content"
          className={cn("absolute", contentClass)}
          style={{ ...position, ...contentStyle }}
        >
          {children}
        </MenuSurfaceImpl>
      )}
    </div>
  )
}
