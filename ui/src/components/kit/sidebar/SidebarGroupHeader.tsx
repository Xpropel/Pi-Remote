import type { ComponentProps, ReactNode } from "react"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"
import { ChevronDown, FolderOpen, KitIcon, Plus, type IconComponent } from "@/components/kit/icons"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"

export interface SidebarGroupHeaderProps extends Omit<ComponentProps<"div">, "title"> {
  /** Repo name (anysphere/everysphere) or section title (Projects / Chats); optional (#23 #24 Chats header shows trailing icons only, kit-requests ch5 #11) */
  label?: ReactNode
  /**
   * repo: 12px gray text, trailing "+" appears only on group hover (#1 #3 #5 #7 #9 ...);
   * folder: leading folder icon + 13px dark gray text (#6 rendered mockup);
   * section: Projects / Chats section header, trailing actions always visible, taller top spacing (#2 #23 #24).
   */
  variant?: "repo" | "folder" | "section"
  /** Icon for the folder variant, defaults to FolderOpen */
  icon?: IconComponent
  /** Trailing action. Defaults to "+" for repo and section (Chats passes filter + new folder) */
  actions?: ReactNode
  /**
   * Static state: "group-hover" = trailing "+" only (pointer over a row in this group, #1 #3 #21);
   * "hover" = trailing "∨" after name + trailing "+" (pointer over header, #7).
   */
  forced?: Forced | "group-hover"
  onAdd?: () => void
}

/** Visibility of "+": group hover / hovered child row / forced group hover / header hover / forced header state */
const REVEAL =
  "opacity-0 group-hover/sg:opacity-100 group-has-[[data-hover]]/sg:opacity-100 group-data-[forced-hover]/sg:opacity-100 group-hover/sgh:opacity-100 group-data-[forced]/sgh:opacity-100 focus-visible:opacity-100"

/**
 * Sidebar group header. repo/section: 12px/400 --cw-text-3, shifted 25px left of row titles (aligned with icon column left edge, #1 x 49);
 * header itself has no fill or icon. Geometry: repo block height 39 (text baseline 13 from top), section height 45 (#2: prev row -> header 44-45).
 */
export function SidebarGroupHeader({
  label,
  variant = "repo",
  icon,
  actions,
  forced,
  onAdd,
  className,
  ...rest
}: SidebarGroupHeaderProps) {
  const folder = variant === "folder"
  const section = variant === "section"
  const add = <GhostIconButton size="sm" label="New agent in group" icon={<Plus />} onClick={onAdd} />
  return (
    <div
      data-slot="sidebar-group-header"
      data-variant={variant}
      data-forced={forced}
      className={cn(
        "group/sgh relative flex w-full min-w-0 shrink-0 items-center select-none",
        section ? "h-[45px] pt-5 pb-[9px]" : "h-[39px] pt-[13px] pb-2.5",
        folder ? "pl-[5px]" : "pl-1.5",
        "pr-1.5",
        className,
      )}
      {...rest}
    >
      {folder && <KitIcon icon={icon ?? FolderOpen} className="text-(--cw-text-2)" />}
      <span
        className={cn(
          "min-w-0 truncate",
          folder
            ? "ml-2.5 text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text-2)"
            : "text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-text-3)",
        )}
      >
        {label}
      </span>
      {variant === "repo" && (
        <ChevronDown
          aria-hidden
          strokeWidth={1.5}
          className="ml-1 hidden size-3 shrink-0 text-(--cw-text-3) group-hover/sgh:block group-data-[forced=hover]/sgh:block"
        />
      )}
      <span
        data-slot="sidebar-group-actions"
        className={cn("ml-auto flex shrink-0 items-center gap-[5px] pl-2", !section && REVEAL)}
      >
        {actions ?? add}
      </span>
    </div>
  )
}
