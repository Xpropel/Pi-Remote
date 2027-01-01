import {
  useMemo,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"
import { MenuContext, type MenuContextValue, type MenuKind } from "./context"
import { menuSurfaceClass, menuShadowClass } from "./styles"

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
