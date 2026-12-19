import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"
import { cn } from "@/lib/utils"
import { SidebarHeader } from "@/components/kit/chrome/SidebarHeader"
import { SidebarGroupHeader, type SidebarGroupHeaderProps } from "./SidebarGroupHeader"

interface SidebarSelection {
  selectedId: string | undefined
  select: (id: string) => void
}

const SidebarSelectionContext = createContext<SidebarSelection | null>(null)

/**
 * Row selection state: explicit selected takes priority; otherwise checks whether the outer Sidebar's selectedId matches rowId.
 * Clicking a row calls select() to move Sidebar selection (does not switch main pane content).
 */
export function useSidebarSelection(rowId?: string, selected?: boolean) {
  const ctx = useContext(SidebarSelectionContext)
  const isSelected = selected ?? (rowId != null && ctx?.selectedId === rowId)
  const select = useCallback(() => {
    if (rowId != null) ctx?.select(rowId)
  }, [ctx, rowId])
  return { isSelected, select }
}

export interface SidebarProps extends ComponentProps<"aside"> {
  /**
   * agents: New Agent / Marketplace -> repo groups -> More -> Open Workspace (#1 #3 #5 #6 #7 #9 #11 #12 #15 #21 #28 #29);
   * projects: New Chat / Search / Automations / Customize -> Projects section -> Chats section (#2 #23 #24).
   * Affects only the default header; list body is composed via children.
   */
  variant?: "agents" | "projects"
  /** Top row; omit for SidebarHeader (agents -> agents variant, projects -> empty variant); pass null to hide */
  header?: ReactNode
  /** Bottom-pinned account row (AccountFooter), does not scroll with the list */
  footer?: ReactNode
  /** Controlled selected row (rowId of AgentRow / SidebarNavRow) */
  selectedId?: string
  /** Initial selected row (frame state); clicking rows later moves selection */
  defaultSelectedId?: string
  onSelectedIdChange?: (id: string) => void
  /** Extra class for the list body */
  bodyClassName?: string
}

/**
 * Left sidebar shell: width --cw-sidebar-w (including 1px right --cw-divider), bg --cw-sidebar-bg;
 * list body horizontal padding 10 / 8 (253px row box, #1), scrolls vertically with hidden scrollbar; bottom account row sits 10px from bottom.
 * First repo group immediately after a nav row gets 3px extra top spacing (#1 #3 #21: Marketplace -> group header 40, other groups 37).
 */
export function Sidebar({
  variant = "agents",
  header,
  footer,
  selectedId,
  defaultSelectedId,
  onSelectedIdChange,
  bodyClassName,
  className,
  children,
  ...rest
}: SidebarProps) {
  const [inner, setInner] = useState(defaultSelectedId)
  const current = selectedId !== undefined ? selectedId : inner
  const select = useCallback(
    (id: string) => {
      if (selectedId === undefined) setInner(id)
      onSelectedIdChange?.(id)
    },
    [selectedId, onSelectedIdChange],
  )
  const ctx = useMemo(() => ({ selectedId: current, select }), [current, select])
  const head =
    header === undefined ? <SidebarHeader variant={variant === "projects" ? "empty" : "agents"} /> : header
  return (
    <SidebarSelectionContext value={ctx}>
      <aside
        data-slot="sidebar"
        data-variant={variant}
        className={cn(
          "flex h-full min-h-0 w-(--cw-sidebar-w) shrink-0 flex-col border-r border-(--cw-divider) bg-(--cw-sidebar-bg) text-(--cw-text)",
          className,
        )}
        {...rest}
      >
        {head}
        <div
          data-slot="sidebar-body"
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto pr-2 pl-2.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
            "[&>[data-slot=sidebar-nav-row]+[data-slot=sidebar-group][data-variant=repo]]:mt-[3px]",
            bodyClassName,
          )}
        >
          {children}
        </div>
        {footer != null && (
          <div data-slot="sidebar-footer" className="shrink-0 pr-2 pb-2.5 pl-2.5">
            {footer}
          </div>
        )}
      </aside>
    </SidebarSelectionContext>
  )
}

export interface SidebarGroupProps extends Omit<ComponentProps<"div">, "title"> {
  /** Group header label (repo / section name); optional (#23 #24 Chats section header has only trailing icons) */
  label?: ReactNode
  /** Group header variant; see SidebarGroupHeader */
  variant?: SidebarGroupHeaderProps["variant"]
  icon?: SidebarGroupHeaderProps["icon"]
  /** Trailing actions in group header (section + / filter / new folder); repo defaults to hover-only "+" */
  actions?: ReactNode
  /** Static group hover: shows "+" in group header (#1 #3 #21 pointer over a row in this group) */
  forcedHover?: boolean
  /** Forced state for the group header itself: "hover" = chevron after name + trailing "+" (#7 pointer on group header) */
  headerForced?: SidebarGroupHeaderProps["forced"]
  onAdd?: () => void
  /** className forwarded verbatim to SidebarGroupHeader (header height etc.; kit-requests pi a) */
  headerClassName?: string
}

/**
 * A repo group / section: header + rows. Shows "+" at the trailing edge of the header when pointer enters the group (header or any row),
 * or when a row inside is hovered (including forced="hover").
 */
export function SidebarGroup({
  label,
  variant = "repo",
  icon,
  actions,
  forcedHover,
  headerForced,
  onAdd,
  headerClassName,
  className,
  children,
  ...rest
}: SidebarGroupProps) {
  return (
    <div
      role="group"
      data-slot="sidebar-group"
      data-variant={variant}
      data-forced-hover={forcedHover ? "" : undefined}
      className={cn("group/sg flex shrink-0 flex-col", className)}
      {...rest}
    >
      <SidebarGroupHeader
        label={label}
        variant={variant}
        icon={icon}
        actions={actions}
        forced={headerForced}
        onAdd={onAdd}
        className={headerClassName}
      />
      {children}
    </div>
  )
}
