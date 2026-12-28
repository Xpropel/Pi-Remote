import { useSearchInput } from "@/pi/hooks/useSearchInput"
import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { Dialog } from "radix-ui"
import { KeycapGroup } from "@/components/kit/controls/KeycapGroup"
import {
  AgentPlaneIcon,
  ChartColumn,
  FoldVertical,
  ListTree,
  PanelLeft,
  PanelRight,
  RotateCcw,
  ScanSearch,
  Search,
  Settings,
} from "@/components/kit/icons"
import { PiOverlay, PiRowMarker, PiSheet, usePiStatic, type PiOverlayControl, type PiReturnFocus } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { paletteCommandDisabled, paletteKeysOf, paletteMatches } from "@/pi/model/composerInput"
import { piPlatformOf, type PiPlatform } from "@/pi/model/shortcuts"
import type { PaletteCommand, PaletteSession } from "./types"
import { C_SECONDARY, type CVariant } from "./styles"
import { useSearchNavigation } from "@/pi/hooks/useSearchNavigation"
import { SearchSnippet } from "@/pi/sidebar/components/SearchSnippet"
import { contentResultCount } from "@/shell/searchModel"
import { t } from "../../../i18n/index.ts"

const ICON: Record<PaletteCommand["icon"], ReactNode> = {
  new: <AgentPlaneIcon />,
  sidebar: <PanelLeft />,
  pane: <PanelRight />,
  compact: <FoldVertical />,
  regenerate: <RotateCcw />,
  tree: <ListTree />,
  usage: <ChartColumn />,
  inspect: <ScanSearch />,
  settings: <Settings />,
}

/** A row executed from the command palette: command (PaletteCommand.key), session (PaletteSession.id), or body hit (A-3) */
export type PiPaletteRun = { kind: "command"; key: string } | { kind: "session"; id: string } | { kind: "bodyHit"; id: string }

/** One body-search hit row in the palette (A-3): title + first snippet + hit count. */
export interface PiPaletteBodyHitView {
  id: string
  title: string
  group: string
  snippet: string
  matchCount: number
}

/**
 * The palette's body-match section (A-3). Passed only while a body search
 * applies to the current query; the label names the searched device because
 * explicit message search runs on that computer only.
 */
export interface PiPaletteBodySection {
  label: string
  hits: PiPaletteBodyHitView[]
  /** Status line under the hits: searching / error / partial / truncated / not found. */
  note?: string
}

export interface PiCommandPaletteProps extends PiOverlayControl {
  variant: CVariant
  /** Command group (new session, toggle sidebar...; keycaps list only shortcuts that actually work in the browser) */
  commands: PaletteCommand[]
  /** Session group: recent sessions (title, leading marker, "device/directory") */
  sessions: PaletteSession[]
  /** Active row (defaults to the first "New session" row; used for static state) */
  activeKey?: string
  /** Offline: disable command rows and show the reason (states) */
  offline?: boolean
  /** P5: muted reason line below the Commands header while offline (omit to hide) */
  offlineReason?: string
  /** P5: show only the first N sessions when query is empty (design: 4 recent); search all sessions when querying. Omit to list all */
  recentLimit?: number
  /** A-3: body-match group (supplied by host after searching body text on the selected device; omit to hide) */
  body?: PiPaletteBodySection
  searchDeviceId?: string | null
  searchTools?: ReactNode
  moreSessions?: ReactNode
  filtered?: boolean
  /** A-3: notify host on query changes (used to run body search; internal filtering still uses local query) */
  onQueryChange?: (query: string) => void
  /** P4 interactive: execute a row (Enter / click). Caller decides whether to close afterward (usually onOpenChange(false) then run) */
  onRun?: (row: PiPaletteRun) => void
  /** P4 interactive: focus target on close (defaults to element focused before opening, design §4.7 "command palette") */
  returnFocus?: PiReturnFocus
}

interface RowProps {
  id?: string
  session?: boolean
  keyPeek?: boolean
  variant: CVariant
  icon: ReactNode
  label: ReactNode
  /** Second-line muted label (group name on phone session rows, avoiding squeezing the title) */
  subtitle?: ReactNode
  trailing?: ReactNode
  active?: boolean
  disabled?: boolean
  /** P4 interactive: hover moves active row; mousedown keeps focus on search input; click executes */
  onPointerMove?: () => void
  onClick?: () => void
}

function Row({ id, session, keyPeek, variant, icon, label, subtitle, trailing, active, disabled, onPointerMove, onClick }: RowProps) {
  const phone = variant === "phone"
  const interactive = onClick != null
  return (
    <div
      id={id}
      role="option"
      aria-selected={active || undefined}
      aria-disabled={disabled || undefined}
      data-active={active ? "" : undefined}
      data-pi-palette-session={session ? "" : undefined}
      data-key-peek={keyPeek && active ? "" : undefined}
      className={cn(
        "flex min-w-0 shrink-0 items-center select-none",
        phone
          ? cn("mx-1 gap-3 rounded-[12px] px-3 text-[15px]", subtitle != null ? "min-h-[56px] py-1.5" : "h-12")
          : cn("mx-2.5 gap-2.5 rounded-[10px] pr-2 pl-[7px] text-(length:--cw-text-md)", subtitle != null ? "min-h-[46px] py-1" : "h-8"),
        active ? "bg-(--cw-palette-row-selected)" : interactive ? undefined : "hover:bg-(--cw-palette-row-selected)",
        disabled ? "text-(--cw-text-4)" : "text-(--cw-text)",
      )}
      onMouseDown={interactive ? (event) => event.preventDefault() : undefined}
      onPointerMove={onPointerMove}
      onClick={interactive && !disabled ? onClick : undefined}
    >
      <span
        className={cn(
          "flex shrink-0 items-center justify-center text-(--cw-text-2) [&>svg]:stroke-[1.5]",
          phone ? "size-5 [&>svg]:size-[18px]" : "size-4 [&>svg]:size-[15px]",
        )}
      >
        {icon}
      </span>
      {subtitle != null ? (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="min-w-0 truncate leading-5">{label}</span>
          <span className={cn("min-w-0 truncate text-[13px] leading-[18px]", C_SECONDARY)}>{subtitle}</span>
        </span>
      ) : (
        <span className="min-w-0 flex-1 truncate">{label}</span>
      )}
      {trailing != null && <span className={cn("ml-3 flex shrink-0 items-center", session && "max-w-[40%]")}>{trailing}</span>}
    </div>
  )
}

function BodySource({ hit }: { hit: PiPaletteBodyHitView }) {
  return (
    <span className="flex min-w-0 items-baseline gap-1 text-(length:--cw-text-sm) text-(--cw-text-2)">
      <span className="truncate">{hit.group}</span>
      <span className="shrink-0">· {contentResultCount(hit.matchCount)}</span>
    </span>
  )
}

function GroupTitle({ variant, children }: { variant: CVariant; children: ReactNode }) {
  return (
    <div
      role="presentation"
      className={cn(
        // Group title readability: --cw-pi-text-secondary is 5.2:1 on phone white sheet; desktop panel bg is darker (secondary is 4.47:1), so use --cw-text-2
        "flex shrink-0 items-center select-none",
        variant === "phone" ? C_SECONDARY : "text-(--cw-text-2)",
        variant === "phone" ? "h-8 px-4 text-[13px]" : "h-6 px-[19px] text-(length:--cw-text-sm)",
      )}
    >
      {children}
    </div>
  )
}

/** Trailing keycaps (only shortcuts that trigger in the browser; single source PI_SHORTCUT_KEYS; static gallery renders mac to match frozen baseline) */
function keysOf(c: PaletteCommand, platform: PiPlatform): string[] | undefined {
  return paletteKeysOf(c.key, platform) ?? c.keys
}

/** Let keycaps grow to fit text: kit keycaps are 17x17 squares fit only for single glyphs like ⌘/⇧; Windows/Linux Ctrl and Shift would overflow and overlap */
const KEYCAPS_FIT = "[&>kbd]:w-auto [&>kbd]:min-w-[17px] [&>kbd]:px-[4px]"

/** List body (shared by desktop card and phone sheet; static state) */
/** Offline reason: muted line below the Commands group header */
function OfflineReason({ variant, children }: { variant: CVariant; children: ReactNode }) {
  return (
    <div role="note" className={cn("flex shrink-0 items-center", variant === "phone" ? "min-h-8 px-4 text-[13px]" : "min-h-6 px-[19px] text-(length:--cw-text-sm)", C_SECONDARY)}>
      {children}
    </div>
  )
}

/** Status line for the body-match group (searching / error / partial results, etc.; styled separately from session rows) */
function BodyNote({ variant, children }: { variant: CVariant; children: ReactNode }) {
  return (
    <div className={cn("flex shrink-0 items-center", variant === "phone" ? "min-h-8 px-4 text-[13px]" : "min-h-6 px-[19px] text-(length:--cw-text-sm)", C_SECONDARY)}>
      {children}
    </div>
  )
}

function PaletteList({ variant, commands, sessions: allSessions, activeKey, offline, offlineReason, recentLimit, body }: PiCommandPaletteProps) {
  const phone = variant === "phone"
  const active = activeKey ?? commands[0]?.key
  const sessions = recentLimit != null ? allSessions.slice(0, recentLimit) : allSessions
  // §4.7: mark the active row with aria-activedescendant (on the input when interactive; on the listbox here in static mode)
  const base = useId()
  const rowId = (key: string) => `${base}-palette-${key}`
  return (
    <div role="listbox" aria-label={t("Commands and sessions")} aria-activedescendant={active ? rowId(active) : undefined} tabIndex={-1} className="flex flex-col">
      <GroupTitle variant={variant}>{t("Commands")}</GroupTitle>
      {offline && offlineReason && <OfflineReason variant={variant}>{offlineReason}</OfflineReason>}
      {commands.map((c) => {
        const keys = keysOf(c, "mac")
        return (
          <Row
            key={c.key}
            id={rowId(c.key)}
            variant={variant}
            icon={ICON[c.icon]}
            label={c.label}
            active={c.key === active}
            disabled={paletteCommandDisabled(c.key, !!offline)}
            trailing={!phone && keys ? <KeycapGroup keys={keys} className={KEYCAPS_FIT} /> : undefined}
          />
        )
      })}
      <div className={phone ? "mt-2" : "mt-[9px]"}>
        <GroupTitle variant={variant}>{t("Sessions")}</GroupTitle>
        {sessions.map((s) => (
          <Row
            key={s.id}
            id={rowId(s.id)}
            variant={variant}
            icon={<PiRowMarker kind={s.marker} />}
            label={s.title}
            active={s.id === active}
            subtitle={phone ? s.group : undefined}
            trailing={
              // secondary is only 4.47 on --cw-palette-bg; desktop uses --cw-text-2 (§4.6 D-03, R2-C-01)
              phone ? undefined : <span className="truncate text-(length:--cw-text-sm) text-(--cw-text-2)">{s.group}</span>
            }
          />
        ))}
      </div>
      {body ? (
        <div className={phone ? "mt-2" : "mt-[9px]"}>
          <GroupTitle variant={variant}>{body.label}</GroupTitle>
          {body.hits.map((hit) => (
            <Row
              key={hit.id}
              id={rowId(`body-${hit.id}`)}
              variant={variant}
              icon={<PiRowMarker kind="idle" />}
              label={hit.title}
              active={`body-${hit.id}` === active}
              subtitle={hit.snippet || undefined}
              trailing={phone ? undefined : <BodySource hit={hit} />}
            />
          ))}
          {body.note ? <BodyNote variant={variant}>{body.note}</BodyNote> : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * Command palette (G01 G07 B14): opened via ⌘K. Search row (left gray pill "Commands x") -> "Commands" group (trailing keycaps for browser-supported shortcuts)
 * -> "Sessions" group (4 recent, leading status marker + trailing muted group) -> bottom shortcut hints.
 * Desktop: dimmed backdrop, 680px card, top 120px, radius 16, --cw-palette-bg (layout modeled on ch1/ActionsPalette, custom two-group split for Pi).
 * Phone: full-height PiSheet, top search input, 48px rows, no keycaps or shortcut footer.
 * P4 interactive (design §4.7 focus table "command palette"): desktop uses PiOverlay (focus enters input, trapped, Esc closes only palette, restores prior focus),
 * up/down sets aria-activedescendant (skipping disabled rows), Enter runs; phone uses full-height PiSheet closed by Cancel.
 */
export function PiCommandPalette(props: PiCommandPaletteProps) {
  const isStatic = usePiStatic(props.static)
  const { variant, open } = props
  if (!isStatic) return <PaletteInteractive {...props} />
  if (open === false) return null
  if (variant === "phone") {
    return (
      <PiSheet static size="full" label={t("Command palette")} bodyClassName="px-2 pb-2">
        <div className="mx-2 mb-2 flex h-11 shrink-0 items-center gap-2 rounded-[14px] bg-(--cw-chip-bg) px-3 text-[16px] text-(--cw-text-4)">
          <Search aria-hidden strokeWidth={1.5} className="size-[18px] shrink-0" />
          <span className="min-w-0 flex-1 truncate">{t("Search commands and sessions…")}</span>
          <span className="text-[15px] text-(--cw-text-2)">{t("Cancel")}</span>
        </div>
        <PaletteList {...props} />
      </PiSheet>
    )
  }
  return (
    <div data-slot="pi-command-palette" className="absolute inset-0 z-(--cw-pi-z-modal)">
      <div aria-hidden className="absolute inset-0 bg-(--cw-overlay)" />
      <div role="dialog" aria-modal="true" aria-label={t("Command palette")} className={PALETTE_CARD}>
        <div className="flex h-12 items-center border-b border-solid border-(--cw-border) px-4">
          <Search aria-hidden strokeWidth={1.5} className="mr-2.5 size-4 shrink-0 text-(--cw-text-4)" />
          <span className="min-w-0 flex-1 truncate text-[17px] leading-none text-(--cw-text-4)">{t("Search commands and sessions…")}</span>
        </div>
        <div className="pt-2 pb-2">
          <PaletteList {...props} />
        </div>
      </div>
    </div>
  )
}

const PALETTE_CARD =
  "absolute top-[120px] left-1/2 w-(--cw-palette-w) -translate-x-1/2 overflow-hidden rounded-(--cw-radius-palette) bg-(--cw-palette-bg) shadow-(--cw-shadow-palette)"

/** Interactive palette: search filtering, up/down / Enter, desktop PiOverlay, phone full-height PiSheet */
function PaletteInteractive({ variant, commands, sessions, offline, offlineReason, recentLimit, body, searchDeviceId, searchTools, moreSessions, filtered, onQueryChange, open, onOpenChange, onRun, returnFocus }: PiCommandPaletteProps) {
  const phone = variant === "phone"
  const base = useId()
  const listId = `${base}-list`
  const rowId = (key: string) => `${base}-palette-${key}`
  const [query, setQuery] = useState("")
  const [platform] = useState(() => piPlatformOf(typeof navigator === "undefined" ? null : navigator))
  const shownCommands = commands.filter((c) => paletteMatches(query, c.label))
  // Empty query: recentLimit most recent; non-empty query: search across all sessions
  const shownSessions = query.trim() || recentLimit == null
    ? filtered ? sessions : sessions.filter((s) => paletteMatches(query, s.title, s.group))
    : sessions.slice(0, recentLimit)
  const shownBodyHits = body?.hits ?? []
  const rows: { id: string; run: PiPaletteRun; disabled: boolean }[] = [
    ...shownCommands.map((c) => ({ id: rowId(c.key), run: { kind: "command" as const, key: c.key }, disabled: paletteCommandDisabled(c.key, !!offline) })),
    ...shownSessions.map((s) => ({ id: rowId(s.id), run: { kind: "session" as const, id: s.id }, disabled: false })),
    ...shownBodyHits.map((hit) => ({ id: rowId(`body-${hit.id}`), run: { kind: "bodyHit" as const, id: hit.id }, disabled: false })),
  ]
  const scrollRef = useRef<HTMLDivElement>(null)
  const nav = useSearchNavigation(rows, query, searchDeviceId ?? null, scrollRef)
  const activeRow = rows[nav.active]
  const { keyPeek } = nav
  const run = (index: number) => {
    const row = rows[index]
    if (!row || row.disabled) return
    onRun?.(row.run)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (nav.move(event)) return
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault()
      run(nav.active)
    }
  }
  const rowEvents = (index: number) => ({
    onPointerMove: () => {
      const row = rows[index]
      if (row && !row.disabled) nav.point(row.id)
    },
    onClick: () => run(index),
  })
  const field = useSearchInput(query, next => {
    setQuery(next)
    onQueryChange?.(next)
  })
  const input = (
    <input
      type="text"
      role="combobox"
      aria-label={t("Search commands and sessions")}
      aria-expanded="true"
      aria-controls={listId}
      aria-autocomplete="list"
      aria-activedescendant={activeRow?.id}
      placeholder={t("Search commands and sessions…")}
      autoComplete="off"
      spellCheck={false}
      {...field}
      onBlur={nav.blur}
      onKeyDown={onKeyDown}
      className={cn(
        // Fill search row height (phone 44, desktop 48) for >= 44px hit target (§4.4)
        "min-w-0 flex-1 self-stretch border-0 bg-transparent p-0 text-(--cw-text) outline-none placeholder:text-(--cw-text-4)",
        phone ? "text-[16px]" : "text-[17px] leading-none",
      )}
    />
  )
  const list = (
    <div role="listbox" id={listId} aria-label={t("Commands and sessions")} className="flex flex-col">
      {rows.length === 0 && !body && !searchTools && (
        <div className={cn("px-4 py-2", phone ? "text-[15px]" : "text-(length:--cw-text-md)", C_SECONDARY)}>{t("No matching commands or sessions")}</div>
      )}
      {shownCommands.length > 0 && <GroupTitle variant={variant}>{t("Commands")}</GroupTitle>}
      {shownCommands.length > 0 && offline && offlineReason && <OfflineReason variant={variant}>{offlineReason}</OfflineReason>}
      {shownCommands.map((c, i) => {
        const keys = keysOf(c, platform)
        return (
          <Row
            key={c.key}
            id={rowId(c.key)}
            variant={variant}
            icon={ICON[c.icon]}
            label={c.label}
            active={i === nav.active}
            disabled={paletteCommandDisabled(c.key, !!offline)}
            trailing={!phone && keys ? <KeycapGroup keys={keys} className={KEYCAPS_FIT} /> : undefined}
            {...rowEvents(i)}
          />
        )
      })}
      {shownSessions.length > 0 && (
        <div className={shownCommands.length > 0 ? (phone ? "mt-2" : "mt-[9px]") : undefined}>
          <GroupTitle variant={variant}>{t("Sessions")}</GroupTitle>
          {shownSessions.map((s, j) => {
            const i = shownCommands.length + j
            return (
              <Row
                key={s.id}
                id={rowId(s.id)}
                variant={variant}
                icon={<PiRowMarker kind={s.marker} />}
                label={s.title}
                session keyPeek={keyPeek}
                active={i === nav.active}
                subtitle={phone ? s.group : undefined}
                trailing={phone ? undefined : <span className="truncate text-(length:--cw-text-sm) text-(--cw-text-2)">{s.group}</span>}
                {...rowEvents(i)}
              />
            )
          })}
        </div>
      )}
      {body ? (
        <div className={phone ? "mt-2" : "mt-[9px]"}>
          <GroupTitle variant={variant}>{body.label}</GroupTitle>
          {shownBodyHits.map((hit, j) => {
            const i = shownCommands.length + shownSessions.length + j
            return (
              <Row
                key={hit.id}
                id={rowId(`body-${hit.id}`)}
                variant={variant}
                icon={<PiRowMarker kind="idle" />}
                label={hit.title}
                session keyPeek={keyPeek}
                active={i === nav.active}
                subtitle={hit.snippet ? <SearchSnippet text={hit.snippet} query={query} /> : undefined}
                trailing={phone ? undefined : <BodySource hit={hit} />}
                {...rowEvents(i)}
              />
            )
          })}
          {body.note ? <BodyNote variant={variant}>{body.note}</BodyNote> : null}
        </div>
      ) : null}
    </div>
  )
  if (phone) {
    return (
      <PiSheet open={open} onOpenChange={onOpenChange} returnFocus={returnFocus} size="full" label={t("Command palette")} bodyClassName="flex flex-col overflow-y-hidden px-2 pb-2">
        <div className="mx-2 mb-2 flex h-11 shrink-0 items-center gap-2 rounded-[14px] bg-(--cw-chip-bg) px-3">
          <Search aria-hidden strokeWidth={1.5} className="size-[18px] shrink-0 text-(--cw-text-4)" />
          {input}
          <Dialog.Close asChild>
            <button type="button" className="relative text-[15px] text-(--cw-text-2) after:absolute after:-inset-x-2 after:-inset-y-3 after:content-['']">{t("Cancel")}</button>
          </Dialog.Close>
        </div>
        <div ref={scrollRef} className="min-h-0 scroll-py-2 overflow-y-auto overscroll-contain">
          {searchTools}
          {list}
          {moreSessions}
        </div>
      </PiSheet>
    )
  }
  return (
    <PiOverlay
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      label={t("Command palette")}
      focus="dialog"
      layerData={{ "data-slot": "pi-command-palette" }}
      className={cn(PALETTE_CARD, "top-[clamp(12px,100%_-_552px,120px)] flex max-h-[calc(100%_-_24px)] max-w-[calc(100%_-_24px)] flex-col")}
    >
      <div className="flex h-12 shrink-0 items-center border-b border-solid border-(--cw-border) px-4 focus-within:border-(--cw-pi-field-focus-border)">
        <Search aria-hidden strokeWidth={1.5} className="mr-2.5 size-4 shrink-0 text-(--cw-text-4)" />
        {input}
      </div>
      <div ref={scrollRef} className="min-h-0 max-h-[480px] scroll-py-2 overflow-y-auto overscroll-contain pt-2 pb-2 [scrollbar-width:none]">
        {searchTools}
        {list}
        {moreSessions}
      </div>
    </PiOverlay>
  )
}
