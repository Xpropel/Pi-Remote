/*
 * Interactive widgets for lane a (#/play, R2/p4-lanes.md §4, §6 lane a): sidebar / phone list (session menu, title search, "N more"), top bar (hover card, phone title / ...),
 * lane-a phone sheets (session info, session menu, rename, delete, devices & pairing) and desktop dialogs (rename, delete confirmation, devices & pairing).
 * Gallery data only, no relay (replaced by real containers in P5). PlayApp.tsx only imports the exports below.
 *
 * Lane-a local state (search query, expanded groups, renames / deletes, menu target row) lives in this file's small store because PlayApp renders
 * lane-a slots (sidebar, top bar, sheets, dialogs) separately and they must share it. Shell state only stores which id is open in ui.sheet / ui.dialog.
 */
import { useEffect, useState, useSyncExternalStore, type KeyboardEvent } from "react"
import { cn } from "@/lib/utils"
import { Ellipsis } from "@/components/kit/icons"
import {
  ASearchField,
  ATextButton,
  PiDevicePairing,
  PiSearchResults,
  PiSessionInfoCard,
  PiSessionMenu,
  type PiSearchSection,
  type PiSessionMenuAction,
  type PiSessionMenuSession,
} from "@/components/pi/shell"
import {
  PiAccountFooter,
  PiButton,
  PiDialog,
  PiIconButton,
  PiSheet,
  PiSidebar,
  PiTopBar,
  piBaseName,
  type PiAttentionItem,
  type PiReturnFocus,
  type PiSessionRowData,
} from "@/components/pi/shared"
import { A_PAIR, A_SEARCH_QUERY } from "@/pi/dev/fixtures/gallery/a"
import {
  MOCK_ATTENTION,
  MOCK_BRANCH,
  MOCK_DEVICES,
  MOCK_LINK,
  MOCK_MODEL,
  MOCK_NOW,
  MOCK_SESSIONS,
  MOCK_THINKING_LEVEL,
  MOCK_USAGE,
  mockDevice,
  piAttentionOnOpen,
  piLinkSummary,
  piOtherAttentionCount,
  piSessionGroups,
  piSessionRow,
  type PiMockSession,
} from "@/pi/dev/fixtures/gallery/shared"
import { C_SHEET_DISPLAY_OPTIONS, PlayDisplayOptionsMenu } from "./c"
import type { PlayActions, PlaySlotProps, PlayUi } from "./state"

/* ======================= sheet / dialog ids (ui.sheet: phone; ui.dialog: desktop) ======================= */

/** Phone title tap: session info (design B06) */
export const A_SHEET_SESSION_INFO = "a:session-info"
/** Phone row long-press / chat top bar ...: session menu (design J07) */
export const A_SESSION_MENU = "a:session-menu"
/** Rename (G11): desktop PiDialog, phone full-height sheet */
export const A_RENAME = "a:rename"
/** Delete confirmation (G13): danger PiDialog, initial focus on Cancel */
export const A_DELETE = "a:delete"
/** Devices & pairing (C05): desktop PiDialog 560px, phone full-height sheet. Other lanes (settings "Pair new device...") open it via act.openDialog / openSheet */
export const A_PAIRING = "a:pairing"

/* ======================= lane-a store ======================= */

interface AState {
  /** Initial screen id used to seed this store (ui.screen) */
  screen: string | null
  /** Title search query; null = not searching */
  query: string | null
  /** Group keys whose "N more" row is expanded */
  expanded: string[]
  /** Renamed sessions */
  titles: Record<string, string>
  /** Deleted sessions */
  deleted: string[]
  /** Session targeted by menu / rename / delete, plus selector to restore focus on close (row, phone top bar ..., phone title) */
  target: { id: string; returnTo: string } | null
}

const EMPTY: AState = { screen: null, query: null, expanded: [], titles: {}, deleted: [], target: null }
let aState: AState = EMPTY
const aListeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  aListeners.add(listener)
  return () => {
    aListeners.delete(listener)
  }
}
const snapshot = () => aState

function setA(patch: Partial<AState> | ((cur: AState) => Partial<AState>)) {
  aState = { ...aState, ...(typeof patch === "function" ? patch(aState) : patch) }
  for (const listener of aListeners) listener()
}

/** Row selector inside the sidebar list (key = PiSidebar data-pi-row-key: Needs Attention rows use "attention:<id>") */
const rowSel = (key: string) => `[data-pi-sidebar] [data-pi-row-key="${key}"]`
const SEARCH_ROW = '[data-pi-sidebar] [data-pi-nav="search"]'
const SEARCH_INPUT = "[data-pi-search-field] input"
const PHONE_SEARCH_BTN = '[data-pi-topbar="phone-list"] button[aria-label="Search sessions"]'
const PHONE_MORE = '[data-pi-topbar="phone-chat"] [data-pi-session-more]'
const PHONE_TITLE = '[data-pi-topbar="phone-chat"] [data-pi-focus-fallback]'

/** Lane-a initial seed (shell portion lives in presets-a.ts): search screen starts with query, session-menu targets r-s4 */
function initialA(screen: string): AState {
  return {
    ...EMPTY,
    screen,
    query: screen === "session-search" ? A_SEARCH_QUERY : null,
    target: screen === "session-menu" ? { id: "r-s4", returnTo: rowSel("r-s4") } : null,
  }
}

function useA(screen: string): AState {
  const a = useSyncExternalStore(subscribe, snapshot, snapshot)
  // Initialize once on mount for the active preset (first slot to run initializes; others see screen matches and skip).
  // ui.screen is fixed for the page lifetime (usePlayUi reads it only on mount); ui-interact opens a fresh page per case
  useEffect(() => {
    if (aState.screen !== screen) setA(initialA(screen))
  }, [screen])
  return a
}

const pick = (selector: string) => document.querySelector<HTMLElement>(selector)
/** Restore focus to the element saved in store on dialog / sheet close; if removed (row deleted), PiOverlay falls back to the top bar title */
const returnToTarget: PiReturnFocus = () => (aState.target ? pick(aState.target.returnTo) : null)
/** Focus selector on next animation frame (after React commits DOM changes) */
const focusSoon = (selector: string) => requestAnimationFrame(() => pick(selector)?.focus())

/* ======================= Data (gallery mock + renames / deletes) ======================= */

function sessionsOf(a: AState): PiMockSession[] {
  return MOCK_SESSIONS.filter((x) => !a.deleted.includes(x.id)).map((x) => (a.titles[x.id] ? { ...x, title: a.titles[x.id] } : x))
}

function attentionOf(a: AState): PiAttentionItem[] {
  return MOCK_ATTENTION.filter((x) => !a.deleted.includes(x.roomId)).map((x) => (a.titles[x.roomId] ? { ...x, title: a.titles[x.roomId] } : x))
}

function sessionOf(id: string): PiMockSession | undefined {
  return MOCK_SESSIONS.find((x) => x.id === id)
}

function titleOf(id: string, a: AState): string {
  return a.titles[id] ?? sessionOf(id)?.title ?? id
}

/** Fields required by session menu; active session cannot be deleted (design G13), actions disabled while pi is busy */
function menuSessionOf(id: string, a: AState, ui: PlayUi): PiSessionMenuSession | null {
  const s = sessionOf(id)
  if (!s || a.deleted.includes(id)) return null
  return {
    title: titleOf(id, a),
    messageCount: s.messageCount,
    sessionId: s.sessionId,
    openable: s.openable,
    current: ui.view === "session" && ui.roomId === id,
    busy: s.busy,
  }
}

function head(roomId: string, a: AState) {
  const s = sessionOf(roomId)
  const device = mockDevice(s?.deviceId)
  return { session: s, device, title: titleOf(roomId, a), platform: device?.platform }
}

function infoCard(roomId: string, variant: "desktop" | "phone", a: AState) {
  const { session, device, title } = head(roomId, a)
  return (
    <PiSessionInfoCard
      variant={variant}
      title={title}
      device={device ?? MOCK_DEVICES[0]}
      branch={MOCK_BRANCH}
      cwd={session?.cwd ?? ""}
      model={`${MOCK_MODEL.name} · ${MOCK_THINKING_LEVEL}`}
      usage={MOCK_USAGE}
      sessionId={session?.sessionId ?? roomId}
    />
  )
}

/** Title search (local filter over title / firstMessage, same sort as list: online first, then recent activity). Body search (search_session_bodies) belongs to P5 */
function titleMatches(query: string, a: AState): PiSessionRowData[] {
  const q = query.trim()
  if (!q) return []
  const needle = q.toLowerCase()
  const attention = attentionOf(a)
  return sessionsOf(a)
    .filter((x) => x.title.toLowerCase().includes(needle) || (x.firstMessage ?? "").toLowerCase().includes(needle))
    .sort((p, r) => Number(r.online) - Number(p.online) || r.updatedAt - p.updatedAt)
    .map((x) => ({ ...piSessionRow(x, MOCK_NOW, attention), highlight: q }))
}

/* ======================= Actions ======================= */

function enterSearch() {
  setA((cur) => ({ query: cur.query ?? "" }))
  // Already searching: clicking Search row / button returns focus to input (autoFocus handles initial entry)
  focusSoon(SEARCH_INPUT)
}

function exitSearch(focusTo: string | null) {
  setA({ query: null })
  if (focusTo) focusSoon(focusTo)
}

function toggleMore(key: string) {
  setA((cur) => ({ expanded: cur.expanded.includes(key) ? cur.expanded.filter((k) => k !== key) : [...cur.expanded, key] }))
}

function openPhoneMenu(id: string, returnTo: string, act: PlayActions) {
  setA({ target: { id, returnTo } })
  act.openSheet(A_SESSION_MENU)
}

/**
 * Session menu item selected. Desktop menu closes itself via Radix (focus returns to row / ...); phone closes session menu sheet before opening the next one.
 * Rename / delete open lane-a dialogs (sheets on phone), restoring focus to returnTo on close (falls back to top bar title if row was deleted).
 */
function onMenuAction(action: PiSessionMenuAction, id: string, returnTo: string, variant: "desktop" | "phone", act: PlayActions) {
  const phone = variant === "phone"
  setA({ target: { id, returnTo } })
  if (phone) act.closeSheet()
  switch (action) {
    case "open":
      act.openSession(id)
      return
    case "rename":
      if (phone) act.openSheet(A_RENAME)
      else act.openDialog(A_RENAME)
      return
    case "delete":
      if (phone) act.openSheet(A_DELETE)
      else act.openDialog(A_DELETE)
      return
    case "copy-id":
      // No-op without clipboard permission (file://, headless browser)
      void navigator.clipboard?.writeText(sessionOf(id)?.sessionId ?? id).catch(() => undefined)
      return
    default:
      // Fork / clone / export / new tab / session tree / compact: dialogs and commands live outside lane a (wired to relay in P5); just close menu
      return
  }
}

/* ======================= Slot: sidebar / phone list ======================= */

function SearchBody({ a, act, variant, selectedId }: { a: AState; act: PlayActions; variant: "desktop" | "phone"; selectedId?: string }) {
  const phone = variant === "phone"
  const query = a.query ?? ""
  const rows = titleMatches(query, a)
  const sections: PiSearchSection[] = rows.length ? [{ key: "title", label: `Title matches ${rows.length}`, rows }] : []
  const open = (row: PiSessionRowData) => {
    exitSearch(null)
    act.openSession(row.id)
  }
  return (
    <>
      {!phone && (
        <ASearchField
          variant="desktop"
          value={query}
          autoFocus
          onValueChange={(value) => setA({ query: value })}
          onClear={() => setA({ query: "" })}
          onEscape={() => exitSearch(SEARCH_ROW)}
          className="mt-1.5 mr-0.5 ml-0.5"
        />
      )}
      {sections.length > 0 ? (
        <PiSearchResults variant={variant} sections={sections} selectedId={selectedId} onOpenRow={open} />
      ) : query.trim() ? (
        // No results (design session-search states)
        <div data-pi-search-empty="" className={cn("flex flex-col items-start gap-1", phone ? "px-2 pt-4" : "px-1.5 pt-3")}>
          <p className={cn("m-0 text-(--cw-pi-text-secondary)", phone ? "text-[15px] leading-5" : "text-(length:--cw-text-sm) leading-(--cw-leading-sm)")}>
            No matching sessions
          </p>
          <ATextButton
            tone="link"
            touch={phone}
            className="-ml-1.5"
            onClick={() => {
              setA({ query: "" })
              // This block unmounts on clear: return focus to input for continued typing
              focusSoon(SEARCH_INPUT)
            }}
          >
            Clear search
          </ATextButton>
        </div>
      ) : null}
    </>
  )
}

/** Desktop sidebar (expanded / rail, toggled by Cmd+B) / phone list page body */
export function PlaySidebar({ ui, act, variant }: PlaySlotProps) {
  const a = useA(ui.screen)
  const phone = variant === "phone"
  const selectedId = ui.view === "session" ? ui.roomId : undefined
  const all = attentionOf(a)
  const attention = phone ? all : piAttentionOnOpen(selectedId, all)
  const searching = a.query != null
  return (
    <PiSidebar
      variant={phone ? "phone" : ui.sidebar}
      groups={piSessionGroups({ sessions: sessionsOf(a), attention, expanded: a.expanded })}
      attention={attention}
      selectedId={selectedId}
      navSelected={ui.view === "new" ? "new" : searching && !phone ? "search" : null}
      body={searching ? <SearchBody a={a} act={act} variant={variant} selectedId={selectedId} /> : undefined}
      footerPressed={ui.view === "settings" ? "settings" : undefined}
      link={piLinkSummary(MOCK_LINK)}
      now={MOCK_NOW}
      devices={MOCK_DEVICES}
      onNewSession={act.newSession}
      onSearch={() => {
        // Clicking search while collapsed to rail expands the sidebar first
        if (!phone && ui.sidebar === "rail") act.toggleSidebar()
        enterSearch()
      }}
      onToggleSidebar={act.toggleSidebar}
      onOpenSettings={act.openSettings}
      // Account-area sliders -> display options (content owned by lane c; phone opens a sheet from PlayPhoneFooter)
      optionsMenu={phone ? undefined : <PlayDisplayOptionsMenu ui={ui} act={act} variant="desktop" />}
      onOpenSession={(row) => {
        // "Device not connected" entries are not sessions
        if (row.platform == null) act.openSession(row.id)
      }}
      rowMenu={
        phone
          ? undefined
          : (row, key) => {
              const session = row.platform == null ? menuSessionOf(row.id, a, ui) : null
              if (!session) return null
              return <PiSessionMenu variant="desktop" session={session} onSelect={(action) => onMenuAction(action, row.id, rowSel(key), "desktop", act)} />
            }
      }
      onRowLongPress={
        phone
          ? (row, key) => {
              if (row.platform == null && menuSessionOf(row.id, a, ui)) openPhoneMenu(row.id, rowSel(key), act)
            }
          : undefined
      }
      onToggleMore={toggleMore}
    />
  )
}

/** Phone list page account footer (omitted during search, matching session-search 390) */
export function PlayPhoneFooter({ ui, act }: PlaySlotProps) {
  const a = useA(ui.screen)
  if (a.query != null) return null
  return (
    <PiAccountFooter
      link={piLinkSummary(MOCK_LINK)}
      variant="phone"
      pressed={ui.view === "settings" ? "settings" : ui.sheet === C_SHEET_DISPLAY_OPTIONS ? "options" : undefined}
      onOpenOptions={() => act.openSheet(C_SHEET_DISPLAY_OPTIONS)}
      onOpenSettings={act.openSettings}
    />
  )
}

/* ======================= Slot: top bar ======================= */

/** Top bar: desktop = title + hover card (Radix HoverCard) + split pane button (= Cmd+.); phone list (search button -> input + cancel) / chat page (<, title tap, ...) */
export function PlayTopBar({ ui, act, variant }: PlaySlotProps) {
  const a = useA(ui.screen)
  // session-info initial state: hover card opens immediately (follows hover normally afterward)
  const [card, setCard] = useState(ui.screen === "session-info")
  const h = head(ui.roomId, a)
  if (variant === "desktop") {
    return (
      <PiTopBar
        variant="desktop"
        title={h.title}
        platform={h.platform}
        hoverCard={infoCard(ui.roomId, "desktop", a)}
        hoverCardOpen={card}
        onHoverCardOpenChange={setCard}
        paneOpen={ui.pane != null}
        onTogglePane={act.togglePane}
      />
    )
  }
  if (ui.phonePage === "list") {
    if (a.query != null) {
      return (
        <PiTopBar
          variant="phone-list"
          search={
            <>
              <ASearchField
                variant="phone"
                value={a.query}
                autoFocus
                onValueChange={(value) => setA({ query: value })}
                onClear={() => setA({ query: "" })}
                onEscape={() => exitSearch(PHONE_SEARCH_BTN)}
              />
              <ATextButton touch className="text-[16px] text-(--cw-text)" onClick={() => exitSearch(PHONE_SEARCH_BTN)}>
                Cancel
              </ATextButton>
            </>
          }
        />
      )
    }
    return <PiTopBar variant="phone-list" onNewSession={act.newSession} onSearch={enterSearch} />
  }
  return (
    <PiTopBar
      variant="phone-chat"
      title={h.title}
      platform={h.platform}
      backCount={piOtherAttentionCount(ui.roomId, attentionOf(a), h.device?.id)}
      onBack={() => act.setPhonePage("list")}
      onTitleClick={() => act.openSheet(A_SHEET_SESSION_INFO)}
      // Top bar ...: session menu sheet for current session (design B04 / J07; "Copy working directory" omitted in mock, wired in P5)
      actions={<PiIconButton label="Session menu" icon={<Ellipsis />} data-pi-session-more="" onClick={() => openPhoneMenu(ui.roomId, PHONE_MORE, act)} />}
    />
  )
}

/* ======================= Rename / delete / pairing (shared by desktop dialog and phone sheet) ======================= */

const FIELD =
  "h-(--cw-pi-field-h) w-full min-w-0 rounded-(--cw-radius-input) border border-solid border-(--cw-border-strong) bg-(--cw-surface) px-2.5 text-(--cw-text) outline-none"

function viewportOf(variant: "desktop" | "phone") {
  return variant
}

/** Rename (G11): input + primary Save button, enabled only when trimmed value is non-empty; Enter saves. Focuses input, restores to row on close */
function RenameDialog({ variant, title, onSave, onClose }: { variant: "desktop" | "phone"; title: string; onSave: (title: string) => void; onClose: () => void }) {
  const [value, setValue] = useState(title)
  const phone = variant === "phone"
  const next = value.trim()
  const save = () => {
    if (next) onSave(next)
  }
  return (
    <PiDialog
      title="Rename session"
      viewport={viewportOf(variant)}
      width={360}
      returnFocus={returnToTarget}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      footer={
        <>
          <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : undefined} onClick={onClose}>
            Cancel
          </PiButton>
          <PiButton variant={variant} className={phone ? "flex-1" : undefined} disabled={!next} data-cw-id="pi-rename-save" onClick={save}>
            Save
          </PiButton>
        </>
      }
    >
      <input
        data-cw-id="pi-rename-input"
        aria-label="Session name"
        value={value}
        spellCheck={false}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          save()
        }}
        onFocus={(event) => event.currentTarget.select()}
        className={cn(FIELD, phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
      />
    </PiDialog>
  )
}

/** Delete confirmation (G13): danger dialog with initial focus on Cancel; after deletion row is gone so focus falls back to top bar title */
function DeleteDialog({ variant, id, a, onDelete, onClose }: { variant: "desktop" | "phone"; id: string; a: AState; onDelete: () => void; onClose: () => void }) {
  const phone = variant === "phone"
  const device = mockDevice(sessionOf(id)?.deviceId)
  const deviceName = device?.name ?? "this device"
  return (
    <PiDialog
      title="Delete session"
      danger
      viewport={viewportOf(variant)}
      width={360}
      returnFocus={returnToTarget}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      footer={
        <>
          <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : undefined} data-pi-autofocus="" onClick={onClose}>
            Cancel
          </PiButton>
          <PiButton variant={variant} className={phone ? "flex-1" : undefined} data-cw-id="pi-delete-confirm" onClick={onDelete}>
            Delete
          </PiButton>
        </>
      }
    >
      <p className={cn("m-0 text-(--cw-text-2)", phone ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-[19px]")}>
        {/* P9 B: gallery uses the new relay (session.purge) + device-with-trash copy; legacy relay / no-trash variants live in PiDeleteDialog */}
        "{titleOf(id, a)}" will be moved to Trash on {deviceName}, just like deleting in pi. Server records and copies will be cleared as well.
      </p>
    </PiDialog>
  )
}

/** Devices & pairing (C05) inside an interactive PiDialog: initial focus on Done (primary button), command platform tabs switchable */
function PairingDialog({ variant, onClose }: { variant: "desktop" | "phone"; onClose: () => void }) {
  const [platform, setPlatform] = useState<"unix" | "windows">("unix")
  const phone = variant === "phone"
  return (
    <PiDialog
      title="Devices & pairing"
      viewport={viewportOf(variant)}
      width={560}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      footer={
        <PiButton variant={variant} className={phone ? "w-full" : undefined} onClick={onClose}>
          Done
        </PiButton>
      }
    >
      <PiDevicePairing
        variant={variant}
        devices={MOCK_DEVICES}
        pair={A_PAIR}
        now={MOCK_NOW}
        commandPlatform={platform}
        onCommandPlatformChange={setPlatform}
      />
    </PiDialog>
  )
}

function renameTarget(title: string) {
  const id = aState.target?.id
  if (id) setA((cur) => ({ titles: { ...cur.titles, [id]: title } }))
}

function deleteTarget() {
  const id = aState.target?.id
  if (id) setA((cur) => ({ deleted: cur.deleted.includes(id) ? cur.deleted : [...cur.deleted, id] }))
}

/* ======================= Slot: phone sheets / desktop dialogs ======================= */

/** Lane-a phone sheets: session info (title tap), session menu (long press / top bar ...), rename, delete confirmation, devices & pairing */
export function PlayASheets({ ui, act }: PlaySlotProps) {
  const a = useA(ui.screen)
  const target = a.target
  if (ui.sheet === A_SHEET_SESSION_INFO) {
    return (
      <PiSheet
        title="Session info"
        onOpenChange={(open) => {
          if (!open) act.closeSheet()
        }}
        footer={
          <>
            <PiButton
              kind="outline"
              variant="phone"
              className="flex-1"
              onClick={() => {
                setA({ target: { id: ui.roomId, returnTo: PHONE_TITLE } })
                act.openSheet(A_RENAME)
              }}
            >
              Rename
            </PiButton>
            <PiButton variant="phone" className="flex-1" onClick={act.closeSheet}>
              Usage details
            </PiButton>
          </>
        }
      >
        {infoCard(ui.roomId, "phone", a)}
      </PiSheet>
    )
  }
  if (ui.sheet === A_SESSION_MENU && target) {
    const session = menuSessionOf(target.id, a, ui)
    const s = sessionOf(target.id)
    if (!session || !s) return null
    return (
      <PiSheet
        title={session.title}
        subtitle={`${mockDevice(s.deviceId)?.name ?? ""}/${piBaseName(s.cwd)} · ${session.messageCount} msgs`}
        returnFocus={returnToTarget}
        onOpenChange={(open) => {
          if (!open) act.closeSheet()
        }}
      >
        <PiSessionMenu variant="phone" session={session} onSelect={(action) => onMenuAction(action, target.id, target.returnTo, "phone", act)} />
      </PiSheet>
    )
  }
  if (ui.sheet === A_RENAME && target) {
    return (
      <RenameDialog
        variant="phone"
        title={titleOf(target.id, a)}
        onSave={(title) => {
          renameTarget(title)
          act.closeSheet()
        }}
        onClose={act.closeSheet}
      />
    )
  }
  if (ui.sheet === A_DELETE && target) {
    return (
      <DeleteDialog
        variant="phone"
        id={target.id}
        a={a}
        onDelete={() => {
          deleteTarget()
          act.closeSheet()
        }}
        onClose={act.closeSheet}
      />
    )
  }
  if (ui.sheet === A_PAIRING) return <PairingDialog variant="phone" onClose={act.closeSheet} />
  return null
}

/** Lane-a desktop dialogs: rename, delete confirmation, devices & pairing (portaled to body, --cw-pi-z-modal); renders nothing when closed */
export function PlayADialogs({ ui, act }: PlaySlotProps) {
  const a = useA(ui.screen)
  const target = a.target
  if (ui.dialog === A_RENAME && target) {
    return (
      <RenameDialog
        variant="desktop"
        title={titleOf(target.id, a)}
        onSave={(title) => {
          renameTarget(title)
          act.closeDialog()
        }}
        onClose={act.closeDialog}
      />
    )
  }
  if (ui.dialog === A_DELETE && target) {
    return (
      <DeleteDialog
        variant="desktop"
        id={target.id}
        a={a}
        onDelete={() => {
          deleteTarget()
          act.closeDialog()
        }}
        onClose={act.closeDialog}
      />
    )
  }
  if (ui.dialog === A_PAIRING) return <PairingDialog variant="desktop" onClose={act.closeDialog} />
  return null
}
