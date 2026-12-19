import { useId, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { MenuItem, MenuLabel, MenuSeparator, MenuSurface } from "@/components/kit"
import {
  Clock,
  Copy,
  CopyPlus,
  Download,
  ExternalLink,
  Folder,
  FoldVertical,
  GitFork,
  ListTree,
  MessageSquare,
  Pencil,
  Play,
  Trash,
} from "@/components/kit/icons"
import { piShortId, usePiMenuSurface, usePiStatic, type PiOverlayControl } from "@/components/pi/shared"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiSessionMenuSession {
  title: string
  messageCount: number
  /** UUID in pi session file ("Copy session ID") */
  sessionId: string
  /** false = not-loaded session (local record only): first item "Activate session", fork reads "Fork session (not loaded)..." */
  openable: boolean
  /** Current session (cannot delete; "Delete..." disabled with reason) */
  current?: boolean
  /** pi busy: session actions disabled (gray text, hover reason) */
  busy?: boolean
}

/** Menu items (value passed to onSelect and written to data-pi-menu-item). copy-cwd appears only in top-bar ... menu (B04) */
export type PiSessionMenuAction = "open" | "rename" | "fork" | "clone" | "export" | "tab" | "tree" | "compact" | "schedule" | "copy-cwd" | "copy-id" | "delete"

/** P5: per-item availability (PiSessionMenuItemState in pi/model/sessionMenu.ts) */
export type PiSessionMenuItemState = { disabled: boolean; reason?: string }

/**
 * P4 contract (R2/p4-lanes.md §1): this is menu **content**. Desktop wraps it in PiMenu (row trailing ... = dropdown, right-click = context),
 * where MenuSurface unfolds usePiMenuSurface() into Radix Content; phone wraps it in PiSheet with static surface and keyboard support when interactive.
 * Accepts only `static` from PiOverlayControl (open/close owned by outer PiMenu / PiSheet).
 */
export interface PiSessionMenuProps extends Pick<PiOverlayControl, "static"> {
  variant: "desktop" | "phone"
  session: PiSessionMenuSession
  /** Delete armed (clicked once): "Click again to delete" */
  deleteArmed?: boolean
  /** Frame state: highlight one item (menu item key) */
  highlighted?: string
  /** P4: select an item (click / Enter; ignored if disabled). Auto-closes menu inside PiMenu */
  onSelect?: (action: PiSessionMenuAction) => void
  /**
   * P5: per-item availability and reasons (computed by container via sessionMenuOf, matching legacy chat/sessionMenu.tsx). When provided, disabled reasons
   * go to screen readers via aria-describedby (Radix disabled items skip pointer events so hover tooltip cannot show); omitted = gallery rules (busy / current session, below)
   */
  state?: Partial<Record<PiSessionMenuAction, PiSessionMenuItemState>>
  /** P5 (top bar ..., B04): adds "Copy working directory" */
  copyCwd?: boolean
  /**
   * Scheduled messages (design D §3.7): armed schedule count for this room. When provided, shows "Scheduled messages (N)"
   * (legacy relay without room.schedule omits it so menu stays identical); selecting emits onSelect("schedule").
   */
  scheduleCount?: number
  className?: string
}

interface Item {
  key: PiSessionMenuAction
  icon: ReactNode
  label: string
  trailing?: ReactNode
  danger?: boolean
  disabled?: boolean
  /** P5: disabled reason (read by screen readers via aria-describedby) */
  reason?: string
  desktopOnly?: boolean
}

const ENABLED_ITEM = '[role="menuitem"]:not([aria-disabled="true"])'

/**
 * Keyboard handling when interactive inside a sheet (static surface; design §4.7: sheet focus enters first enabled item): ↑↓ / Home / End cycle enabled items (wrapping),
 * Enter / Space activates. Radix menus (inside PiMenu) handle these keys themselves and bypass this.
 */
function onSheetMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ENABLED_ITEM))
  const at = items.indexOf(event.target as HTMLElement)
  if (at < 0) return
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault()
    items[at].click()
    return
  }
  const next =
    event.key === "ArrowDown" ? (at + 1) % items.length : event.key === "ArrowUp" ? (at - 1 + items.length) % items.length : event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : -1
  if (next < 0) return
  event.preventDefault()
  items[next].focus()
}

/**
 * Session menu (design C12 / B04 / J07; composed from kit: MenuSurface, MenuLabel, MenuItem, MenuSeparator; mirrors kit RowContextMenu).
 * Desktop = context menu / trailing ... dropdown (width 240); phone = same items inside PiSheet (48px rows, omits "Open in new tab").
 * Static mode (gallery screenshots) uses static placement supplied by screen. Interactive (P4.1): inside PiMenu, MenuSurface acts as Radix ContextMenu / DropdownMenu
 * Content (focus enters menu, ↑↓, Enter selects, Esc / outside click closes, restores focus); inside phone sheet, first enabled item is Tab-focusable with ↑↓ / Enter / Space.
 */
export function PiSessionMenu({ variant, session, deleteArmed = false, highlighted, onSelect, state, copyCwd = false, scheduleCount, static: staticProp, className }: PiSessionMenuProps) {
  const isStatic = usePiStatic(staticProp)
  const context = usePiMenuSurface()
  const reasonBase = useId()
  // Always static in static mode (ignoring any outer PiMenu); interactive inside PiMenu = Radix Content, otherwise (phone sheet) static with keyboard handling
  const surface = isStatic ? undefined : context
  const keyboard = !isStatic && context.kind === "static"
  const phone = variant === "phone"
  const ops = session.busy ? t("pi is busy; wait for this turn to finish") : undefined
  const groups: Item[][] = [
    [
      session.openable
        ? { key: "open", icon: <MessageSquare />, label: t("Open session") }
        : { key: "open", icon: <Play />, label: t("Enable session") },
      { key: "rename", icon: <Pencil />, label: t("Renaming…"), disabled: !!ops },
      { key: "fork", icon: <GitFork />, label: session.openable ? t("Fork from message…") : t("Fork session (not loaded)…"), disabled: !!ops },
      { key: "clone", icon: <CopyPlus />, label: t("Clone current branch…"), disabled: !!ops },
      { key: "export", icon: <Download />, label: t("Export session…") },
      { key: "tab", icon: <ExternalLink />, label: t("Open in new tab"), desktopOnly: true },
    ],
    [
      { key: "tree", icon: <ListTree />, label: t("Session tree…") },
      { key: "compact", icon: <FoldVertical />, label: t("Compact context…"), disabled: !!ops },
      ...(scheduleCount !== undefined ? [{ key: "schedule" as const, icon: <Clock />, label: tpl`Scheduled message (${scheduleCount})` }] : []),
    ],
    [
      ...(copyCwd ? [{ key: "copy-cwd" as const, icon: <Folder />, label: t("Copy working directory") }] : []),
      {
        key: "copy-id",
        icon: <Copy />,
        label: t("Copy session ID"),
        // Trailing session id must be readable (for verification before copy): --cw-text-3 on #FDFDFD menu bg is only 3.78 → secondary (P3 #3 R2-A-m2)
        trailing: <span className="font-mono text-(length:--cw-text-xs) text-(--cw-pi-text-secondary)">{piShortId(session.sessionId)}</span>,
      },
      {
        key: "delete",
        icon: <Trash />,
        label: deleteArmed ? t("Click delete again") : t("Delete…"),
        danger: true,
        disabled: session.current,
      },
    ],
  ]
  // P5: when container supplies per-item availability, use it (overriding gallery busy / current rules); collect disabled reasons for screen readers
  // On desktop, the current session is already open in main pane; "Open session" would only be a grayed-out first row, so omit it
  const shown = groups.map((g) =>
    g
      .filter((item) => !(phone && item.desktopOnly) && !(!phone && item.key === "open" && session.current && session.openable))
      .map((item) => {
        const s = state?.[item.key]
        return s ? { ...item, disabled: s.disabled, reason: s.disabled ? s.reason : undefined } : item
      }),
  )
  const reasonId = (key: PiSessionMenuAction) => `${reasonBase}-${key}`
  const reasons = shown.flat().filter((item): item is Item & { reason: string } => !!item.disabled && !!item.reason)
  // Keyboard reachable in sheet: first enabled item joins Tab order (others tabIndex -1, reached via ↑↓)
  const firstEnabled = keyboard ? shown.flat().find((item) => !item.disabled)?.key : undefined
  return (
    <MenuSurface
      {...surface}
      data-pi-session-menu=""
      aria-label={tpl`Session menu for ${session.title}`}
      // Radix DropdownMenu defaults to naming the menu from its trigger ("Session menu"); aria-labelledby overrides with this more specific label
      {...(surface && surface.kind !== "static" ? { "aria-labelledby": undefined } : {})}
      onKeyDown={keyboard ? onSheetMenuKeyDown : undefined}
      className={cn(phone ? "w-full bg-transparent p-0 shadow-none" : "w-60", className)}
    >
      {!phone && (
        // Header subtitle must be readable (R2-A-m2): title and count use --cw-pi-text-secondary; trailing id on "Copy session ID" also uses secondary (P3)
        <MenuLabel className="min-w-0 gap-1 text-(--cw-pi-text-secondary)">
          <span className="min-w-0 truncate">{session.title}</span>
          {/* Omit count when 0 (§1.9) */}
          {session.messageCount > 0 && <span className="shrink-0">· {session.messageCount}{t(" items")}</span>}
        </MenuLabel>
      )}
      {shown.map((group, gi) => (
        <div key={gi} className="contents">
          {gi > 0 && <MenuSeparator />}
          {group.map((item) => (
            <MenuItem
              key={item.key}
              data-pi-menu-item={item.key}
              icon={item.icon}
              trailing={item.trailing}
              disabled={item.disabled}
              highlighted={highlighted === item.key}
              {...(item.key === firstEnabled ? { tabIndex: 0 } : {})}
              {...(item.reason ? { "aria-describedby": reasonId(item.key) } : {})}
              onSelect={onSelect && (() => onSelect(item.key))}
              className={cn(
                phone && "[&_[data-slot=menu-item-icon]>svg]:size-5",
                item.danger && !item.disabled && "text-(--cw-pi-error) [&_[data-slot=menu-item-icon]]:text-(--cw-pi-error)",
              )}
            >
              {item.label}
            </MenuItem>
          ))}
        </div>
      ))}
      {/*
        Disabled reasons are strictly for aria-describedby: placed inside a hidden container (nodes directly referenced by aria-describedby still contribute to accessible description),
        kept out of menu items (to avoid polluting item names) and out of visible menu flow.
      */}
      {reasons.length > 0 && (
        <div hidden data-pi-menu-reasons="">
          {reasons.map((item) => (
            <span key={item.key} id={reasonId(item.key)}>
              {item.reason}
            </span>
          ))}
        </div>
      )}
    </MenuSurface>
  )
}
