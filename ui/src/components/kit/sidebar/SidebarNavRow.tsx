import { useState, type ComponentProps, type ReactNode } from "react"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"
import { KitIcon, type IconComponent } from "@/components/kit/icons"
import { KbdHint } from "@/components/kit/controls/KbdHint"
import { useSidebarSelection } from "./selection"
import { ROW_BOX, ROW_HOVER, ROW_LEAD, ROW_SELECTED, ROW_TEXT } from "./styles"

export interface SidebarNavRowProps extends ComponentProps<"button"> {
  /** 16px line icon: AgentPlaneIcon (New Agent / New Chat), Blocks, Search, Bot, CircleDashed, Folder, Ellipsis, FolderPlus... */
  icon?: IconComponent
  /** Extra class for the icon (colored project icons in Projects variant) */
  iconClassName?: string
  label: ReactNode
  /** Trailing shortcut ("⌘N"), 11px --cw-text-4, right-aligned 11px from row right edge */
  kbd?: string
  /** Participates in Sidebar selection (matches Sidebar selectedId / defaultSelectedId) */
  rowId?: string
  /** Explicit selected state (falls back to Sidebar selection when omitted) */
  selected?: boolean
  /** Muted row: More / Open Workspace / New Project, text and icon in --cw-text-3 */
  muted?: boolean
  /** Static hover / focus state */
  forced?: Forced
}

/**
 * Sidebar navigation row (New Agent, Marketplace, New Chat, Search, Automations, Customize, New Project, folder rows, More, Open Workspace).
 * Text 13px/400, nav color --cw-sidebar-nav-fg (falls back to --cw-text-2; measured one shade darker than session rows in #1);
 * selected = --cw-row-selected bg + --cw-text (#2 New Chat, #23 Secret new app, #29 Marketplace).
 */
export function SidebarNavRow({
  icon,
  iconClassName,
  label,
  kbd,
  rowId,
  selected,
  muted,
  forced,
  className,
  onClick,
  onPointerEnter,
  onPointerLeave,
  type = "button",
  ...rest
}: SidebarNavRowProps) {
  const { isSelected, select } = useSidebarSelection(rowId, selected)
  const [hovered, setHovered] = useState(false)
  const hover = hovered || forced === "hover" || forced === "focus"
  return (
    <button
      type={type}
      data-slot="sidebar-nav-row"
      data-selected={isSelected ? "" : undefined}
      data-hover={hover ? "" : undefined}
      data-forced={forced}
      data-muted={muted ? "" : undefined}
      aria-current={isSelected ? "page" : undefined}
      onClick={(event) => {
        onClick?.(event)
        if (!event.defaultPrevented) select()
      }}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        setHovered(true)
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        setHovered(false)
      }}
      className={cn(
        ROW_BOX,
        "pr-[11px]",
        muted ? "text-(--cw-text-3)" : "text-[color:var(--cw-sidebar-nav-fg,var(--cw-text-2))]",
        ROW_SELECTED,
        ROW_HOVER,
        muted && "data-[hover]:text-(--cw-text-2)",
        className,
      )}
      {...rest}
    >
      <span className={ROW_LEAD}>
        {icon && (
          <KitIcon
            icon={icon}
            className={cn(muted ? "text-(--cw-text-3)" : "text-(--cw-text-2)", iconClassName)}
          />
        )}
      </span>
      <span className={cn(ROW_TEXT, "text-ellipsis")}>{label}</span>
      {kbd && <KbdHint keys={kbd} size="xs" className="ml-2" />}
    </button>
  )
}
