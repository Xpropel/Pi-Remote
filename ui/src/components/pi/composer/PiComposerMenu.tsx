import { useId, type ComponentProps, type KeyboardEvent, type ReactNode } from "react"
import { DropdownMenu } from "radix-ui"
import { FileTypeIcon, MENU_DIVIDER_BORDER, MENU_ROW_HL, MENU_ROW_HL_DATA, MENU_ROW_HL_HOVER, MenuLabel, MenuSeparator, MenuSurface, type FileKind } from "@/components/kit"
import { ChartColumn, FileText, Image as ImageIcon, SquareSlash } from "@/components/kit/icons"
import { usePiMenuSurface } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import { filterMentions, mentionDir, mentionLabel } from "./options"
import type { SlashGroup } from "./types"
import { C_SECONDARY, menuRowH, rowText, type CVariant } from "./styles"
import { mentionRowId, slashRowId, type ComposerAssist } from "./useComposerAssist"
import { translate as __piT } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ Base */

export interface PiComposerMenuProps extends ComponentProps<"div"> {
  variant: CVariant
  /** Single muted header line (description for @ menu) */
  header?: ReactNode
  /** Single muted footer line */
  footer?: ReactNode
  /** Max list height (CSS px): 360 on desktop, capped ~300 on mobile while keyboard is open */
  maxHeight?: number
}

/**
 * Floating menu anchored above the composer (shared base for /, @, +): kit MenuSurface card + group labels + rows.
 * Width is set by caller (/ and @ = composer width; + = 280). Scrolls internally beyond maxHeight.
 * P4: inside PiMenu (+ menu), MenuSurface is the Radix dropdown Content (usePiMenuSurface); otherwise (/, @, static) it is static.
 * compose from kit: MenuSurface, MenuLabel, MenuSeparator; rows lay out command name (primary) + description (muted).
 */
export function PiComposerMenu({ variant, header, footer, maxHeight, className, children, ...rest }: PiComposerMenuProps) {
  const phone = variant === "phone"
  const surface = usePiMenuSurface()
  // role=listbox (/, @ menus, R2-C-m2): keep only group/option inside listbox; wire header/footer muted text via aria-describedby
  const listbox = rest.role === "listbox"
  const base = useId()
  const headerId = `${base}-header`
  const footerId = `${base}-footer`
  const describedBy = listbox ? [header != null && headerId, footer != null && footerId].filter(Boolean).join(" ") || undefined : undefined
  return (
    <MenuSurface
      {...surface}
      data-slot="pi-composer-menu"
      elevation="menu"
      className={cn("w-full overflow-hidden p-0", phone && "rounded-[16px]", className)}
      aria-describedby={describedBy}
      {...rest}
    >
      {header != null && (
        <div
          id={headerId}
          aria-hidden={listbox || undefined}
          data-slot="pi-composer-menu-header"
          className={cn(
            "flex shrink-0 items-center border-b border-solid px-3",
            MENU_DIVIDER_BORDER,
            phone ? "h-10 text-[13px]" : "h-8 text-(length:--cw-text-sm)",
            C_SECONDARY,
          )}
        >
          {header}
        </div>
      )}
      <div
        data-slot="pi-composer-menu-list"
        className="flex min-h-0 flex-col overflow-y-auto p-1.5 [scrollbar-width:none]"
        style={maxHeight ? { maxHeight } : undefined}
      >
        {children}
      </div>
      {footer != null && (
        <div
          id={footerId}
          aria-hidden={listbox || undefined}
          data-slot="pi-composer-menu-footer"
          className={cn(
            "flex shrink-0 items-center border-t border-solid px-3",
            MENU_DIVIDER_BORDER,
            phone ? "min-h-10 py-2 text-[13px]" : "min-h-8 py-1.5 text-(length:--cw-text-sm)",
            C_SECONDARY,
          )}
        >
          {footer}
        </div>
      )}
    </MenuSurface>
  )
}

export interface PiMenuRowProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  icon?: ReactNode
  name: ReactNode
  desc?: ReactNode
  /** Place desc on a second line (+ menu, mobile folder rows) */
  twoLine?: boolean
  trailing?: ReactNode
  highlighted?: boolean
  disabled?: boolean
  /** Monospace primary text (not for command names; used for paths) */
  mono?: boolean
}

/**
 * Menu row: icon + primary text + description (inline or second line) + trailing slot. Row height 32 desktop, 48 mobile.
 * P4: when rendered as Radix Item child (asChild), Radix sets data-highlighted (keyboard/pointer selection) using the same fill.
 */
export function PiMenuRow({ variant, icon, name, desc, twoLine, trailing, highlighted, disabled, mono, className, ...rest }: PiMenuRowProps) {
  const t = rowText(variant)
  const phone = variant === "phone"
  return (
    <div
      role="menuitem"
      aria-disabled={disabled || undefined}
      data-highlighted={highlighted ? "" : undefined}
      className={cn(
        "flex w-full min-w-0 shrink-0 cursor-default items-center gap-2.5 rounded-[var(--cw-menu-item-radius,6px)] select-none",
        phone ? "px-3" : "px-2",
        menuRowH(variant),
        twoLine && (phone ? "min-h-[52px] py-1.5" : "min-h-11 py-1"),
        highlighted ? MENU_ROW_HL : !disabled && cn(MENU_ROW_HL_HOVER, MENU_ROW_HL_DATA),
        disabled && "text-(--cw-text-4)",
        className,
      )}
      {...rest}
    >
      {icon != null && (
        <span
          className={cn(
            "flex shrink-0 items-center justify-center [&>svg]:stroke-[1.5]",
            disabled ? "text-(--cw-text-4)" : "text-(--cw-icon-fg)",
            phone ? "size-5 [&>svg]:size-[18px]" : "size-4 [&>svg]:size-(--cw-icon-size)",
            twoLine && "self-start mt-0.5",
          )}
        >
          {icon}
        </span>
      )}
      <span className={cn("flex min-w-0 flex-1", twoLine ? "flex-col" : "items-baseline gap-2.5")}>
        <span
          className={cn(
            "min-w-0 shrink-0 truncate",
            t.main,
            disabled ? "text-(--cw-text-4)" : "text-(--cw-text)",
            mono && "font-(family-name:--cw-font-mono)",
          )}
        >
          {name}
        </span>
        {desc != null && <span className={cn("min-w-0 truncate", t.sub, C_SECONDARY)}>{desc}</span>}
      </span>
      {trailing != null && <span className={cn("ml-auto flex shrink-0 items-center gap-1.5 pl-2", t.sub, C_SECONDARY)}>{trailing}</span>}
    </div>
  )
}

function GroupTitle({ variant, children }: { variant: CVariant; children: ReactNode }) {
  return (
    // Group label contrast (§4.6, R2-C-m1): secondary on --cw-surface is >= 4.5 in both light/dark. Announced by role=group aria-label, hidden from SR here
    <MenuLabel aria-hidden className={cn(C_SECONDARY, variant === "phone" ? "h-8 px-3 text-[13px]" : "h-7 px-2")}>
      {children}
    </MenuLabel>
  )
}

/** Interactive listbox row (/, @ menus): pointer move tracks active row; mousedown keeps input focus; click selects */
interface ListboxRowHandlers {
  /** Interactive: active row flat index. Omit for static mode (active row is first / activeKey) */
  activeIndex?: number
  onActiveChange?: (index: number) => void
  onPick?: (index: number) => void
  /**
   * Where aria-activedescendant lives: self (default, static) = listbox itself; input = host input
   * (keeps focus on the input when interactive per design §4.7 focus table "slash / @ menu"), listbox becomes unfocusable.
   */
  activeHost?: "self" | "input"
  /** Row id prefix (provided by host when input aria-activedescendant references row ids; otherwise uses own useId) */
  listId?: string
}

function rowHandlers(h: ListboxRowHandlers, index: number) {
  if (h.activeIndex === undefined) return {}
  return {
    onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(),
    onPointerMove: () => {
      if (h.activeIndex !== index) h.onActiveChange?.(index)
    },
    onClick: () => h.onPick?.(index),
  }
}

/* ------------------------------------------------------------- Slash commands */

export interface PiSlashMenuProps extends Omit<PiComposerMenuProps, "children">, ListboxRowHandlers {
  /** Browse groups for empty query (Frequent / Built-in / Local resources from slashParse.ts groupSlashBrowse); empty group name = flat prefix-filtered list */
  groups: SlashGroup[]
  /** Active row key (defaults to first row; used in static mode) */
  activeKey?: string
}

/**
 * Slash command menu (E09): empty query shows Frequent / Built-in / Local groups with row 0 active; non-empty query renders flat list, or "No matching command".
 * Grouping and sorting follow ui/src/chat/slashParse.ts groupSlashBrowse (Frequent ordered by slashUsage counts).
 */
export function PiSlashMenu({ variant, groups, activeKey, activeIndex, onActiveChange, onPick, activeHost = "self", listId, ...rest }: PiSlashMenuProps) {
  const handlers: ListboxRowHandlers = { activeIndex, onActiveChange, onPick }
  const flat = groups.flatMap((g) => g.rows)
  const first = activeIndex !== undefined ? flat[activeIndex]?.key : (activeKey ?? groups[0]?.rows[0]?.key)
  // §4.7: announce ↑↓ selection via aria-activedescendant (on menu when static; on input when interactive, see activeHost)
  const auto = useId()
  const base = listId ?? auto
  const rowId = (key: string) => slashRowId(base, key)
  const self = activeHost === "self"
  let index = 0
  const row = (r: SlashGroup["rows"][number]) => {
    const i = index++
    return (
      <PiMenuRow
        key={r.key}
        id={rowId(r.key)}
        role="option"
        aria-selected={r.key === first}
        variant={variant}
        name={r.name}
        desc={r.desc}
        highlighted={r.key === first}
        {...rowHandlers(handlers, i)}
      />
    )
  }
  return (
    <PiComposerMenu
      variant={variant}
      id={listId}
      data-cw-id="pi-slash-menu"
      role="listbox"
      aria-label={__piT("Slash commands")}
      aria-activedescendant={self && first ? rowId(first) : undefined}
      tabIndex={self ? -1 : undefined}
      {...rest}
    >
      {flat.length === 0 ? (
        <div role="option" aria-selected={false} aria-disabled className={cn("px-3 py-2", rowText(variant).sub, C_SECONDARY)}>{__piT("Unknown command")}</div>
      ) : groups.length === 1 && groups[0]!.title === "" ? (
        // Prefix-filtered results: flat list with no group headers
        flat.map(row)
      ) : (
        groups.map((g, gi) => (
          <div key={g.title} role="group" aria-label={g.title} className={cn("flex flex-col", gi > 0 && "mt-1")}>
            <GroupTitle variant={variant}>{g.title}</GroupTitle>
            {g.rows.map(row)}
          </div>
        ))
      )}
    </PiComposerMenu>
  )
}

/* ------------------------------------------------------------------- @ mentions */

function fileKindOf(path: string): FileKind {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  if (ext === "ts" || ext === "mts") return "ts"
  if (ext === "tsx") return "tsx"
  if (ext === "json") return "json"
  if (ext === "html") return "html"
  if (ext === "md" || ext === "txt") return "txt"
  return "file"
}

/** Bold the matching substring in the filename (case-insensitive) */
function Highlight({ text, query }: { text: string; query: string }) {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1
  if (i < 0) return <>{text}</>
  return (
    <>
      {text.slice(0, i)}
      <b className="font-(--cw-weight-semibold)">{text.slice(i, i + query.length)}</b>
      {text.slice(i + query.length)}
    </>
  )
}

export interface PiMentionMenuProps extends Omit<PiComposerMenuProps, "children">, ListboxRowHandlers {
  pool: readonly string[]
  query: string
  /** Already selected mentions (excluded from candidates) */
  selected?: readonly string[]
}

/** @ mention menu (E08): candidates = files seen in this session; ranked filename prefix > contains > path contains (ui/src/chat/composer/mention.ts) */
export function PiMentionMenu({ variant, pool, query, selected = [], activeIndex, onActiveChange, onPick, activeHost = "self", listId, ...rest }: PiMentionMenuProps) {
  const handlers: ListboxRowHandlers = { activeIndex, onActiveChange, onPick }
  const rows = filterMentions(pool, query, selected)
  const active = activeIndex ?? 0
  const auto = useId()
  const base = listId ?? auto
  const rowId = (i: number) => mentionRowId(base, i)
  const self = activeHost === "self"
  return (
    <PiComposerMenu
      variant={variant}
      id={listId}
      data-cw-id="pi-mention-menu"
      role="listbox"
      aria-label={__piT("Reference file")}
      aria-activedescendant={self && rows.length > 0 ? rowId(active) : undefined}
      tabIndex={self ? -1 : undefined}
      {...rest}
    >
      {rows.length === 0 ? (
        <div role="option" aria-selected={false} aria-disabled className={cn("px-3 py-2", rowText(variant).sub, C_SECONDARY)}>{__piT("No matching files")}</div>
      ) : (
        rows.map((path, i) => (
          <PiMenuRow
            key={path}
            id={rowId(i)}
            role="option"
            aria-selected={i === active}
            variant={variant}
            icon={<FileTypeIcon kind={fileKindOf(path)} className={variant === "phone" ? "size-[18px]" : undefined} />}
            name={<Highlight text={mentionLabel(path)} query={query} />}
            desc={mentionDir(path)}
            highlighted={i === active}
            {...rowHandlers(handlers, i)}
          />
        ))
      )}
    </PiComposerMenu>
  )
}

/**
 * Interactive composer slash / @ menu (P4): renders PiSlashMenu / PiMentionMenu from useComposerAssist state,
 * using host listId for row ids (targeted by input aria-activedescendant). Renders nothing when closed.
 */
export function PiComposerAssistMenu({
  assist,
  variant,
  pool,
  selected,
  maxHeight,
}: {
  assist: ComposerAssist
  variant: CVariant
  pool?: readonly string[]
  selected?: readonly string[]
  maxHeight?: number
}) {
  if (!assist.open || !assist.trigger) return null
  const common = {
    variant,
    listId: assist.listId,
    activeHost: "input" as const,
    activeIndex: Math.max(0, assist.activeIndex),
    onActiveChange: assist.setActiveIndex,
    onPick: assist.select,
    maxHeight,
  }
  if (assist.trigger.kind === "slash") return <PiSlashMenu {...common} groups={assist.groups} />
  return <PiMentionMenu {...common} pool={pool ?? []} query={assist.trigger.query} selected={selected} />
}

/* ---------------------------------------------------------------- + menu */

export type PiAttachPick = "image" | "text" | "commands" | "usage"

export interface PiAttachMenuProps extends Omit<PiComposerMenuProps, "children"> {
  /** Disable "Commands..." when no session is loaded */
  commandsDisabled?: boolean
  /** Omit card chrome when rendered inside a sheet (PiSheet is already a card) */
  bare?: boolean
  /** P4 interactive: item picked (Radix closes dropdown automatically in PiMenu; caller closes sheet otherwise) */
  onPick?: (key: PiAttachPick) => void
}

const ATTACH_ROWS = [
  { key: "image", icon: <ImageIcon />, name: __piT("Images…") },
  { key: "text", icon: <FileText />, name: __piT("Text files…") },
] as const

/** "+" menu (E05 E06 E07): image... / text file... -- commands... / usage -- footnote. (Fees are not shown anywhere, per the owner's rule.) */
export function PiAttachMenu({ variant, commandsDisabled, bare, onPick, className, ...rest }: PiAttachMenuProps) {
  // + menu is an anchored menu (design §4.7): focus enters the first enabled item on open, ↑↓ moves focus across menuitems (N7, same as R2-C-m2),
  // avoiding aria-activedescendant (screen readers skip selection announcements on menuitem). Rows use tabIndex=-1 like kit MenuItem: focusable, out of Tab order;
  // disabled rows are unfocusable. First floating row gets data-highlighted as the initial focus marker (static gallery doesn't focus); sheet (bare) has no keyboard highlight.
  // P4: inside PiMenu each row is a Radix DropdownMenu.Item (asChild) so focus moves between rows, Enter selects, and Radix dismisses on pick;
  // in sheet (bare) with onPick, rows are Tab-reachable and activated by click / Enter / Space.
  const radix = usePiMenuSurface().kind === "dropdown"
  const sheetPick = bare && onPick != null
  const item = (key: PiAttachPick, node: ReactNode, disabled?: boolean) => {
    if (radix) {
      return (
        <DropdownMenu.Item key={key} asChild disabled={disabled} onSelect={() => onPick?.(key)}>
          {node}
        </DropdownMenu.Item>
      )
    }
    return node
  }
  const pickProps = (key: PiAttachPick, disabled?: boolean) =>
    sheetPick && !disabled
      ? {
          tabIndex: 0,
          onClick: () => onPick?.(key),
          onKeyDown: (event: KeyboardEvent) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault()
              onPick?.(key)
            }
          },
        }
      : {}
  const body = (
    <>
      {ATTACH_ROWS.map((r, i) =>
        item(
          r.key,
          <PiMenuRow
            key={r.key}
            tabIndex={-1}
            variant={variant}
            icon={r.icon}
            name={r.name}
            highlighted={i === 0 && !bare && !radix && onPick == null}
            {...pickProps(r.key)}
          />,
        ),
      )}
      <MenuSeparator className="my-1" />
      {item(
        "commands",
        <PiMenuRow
          key="commands"
          tabIndex={commandsDisabled ? undefined : -1}
          variant={variant}
          icon={<SquareSlash />}
          name={__piT("Commands…")}
          disabled={commandsDisabled}
          trailing="/"
          {...pickProps("commands", commandsDisabled)}
        />,
        commandsDisabled,
      )}
      {item("usage", <PiMenuRow key="usage" tabIndex={-1} variant={variant} icon={<ChartColumn />} name={__piT("Usage")} {...pickProps("usage")} />)}
    </>
  )
  if (bare) {
    return (
      <div data-slot="pi-attach-menu" data-cw-id="pi-attach-menu" role="menu" aria-label={__piT("Add")} className={cn("flex flex-col", className)}>
        {body}
      </div>
    )
  }
  return (
    <PiComposerMenu
      variant={variant}
      data-cw-id="pi-attach-menu"
      aria-label={__piT("Add")}
      className={className}
      {...rest}
    >
      {body}
    </PiComposerMenu>
  )
}
