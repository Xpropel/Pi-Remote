import { createContext, useContext } from "react"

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

export const MenuContext = createContext<MenuContextValue>({ kind: "static", portal: true, dim: false, interacted: false })

/** Menu child components read the enclosing card behavior layer */
export function useMenuContext(): MenuContextValue {
  return useContext(MenuContext)
}
