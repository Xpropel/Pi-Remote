import { useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import type { PiTheme } from "@/components/pi/shared/viewport"
import { MenuItem, MenuSurface } from "@/components/kit"
import { File, GitCompareArrows, SquareTerminal, Terminal } from "@/components/kit/icons"
import { changeTotalsOf, createChangesCache } from "@/components/pi/composer/sessionChanges"
import { MobileInboxPage, MobileNavShell, PI_MOBILE_METRICS, useMobileSidebarData, type MobileInboxGroup } from "@/pi/mobile"
import { PI_SIDEBAR_COPY, type PiSidebarActions, type PiSidebarSession } from "@/pi/sidebar"
import { useNow } from "@/pi/hooks/useNow"
import { useCommittedCallback } from "@/pi/hooks/useCommittedCallback"
import { watchAppVisibility } from "@/platform/appVisibility"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { filterSessionsByRetention } from "@/pi/model/settingsHost"
import { inboxViewOf, openInboxEntry, type InboxViewRow } from "@/pi/model/inboxView"
import {
  PiButton,
  PiCenteredState,
  PiEncryptionIcon,
  PiHomeIndicator,
  PiMark,
  PiPhonePage,
  PiSheet,
  PiSpinner,
  PiStatusBarPlaceholder,
  PiTopBar,
  piBaseName,
  usePiFrame,
  usePiStatic,
} from "@/components/pi/shared"
import { onSheetMenuKeyDown } from "@/components/pi/shared/sheetMenuKeys"
import { usePiPhoneNav, type PiPhoneNav } from "@/pi/hooks/usePiPhoneNav"
import { MobileLayerContext, useMobileLayers } from "@/pi/mobile/layers"
import { MobileListContext, useMobileListVisit } from "@/pi/mobile/listPosition"
import { openBodySearchHit } from "@/pi/hooks/useBodySearch"
import { bootInputOf, bootViewOf, connectingText, relayHostOf, type PiBootView } from "@/pi/model/boot"
import { isNativeApp } from "@/relay/relayEndpoint"
import { phonePageOf, type PiPhonePageKey } from "@/pi/model/phoneRoute"
import { openSessionRow } from "@/pi/model/sidebarSource"
import { PiLiveCapsule } from "@/components/pi/shell"
import { CommandPaletteContainer } from "./CommandPaletteContainer"
import { ComposerContainer, ComposerSheets } from "./ComposerContainer"
import { useDeviceOfflineExtras } from "./DeviceOfflineContainer"
import { DialogsContainer } from "./DialogsContainer"
import { DisplayOptionsSheet } from "./DisplayOptionsContainer"
import { LinkStatusContainer } from "./LinkStatusContainer"
import { NewSessionContainer } from "./NewSessionContainer"
import { resetNewSessionSelection } from "@/relay/newSessionState"
import { NoticeContainer } from "./NoticeContainer"
import { PairingContainer } from "./PairingContainer"
import { PaneContainer } from "./PaneContainer"
import { shellAccessOf } from "../model/shellAccess"
import { A_SESSION_INFO, SessionInfoSheet } from "./SessionInfoContainer"
import { useSessionHead } from "../hooks/useSessionHead"
import { selectedRow, sessionIntent } from "../model/sessionActions.ts"
import { A_SESSION_MENU, SessionMenuContainer } from "./SessionMenuContainer"
import { SettingsRoute } from "./SettingsRoute"
import { preloadSettingsPage } from "../settings/load"
import { TaskPanelContainer } from "./TaskPanelContainer"
import { ConversationView } from "./ConversationView"
import { openPiDialog, PI_UI_IDS, type PiAppProps, type PiContainerProps, type PiSessionExtras, type Relay } from "./types"
import { translate as __piT, tpl } from "../../i18n/index.ts"

/**
 * Mobile shell (plan P5.3, lane a; since P11 serves <=767 only, tablets >=768 use desktop shell, see shell/breakpoints.ts). Pages follow #/play shell split (R2/p5-lanes.md §3), resolved by phonePageOf in model/phoneRoute.ts:
 *   Pushed pages   New NewSessionContainer (c) | Settings SettingsRoute (c, independent mobile settings) | Terminal / Changes / File PaneContainer (b) |
 *                  Inbox PhoneInboxPage (MobileInboxPage layout, same data as desktop InboxContainer)
 *   List/chat      P11: managed by shared MobileNavShell (list default / drawer dual mode; P4 anchors kept in CursorMobileShell wrapper);
 *                  settings/new/pane still use PiPhonePage pushed pages; legacy SidebarContainer mobile branch and PhoneAccountFooter were removed in P11
 *   Chat body      Embedded PiPhonePage: status row LinkStatusContainer (a), body TranscriptContainer (b), dock ComposerContainer (c)
 *   Notices        Inline inside chat/new composer dock; bottom-anchored above safe area/dock on other mobile pages (no top notice banner)
 *   Sheet slot (shared): a: SessionMenuContainer, SessionInfoSheet, PairingContainer · b: TaskPanelContainer ·
 *                  c: ComposerSheets, DisplayOptionsSheet, CommandPaletteContainer, DialogsContainer
 * Shows list page on initial connect, when no devices exist, no session is open, or ui.phonePage === "list".
 * P6.1 (p6-base): both pages tag page="list" / "chat" (used for tablet >=768 centering in pi-theme.css, unused after P11 breakpoint change).
 * P6.2 (lane a): in interactive mode (product, #/live interactive / vp=device), usePiPhoneNav manages history stack (list <-> chat <-> pushed page, overlay sentinels,
 * 5s "Session unavailable" on deep links, 240ms transitions); static mode (gallery, #/live comparison) skips it, matching P5 rendering without touching history.
 * Lanes b / c do not edit this file; file slot requests in R2/lane-requests/p6-<lane>.md (since P6 owned by lane a, R2/p6-lanes.md).
 */
export function PhoneApp(props: PiAppProps & { theme?: PiTheme }) {
  return usePiStatic() ? <PhoneShell {...props} /> : <PhoneNavShell {...props} />
}

function useBootKind(relay: Relay) {
  const sessionCount = relay.sessionDirectory.sessions.length
  return bootViewOf(bootInputOf(relay, sessionCount)).kind
}

/**
 * Interactive mobile shell: navigation + transitions. A hidden marker follows the page (data-pi-phone-nav = current page); transition animation targets the page root before it
 * (usePiPhoneNav skips an intervening notice outlet);
 * no wrapper element: page root stays a direct child of PiRoot (so lightbox etc. put inert on background siblings at [data-pi-shell]).
 */
function PhoneNavShell(props: PiAppProps & { theme?: PiTheme }) {
  const { layers, register } = useMobileLayers()
  const listVisit = useMobileListVisit(props.relay.selectedDeviceId, props.relay.historyEpoch, props.ui.phoneListDevice)
  const { anchorRef, ...nav } = usePiPhoneNav(props, useBootKind(props.relay), layers)
  useEffect(() => {
    if (!props.relay.authed) return
    // Login may finish after the WebView has gone into the background.
    // Warm up once in the foreground, checking data saving at load time.
    let timer: number | undefined
    const unwatch = watchAppVisibility(visible => {
      if (!visible) {
        window.clearTimeout(timer)
        timer = undefined
        return
      }
      timer = window.setTimeout(() => {
        unwatch()
        preloadSettingsPage("phone")
      }, 900)
    })
    return () => {
      unwatch()
      window.clearTimeout(timer)
    }
  }, [props.relay.authed])
  return (
    <>
      <MobileLayerContext.Provider value={register}>
        <MobileListContext.Provider value={listVisit}>
          <PhoneShell {...props} nav={nav} />
        </MobileListContext.Provider>
      </MobileLayerContext.Provider>
      <span ref={anchorRef} hidden data-pi-phone-nav={nav.page} />
    </>
  )
}

/**
 * Mobile shell is self-contained and doesn't read --cw-*: safe areas (stage 47/34, product env()) and full-page bg (same as chat body --cw-bg) bridge into --pm-host-*,
 * so top bar / drawer header / list footer reserve space; Settings > Appearance font size tiers bridge with a few px offset vs mobile body (pi-theme.css mobile 15 / line-height 20)
 */
const MOBILE_HOST_VARS = {
  "--pm-host-safe-top": "var(--cw-pi-safe-top, 0px)",
  "--pm-host-safe-bottom": "var(--cw-pi-safe-bottom, 0px)",
  "--pm-host-safe-left": "var(--cw-pi-safe-left, 0px)",
  "--pm-host-safe-right": "var(--cw-pi-safe-right, 0px)",
  "--pm-host-bg": "var(--cw-bg)",
  "--pm-host-font-step": "calc(var(--cw-text-base, 15px) - 15px)",
  "--pm-host-lead-step": "calc(var(--cw-leading-tight, 20px) - 20px)",
} as CSSProperties

/** Mobile shell skin: uses host-provided theme when given, else follows document root (first-frame script sets data-pi-theme) */
function mobileThemeOf(theme: PiTheme | undefined): "light" | "dark" {
  return theme ?? (typeof document !== "undefined" && document.documentElement.getAttribute("data-pi-theme") === "light" ? "light" : "dark")
}

const A_PHONE_PANE_SHEET = "a:phone-pane"

function PhonePaneSwitcherSheet({ relay, ui, act }: PiContainerProps) {
  const isStatic = usePiStatic()
  const visible = ui.sheet?.id === A_PHONE_PANE_SHEET
  // Keep parsed edits for repeat visits. A closed sheet can skip walking
  // the transcript and rebuilding file rows on every streamed update.
  const [changesCache] = useState(createChangesCache)
  const items = visible && relay.roomId ? relay.transcript.items : null
  const changes = useMemo(() => items && changeTotalsOf(items, changesCache), [items, changesCache])
  if (!visible) return null
  const showShell = shellAccessOf(relay).available
  const runningTerminals = relay.terminalItems.filter((t) => t.state === "running").length
  const selectPane = (kind: "shell" | "terminal" | "changes" | "file") => {
    act.closeSheet()
    act.setPane(kind)
  }
  return (
    <PiSheet
      title={__piT("Panels & tools")}
      returnFocus={() => document.querySelector<HTMLElement>('[data-cw-id="pi-phone-pane-trigger"]')}
      onOpenChange={(open) => {
        if (!open) act.closeSheet()
      }}
    >
      <MenuSurface
        kind="static"
        aria-label={__piT("Panels & tools")}
        onKeyDown={isStatic ? undefined : onSheetMenuKeyDown}
        className="w-full bg-transparent p-0 shadow-none"
      >
        {showShell && (
          <MenuItem
            tabIndex={0}
            icon={<Terminal />}
            detail={__piT("Interactive terminal")}
            onSelect={() => selectPane("shell")}
            className="min-h-12 [&_[data-slot=menu-item-icon]>svg]:size-5"
          >
            Shell
          </MenuItem>
        )}
        <MenuItem
          tabIndex={showShell ? undefined : 0}
          icon={<SquareTerminal />}
          detail={runningTerminals > 0 ? tpl`${runningTerminals} running` : undefined}
          onSelect={() => selectPane("terminal")}
          className="min-h-12 [&_[data-slot=menu-item-icon]>svg]:size-5"
        >{__piT("Terminal")}</MenuItem>
        <MenuItem
          icon={<GitCompareArrows />}
          detail={changes && (changes.added > 0 || changes.removed > 0) ? `+${changes.added} −${changes.removed}` : undefined}
          onSelect={() => selectPane("changes")}
          className="min-h-12 [&_[data-slot=menu-item-icon]>svg]:size-5"
        >{__piT("Changes")}</MenuItem>
        <MenuItem
          icon={<File />}
          detail={ui.file ? piBaseName(ui.file) : undefined}
          onSelect={() => selectPane("file")}
          className="min-h-12 [&_[data-slot=menu-item-icon]>svg]:size-5"
        >
          {ui.file ? piBaseName(ui.file) : __piT("Files")}
        </MenuItem>
      </MenuSurface>
    </PiSheet>
  )
}

function CursorMobileShell({
  p,
  page,
  nav,
  sheets,
  extras,
  theme,
  bootReady,
}: {
  p: PiContainerProps
  page: "list" | "chat"
  nav?: Omit<PiPhoneNav, "anchorRef">
  sheets: React.ReactNode
  extras: PiSessionExtras | undefined
  theme?: PiTheme
  bootReady: boolean
}) {
  const { relay, ui, act } = p
  const head = useSessionHead(p)
  const isStatic = usePiStatic()
  const stage = usePiFrame().mode !== "product"
  // Archive view is just a local list toggle (local archive), not a route; matches desktop sidebar
  const listVisit = useContext(MobileListContext)
  const [archiveView, setArchiveView] = useState(listVisit?.position?.archive ?? false)
  const shellTheme = mobileThemeOf(theme)
  const mobileSide = useMobileSidebarData(p, { theme: shellTheme, listHome: page !== "chat", archiveView })
  const groups = mobileSide.data.groups
  const currentGroupId = useMemo(() =>
    groups.find((group) => group.kind === "workspace" && group.sessions.some((session) => session.selected))?.id, [groups])
  const revealFolder = mobileSide.revealFolder
  useEffect(() => {
    if (!isStatic && !archiveView && currentGroupId) revealFolder(currentGroupId)
  }, [isStatic, archiveView, currentGroupId, revealFolder])
  // A stable row action still resolves the latest device, room and visit
  // when a user taps during a background reply.
  const activating = useRef<string | null>(null)
  const selectSession = useCommittedCallback((key: string) => {
    const row = mobileSide.byKey.get(key)
    if (!row || activating.current === key) return
    // A second activation can arrive before the selected room commits.
    // Coalesce just this key in the current turn, without a tap delay.
    activating.current = key
    queueMicrotask(() => {
      if (activating.current === key) activating.current = null
    })
    openSessionRow(relay, row, () => {
      act.openSession()
      act.setPhonePage("chat")
    })
  })
  const selectBodyHit = (hitId: string) => {
    const hit = mobileSide.hits.find((h) => h.id === hitId)
    if (hit) {
      openBodySearchHit(relay, hit, () => {
        act.openSession()
        act.setPhonePage("chat")
      })
    }
  }
  const mobileActions: PiSidebarActions = {
    selectSession,
    loadMoreSessions: relay.loadMoreSessions,
    retrySessions: relay.retrySessions,
    searchOlderSessions: mobileSide.searchOlderSessions,
    searchContent: mobileSide.searchContent,
    selectBodyHit,
    newSession: () => {
      resetNewSessionSelection()
      act.newSession()
    },
    selectDevice: (deviceId) => {
      if (relay.selectedDeviceId === deviceId) return
      relay.selectDevice(deviceId)
      act.setPhonePage("list", deviceId)
    },
    addDevice: () => act.openSheet({ id: "a:pairing" }),
    openDeviceHub: () => act.openDeviceHub(),
    // Matches desktop sidebar: pin / archive only live in this browser; show a normal notice card when adding, silent when removing
    togglePin: (key) => {
      const pinning = !mobileSide.pins.includes(key)
      mobileSide.togglePin(key)
      if (pinning) relay.pushNotice({ level: "info", title: PI_SIDEBAR_COPY.pinHint, dedupeKey: "sidebar.pin-local" })
    },
    toggleArchive: (key) => {
      const archiving = !mobileSide.archives.includes(key)
      mobileSide.toggleArchive(key, !archiving)
      if (archiving) relay.pushNotice({ level: "info", title: PI_SIDEBAR_COPY.archiveHint, dedupeKey: "sidebar.archive-local" })
    },
    toggleGroup: mobileSide.toggleGroup,
    toggleExpanded: mobileSide.toggleExpanded,
    togglePlainRow: (row) => {
      if (row === "archive") return setArchiveView((open) => !open)
      // Plain "Workspaces" row: returns from archive view; otherwise collapses all if any group is expanded, else expands all
      if (archiveView) return setArchiveView(false)
      const workspaces = mobileSide.data.groups.filter((group) => group.kind === "workspace")
      mobileSide.setGroupsCollapsed(workspaces.map((group) => group.id), workspaces.some((group) => !group.collapsed))
    },
    openArchiveView: () => setArchiveView((open) => !open),
    openSearch: () => act.setSearch(""),
    closeSearch: () => act.setSearch(null),
    setSearchQuery: (query) => act.setSearch(query),
    openSettings: act.openSettings,
    openInbox: act.openInbox,
    resize: () => undefined,
    toggleCollapse: () => undefined,
  }
  const roomId = relay.roomId
  const showSessionAction = (id: string, session?: PiSidebarSession) => {
    const row = session ? session.source : selectedRow(relay, roomId)
    if (!row) return
    const overlay = { id, arg: row.id, session: sessionIntent(relay, row) }
    if (id === A_SESSION_MENU) act.openSheet(overlay)
    else openPiDialog(p, overlay)
  }
  const showPaneTrigger = page === "chat" && bootReady && !!roomId && !isStatic
  // PiTranscript owns the live scroller. The generic page resize observer
  // would otherwise pull keyboard, screen reader and find-in-page users
  // back to the bottom whenever a streamed or deferred section grows.
  const chatBody =
    page === "chat" ? (
      <PiPhonePage
        page="chat"
        embedded
        statusLine={<LinkStatusContainer {...p} />}
        dock={
          <div className="px-4 pt-2">
            {relay.notices.length > 0 ? (
              <div data-pi-notice-slot="" data-pi-notice-placement="inline-dock" className="mb-2">
                <NoticeContainer {...p} />
              </div>
            ) : null}
            <ComposerContainer key={p.relay.historyEpoch} {...p} extras={extras} />
          </div>
        }
        keyboardOpen={p.keyboardOpen}
        scrollTop={isStatic ? "bottom" : undefined}
      >
        <ConversationView key={p.relay.historyEpoch} {...p} extras={extras} />
      </PiPhonePage>
    ) : null
  return (
    <>
      <div className="relative h-full" style={MOBILE_HOST_VARS}>
        <MobileNavShell
          mode={ui.prefs.mobileNav}
          data={mobileSide.data}
          actions={mobileActions}
          page={page === "chat" ? "session" : "list"}
          onOpenSession={selectSession}
          onBackToList={() => (nav?.back ? nav.back() : act.setPhonePage("list"))}
          sessionTitle={head.title}
          sessionBadge={head.encryption ? <PiEncryptionIcon state={head.encryption} size={14} /> : undefined}
          onSessionInfo={roomId ? () => act.openSheet({ id: A_SESSION_INFO }) : undefined}
          onSessionPane={showPaneTrigger ? () => act.openSheet({ id: A_PHONE_PANE_SHEET }) : undefined}
          onSessionMenu={roomId && head.row ? () => showSessionAction(A_SESSION_MENU) : undefined}
          onRowMenu={isStatic ? undefined : (session) => showSessionAction(A_SESSION_MENU, session)}
          onRowRename={isStatic ? undefined : (session) => showSessionAction(PI_UI_IDS.rename, session)}
          onRowDelete={isStatic ? undefined : (session) => showSessionAction(PI_UI_IDS.delete, session)}
          archiveView={archiveView}
          archivedCount={mobileSide.archivedCount}
        >
          {chatBody}
        </MobileNavShell>
        {/* Draw status bar / Home indicator placeholders only on stage (gallery comparison); chat page Home indicator is drawn by embedded PiPhonePage */}
        {stage ? (
          <div className="pointer-events-none absolute inset-x-0 top-0 z-(--cw-pi-z-chrome)">
            <PiStatusBarPlaceholder />
          </div>
        ) : null}
        {stage && page === "list" && !p.keyboardOpen ? <PiHomeIndicator /> : null}
      </div>
      {sheets}
    </>
  )
}

function PhoneShell({ nav, theme, ...app }: PiAppProps & { nav?: Omit<PiPhoneNav, "anchorRef">; theme?: PiTheme }) {
  const { relay, ui, act } = app
  const p: PiContainerProps = { ...app, variant: "phone" }
  const isProduct = usePiFrame().mode === "product"
  const isStatic = usePiStatic()
  const boot = useBootKind(relay)
  const page: PiPhonePageKey =
    nav?.page ?? phonePageOf({ boot, view: ui.view, pane: ui.pane, phonePage: ui.phonePage, search: ui.search, roomId: relay.roomId })
  const prevPageRef = useRef<PiPhonePageKey>(page)
  useEffect(() => {
    if (prevPageRef.current === "chat" && page !== "chat" && typeof document !== "undefined") {
      const el = document.activeElement
      if (el instanceof HTMLElement && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement || el.isContentEditable)) {
        try {
          el.blur()
        } catch {
          /* ignore */
        }
      }
    }
    prevPageRef.current = page
  }, [page])
  const opening = page === "chat" ? (nav?.opening ?? null) : null
  return (
    <>
      <PhonePage p={p} page={page} nav={nav} opening={opening} theme={theme} boot={boot} />
      <PhoneNoticeOutlet
        p={p}
        page={page}
        inlineInDock={page === "new" || (page === "chat" && opening == null)}
        hasHomeDock={page === "list" && ui.search == null && (isStatic || boot !== "connecting")}
      />
      {isProduct && !isStatic && !isNativeApp() ? (
        <PiLiveCapsule
          currentRoomId={page === "chat" ? relay.roomId : undefined}
          onOpenRoom={(roomId) => {
            relay.selectRoom(roomId)
            act.openSession()
            act.setPhonePage("chat")
          }}
        />
      ) : null}
    </>
  )
}

/**
 * Bottom-anchored mobile notice outlet for non-composer pages (list, pane, inbox, settings, opening).
 * Chat and New Session render NoticeContainer directly inside their composer dock so errors/notices
 * always appear inside the dialog area (above the soft keyboard) and never as a top floating banner.
 */
function PhoneNoticeOutlet({
  p,
  page,
  inlineInDock,
  hasHomeDock,
}: {
  p: PiContainerProps
  page: PiPhonePageKey
  inlineInDock: boolean
  hasHomeDock: boolean
}) {
  if (inlineInDock || p.relay.notices.length === 0) return null
  const bottom = hasHomeDock
    ? "calc(max(var(--cw-pi-safe-bottom, 0px), 20px) + var(--cw-pi-keyboard-h, 0px) + 64px)"
    : "calc(var(--cw-pi-safe-bottom, 0px) + var(--cw-pi-keyboard-h, 0px) + 16px)"
  return (
    <div
      data-pi-notice-slot=""
      data-pi-notice-placement="bottom"
      className={
        page === "settings"
          ? "pointer-events-none absolute z-(--cw-pi-z-popover) flex justify-center"
          : "pointer-events-none absolute z-(--cw-pi-z-raised) flex justify-center"
      }
      style={{
        bottom,
        left: "max(16px, var(--cw-pi-safe-left, 0px))",
        right: "max(16px, var(--cw-pi-safe-right, 0px))",
      }}
    >
      <div className="pointer-events-auto w-full" style={{ maxWidth: PI_MOBILE_METRICS.columnMaxW }}>
        <NoticeContainer {...p} />
      </div>
    </div>
  )
}

/**
 * Mobile layout for the inbox pushed page. Grouping, title, status line, answerable/clearable, and row-click navigation reuse shared inboxView (same as desktop InboxContainer);
 * wires mobile actions only; ‹ matches New Session / Settings: closes pushed page and returns to the prior page.
 */
function PhoneInboxPage({ p, theme, openFromInbox }: { p: PiContainerProps; theme?: PiTheme; openFromInbox?: PiPhoneNav["openFromInbox"] }) {
  const { relay, act } = p
  const [answering, setAnswering] = useState<string | null>(null)
  const now = useNow(30_000)
  const settingsPrefs = usePiSettingsPrefs()
  const stage = usePiFrame().mode !== "product"
  const sections = inboxViewOf({
    entries: relay.inbox,
    rooms: relay.rooms,
    sessions: filterSessionsByRetention(
      relay.sessionDirectory.sessions,
      settingsPrefs.retention,
      now,
      relay.roomId,
    ),
    devices: relay.devices,
    now,
  })
  const answer = (row: InboxViewRow, action: "allow" | "deny") => {
    if (!row.confirm || answering) return
    setAnswering(row.key)
    void relay.sendDialogAnswerTo(row.entry.roomId, row.confirm.dialogId, { action }, row.entry.deviceId).finally(() => setAnswering(null))
  }
  const groups: MobileInboxGroup[] = sections.map((section) => ({
    kind: section.kind,
    label: section.label,
    rows: section.rows.map((row) => ({
      key: row.key,
      title: row.title,
      detail: row.detail,
      timeLabel: row.timeLabel,
      onOpen: () => {
        openInboxEntry(relay, row.entry)
        if (openFromInbox) openFromInbox(row.entry.roomId, row.entry.deviceId ?? undefined)
        else act.openSession()
      },
      confirm: row.confirm
        ? { ...row.confirm, busy: answering === row.key, onAllow: () => answer(row, "allow"), onDeny: () => answer(row, "deny") }
        : undefined,
      onDismiss: row.dismissible ? () => relay.dismissInbox(row.key, row.entry.receiptId) : undefined,
    })),
  }))
  return (
    <div className="relative h-full" style={MOBILE_HOST_VARS}>
      <MobileInboxPage style="cursor" theme={mobileThemeOf(theme)} groups={groups} onBack={() => act.openSession()} />
      {stage ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-(--cw-pi-z-chrome)">
          <PiStatusBarPlaceholder />
        </div>
      ) : null}
      {stage && !p.keyboardOpen ? <PiHomeIndicator /> : null}
    </div>
  )
}

function PhoneConnectingStage({ p }: { p: PiContainerProps }) {
  const { relay } = p
  const host = relayHostOf(relay.relayUrl || import.meta.env.VITE_RELAY_URL, location)
  return (
    <PiPhonePage
      page="list"
      className="pi-hub-surface"
      contentClassName="flex min-h-full flex-col items-center justify-center px-6 py-10"
    >
      <div data-pi-boot="connecting" className="flex w-full max-w-[320px] flex-col items-center text-center">
        <div className="relative flex size-[72px] items-center justify-center rounded-[22px] border border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-palette)">
          <span
            aria-hidden
            className="pointer-events-none absolute -inset-2 rounded-[28px] border border-(--cw-border-strong)/50 animate-ping"
            style={{ animationDuration: "2.2s" }}
          />
          <PiMark size={40} />
        </div>
        <h1 className="mt-5 mb-0 text-[20px] leading-[26px] font-semibold tracking-[-0.02em] text-(--cw-text)">
          Pi-Remote
        </h1>
        <div
          role="status"
          className="mt-3 inline-flex max-w-full items-center gap-2 rounded-full border border-(--cw-border) bg-(--cw-surface) px-3.5 py-1.5 text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) shadow-(--cw-shadow-card)"
        >
          <PiSpinner size={13} label={__piT("Connecting")} className="shrink-0 text-(--cw-text)" />
          <span className="truncate">{connectingText(host)}</span>
        </div>

        <div
          aria-hidden
          className="mt-7 w-full space-y-2.5 rounded-[20px] border border-(--cw-border)/80 bg-(--cw-surface)/75 p-4 shadow-(--cw-shadow-card)"
        >
          <div className="flex items-center gap-3">
            <div className="size-8 shrink-0 animate-pulse rounded-[10px] bg-(--cw-pi-skeleton)" />
            <div className="flex-1 space-y-2">
              <div className="h-3 w-3/5 animate-pulse rounded-full bg-(--cw-pi-skeleton)" />
              <div className="h-2.5 w-2/5 animate-pulse rounded-full bg-(--cw-pi-skeleton)/70" />
            </div>
          </div>
          <div className="h-px bg-(--cw-divider-soft)" />
          <div className="flex items-center gap-3">
            <div className="size-8 shrink-0 animate-pulse rounded-[10px] bg-(--cw-pi-skeleton)" />
            <div className="flex-1 space-y-2">
              <div className="h-3 w-4/5 animate-pulse rounded-full bg-(--cw-pi-skeleton)" />
              <div className="h-2.5 w-1/3 animate-pulse rounded-full bg-(--cw-pi-skeleton)/70" />
            </div>
          </div>
        </div>

        <button
          type="button"
          data-cw-id="pi-connecting-switch-server"
          onClick={() => relay.logout()}
          className="mt-6 inline-flex h-9 items-center justify-center rounded-full border border-(--cw-border) bg-(--cw-surface) px-4 text-(length:--cw-text-sm) font-medium text-(--cw-pi-text-secondary) transition active:scale-[0.98]"
        >{__piT("Switch server")}</button>
      </div>
    </PiPhonePage>
  )
}

function PhonePage({
  p,
  page,
  nav,
  opening,
  theme,
  boot,
}: {
  p: PiContainerProps
  page: PiPhonePageKey
  nav?: Omit<PiPhoneNav, "anchorRef">
  opening: PiPhoneNav["opening"]
  theme?: PiTheme
  boot: PiBootView["kind"]
}) {
  const isStatic = usePiStatic()
  const extras = useDeviceOfflineExtras(p) ?? undefined
  if (page === "new") return <NewSessionContainer {...p} />
  if (page === "settings") return <SettingsRoute p={p} theme={theme} />
  if (page === "inbox") return <PhoneInboxPage p={p} theme={theme} openFromInbox={nav?.openFromInbox} />
  if (page === "pane") return <PaneContainer {...p} />
  const sheets = (
    <>
      <SessionMenuContainer {...p} />
      <SessionInfoSheet {...p} />
      <PhonePaneSwitcherSheet {...p} />
      <PairingContainer {...p} />
      <TaskPanelContainer {...p} />
      <ComposerSheets {...p} />
      <DisplayOptionsSheet {...p} />
      <CommandPaletteContainer {...p} />
      <DialogsContainer {...p} />
    </>
  )
  if (boot === "connecting" && page === "list" && !isStatic) {
    return (
      <>
        <PhoneConnectingStage p={p} />
        {sheets}
      </>
    )
  }
  if (opening && nav) {
    // Deep-link / forward target session not found yet (design J08): show "Opening session...", then "Session unavailable" after 5s.
    // Check before list/chat pages: those render the previous session still open in relay
    const lost = opening.unavailable
    return (
      <PiPhonePage
        page="chat"
        topBar={<PiTopBar variant="phone-chat" title="" onBack={nav.back} actions={<></>} />}
        statusLine={<LinkStatusContainer {...p} />}
        sheet={sheets}
        contentClassName="flex min-h-full items-center justify-center pb-16"
      >
        <div data-pi-opening={lost ? "unavailable" : "loading"} aria-live="polite" className="w-full">
          {lost ? (
            <PiCenteredState
              title={__piT("Session unavailable")}
              body={opening.timedOut ? __piT("Request timed out") : __piT("Session does not exist or device is offline")}
              actions={
                <>
                  <PiButton variant="phone" kind={opening.retry ? "outline" : "primary"} onClick={nav.back}>
                    {__piT("Back to session list")}
                  </PiButton>
                  {opening.retry ? <PiButton variant="phone" onClick={opening.retry}>{__piT("Retry")}</PiButton> : null}
                </>
              }
            />
          ) : (
            <PiCenteredState spinner title={<span className="font-normal text-(--cw-pi-text-secondary)">{__piT("Opening session…")}</span>} />
          )}
        </div>
      </PiPhonePage>
    )
  }
  // P11 B3: connect list/chat pages to shared mobile framework (sub-components guarantee unconditional hook calls)
  const listScope = JSON.stringify([p.relay.historyEpoch, p.relay.selectedDeviceId])
  return <CursorMobileShell key={listScope} p={p} page={page} nav={nav} sheets={sheets} extras={extras} theme={theme} bootReady={boot === "ready"} />
}
