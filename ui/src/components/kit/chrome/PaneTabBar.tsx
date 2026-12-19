import { useState, type ComponentProps, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { ICON, KitIcon, PanelRight, Plus, type IconComponent } from "@/components/kit/icons"
import { DiffStat } from "@/components/kit/controls/DiffStat"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"

export interface PaneTab {
  id: string
  /** Tab icon (14px): GitBranch / Monitor / Globe / SquareTerminal / File / Atom ... */
  icon?: IconComponent
  /** Custom icon node (e.g. FileTypeIcon); overrides `icon` when provided (kit-requests pi a/b) */
  iconNode?: ReactNode
  /** Tab label ("Cursor · Agent", filename, ...); omit for a 24x24 icon-only tab */
  label?: ReactNode
  /** Diff tab with stats (#5 "+48 -9", #12 "+2392 -1") */
  stat?: { added?: number | string; removed?: number | string }
  /** Extra content after label: muted port " :4001", unsaved dot "•", etc. */
  suffix?: ReactNode
  /** Max label width (CSS px); overflows truncate with ellipsis (#25 "CloudAgentPreferredName...") */
  labelMaxWidth?: number
  /** Native title / accessible name (recommended for icon-only tabs) */
  title?: string
  /** Applied to tab button's data-cw-id for interactive steps */
  cwId?: string
}

export interface PaneTabBarProps extends ComponentProps<"div"> {
  tabs: PaneTab[]
  /** Controlled active tab */
  selectedId?: string | null
  /** Initial active tab (frame state) */
  defaultSelectedId?: string | null
  onSelectedIdChange?: (id: string) => void
  /** Content before tabs (#28 sidebar toggle at far left of browser pane) */
  leading?: ReactNode
  /** Content right after tabs, outside the tab group (#28 muted small icons after tabs) */
  afterTabs?: ReactNode
  /** Trailing actions, replacing the default + and split controls */
  actions?: ReactNode
  /** Whether default actions include the split button (default true) */
  showPanelToggle?: boolean
  /** Whether default actions include "New tab +" (default true; pi a disables it when used as a segmented toggle); omits default actions if both are false */
  showNewTab?: boolean
  /** Extra class on each tab button (font size/padding tuned per frame; kit-requests ch5 #1) */
  tabClassName?: string
}

/**
 * Right pane top tab bar: height --cw-titlebar-h, bg --cw-titlebar-bg, bottom 1px --cw-divider; vertical centerline at 18px (aligned with window traffic lights).
 * Tab height 24, radius 6; active = --cw-chip-bg subtle gray + --cw-text; label 12px --cw-text-2, icon 14px --cw-icon-fg.
 * Default trailing actions are "+" and split (centers 47 / 21 from right edge, #5). Clicking switches selection (highlight only; content is managed by the screen).
 */
export function PaneTabBar({
  tabs,
  selectedId,
  defaultSelectedId = null,
  onSelectedIdChange,
  leading,
  afterTabs,
  actions,
  showPanelToggle = true,
  showNewTab = true,
  tabClassName,
  className,
  ...rest
}: PaneTabBarProps) {
  const [inner, setInner] = useState<string | null>(defaultSelectedId)
  const current = selectedId !== undefined ? selectedId : inner
  const select = (id: string) => {
    if (selectedId === undefined) setInner(id)
    onSelectedIdChange?.(id)
  }
  // Single Tab stop for the whole tab bar (active tab, or first if none); Left/Right/Home/End move and switch within the group
  const stop = tabs.some((tab) => tab.id === current) ? current : tabs[0]?.id
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return
    const last = tabs.length - 1
    const to =
      event.key === "ArrowRight" ? (index === last ? 0 : index + 1)
      : event.key === "ArrowLeft" ? (index === 0 ? last : index - 1)
      : event.key === "Home" ? 0
      : event.key === "End" ? last
      : -1
    if (to < 0) return
    event.preventDefault()
    const target = event.currentTarget.parentElement?.children[to]
    if (target instanceof HTMLElement) target.focus()
    select(tabs[to].id)
  }
  return (
    <div
      data-slot="pane-tab-bar"
      className={cn(
        "flex h-(--cw-titlebar-h) min-w-0 shrink-0 items-center gap-1 border-b border-(--cw-divider) bg-(--cw-titlebar-bg) pr-[9px] pb-px pl-1",
        className,
      )}
      {...rest}
    >
      {leading}
      <div role="tablist" className="flex min-w-0 items-center gap-1">
        {tabs.map((tab, index) => {
          const selected = tab.id === current
          const iconOnly = tab.label == null && tab.stat == null && tab.suffix == null
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-label={iconOnly ? tab.title : undefined}
              title={tab.title}
              tabIndex={tab.id === stop ? 0 : -1}
              data-slot="pane-tab"
              data-selected={selected ? "" : undefined}
              data-cw-id={tab.cwId}
              onClick={() => select(tab.id)}
              onKeyDown={(event) => onTabKeyDown(event, index)}
              className={cn(
                "inline-flex h-6 min-w-0 shrink-0 items-center gap-1.5 rounded-(--cw-radius-button) text-(length:--cw-text-sm) leading-(--cw-leading-sm) whitespace-nowrap text-(--cw-text-2) outline-none select-none",
                iconOnly ? "w-6 justify-center" : "px-2",
                "hover:not-data-[selected]:bg-(--cw-text)/5 data-[selected]:bg-(--cw-chip-bg) data-[selected]:text-(--cw-text)",
                tabClassName,
              )}
            >
              {tab.iconNode != null ? (
                <span data-slot="pane-tab-icon" className="inline-flex shrink-0 items-center">
                  {tab.iconNode}
                </span>
              ) : tab.icon && (
                <KitIcon
                  icon={tab.icon}
                  size={ICON.sizeSm}
                  className={selected ? "text-(--cw-text-2)" : "text-(--cw-icon-fg)"}
                />
              )}
              {tab.label != null && (
                <span className="min-w-0 truncate" style={{ maxWidth: tab.labelMaxWidth }}>
                  {tab.label}
                </span>
              )}
              {tab.stat && <DiffStat added={tab.stat.added} removed={tab.stat.removed} />}
              {tab.suffix}
            </button>
          )
        })}
      </div>
      {afterTabs}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">
        {actions ?? (
          <>
            {showNewTab && <GhostIconButton label="New tab" icon={<Plus />} />}
            {showPanelToggle && <GhostIconButton label="Toggle panel" icon={<PanelRight />} />}
          </>
        )}
      </div>
    </div>
  )
}
