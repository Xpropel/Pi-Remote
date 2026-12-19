import type { ComponentProps, ReactNode } from "react"
import { HoverCard } from "radix-ui"
import type { Forced } from "@/components/kit/types"
import { cn } from "@/lib/utils"
import {
  ArrowUpRight,
  Cloud,
  Ellipsis,
  LaptopMinimal,
  PanelLeft,
  PanelRight,
  Plus,
  Search,
  type IconComponent,
} from "@/components/kit/icons"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"

/**
 * main: title + source icon + trailing ... and split (#1 #3 #5 #6 #7 #9 #12 #15 #21 #28);
 * empty: no title, trailing IDE ↗ + ... + split (#2);
 * chat-pane: left pane top bar when sidebar is collapsed, traffic lights + sidebar toggle (optional blue badge) + search + title + trailing + and ... (#4 #14 #25 #26 #27);
 * minimal: only trailing split (#29 Marketplace).
 */
export type TitleBarVariant = "main" | "empty" | "chat-pane" | "minimal"

export interface TitleBarProps extends Omit<ComponentProps<"div">, "title"> {
  variant?: TitleBarVariant
  /** Session title (single line, truncates with ellipsis past titleMaxWidth) */
  title?: ReactNode
  /** Source icon after title: local = laptop-minimal, cloud = cloud */
  source?: "local" | "cloud"
  /** "hover": subtle gray pill behind title (static state for #8 hunt-staff-context-hover) */
  forced?: Forced
  /**
   * Hover card slot: pops below the title pill on hover (Radix HoverCard, side bottom / align start / offset 10).
   * Card content is provided by the caller (SessionHoverCard in #8 belongs to ch2).
   */
  hoverCard?: ReactNode
  hoverCardOpen?: boolean
  /** Frame state: hover card initially open (#8) */
  defaultHoverCardOpen?: boolean
  onHoverCardOpenChange?: (open: boolean) => void
  /** chat-pane: blue square badge on top-right of sidebar toggle ("2" in #14 #25 #26 #27, meaning TBD) */
  badge?: ReactNode
  /** chat-pane: muted traffic lights; follows outer AppWindow when omitted */
  inactive?: boolean
  /** main / empty / minimal: whether to show trailing split button (default true; omitted in #5 middle pane) */
  showPanelToggle?: boolean
  /** Trailing actions, replacing the default button group */
  actions?: ReactNode
  /** Max title width (CSS px). Default 213: truncation in #1 #5 #9 (13px/400 SF Pro) all falls in 212.5-214.6 */
  titleMaxWidth?: number
  /** Override source icon (#8 #9 use Laptop with base; kit-requests ch2 #1); defaults to local = LaptopMinimal, cloud = Cloud */
  sourceIcon?: IconComponent
  /** Trailing actions area (default true; false omits both `actions` and defaults, e.g. pi a empty title bar) */
  showActions?: boolean
  /** Distance between hover card and title (CSS px, default 10) */
  hoverCardOffset?: number
}

const PAD: Record<TitleBarVariant, string> = {
  // Title text starts 14px from main left edge (#1 src 326-312) = margin 7 + pill padding 7; ... center 47, split 21 from right edge
  main: "pl-[7px] pr-[9px]",
  // #4 (s 1.15): first traffic light center 19 from window left, sidebar toggle 98, search 125, title text 146; ... center 24, + 51 from pane right edge
  "chat-pane": "pl-[11px] pr-3",
  empty: "pl-3 pr-[9px]",
  minimal: "pl-3 pr-[9px]",
}

const ACTION_GAP: Record<TitleBarVariant, string> = {
  main: "gap-0.5",
  "chat-pane": "gap-[3px]",
  empty: "gap-0.5",
  minimal: "gap-0.5",
}

function DefaultActions({ variant, showPanelToggle }: { variant: TitleBarVariant; showPanelToggle: boolean }) {
  const more = <GhostIconButton label="More" icon={<Ellipsis />} />
  const panel = showPanelToggle ? <GhostIconButton label="Toggle panel" icon={<PanelRight />} /> : null
  if (variant === "chat-pane") {
    return (
      <>
        <GhostIconButton label="New chat" icon={<Plus />} />
        {more}
      </>
    )
  }
  if (variant === "empty") {
    return (
      <>
        <button
          type="button"
          data-slot="titlebar-ide"
          className="mr-[7px] inline-flex h-6 shrink-0 items-center gap-0.5 rounded-(--cw-radius-button) px-1 text-(length:--cw-text-sm) text-(--cw-text-4) outline-none select-none hover:bg-(--cw-text)/5 hover:text-(--cw-text-3)"
        >
          IDE
          <ArrowUpRight aria-hidden strokeWidth={1.5} className="size-[11px]" />
        </button>
        {more}
        {panel}
      </>
    )
  }
  if (variant === "minimal") return panel
  return (
    <>
      {more}
      {panel}
    </>
  )
}

/**
 * Main / left pane top bar. Height --cw-titlebar-h, bg --cw-titlebar-bg, no bottom border; vertical centerline at 18px, aligned with sidebar traffic lights.
 * Title 13px/400 --cw-text-2; hover shows --cw-title-pill-bg subtle gray pill (height 23, radius 6, #8).
 */
export function TitleBar({
  variant = "main",
  title,
  source,
  forced,
  hoverCard,
  hoverCardOpen,
  defaultHoverCardOpen,
  onHoverCardOpenChange,
  badge,
  inactive,
  showPanelToggle = true,
  actions,
  titleMaxWidth = 213,
  sourceIcon,
  showActions = true,
  hoverCardOffset = 10,
  className,
  ...rest
}: TitleBarProps) {
  const SourceIcon = sourceIcon ?? (source === "cloud" ? Cloud : LaptopMinimal)
  const hasTitle = (variant === "main" || variant === "chat-pane") && title != null
  const pill = (
    <span
      data-slot="titlebar-title"
      data-forced={forced}
      className={cn(
        "inline-flex h-[23px] min-w-0 shrink items-center rounded-(--cw-radius-button) pr-1.5 pl-[7px] text-(length:--cw-text-md) leading-(--cw-leading-tight) font-normal whitespace-nowrap text-(--cw-text-2) select-none",
        "hover:bg-(--cw-title-pill-bg) data-[forced=hover]:bg-(--cw-title-pill-bg) data-[state=open]:bg-(--cw-title-pill-bg)",
      )}
    >
      <span className="min-w-0 truncate" style={{ maxWidth: titleMaxWidth }}>
        {title}
      </span>
      {source && (
        <SourceIcon
          aria-label={source === "cloud" ? "Cloud agent" : "Local agent"}
          strokeWidth={1.5}
          className="ml-[9px] size-(--cw-icon-size-sm) shrink-0 text-(--cw-text-3)"
        />
      )}
    </span>
  )
  const titleNode =
    hoverCard != null ? (
      <HoverCard.Root
        open={hoverCardOpen}
        defaultOpen={defaultHoverCardOpen}
        onOpenChange={onHoverCardOpenChange}
        openDelay={300}
        closeDelay={100}
      >
        <HoverCard.Trigger asChild>{pill}</HoverCard.Trigger>
        <HoverCard.Portal>
          <HoverCard.Content
            data-slot="titlebar-hover-card"
            side="bottom"
            align="start"
            sideOffset={hoverCardOffset}
            className="z-50 outline-none"
          >
            {hoverCard}
          </HoverCard.Content>
        </HoverCard.Portal>
      </HoverCard.Root>
    ) : (
      pill
    )
  return (
    <div
      data-slot="titlebar"
      data-variant={variant}
      className={cn(
        "flex h-(--cw-titlebar-h) min-w-0 shrink-0 items-center bg-(--cw-titlebar-bg) pb-0.5",
        PAD[variant],
        className,
      )}
      {...rest}
    >
      {variant === "chat-pane" && (
        <>
          <span className="relative ml-2 inline-flex shrink-0">
            <GhostIconButton label="Toggle sidebar" icon={<PanelLeft />} />
            {badge != null && (
              <span
                data-slot="titlebar-badge"
                className="pointer-events-none absolute -top-[3px] left-[15px] flex h-3 min-w-3 items-center justify-center rounded-[3px] bg-(--cw-blue) px-0.5 text-[9px] leading-none font-semibold text-(--cw-text-on-primary)"
              >
                {badge}
              </span>
            )}
          </span>
          <GhostIconButton label="Search" icon={<Search />} className="ml-[3px]" />
        </>
      )}
      {hasTitle && <div className={cn("flex min-w-0", variant === "chat-pane" && "ml-0.5")}>{titleNode}</div>}
      {showActions && (
        <div className={cn("ml-auto flex shrink-0 items-center", ACTION_GAP[variant])}>
          {actions ?? <DefaultActions variant={variant} showPanelToggle={showPanelToggle} />}
        </div>
      )}
    </div>
  )
}
