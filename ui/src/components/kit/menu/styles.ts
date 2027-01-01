import { cn } from "@/lib/utils"
import type { MenuKind } from "./context"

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

interface RowClassOptions {
  kind: MenuKind
  size?: "md" | "lg"
  weak?: boolean
  dim: boolean
  forcedOn: boolean
  twoLine: boolean
}

/** Menu row styling (shared by MenuItem and Submenu trigger). */
export function menuItemClass({ kind, size = "md", weak, dim, forcedOn, twoLine }: RowClassOptions): string {
  const dimmed = dim && !weak
  return cn(
    "group/menu-item relative flex w-full min-w-0 shrink-0 cursor-default items-center gap-2 rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left outline-none select-none",
    size === "lg"
      ? "min-h-(--cw-popover-row-h) text-(length:--cw-text-base)"
      : "min-h-(--cw-menu-row-h) text-(length:--cw-text-md)",
    "leading-(--cw-leading-tight)",
    twoLine && "items-start py-1",
    weak ? "text-(--cw-text-4)" : dimmed ? "text-(--cw-text-2)" : "text-(--cw-text)",
    // Highlight: Radix data-highlighted, open submenu data-state=open, static :hover, and forced frame state.
    MENU_ROW_HL_DATA,
    kind === "static" && MENU_ROW_HL_HOVER,
    forcedOn && MENU_ROW_HL,
    dimmed && "data-[highlighted]:text-(--cw-text) data-[state=open]:text-(--cw-text)",
    dimmed && kind === "static" && "hover:text-(--cw-text)",
    dimmed && forcedOn && "text-(--cw-text)",
    "data-[disabled]:pointer-events-none data-[disabled]:text-(--cw-text-4)",
  )
}
