import type { ComponentProps } from "react"
import { ContextMenu as ContextMenuPrimitive, DropdownMenu as DropdownMenuPrimitive } from "radix-ui"
import { cn } from "@/lib/utils"
import { useMenuContext } from "./context"
import { MENU_DIVIDER_BG } from "./styles"

export type MenuSeparatorProps = ComponentProps<"div">

/** 1px divider line, 4px vertical margin, full-bleed horizontally (offsets card padding). Light matches --cw-divider-soft (#5 #17 #18); dark uses MENU_DIVIDER_BG. */
export function MenuSeparator({ className, ...rest }: MenuSeparatorProps) {
  const { kind } = useMenuContext()
  const cls = cn("-mx-[var(--cw-menu-pad,4px)] my-1 h-px shrink-0", MENU_DIVIDER_BG, className)
  if (kind === "dropdown") return <DropdownMenuPrimitive.Separator data-slot="menu-separator" className={cls} {...rest} />
  if (kind === "context") return <ContextMenuPrimitive.Separator data-slot="menu-separator" className={cls} {...rest} />
  return <div role="separator" aria-orientation="horizontal" data-slot="menu-separator" className={cls} {...rest} />
}
