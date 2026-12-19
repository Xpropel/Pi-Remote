import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"

/**
 * Menu behavior layer:
 * - static: plain DOM without Radix. Used for catalogs, static menu frames, and menu-styled hover/explainer cards.
 *   Supports CSS hover highlight and Submenu hover open/close; no keyboard navigation or Esc/outside-click dismiss (handled by consumer or Radix mode).
 * - dropdown: MenuSurface renders as Radix DropdownMenu.Content (Portaled by default) inside DropdownMenu.Root;
 *   MenuItem / MenuLabel / MenuSeparator / Submenu automatically map to their DropdownMenu primitives.
 * - context: same as dropdown, mapped to Radix ContextMenu.
 */
export type MenuKind = "static" | "dropdown" | "context"

export interface MenuContextValue {
  kind: MenuKind
  /** Whether submenus also render through a Portal in Radix mode (follows the enclosing MenuSurface portal setting) */
  portal: boolean
  /** Card has dimInactive enabled: dims inactive items (#18 parent menu while submenu has focus) */
  dim: boolean
  /**
   * User has moved the pointer or pressed a key inside this card. Afterwards, static forced highlight states
   * yield to real hover/focus highlight so two rows are never highlighted at once.
   */
  interacted: boolean
}

const MenuContext = createContext<MenuContextValue>({ kind: "static", portal: true, dim: false, interacted: false })

/** Menu child components read the enclosing card behavior layer */
export function useMenuContext(): MenuContextValue {
  return useContext(MenuContext)
}

type DropdownContentProps = ComponentProps<typeof DropdownMenuPrimitive.Content>
type SubContentProps = ComponentProps<typeof DropdownMenuPrimitive.SubContent>

/** Radix positioning and dismiss props (ignored when kind="static") */
type RadixContentOptions = Pick<
  DropdownContentProps,
  | "side"
  | "sideOffset"
  | "align"
  | "alignOffset"
  | "avoidCollisions"
  | "collisionPadding"
  | "sticky"
  | "hideWhenDetached"
  | "loop"
  | "onCloseAutoFocus"
  | "onEscapeKeyDown"
  | "onPointerDownOutside"
  | "onFocusOutside"
  | "onInteractOutside"
>

export interface MenuSurfaceProps extends ComponentProps<"div">, RadixContentOptions {
  /** Behavior layer, defaults to static (see MenuKind) */
  kind?: MenuKind
  /**
   * Initial focus on open (Radix defaults to the menu itself). Menus with a search box call event.preventDefault() here and focus the input.
   * Absent from radix-ui's public Content types, accepted by Menu's internal Content at runtime; ignored when kind="static" or inside a submenu.
   */
  onOpenAutoFocus?: (event: Event) => void
  /** Shadow: menu = --cw-shadow-menu (context/dropdown menus, default); popover = --cw-shadow-popover (popovers/hover cards) */
  elevation?: "menu" | "popover"
  /** Dim inactive items (#18 on, #17 off). In Radix mode typically dimInactive={submenuOpen} */
  dimInactive?: boolean
  /** Whether Radix mode renders inside a Portal, default true; false renders in place (still Popper-positioned) */
  portal?: boolean
  forceMount?: true
}

/**
 * Rounded white card + hairline stroke (0.5px outer ring in shadow token) + soft shadow. Padding 4 (--cw-menu-pad, estimated).
 * Width is controlled by the screen (className="w-[223px]"); otherwise hugs content. Shared across menus, popovers, and hover cards.
 */
export const menuSurfaceClass =
  "z-50 flex w-max min-w-0 flex-col rounded-(--cw-radius-popover) bg-(--cw-surface) p-[var(--cw-menu-pad,4px)] text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text) outline-none select-none"

export function menuShadowClass(elevation: "menu" | "popover" = "menu"): string {
  return elevation === "popover" ? "shadow-(--cw-shadow-popover)" : "shadow-(--cw-shadow-menu)"
}

/*
 * Menu row hover/highlight/selected fill (--cw-pi-menu-hl) and menu divider (--cw-pi-menu-divider), shared by menu-style lists.
 * Tokens live in pi-theme.css; fallback blends foreground tint (~7% light = #EDEDED, dark ~#303032).
 * Do not fall back to --cw-row-hover / --cw-divider-soft: they are nearly invisible on dark card surface #222224.
 * Class names must appear verbatim (Tailwind only generates styles for literal class names in source).
 */
export const MENU_ROW_HL = "bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))]"
export const MENU_ROW_HL_HOVER = "hover:bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))]"
export const MENU_ROW_HL_DATA =
  "data-[highlighted]:bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))] data-[state=open]:bg-[color:var(--cw-pi-menu-hl,color-mix(in_srgb,var(--cw-text)_7%,transparent))]"
export const MENU_DIVIDER_BG = "bg-[color:var(--cw-pi-menu-divider,color-mix(in_srgb,var(--cw-text)_8%,transparent))]"
export const MENU_DIVIDER_BORDER = "border-[color:var(--cw-pi-menu-divider,color-mix(in_srgb,var(--cw-text)_8%,transparent))]"

interface SurfaceImplProps extends MenuSurfaceProps {
  /** Internal: renders Submenu card as Radix SubContent */
  layer?: "content" | "sub-content"
  /** Internal: SubContent alignment */
  subAlign?: SubContentProps["align"]
}

/** Shared implementation for MenuSurface and Submenu sub-cards */
export function MenuSurfaceImpl({
  kind = "static",
  elevation = "menu",
  dimInactive = false,
  portal = true,
  layer = "content",
  subAlign,
  side,
  sideOffset,
  align,
  alignOffset,
  avoidCollisions,
  collisionPadding,
  sticky,
  hideWhenDetached,
  loop,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onEscapeKeyDown,
  onPointerDownOutside,
  onFocusOutside,
  onInteractOutside,
  forceMount,
  className,
  onPointerMove,
  onKeyDown,
  children,
  ...rest
}: SurfaceImplProps) {
  const [interacted, setInteracted] = useState(false)
  const ctx = useMemo<MenuContextValue>(
    () => ({ kind, portal, dim: dimInactive, interacted }),
    [kind, portal, dimInactive, interacted],
  )
  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    onPointerMove?.(event)
    if (!interacted) setInteracted(true)
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event)
    if (!interacted) setInteracted(true)
  }
  const common = {
    "data-slot": layer === "sub-content" ? "menu-sub-surface" : "menu-surface",
    "data-elevation": elevation,
    "data-dim-inactive": dimInactive ? "" : undefined,
    className: cn(menuSurfaceClass, menuShadowClass(elevation), className),
    onPointerMove: handlePointerMove,
    onKeyDown: handleKeyDown,
    ...rest,
  }
  const body = <MenuContext.Provider value={ctx}>{children}</MenuContext.Provider>
  const dismiss = { onEscapeKeyDown, onPointerDownOutside, onFocusOutside, onInteractOutside }
  const collision = { avoidCollisions, collisionPadding, sticky, hideWhenDetached, loop }
  // Root Content only (see MenuSurfaceProps.onOpenAutoFocus): omitted from public types, spread onto element
  const openFocus: object = onOpenAutoFocus ? { onOpenAutoFocus } : {}

  if (kind === "dropdown") {
    const node =
      layer === "sub-content" ? (
        <DropdownMenuPrimitive.SubContent
          {...common}
          {...dismiss}
          {...collision}
          sideOffset={sideOffset}
          alignOffset={alignOffset}
          align={subAlign}
          forceMount={forceMount}
        >
          {body}
        </DropdownMenuPrimitive.SubContent>
      ) : (
        <DropdownMenuPrimitive.Content
          {...common}
          {...dismiss}
          {...collision}
          {...openFocus}
          side={side}
          sideOffset={sideOffset}
          align={align}
          alignOffset={alignOffset}
          onCloseAutoFocus={onCloseAutoFocus}
          forceMount={forceMount}
        >
          {body}
        </DropdownMenuPrimitive.Content>
      )
    return portal ? <DropdownMenuPrimitive.Portal forceMount={forceMount}>{node}</DropdownMenuPrimitive.Portal> : node
  }

  if (kind === "context") {
    const node =
      layer === "sub-content" ? (
        <ContextMenuPrimitive.SubContent
          {...common}
          {...dismiss}
          {...collision}
          sideOffset={sideOffset}
          alignOffset={alignOffset}
          align={subAlign}
          forceMount={forceMount}
        >
          {body}
        </ContextMenuPrimitive.SubContent>
      ) : (
        // ContextMenu.Content side / sideOffset / align are fixed by Radix (anchored at pointer)
        <ContextMenuPrimitive.Content
          {...common}
          {...dismiss}
          {...collision}
          {...openFocus}
          alignOffset={alignOffset}
          onCloseAutoFocus={onCloseAutoFocus}
          forceMount={forceMount}
        >
          {body}
        </ContextMenuPrimitive.Content>
      )
    return portal ? <ContextMenuPrimitive.Portal forceMount={forceMount}>{node}</ContextMenuPrimitive.Portal> : node
  }

  return (
    <div role="menu" {...common}>
      {body}
    </div>
  )
}

/** Card container for menus/popovers. Acts as Radix Content when kind="dropdown" | "context". */
export function MenuSurface(props: MenuSurfaceProps) {
  return <MenuSurfaceImpl {...props} />
}
