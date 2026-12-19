import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react"
import { cn } from "@/lib/utils"
import {
  AgentStatusMarker,
  GhostIconButton,
  Pill,
  Sidebar,
  SidebarGroup,
  SidebarGroupHeader,
  SidebarNavRow,
} from "@/components/kit"
import { AgentPlaneIcon, ChevronUp, CircleQuestionMark, Ellipsis, ListFilter, PanelLeft, Plus, Search, Settings, X } from "@/components/kit/icons"
import { piAttentionRows } from "./adapters"
import { usePiStatic } from "./layers"
import { PiMenu } from "./PiOverlay"
import { PiIconButton, PiMark, PiPlatformIcon } from "./PiMark"
import type { PiAttentionItem, PiDevice, PiGrouping, PiLinkSummary, PiRowMarkerKind, PiSessionGroup, PiSessionRowData } from "./types"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

/* ======================= Leading Marker ======================= */

export interface PiRowMarkerProps {
  kind: PiRowMarkerKind
  className?: string
}

/** Localized accessible label for the leading marker (design §4.7); `idle` is silent (aria-hidden). */
export const PI_ROW_MARKER_LABEL: Record<PiRowMarkerKind, string | null> = {
  waiting: __piT("Waiting for your response"),
  error: __piT("Unread errors"),
  unread: __piT("Unread completions"),
  running: __piT("Running"),
  idle: null,
  unloaded: __piT("Not loaded"),
}

/**
 * Session row leading marker (design §6.3, §4.7): unread / running / idle / unloaded use kit AgentStatusMarker (dot-blue / spinner / dot-gray / hollow-circle);
 * waiting = blue question circle; error = 12px solid red circle + centered "!" (white on light, #161617 on dark, v1.2 D-04), larger than unread dot to avoid color-only cues.
 * All except `idle` expose role="img" + aria-label; `idle` is aria-hidden.
 */
export function PiRowMarker({ kind, className }: PiRowMarkerProps) {
  const label = PI_ROW_MARKER_LABEL[kind]
  // kit AgentStatusMarker sets aria-hidden internally; spreading `rest` overrides it.
  const a11y = label ? { role: "img", "aria-label": label, "aria-hidden": undefined } : { "aria-hidden": true as const }
  switch (kind) {
    case "waiting":
      return (
        <span data-pi-marker="waiting" {...a11y} className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)}>
          <CircleQuestionMark aria-hidden size={14} strokeWidth={1.75} className="text-(--cw-pi-attention)" />
        </span>
      )
    case "error":
      return (
        <span data-pi-marker="error" {...a11y} className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)}>
          <span
            aria-hidden
            className="flex size-3 items-center justify-center rounded-full bg-(--cw-pi-error) text-[9px] leading-none font-bold text-white in-data-[pi-theme=dark]:text-[#161617]"
          >
            !
          </span>
        </span>
      )
    case "unread":
      return <AgentStatusMarker data-pi-marker="unread" variant="dot-blue" className={className} {...a11y} />
    case "running":
      // kit's spinner wraps an inner Spinner (role="status", name "Running") which Chrome exposes despite outer role="img".
      // Put role="img" + localized label on the outer wrapper while keeping inner AgentStatusMarker aria-hidden (P3 #24 / #25: spinner stays out of live region).
      return (
        <span data-pi-marker="running" {...a11y} className={cn("inline-flex shrink-0", className)}>
          <AgentStatusMarker variant="spinner" />
        </span>
      )
    case "unloaded":
      return <AgentStatusMarker data-pi-marker="unloaded" variant="hollow-circle" className={className} {...a11y} />
    default:
      return <AgentStatusMarker data-pi-marker="idle" variant="dot-gray" className={className} {...a11y} />
  }
}

/* ======================= Session Row ======================= */

export interface PiSessionRowProps extends Omit<ComponentProps<"div">, "title"> {
  row: PiSessionRowData
  variant: "desktop" | "phone"
  selected?: boolean
  /** Static mode: hover = hovered (trailing swaps to ...); context = context menu target row (keeps selected fill). */
  forced?: "hover" | "context"
  /** Clicked trailing "..." button (when no menu is supplied). */
  onMore?: () => void
  /** P4: clicked row or pressed Enter/Space while focused (opens session). */
  onOpen?: () => void
  /**
   * P4 (desktop): session menu content (lane a PiSessionMenu). Wires PiMenu: trailing "..." (hover or keyboard focus) = dropdown,
   * right-click = context (design C12). Keeps "..." visible while menu is open and keeps selected fill on context target row.
   */
  menu?: ReactNode
  /** P4 (phone): long-press (500ms touch) or right-click -> session menu sheet (design J07). Suppresses the follow-up click. */
  onLongPress?: () => void
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext. */
  static?: boolean
}

const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10

interface LongPressTimer {
  id: number | null
  origin: { x: number; y: number } | null
}

function cancelLongPress(t: LongPressTimer) {
  if (t.id != null) window.clearTimeout(t.id)
  t.id = null
  t.origin = null
}

const GHOST_EVENTS = ["mousedown", "mouseup", "click"] as const

/**
 * After long-press opens the sheet, lifting the finger emits synthetic mouse events (Chrome touch: mousedown / mouseup / click hit the menu item underneath).
 * Capture and swallow that sequence through click (up to 500ms).
 */
function swallowNextClick() {
  const block = (event: Event) => {
    event.preventDefault()
    event.stopPropagation()
    if (event.type === "click") done()
  }
  const done = () => {
    for (const type of GHOST_EVENTS) window.removeEventListener(type, block, true)
    window.clearTimeout(timeout)
  }
  for (const type of GHOST_EVENTS) window.addEventListener(type, block, true)
  const timeout = window.setTimeout(done, 500)
}

/** Long-press handler for phone rows (touch/pen; mouse uses contextmenu). Returns event handlers spread onto the row. */
function useLongPress(onLongPress: (() => void) | undefined) {
  // Hold timer on a stable object in ref so unmount can clear it cleanly.
  const timer = useRef<LongPressTimer>({ id: null, origin: null })
  const fired = useRef(false)
  const latest = useRef(onLongPress)
  useLayoutEffect(() => {
    latest.current = onLongPress
  })
  useEffect(() => {
    const t = timer.current
    return () => cancelLongPress(t)
  }, [])
  const clear = () => cancelLongPress(timer.current)
  return {
    onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
      if (!latest.current || event.pointerType === "mouse") return
      clear()
      fired.current = false
      const t = timer.current
      t.origin = { x: event.clientX, y: event.clientY }
      t.id = window.setTimeout(() => {
        t.id = null
        t.origin = null
        fired.current = true
        latest.current?.()
      }, LONG_PRESS_MS)
    },
    onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
      const o = timer.current.origin
      if (o && Math.hypot(event.clientX - o.x, event.clientY - o.y) > LONG_PRESS_SLOP) clear()
    },
    onPointerEnd: () => {
      clear()
      // Long-press already opened the sheet: swallow the trailing synthetic click so it doesn't hit the sheet or reopen the session.
      if (fired.current) {
        fired.current = false
        swallowNextClick()
      }
    },
    onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
      if (!latest.current) return
      event.preventDefault()
      // On touch long-press the timer already opened the sheet; ignore the subsequent Android contextmenu.
      if (fired.current) return
      // Finger still down (touch contextmenu fired first): follow the timer path and swallow synthetic click on lift; mouse right-click emits no click.
      const touching = timer.current.origin != null
      clear()
      if (touching) fired.current = true
      latest.current()
    },
  }
}

function Highlighted({ text, part }: { text: string; part?: string }) {
  if (!part) return <>{text}</>
  const at = text.indexOf(part)
  if (at < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, at)}
      <b className="font-semibold text-(--cw-text)">{part}</b>
      {text.slice(at + part.length)}
    </>
  )
}

/**
 * Accessible name for a session row (design §4.7, §6.3, v1.3 §12.3-3): "title, marker label, full time".
 * Omits marker for device icons (disconnected device row) or idle; reads trailingText when present, otherwise timeLabel.
 */
function piSessionRowName(row: PiSessionRowData): string {
  const marker = row.platform != null ? null : PI_ROW_MARKER_LABEL[row.marker]
  const trailing = row.trailingText ?? row.timeLabel
  return [row.title, marker, trailing].filter(Boolean).join(__piT(", "))
}

/** Reschedulable timer (re-scheduling replaces the pending timer; clears on unmount). */
function useSettleTimer() {
  const box = useRef<{ id: number | null }>({ id: null })
  useEffect(() => {
    const b = box.current
    return () => {
      if (b.id != null) window.clearTimeout(b.id)
    }
  }, [])
  return (fn: () => void, ms: number) => {
    const b = box.current
    if (b.id != null) window.clearTimeout(b.id)
    b.id = window.setTimeout(() => {
      b.id = null
      fn()
    }, ms)
  }
}

/** Whether focus came from keyboard (:focus-visible): do not reveal trailing "..." on mouse click. */
function isFocusVisible(target: EventTarget | null): boolean {
  try {
    return target instanceof Element && target.matches(":focus-visible")
  } catch {
    return false
  }
}

/**
 * Session row (design §6.3). Geometry matches kit AgentRow (height --cw-row-h - 1, radius --cw-radius-row, 16px marker column, 13px title),
 * without reusing AgentRow directly (its hover hardcodes pin + archive which Pi omits, §8).
 * Selected = light gray fill + weight 500; hover = light gray fill with trailing time swapped to "..."; phone height 52 (64 with subtitle).
 * `row.dimmed` (offline device) dims only the leading marker/icon while keeping text full contrast (visual review round 1 A5: row opacity dropped title to 2.4:1).
 * A11y: aria-label = piSessionRowName(row); leading marker and trailing time are aria-hidden; subtitle (search snippet, "device/dir")
 * is attached via aria-describedby (children of role="button" are excluded from accessible name).
 * Interactive (P4): click/Enter/Space = onOpen; desktop menu wires context (right-click) and dropdown (trailing "..." / keyboard focus); phone long-press/right-click = onLongPress.
 */
export function PiSessionRow({
  row,
  variant,
  selected,
  forced,
  onMore,
  onOpen,
  menu,
  onLongPress,
  static: staticProp,
  className,
  onPointerEnter,
  onPointerLeave,
  onClick,
  onKeyDown,
  onFocus,
  onBlur,
  onContextMenu,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  ...rest
}: PiSessionRowProps) {
  const isStatic = usePiStatic(staticProp)
  const [hovered, setHovered] = useState(false)
  // P4 (interactive): keyboard focus on row or trailing "...", open dropdown menu, or open context menu.
  const [keyFocus, setKeyFocus] = useState(false)
  const [dotsOpen, setDotsOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const settle = useSettleTimer()
  const subtitleId = useId()
  const phone = variant === "phone"
  const longPress = useLongPress(!isStatic && phone ? onLongPress : undefined)
  const onDotsOpenChange = (open: boolean) => {
    setDotsOpen(open)
    if (open) return
    // After dropdown closes, Radix returns focus to "..." in setTimeout: keep "..." mounted until then; hide once focus leaves the row.
    setKeyFocus(true)
    settle(() => {
      const el = rowRef.current
      if (!el || !el.contains(document.activeElement)) setKeyFocus(false)
    }, 30)
  }
  const withMenu = !isStatic && !phone && menu != null
  const hover = !phone && (hovered || forced === "hover" || (!isStatic && (keyFocus || dotsOpen)))
  const context = forced === "context" || (withMenu && contextOpen)
  const twoLine = row.subtitle != null
  const trailing = row.trailingText ?? row.time
  // Static: pass events through (DOM matches frozen); interactive: click/Enter/Space = onOpen, phone long-press = onLongPress.
  const handlers = isStatic
    ? { onClick, onKeyDown, onFocus, onBlur, onContextMenu, onPointerDown, onPointerMove, onPointerUp, onPointerCancel }
    : {
        onClick: (event: MouseEvent<HTMLDivElement>) => {
          onClick?.(event)
          if (event.defaultPrevented) return
          onOpen?.()
        },
        onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
          onKeyDown?.(event)
          // Only handle the row itself: Enter/Space on trailing "..." belongs to the dropdown menu.
          if (event.defaultPrevented || event.target !== event.currentTarget) return
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            onOpen?.()
          }
        },
        onFocus: (event: FocusEvent<HTMLDivElement>) => {
          onFocus?.(event)
          // Row itself: reveal "..." only on keyboard focus (not mouse click); keep visible while focus is on "..." (e.g. menu close return).
          setKeyFocus(event.target === event.currentTarget ? isFocusVisible(event.target) : true)
        },
        onBlur: (event: FocusEvent<HTMLDivElement>) => {
          onBlur?.(event)
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setKeyFocus(false)
        },
        onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
          onContextMenu?.(event)
          if (phone) longPress.onContextMenu(event)
        },
        onPointerDown: (event: PointerEvent<HTMLDivElement>) => {
          onPointerDown?.(event)
          if (phone) longPress.onPointerDown(event)
        },
        onPointerMove: (event: PointerEvent<HTMLDivElement>) => {
          onPointerMove?.(event)
          if (phone) longPress.onPointerMove(event)
        },
        onPointerUp: (event: PointerEvent<HTMLDivElement>) => {
          onPointerUp?.(event)
          if (phone) longPress.onPointerEnd()
        },
        onPointerCancel: (event: PointerEvent<HTMLDivElement>) => {
          onPointerCancel?.(event)
          if (phone) longPress.onPointerEnd()
        },
      }
  const dots = (
    <GhostIconButton
      size="sm"
      label={__piT("Session menu")}
      icon={<Ellipsis />}
      className="-my-1 ml-[5px]"
      onClick={(event) => {
        event.stopPropagation()
        if (!withMenu) onMore?.()
      }}
    />
  )
  const rowEl = (
    <div
      ref={rowRef}
      role="button"
      tabIndex={0}
      aria-label={piSessionRowName(row)}
      aria-describedby={twoLine ? subtitleId : undefined}
      data-pi-row={row.id}
      data-selected={selected ? "" : undefined}
      data-hover={hover ? "" : undefined}
      data-context-target={context ? "" : undefined}
      onPointerEnter={(event) => {
        onPointerEnter?.(event)
        setHovered(true)
      }}
      onPointerLeave={(event) => {
        onPointerLeave?.(event)
        setHovered(false)
      }}
      {...handlers}
      className={cn(
        "relative flex w-full min-w-0 shrink-0 text-left text-(length:--cw-text-md) leading-(--cw-leading-tight) font-normal text-(--cw-text-2) outline-none select-none [-webkit-touch-callout:none]",
        // Two-line row: top-align and offset marker/trailing to align with title line (phone 13+38+13=64, desktop 5+36+5=46).
        twoLine ? "items-start" : "items-center",
        phone
          ? cn("rounded-[10px] pr-3 pl-2", twoLine ? "min-h-16 py-[13px]" : "h-[52px]")
          : cn(
              "mb-px rounded-(--cw-radius-row) pr-[9px] pl-[5px]",
              twoLine ? "py-[5px]" : "h-[calc(var(--cw-row-h)_-_1px)]",
            ),
        (selected || context) && "bg-(--cw-row-selected) text-(--cw-text)",
        selected && "font-medium",
        hover && !selected && !context && "bg-(--cw-sidebar-row-hover) text-(--cw-text)",
        "focus-visible:bg-(--cw-sidebar-row-hover)",
        className,
      )}
      {...rest}
    >
      <span
        aria-hidden
        className={cn(
          "flex size-4 shrink-0 items-center justify-center",
          twoLine && "mt-[calc((var(--cw-leading-tight)_-_16px)/2)]",
          row.dimmed && "opacity-55",
        )}
      >
        {row.platform != null ? (
          <PiPlatformIcon platform={row.platform} size={14} className="text-(--cw-pi-text-secondary)" />
        ) : (
          <PiRowMarker kind={row.marker} />
        )}
      </span>
      <span className="ml-2.5 flex min-w-0 flex-1 flex-col">
        <span data-pi-row-title="" className="min-w-0 truncate">
          <Highlighted text={row.title} part={row.highlight} />
        </span>
        {twoLine && (
          <span id={subtitleId} className="mt-0.5 min-w-0 truncate text-(length:--cw-text-sm) leading-(--cw-leading-sm) font-normal text-(--cw-pi-text-secondary)">
            <Highlighted text={row.subtitle ?? ""} part={row.highlight} />
          </span>
        )}
      </span>
      {hover ? (
        withMenu ? (
          // Trailing "..." opens dropdown (design §4.7: focus enters first item, returns to "..." on close); aligns right to avoid covering the list.
          <PiMenu kind="dropdown" trigger={dots} side="bottom" align="start" onOpenChange={onDotsOpenChange}>
            {menu}
          </PiMenu>
        ) : (
          dots
        )
      ) : trailing ? (
        <span
          aria-hidden
          className={cn(
            "ml-[5px] shrink-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm) font-normal whitespace-nowrap tabular-nums",
            // P9 A (D1): trailing time uses attention color when awaiting user reply.
            // On selected #E2E2E2 background, secondary is only 4.1:1 (review m7) -> use --cw-text-2.
            row.trailingTone === "attention"
              ? "text-(--cw-pi-attention)"
              : selected || context
                ? "text-(--cw-text-2)"
                : "text-(--cw-pi-text-secondary)",
            twoLine && "mt-[calc((var(--cw-leading-tight)_-_var(--cw-leading-sm))/2)]",
          )}
        >
          {trailing}
        </span>
      ) : null}
    </div>
  )
  // Right-click row = context menu (opens at pointer, restores focus to row on close).
  return withMenu ? (
    <PiMenu kind="context" trigger={rowEl} onOpenChange={setContextOpen}>
      {menu}
    </PiMenu>
  ) : (
    rowEl
  )
}

/* ======================= Account Footer ======================= */

export interface PiAccountFooterProps {
  link: PiLinkSummary
  variant: "expanded" | "rail" | "phone"
  /** Static pressed state: options = sliders (display options open); settings = gear (settings page). */
  pressed?: "options" | "settings"
  /** Click sliders (display options, design §1.13). */
  onOpenOptions?: () => void
  /** Click gear (= Cmd+,). */
  onOpenSettings?: () => void
  /** P4: display options menu content (desktop expanded / rail). Wraps slider button in PiMenu; phone uses onOpenOptions to open a sheet. */
  optionsMenu?: ReactNode
  className?: string
}

/**
 * Desktop account-footer sliders button. When `menu` is given, wraps in PiMenu (display options, design §1.13): opens above button aligned to sidebar left edge,
 * matching c/quick-settings 1440 (56px from bottom, 8px from left), clamped >= 4px above the button (rail slider sits higher).
 * Stays pressed while open; offset measured on open. Without `menu`, renders plain button (static DOM unchanged).
 */
function AccountOptionsButton({ pressed, onOpenOptions, menu }: { pressed: boolean; onOpenOptions?: () => void; menu?: ReactNode }) {
  const ref = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [offset, setOffset] = useState({ side: 4, align: 0 })
  const button = (
    <GhostIconButton ref={ref} label={__piT("Display options")} icon={<ListFilter />} forced={pressed || open ? "pressed" : undefined} onClick={onOpenOptions} />
  )
  if (menu == null) return button
  return (
    <PiMenu
      side="top"
      align="start"
      sideOffset={offset.side}
      alignOffset={offset.align}
      onOpenChange={(next) => {
        const el = ref.current
        const bar = el?.closest("[data-pi-sidebar]")?.getBoundingClientRect()
        if (next && el && bar) {
          const r = el.getBoundingClientRect()
          const bottom = Math.min(bar.bottom - 56, r.top - 4)
          setOffset({ side: r.top - bottom, align: bar.left + 8 - r.left })
        }
        setOpen(next)
      }}
      trigger={button}
    >
      {menu}
    </PiMenu>
  )
}

/**
 * Account footer (design §6.3): PiMark + two lines (Pi-Remote / connection summary) + sliders (display options) + gear (settings).
 * Mirrors kit AccountFooter layout; desktop height 52, phone 56 (48px icon hit targets).
 */
export function PiAccountFooter({ link, variant, pressed, onOpenOptions, onOpenSettings, optionsMenu, className }: PiAccountFooterProps) {
  if (variant === "rail") {
    return (
      <div data-pi-account="rail" className={cn("flex flex-col items-center gap-1 py-2", className)}>
        <AccountOptionsButton pressed={pressed === "options"} onOpenOptions={onOpenOptions} menu={optionsMenu} />
        <GhostIconButton label={__piT("Settings")} icon={<Settings />} forced={pressed === "settings" ? "pressed" : undefined} onClick={onOpenSettings} />
      </div>
    )
  }
  if (variant === "phone") {
    return (
      <div data-pi-account="phone" className={cn("flex h-14 items-center border-t border-(--cw-divider) pr-2 pl-4", className)}>
        <PiMark size={28} />
        <span className="ml-3 flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[15px] leading-5 font-medium text-(--cw-text)">Pi-Remote</span>
          <span data-pi-link={link.kind} className="truncate text-[13px] leading-[18px] text-(--cw-pi-text-secondary)">
            {link.text}
          </span>
        </span>
        <PiIconButton label={__piT("Display options")} icon={<ListFilter />} forced={pressed === "options" ? "pressed" : undefined} onClick={onOpenOptions} />
        <PiIconButton label={__piT("Settings")} icon={<Settings />} forced={pressed === "settings" ? "pressed" : undefined} onClick={onOpenSettings} />
      </div>
    )
  }
  return (
    <div data-pi-account="expanded" className={cn("flex h-[52px] w-full min-w-0 items-center pr-[3px] pl-[3px] select-none", className)}>
      <PiMark size={22} />
      <span className="ml-2.5 flex min-w-0 flex-1 flex-col">
        <span className="truncate text-(length:--cw-text-sm) leading-[18px] text-(--cw-text-2)">Pi-Remote</span>
        <span data-pi-link={link.kind} className="truncate text-(length:--cw-text-sm) leading-[18px] text-(--cw-pi-text-secondary)">
          {link.text}
        </span>
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <AccountOptionsButton pressed={pressed === "options"} onOpenOptions={onOpenOptions} menu={optionsMenu} />
        <GhostIconButton label={__piT("Settings")} icon={<Settings />} forced={pressed === "settings" ? "pressed" : undefined} onClick={onOpenSettings} />
      </span>
    </div>
  )
}

/* ======================= Skeleton Rows ======================= */

export interface PiSkeletonRowsProps {
  rows?: number
  variant: "desktop" | "phone"
  className?: string
}

const SKELETON_W = [72, 56, 81, 63, 48, 77, 60, 69, 52, 74]

/** List skeleton (design A06): 12px light gray circle + bar, no shimmer. */
export function PiSkeletonRows({ rows = 6, variant, className }: PiSkeletonRowsProps) {
  const phone = variant === "phone"
  return (
    <div data-pi-skeleton="" aria-busy="true" aria-label={__piT("Loading")} className={cn("flex flex-col", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={cn("flex items-center", phone ? "h-[52px] pl-2.5" : "mb-px h-[calc(var(--cw-row-h)_-_1px)] pl-[7px]")}>
          <span className="size-3 shrink-0 rounded-full bg-(--cw-pi-skeleton)" />
          <span
            className={cn("ml-3 rounded-full bg-(--cw-pi-skeleton)", phone ? "h-2.5" : "h-2")}
            style={{ width: `${SKELETON_W[i % SKELETON_W.length]}%` }}
          />
        </div>
      ))}
    </div>
  )
}

/* ======================= Sidebar / Phone List Body ======================= */

export interface PiSidebarProps {
  /** expanded = desktop sidebar 256; rail = collapsed 48; phone = mobile list body (excluding top bar and account bar). */
  variant: "expanded" | "rail" | "phone"
  groups: PiSessionGroup[]
  /** Needs-attention group (shown only when non-empty), pre-sorted by priority. */
  attention?: PiAttentionItem[]
  selectedId?: string
  hoverId?: string
  /** Target row for context menu (session-menu screen). */
  contextId?: string
  /** Active device filter: renders "Only <name> x" chip at top. */
  filter?: string | null
  /** P5 (decision 2): clicking chip clears filter (wired only when interactive). */
  onClearFilter?: () => void
  /** Replaces group list (search results). */
  body?: ReactNode
  /** Initial load: replaces group list with skeleton rows. */
  loading?: boolean
  /** Trailing gray footer text (e.g. "Showing latest 200 sessions", "No devices yet"). */
  listNote?: string
  link: PiLinkSummary
  /** Pressed state for account footer buttons. */
  footerPressed?: "options" | "settings"
  /** Selected nav entry (New session page = "new"). */
  navSelected?: "new" | "search" | null
  /** Relative time anchor. */
  now: number
  /** Resolves platform icon for offline-device rows. */
  devices: PiDevice[]
  /**
   * v1.2 (D-07): grouping mode. flat = ungrouped (flat rows without headers, "More", or folder rows; generated via `piSessionGroups({ grouping: "flat" })` with subtitle "device/dir"). Default device.
   * "More N" expansion (M-08) is reflected by `group.expanded`: `piSessionGroups({ expanded: [key] })`.
   */
  grouping?: PiGrouping
  /** P4: callbacks for nav rows and account footer (wired in interactive mode; omitted = static). */
  /** "New session" (Shift+Cmd+O). */
  onNewSession?: () => void
  /** Group header / folder row "+" (create session in this dir, m6): opens new session preselected to group device & cwd. */
  onNewSessionIn?: (deviceId: string, cwd: string) => void
  /** "Search" row: opens sidebar title search and focuses input (no shortcut; Cmd+K opens command palette only, D-01). */
  onSearch?: () => void
  /** Brand row "Collapse sidebar" / rail "Expand sidebar" (Cmd+B). */
  onToggleSidebar?: () => void
  /** Account footer sliders (display options). */
  onOpenOptions?: () => void
  /** Display options menu content for account footer sliders (desktop; see PiAccountFooter.optionsMenu). */
  optionsMenu?: ReactNode
  /** Account footer gear (Cmd+,). */
  onOpenSettings?: () => void
  /** P4: session row callbacks (groups and attention group; wired only when interactive). */
  /** Row click / Enter / Space (opens session; also fires for disconnected device rows where row.platform is set). */
  onOpenSession?: (row: PiSessionRowData) => void
  /**
   * Desktop: session menu content for this row (lane a PiSessionMenu); returning null hides menu (e.g. disconnected device row).
   * `key` identifies row position ("attention:<id>" in attention group, else id) when the same session appears twice; also set on data-pi-row-key.
   */
  rowMenu?: (row: PiSessionRowData, key: string) => ReactNode
  /** Phone: long-press / right-click a row (opens session menu sheet, design J07). */
  onRowLongPress?: (row: PiSessionRowData, key: string) => void
  /** Toggle "More N" / "Collapse" (design §6.3, M-08): container updates expanded groups (`piSessionGroups({ expanded })`). */
  onToggleMore?: (groupKey: string) => void
  /** P4 contract: static mode (gallery screenshots). Defaults to PiStaticContext; skips row callbacks when true. */
  static?: boolean
  className?: string
}

/** Interactive session-row callbacks (passed down by PiSidebar; omitted in static mode). */
interface RowHandlers {
  onOpenSession?: PiSidebarProps["onOpenSession"]
  rowMenu?: PiSidebarProps["rowMenu"]
  onRowLongPress?: PiSidebarProps["onRowLongPress"]
}

function GroupLabel({ children }: { children: ReactNode }) {
  return <span className="text-(--cw-pi-text-secondary)">{children}</span>
}

/**
 * Group header trailing "+" (replaces kit's default English aria-label, review m6). Phone: visual 20px, ::after expands hit target to 44x44
 * extending downward from header top (11px up, 13px down, overlapping first row top by 8px rather than previous group; design §4.4, review A2). kit stays untouched.
 */
function GroupAddButton({ phone, folder = false, onClick }: { phone: boolean; folder?: boolean; onClick?: () => void }) {
  return (
    <GhostIconButton
      size="sm"
      label={__piT("New session in this directory")}
      icon={<Plus />}
      onClick={onClick}
      className={
        phone
          ? cn(
              // Expanded hit target overlaps adjacent row: raise locally to --cw-pi-z-raised (R2/p4-lanes.md §2, same value 10).
              "relative after:absolute after:-inset-x-3 after:z-(--cw-pi-z-raised) after:content-['']",
              // Folder row header is 44px tall with centered button -> 12px above and below.
              folder ? "after:-inset-y-3" : "after:-top-[11px] after:-bottom-[13px]",
            )
          : undefined
      }
    />
  )
}

function SidebarGroups({
  groups,
  attentionRows,
  variant,
  selectedId,
  hoverId,
  contextId,
  grouping = "device",
  isStatic,
  rowHandlers,
  onToggleMore,
  onNewSessionIn,
}: {
  groups: PiSessionGroup[]
  attentionRows: PiSessionRowData[]
  variant: "desktop" | "phone"
  selectedId?: string
  hoverId?: string
  contextId?: string
  grouping?: PiGrouping
  isStatic: boolean
  rowHandlers: RowHandlers
  onToggleMore?: (groupKey: string) => void
  onNewSessionIn?: (deviceId: string, cwd: string) => void
}) {
  const phone = variant === "phone"
  /**
   * Header height: phone 36 (design §3.3, 13px text aligned with marker column);
   * desktop 36 (kit repo header is 39; Pi has more groups so compressed 3px to fit all 7 in 900px height, inferred).
   */
  const headerClass = phone
    ? // Header "+" 44px hit target protrudes 8px downward: kit action slot sets opacity (creates stacking context), so raise to --cw-pi-z-raised above next row (A2).
      "h-9 pt-[13px] pb-[7px] pl-2 [&>[data-slot=sidebar-group-actions]]:relative [&>[data-slot=sidebar-group-actions]]:z-(--cw-pi-z-raised)"
    : "h-9 pt-[11px] pb-[9px]"
  /** Attention-group rows match hoverId / contextId via "attention:<id>" (selection highlights both since they point to the same session). */
  /** offlineGroup: rows inside offline device groups are dimmed (marker only, A5). */
  const rowOf = (row: PiSessionRowData, key: string, inAttention: boolean, offlineGroup = false) => {
    const target = inAttention ? `attention:${row.id}` : row.id
    const { onOpenSession, rowMenu, onRowLongPress } = rowHandlers
    return (
      <PiSessionRow
        key={key}
        row={offlineGroup ? { ...row, dimmed: true } : row}
        variant={variant}
        selected={row.id === selectedId}
        forced={target === contextId ? "context" : target === hoverId ? "hover" : undefined}
        static={isStatic}
        // Attach row callbacks only when interactive (static DOM matches frozen).
        {...(isStatic
          ? {}
          : {
              "data-pi-row-key": target,
              onOpen: onOpenSession && (() => onOpenSession(row)),
              menu: rowMenu?.(row, target),
              onLongPress: onRowLongPress && (() => onRowLongPress(row, target)),
            })}
      />
    )
  }
  const toggle = (groupKey: string) => (!isStatic && onToggleMore ? () => onToggleMore(groupKey) : undefined)
  const addIn = (group: PiSessionGroup) => (!isStatic && onNewSessionIn ? () => onNewSessionIn(group.deviceId, group.cwd) : undefined)
  return (
    <>
      {attentionRows.length > 0 && (
        <SidebarGroup
          data-pi-group="attention"
          label={<GroupLabel>{__piT("Needs attention ")}{attentionRows.length}</GroupLabel>}
          actions={false}
          headerClassName={headerClass}
        >
          {attentionRows.map((row) => rowOf(row, `attention:${row.id}`, true))}
        </SidebarGroup>
      )}
      {groups.map((group) => {
        // Ungrouped (D-07): no header or collapse; offline rows dim marker via row.dimmed; no folder rows.
        if (grouping === "flat" || group.flat) {
          if (group.folderOnly) return null
          return (
            <div key={group.key} data-pi-group={group.key} data-pi-grouping="flat" className={phone ? "pt-2" : "pt-2.5"}>
              {group.rows.map((row) => rowOf(row, row.id, false))}
            </div>
          )
        }
        if (group.folderOnly) {
          return (
            <div key={group.key} data-pi-group={group.key} data-offline={group.offline ? "" : undefined}>
              <SidebarGroupHeader
                variant="folder"
                label={group.label}
                actions={<GroupAddButton phone={phone} folder onClick={addIn(group)} />}
                // Offline: dim folder icon only (A5).
                className={cn(phone ? "h-11 pt-0 pb-0 pl-2 [&>[data-slot=sidebar-group-actions]]:relative [&>[data-slot=sidebar-group-actions]]:z-(--cw-pi-z-raised)" : "h-9 pt-[9px] pb-[9px]", group.offline && "[&>svg:first-child]:opacity-55")}
              />
            </div>
          )
        }
        return (
          <SidebarGroup
            key={group.key}
            data-pi-group={group.key}
            data-offline={group.offline ? "" : undefined}
            label={
              <GroupLabel>
                {group.label}
                {group.offline ? __piT(" · Disconnected") : ""}
              </GroupLabel>
            }
            actions={<GroupAddButton phone={phone} onClick={addIn(group)} />}
            headerClassName={headerClass}
          >
            {group.rows.map((row) => rowOf(row, row.id, false, group.offline))}
            {/* "More N" <-> "Collapse" share the same toggle (same key preserves button focus on expand); aria-expanded updates accordingly. */}
            {group.more ? (
              <SidebarNavRow
                key="more-toggle"
                data-pi-more={group.key}
                icon={Ellipsis}
                muted
                label={tpl`More ${group.more}`}
                aria-expanded={false}
                onClick={toggle(group.key)}
                // muted is --cw-text-3 (3.3:1), while "More N" is readable text -> secondary (review A5).
                iconClassName="text-(--cw-pi-text-secondary)"
                className={cn("text-(--cw-pi-text-secondary)", phone && "h-11 rounded-[10px] pl-2")}
              />
            ) : group.expanded ? (
              // When "More N" expands, swap trailing row to "Collapse" (M-08, same 44px height).
              <SidebarNavRow
                key="more-toggle"
                data-pi-more={group.key}
                data-pi-collapse=""
                icon={ChevronUp}
                muted
                label={__piT("Collapse")}
                aria-expanded
                onClick={toggle(group.key)}
                iconClassName="text-(--cw-pi-text-secondary)"
                className={cn("text-(--cw-pi-text-secondary)", phone && "h-11 rounded-[10px] pl-2")}
              />
            ) : null}
          </SidebarGroup>
        )
      })}
    </>
  )
}

const KBD_TEXT_3 = "[&_[data-slot=kbd-hint]]:text-(--cw-text-3)"

/**
 * Entire left sidebar / phone list body (design §3.1, §6.3). expanded: brand row 44 -> New session / Search (no shortcut, D-01) -> filter chip (when active)
 * -> attention group -> device/dir groups (max 5 rows + More) -> pinned account footer. Built on kit Sidebar / SidebarGroup / SidebarNavRow.
 */
export function PiSidebar({
  variant,
  groups,
  attention = [],
  selectedId,
  hoverId,
  contextId,
  filter = null,
  onClearFilter,
  body,
  loading = false,
  listNote,
  link,
  footerPressed,
  navSelected = null,
  now,
  devices,
  grouping = "device",
  onNewSession,
  onNewSessionIn,
  onSearch,
  onToggleSidebar,
  onOpenOptions,
  optionsMenu,
  onOpenSettings,
  onOpenSession,
  rowMenu,
  onRowLongPress,
  onToggleMore,
  static: staticProp,
  className,
}: PiSidebarProps) {
  const isStatic = usePiStatic(staticProp)
  const attentionRows = piAttentionRows(attention, now, devices)
  const groupsProps = {
    groups,
    attentionRows,
    selectedId,
    hoverId,
    contextId,
    grouping,
    isStatic,
    rowHandlers: { onOpenSession, rowMenu, onRowLongPress },
    onToggleMore,
    onNewSessionIn,
  }
  const filterChip =
    filter != null ? (
      <div data-pi-filter="" className={cn("flex items-center justify-between", variant === "phone" ? "h-11 px-2" : "h-[39px] pt-[9px] pr-1.5 pl-1.5")}>
        <span className="text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{__piT("Sessions")}</span>
        <Pill
          variant="soft-gray"
          className="h-6 gap-1 pr-1.5 pl-2.5 text-(length:--cw-text-sm) font-normal text-(--cw-text-2)"
          // When interactive, clicking the chip clears the filter (static DOM unchanged).
          {...(!isStatic && onClearFilter ? { onClick: onClearFilter, "aria-label": tpl`Clear filter: show only ${filter}` } : {})}
        >{__piT("Show only ")}{filter}
          <X aria-hidden size={12} strokeWidth={1.75} />
        </Pill>
      </div>
    ) : null

  if (variant === "phone") {
    return (
      <div data-pi-sidebar="phone" className={cn("flex flex-col px-2 pb-3", className)}>
        {filterChip}
        {body ??
          (loading ? (
            <PiSkeletonRows rows={8} variant="phone" />
          ) : (
            <SidebarGroups {...groupsProps} variant="phone" />
          ))}
        {listNote && <p className="m-0 px-2 pt-3 text-[13px] leading-[18px] text-(--cw-pi-text-secondary)">{listNote}</p>}
      </div>
    )
  }

  if (variant === "rail") {
    const rows = [...attentionRows, ...groups.flatMap((g) => g.rows)]
    return (
      <aside
        data-pi-sidebar="rail"
        className={cn("flex h-full w-(--cw-pi-rail-w) shrink-0 flex-col items-center border-r border-(--cw-divider) bg-(--cw-sidebar-bg) pt-2.5", className)}
      >
        <PiMark size={20} />
        {/* P4: rail was absent from designs (inferred); provide an expand button matching Cmd+B when interactive. */}
        {onToggleSidebar && <GhostIconButton label={__piT("Expand sidebar ⌘B")} icon={<PanelLeft />} className="mt-2" onClick={onToggleSidebar} />}
        <GhostIconButton label={__piT("New session")} icon={<AgentPlaneIcon />} className="mt-3" onClick={onNewSession} />
        <GhostIconButton label={__piT("Search")} icon={<Search />} className="mt-1" onClick={onSearch} />
        <div className="mt-3 flex min-h-0 flex-1 flex-col items-center gap-[13px] overflow-hidden pt-1">
          {rows.map((row, i) =>
            row.platform != null ? (
              <PiPlatformIcon key={`${row.id}:${i}`} platform={row.platform} size={14} />
            ) : (
              <PiRowMarker key={`${row.id}:${i}`} kind={row.marker} />
            ),
          )}
        </div>
        <PiAccountFooter
          link={link}
          variant="rail"
          pressed={footerPressed}
          onOpenOptions={onOpenOptions}
          onOpenSettings={onOpenSettings}
          optionsMenu={optionsMenu}
        />
      </aside>
    )
  }

  const brand = (
    <div data-pi-brand="" className="flex h-11 shrink-0 items-center pr-2 pl-[15px]">
      <PiMark size={20} />
      <span className="ml-2.5 text-(length:--cw-text-md) leading-(--cw-leading-tight) font-semibold text-(--cw-text)">Pi-Remote</span>
      <GhostIconButton label={__piT("Collapse sidebar ⌘B")} icon={<PanelLeft />} className="ml-auto" onClick={onToggleSidebar} />
    </div>
  )
  return (
    <Sidebar
      data-pi-sidebar="expanded"
      header={brand}
      footer={
        <PiAccountFooter
          link={link}
          variant="expanded"
          pressed={footerPressed}
          onOpenOptions={onOpenOptions}
          onOpenSettings={onOpenSettings}
          optionsMenu={optionsMenu}
        />
      }
      className={cn("w-(--cw-pi-sidebar-w)", className)}
      bodyClassName="pt-0.5"
    >
      {/* Shortcut text: kit defaults to --cw-text-4 (2.0:1) -> bump to --cw-text-3 (review m1; §4.6). */}
      <SidebarNavRow icon={AgentPlaneIcon} label={__piT("New session")} kbd="⇧⌘O" selected={navSelected === "new"} className={KBD_TEXT_3} onClick={onNewSession} />
      {/* v1.2 (D-01): Cmd+K opens command palette only, so Search row has no shortcut; clicking opens title search and focuses input (onSearch, P4.2). Focus returns here (data-pi-nav) on exit. */}
      <SidebarNavRow data-pi-nav="search" icon={Search} label={__piT("Search")} selected={navSelected === "search"} onClick={onSearch} />
      {filterChip}
      {body ??
        (loading ? (
          <PiSkeletonRows rows={6} variant="desktop" className="mt-3" />
        ) : (
          <SidebarGroups {...groupsProps} variant="desktop" />
        ))}
      {listNote && (
        <p className="m-0 px-1.5 pt-3 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{listNote}</p>
      )}
    </Sidebar>
  )
}
