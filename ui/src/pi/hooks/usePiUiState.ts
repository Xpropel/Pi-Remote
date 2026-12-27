import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { SessionIntent } from "../model/sessionActions.ts"
import type { PiBlockedBy } from "@/pi/model/composerButton"
import { DEFAULT_PI_PREFS, LEGACY_STYLE_KEY, LEGACY_THEME_KEY, migratePiPrefs, persistPiPrefs, PI_PREFS_KEY, setPiPref, storedThemeOf, type PiPrefs, type PiThemePref } from "@/pi/model/prefs"

/*
 * Local UI state for the new shell (plan §7.0, P5.3; replaces shell/shellStore.ts, removed in P7).
 * Called once in PiApp (survives desktop / phone switches); passed to all containers via PiContainerProps ui / act.
 * Persisted to localStorage: only sidebar expanded / rail, right pane view, "More N" expanded groups (key pi_remote_pi_ui),
 * and display prefs (PI_PREFS_KEY in model/prefs.ts, migrated from legacy key on first read). Rest is in-session, cleared on reload.
 * Cross-tab pref updates (storage event): adopt theme only (P6.4, checklist D2); adopted theme is not written back (see adoptedTheme in usePiUiState).
 * Dev gallery #/live uses seed with persist: false (no storage read/write, stable L2 snapshots).
 * Contract owned by p5-base (R2/p5-lanes.md §2): lanes only read and call act; request new fields or actions via lane-requests.
 */

/** Main view: session / new session / settings / inbox (global pending list in design D §1) */
export type PiView = "session" | "new" | "settings" | "inbox"

/** Current view of right pane (desktop) / pushed page (phone) */
export type PiPaneView = "changes" | "terminal" | "shell" | "file"

/** Open state of menu, sheet, or dialog: id carries lane prefix ("a:session-menu", "c:model"); arg is target (session id, file path, ...) */
export interface PiUiOverlay {
  id: string
  arg?: string
  session?: SessionIntent
}

export interface PiUi {
  view: PiView
  /** Desktop sidebar (Cmd+B); persisted */
  sidebar: "expanded" | "rail"
  /** Right pane / pushed page; null = closed. Persisted (reopens last view after reload) */
  pane: PiPaneView | null
  /** Current file path in file view (when pane = "file") */
  file: string | null
  /** Command palette (Cmd+K opens only this, D-01) */
  paletteOpen: boolean
  /** Phone: session list page / conversation page */
  phonePage: "list" | "chat"
  /** One deliberate computer choice, consumed after reaching its list.
   * Device Center temporarily unmounts the phone navigation hook. */
  phoneListDevice?: string
  /** Sidebar search: null = inactive; "" = search box just opened */
  search: string | null
  /** Anchored menus and popover panel above tray (desktop) */
  menu: PiUiOverlay | null
  /** Phone sheet (PiPhonePage sheet slot; dialogs at 390px are also sheets) */
  sheet: PiUiOverlay | null
  /** Desktop dialog (PiDesktopShell overlay slot) */
  dialog: PiUiOverlay | null
  /** Expanded "More N" groups (sidebarGroupKey in model/sidebarGroups.ts); persisted; cleared when grouping changes */
  expanded: readonly string[]
  /** Display options and settings prefs; persisted */
  prefs: PiPrefs
  /** "approval" when an answerable approval card exists: written by ApprovalContainer (b), read by ComposerContainer (c) (D-08) */
  blockedBy: PiBlockedBy
  /** Device selector hub (initial screen after login / manual open; not persisted, false in static gallery) */
  deviceHub: boolean
  /** After entering settings from device hub, restore back to device hub on close (in-memory only, pure transition) */
  returnToHub?: boolean
}

/** Initial state (seed for #/live): prefs may be partial, remaining fields use defaults */
export type PiUiSeed = Partial<Omit<PiUi, "prefs">> & { prefs?: Partial<PiPrefs> }

export interface PiUiActions {
  /** Return to session view (caller calls relay.selectRoom / selectListedSession); phone switches to conversation page */
  openSession(): void
  clearSessionViews(): void
  /** Close settings and return where user came from (device hub if entered from there, otherwise session view) */
  closeSettings?(): void
  /** New session (Shift+Cmd+O): close right pane, phone leaves list page */
  newSession(): void
  /** Settings (Cmd+,) */
  openSettings(): void
  /** Inbox (design D §1: entered via sidebar "Pending" row) */
  openInbox(): void
  /** Open post-login device selector hub */
  openDeviceHub(): void
  /** Close device selector hub and return to workspace */
  closeDeviceHub(): void
  setView(view: PiView): void
  /** ⌘B */
  toggleSidebar(): void
  setPane(pane: PiPaneView | null): void
  /** Cmd+.: when closed, opens last view (default changes); no-op outside session view */
  togglePane(): void
  /** Open file view */
  openFile(path: string): void
  setPaletteOpen(open: boolean): void
  setPhonePage(page: "list" | "chat", listDevice?: string): void
  setSearch(query: string | null): void
  openMenu(menu: PiUiOverlay): void
  closeMenu(): void
  openSheet(sheet: PiUiOverlay): void
  closeSheet(): void
  openDialog(dialog: PiUiOverlay): void
  closeDialog(): void
  /** "More N" / "Collapse" */
  toggleExpanded(groupKey: string): void
  /** Update pref; clears expanded when changing grouping (setPiPref clearExpanded) */
  setPref<K extends Exclude<keyof PiPrefs, "v">>(key: K, value: PiPrefs[K]): void
  setBlockedBy(blockedBy: PiBlockedBy): void
}

export const PI_UI_KEY = "pi_remote_pi_ui"

const DEFAULT_UI: PiUi = {
  view: "session",
  sidebar: "expanded",
  pane: null,
  file: null,
  paletteOpen: false,
  phonePage: "chat",
  search: null,
  menu: null,
  sheet: null,
  dialog: null,
  expanded: [],
  prefs: DEFAULT_PI_PREFS,
  blockedBy: null,
  deviceHub: false,
  returnToHub: false,
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage
  } catch {
    return null
  }
}

function read(key: string): string | null {
  try {
    return storage()?.getItem(key) ?? null
  } catch {
    return null
  }
}

function write(key: string, value: string) {
  try {
    storage()?.setItem(key, value)
  } catch {
    // Storage unavailable / quota exceeded: UI state stays page-local without throwing
  }
}

const PANES: readonly string[] = ["changes", "terminal", "shell", "file"]

/** Storage → persistable UI state fields; drop invalid fields individually */
function loadStored(): Partial<PiUi> {
  const out: Partial<PiUi> = { prefs: migratePiPrefs(read(PI_PREFS_KEY), read(LEGACY_STYLE_KEY), read(LEGACY_THEME_KEY)) }
  let raw: unknown = null
  try {
    raw = JSON.parse(read(PI_UI_KEY) ?? "null")
  } catch {
    raw = null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out
  const rec = raw as Record<string, unknown>
  if (rec.sidebar === "expanded" || rec.sidebar === "rail") out.sidebar = rec.sidebar
  if (rec.pane === null || (typeof rec.pane === "string" && PANES.includes(rec.pane))) out.pane = rec.pane as PiPaneView | null
  if (Array.isArray(rec.expanded)) out.expanded = rec.expanded.filter((k): k is string => typeof k === "string")
  return out
}

function initialUi(seed: PiUiSeed | undefined, persist: boolean): PiUi {
  const stored = persist ? loadStored() : {}
  const { prefs: seedPrefs, ...rest } = seed ?? {}
  const prefs = seedPrefs ? migratePiPrefs({ ...(stored.prefs ?? DEFAULT_PI_PREFS), ...seedPrefs }) : (stored.prefs ?? DEFAULT_PI_PREFS)
  return { ...DEFAULT_UI, ...stored, ...rest, prefs }
}

/**
 * UI state + actions. seed applies only on first render; persist (default true) reads/writes localStorage.
 * Returned act reference is stable and safe for dependency arrays.
 */
export function usePiUiState(options: { seed?: PiUiSeed; persist?: boolean; onPersistError?: () => void } = {}): [PiUi, PiUiActions] {
  const persist = options.persist ?? true
  const [ui, setUi] = useState<PiUi>(() => initialUi(options.seed, persist))
  const lastPane = useRef<PiPaneView>(ui.pane ?? "changes")
  useEffect(() => {
    if (ui.pane) lastPane.current = ui.pane
  }, [ui.pane])

  useEffect(() => {
    if (!persist) return
    write(PI_UI_KEY, JSON.stringify({ v: 1, sidebar: ui.sidebar, pane: ui.pane, expanded: ui.expanded }))
  }, [persist, ui.sidebar, ui.pane, ui.expanded])
  // Cross-tab pref change (storage event): adopt theme only (other prefs stay per-tab), and do not write back.
  // Other prefs in this tab may lag behind storage; writing back would clobber the other tab and cause an endless ping-pong (P6 review P6-R1-1).
  const adoptedTheme = useRef<PiThemePref | null>(null)
  const onPersistError = useRef(options.onPersistError)
  useLayoutEffect(() => { onPersistError.current = options.onPersistError }, [options.onPersistError])
  const lastPrefs = useRef<PiPrefs | null>(null)
  useEffect(() => {
    if (!persist) return
    const prev = lastPrefs.current
    const adopted = adoptedTheme.current
    lastPrefs.current = ui.prefs
    adoptedTheme.current = null
    const result = persistPiPrefs(storage(), prev, ui.prefs, adopted)
    if (!result.ok && prev) onPersistError.current?.()
  }, [persist, ui.prefs])
  useEffect(() => {
    if (!persist) return
    const onStorage = (event: StorageEvent) => {
      if (event.key !== PI_PREFS_KEY) return
      const theme = storedThemeOf(read(PI_PREFS_KEY))
      if (!theme) return
      adoptedTheme.current = theme
      setUi((cur) => (cur.prefs.theme === theme ? cur : { ...cur, prefs: setPiPref(cur.prefs, "theme", theme).prefs }))
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [persist])

  const act = useMemo<PiUiActions>(() => {
    const patch = (next: (cur: PiUi) => Partial<PiUi>) => setUi((cur) => ({ ...cur, ...next(cur) }))
    return {
      clearSessionViews: () => patch(() => ({
        phonePage: "list", phoneListDevice: undefined, pane: null, file: null, paletteOpen: false, search: null,
        dialog: null, menu: null, sheet: null,
      })),
      openSession: () =>
        patch(() => ({ view: "session", phonePage: "chat", deviceHub: false, returnToHub: false })),
      closeSettings: () =>
        patch((cur) => ({
          view: "session",
          phonePage: "chat",
          deviceHub: cur.view === "settings" && Boolean(cur.returnToHub),
          returnToHub: false,
        })),
      newSession: () =>
        patch(() => ({ view: "new", pane: null, phonePage: "chat", search: null, deviceHub: false, returnToHub: false })),
      openSettings: () =>
        patch((cur) => ({ view: "settings", pane: null, deviceHub: false, returnToHub: cur.deviceHub })),
      openInbox: () =>
        patch(() => ({ view: "inbox", pane: null, deviceHub: false, returnToHub: false })),
      openDeviceHub: () => patch(() => ({ deviceHub: true, returnToHub: false, menu: null, search: null })),
      closeDeviceHub: () => patch(() => ({ deviceHub: false, returnToHub: false })),
      setView: (view) => patch(() => ({ view })),
      // P13: shared sidebar (desktop / phone) collapse reads prefs.sidebarCollapsed;
      // keep legacy ui.sidebar too (for #/play stage); flip both together so Cmd+B visibly works.
      toggleSidebar: () =>
        patch((cur) => ({
          sidebar: cur.sidebar === "expanded" ? "rail" : "expanded",
          prefs: { ...cur.prefs, sidebarCollapsed: !cur.prefs.sidebarCollapsed },
        })),
      setPane: (pane) => patch(() => ({ pane })),
      togglePane: () => patch((cur) => (cur.view !== "session" ? {} : { pane: cur.pane ? null : lastPane.current })),
      openFile: (path) => patch(() => ({ pane: "file", file: path })),
      setPaletteOpen: (paletteOpen) => patch(() => (paletteOpen ? { paletteOpen: true, search: null } : { paletteOpen: false })),
      setPhonePage: (phonePage, listDevice) => patch(() => ({ phonePage, phoneListDevice: phonePage === "list" ? listDevice : undefined })),
      setSearch: (search) => patch(() => (search !== null ? { search, paletteOpen: false } : { search: null })),
      openMenu: (menu) => patch(() => ({ menu })),
      closeMenu: () => patch(() => ({ menu: null })),
      openSheet: (sheet) => patch(() => ({ sheet })),
      closeSheet: () => patch(() => ({ sheet: null })),
      openDialog: (dialog) => patch(() => ({ dialog })),
      closeDialog: () => patch(() => ({ dialog: null })),
      toggleExpanded: (groupKey) =>
        patch((cur) => ({ expanded: cur.expanded.includes(groupKey) ? cur.expanded.filter((k) => k !== groupKey) : [...cur.expanded, groupKey] })),
      setPref: (key, value) =>
        patch((cur) => {
          const { prefs, clearExpanded } = setPiPref(cur.prefs, key, value)
          return clearExpanded ? { prefs, expanded: [] } : { prefs }
        }),
      setBlockedBy: (blockedBy) => setUi((cur) => (cur.blockedBy === blockedBy ? cur : { ...cur, blockedBy })),
    }
  }, [])
  return [ui, act]
}
