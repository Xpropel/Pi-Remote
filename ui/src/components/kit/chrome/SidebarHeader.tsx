import type { ComponentProps } from "react"
import { cn } from "@/lib/utils"
import { ArrowLeft, ArrowRight, PanelLeft, Search } from "@/components/kit/icons"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"

export interface SidebarHeaderProps extends ComponentProps<"div"> {
  /**
   * agents: traffic lights + sidebar toggle + search (#1 #3 #5 #6 #7 #9 ...);
   * empty: traffic lights + sidebar toggle + disabled <- -> at right (#2 empty state).
   */
  variant?: "agents" | "empty"
}

/**
 * Sidebar header row, matching TitleBar height (--cw-titlebar-h), content midline 18px from top (#1: button center y 51 - window top 33).
 * Horizontal geometry from window left edge (#1 poster s=1.02): first button center 18, sidebar toggle center 96, search center 123.
 */
export function SidebarHeader({ variant = "agents", className, ...rest }: SidebarHeaderProps) {
  return (
    <div
      data-slot="sidebar-header"
      data-variant={variant}
      className={cn(
        "flex h-(--cw-titlebar-h) shrink-0 items-center pb-0.5 pl-[11px]",
        variant === "empty" ? "pr-2.5" : "pr-2",
        className,
      )}
      {...rest}
    >
      <GhostIconButton label="Toggle sidebar" icon={<PanelLeft />} className="ml-0" />
      {variant === "agents" ? (
        <GhostIconButton label="Search" icon={<Search />} className="ml-[3px]" />
      ) : (
        <>
          <GhostIconButton
            label="Back"
            tone="muted"
            aria-disabled
            icon={<ArrowLeft />}
            className="ml-auto hover:bg-transparent hover:text-(--cw-text-4) [&>svg]:size-(--cw-icon-size-sm)"
          />
          <GhostIconButton
            label="Forward"
            tone="muted"
            aria-disabled
            icon={<ArrowRight />}
            className="ml-0.5 hover:bg-transparent hover:text-(--cw-text-4) [&>svg]:size-(--cw-icon-size-sm)"
          />
        </>
      )}
    </div>
  )
}
