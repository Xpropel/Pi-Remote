/**
 * Desktop Settings v2 shell.
 *
 * Structure follows design book section 1:
 *   Left rail 260 ("Settings" heading / Back to session / 11 tabs, row height 30, icon 15)
 *   -> Content column 692 centered (880 for Usage activity)
 *   -> Top-right renders page content; no window control buttons.
 *
 * Entry: host renders <SettingsPage p={...} /> (full-page overlay; close/back = p.act.openSession()).
 * Host may pass `theme` explicitly; otherwise follows current document theme.
 * Phase-2 pages must not edit this file; edit the corresponding pages/*.tsx instead.
 */
import { useCallback, useMemo, useRef, useState, type ComponentType } from "react"
import { ArrowUpCircle, RotateCw, Search, X } from "lucide-react"
import { openPiDialog, PI_UI_IDS, piDialogOf, type PiContainerProps } from "@/pi/containers/types"
import { useNow } from "@/pi/hooks/useNow"
import { ProfileAccess } from "./ProfileAccess.tsx"
import { IdentitySection } from "./pages/IdentitySection"
import { useSettingsDialogFocus } from "./dialogFocus"
import { SettingsProvider } from "./SettingsContext"
import { useSettings } from "./useSettings"
import { useSettingsLocalState } from "./useSettingsLocalState"
import { getRememberedSettingsPage, rememberSettingsPage as setRememberedSettingsPage } from "./rememberPage"
import { settingsPiRestartBannerOf } from "./pages/settingsPiRestart.ts"
import { settingsPiUpdateRowOf } from "./pages/settingsPiUpdate.ts"
import { SettingsPiRestartDialog, SettingsPiUpdateDialog } from "./pages/SettingsPiDialogs.tsx"
import { useSettingsPiRestart } from "./pages/useSettingsPiRestart.ts"
import { useSettingsPiUpdate } from "./pages/useSettingsPiUpdate.ts"
import {
  SETTINGS_PAGE_GROUP_LABELS,
  SETTINGS_PAGES,
  settingsPageIdOf,
  settingsThemeOf,
  type SettingsActions,
  type SettingsPageGroup,
  type SettingsPageId,
  type SettingsTheme,
} from "./types"
import { SettingsToast } from "./toast"
import { useSettingsToast } from "./useSettingsToast"
import { SettingsBackButton, SettingsIcon } from "./ui"
import { AboutPage } from "./pages/AboutPage"
import { AppearancePage } from "./pages/AppearancePage"
import { ApprovalPage } from "./pages/ApprovalPage"
import { DevicesPage } from "./pages/DevicesPage"
import { ExtensionsPage } from "./pages/ExtensionsPage"
import { GeneralPage } from "./pages/GeneralPage"
import { ModelPage } from "./pages/ModelPage"
import { NotificationsPage } from "./pages/NotificationsPage"
import { PrivacyPage } from "./pages/PrivacyPage"
import { ShortcutsPage } from "./pages/ShortcutsPage"
import { UsagePage } from "./pages/UsagePage"
import "./tokens.css"
import "./settings.css"
import { t, tpl } from "../../i18n/index.ts"

const NAV_GROUP_ORDER: readonly SettingsPageGroup[] = ["session", "experience", "data", "about"]

const PAGE_COMPONENTS: Record<SettingsPageId, ComponentType> = {
  general: GeneralPage,
  model: ModelPage,
  approval: ApprovalPage,
  extensions: ExtensionsPage,
  appearance: AppearancePage,
  devices: DevicesPage,
  notifications: NotificationsPage,
  shortcuts: ShortcutsPage,
  privacy: PrivacyPage,
  usage: UsagePage,
  about: AboutPage,
}

function themeFromDocument(): SettingsTheme {
  try {
    const attr = document.documentElement.dataset.piTheme
    const theme = settingsThemeOf(attr)
    if (theme) return theme
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  } catch {
    return "light"
  }
}

export interface SettingsPageProps {
  identityOnly?: boolean
  p: PiContainerProps
  /** Resolved theme; falls back to <html data-pi-theme>, then system preference. */
  theme?: SettingsTheme
  /** Controlled active page; uses internal state when omitted. */
  page?: SettingsPageId
  /** Initial page (uncontrolled mode only), defaults to "General". */
  initialPage?: SettingsPageId
  /** Page change callback (invoked in both controlled and uncontrolled modes). */
  onPageChange?: (page: SettingsPageId) => void
  /** Custom back handler; defaults to p.act.openSession() (returns to previous session without creating a new one). */
  onBack?: () => void
}

/**
 * Last active settings tab, kept at module level so a remount of this page
 * restores it instead of bouncing back to "general" (F1). An explicit
 * `page` / `initialPage` from a host still wins over the remembered tab.
 */
let lastSettingsPage: SettingsPageId | null = null

/**
 * Deep-link entry for other surfaces: preselect the tab the settings
 * page opens on at its next mount (e.g. the encrypted-room guidance in
 * the transcript jumps straight to the devices tab, where the viewer
 * identity is enabled). It only seeds the initial tab -- once the page
 * is open, the user's own navigation takes over as usual.
 */
export function rememberSettingsPage(page: SettingsPageId): void {
  lastSettingsPage = settingsPageIdOf(page)
  setRememberedSettingsPage(lastSettingsPage)
}

export function SettingsPage({ p, theme, page, initialPage, onPageChange, onBack, identityOnly }: SettingsPageProps) {
  const [innerPage, setInnerPage] = useState<SettingsPageId>(() =>
    settingsPageIdOf(page ?? initialPage ?? getRememberedSettingsPage() ?? lastSettingsPage ?? "general"),
  )
  const [documentTheme] = useState<SettingsTheme>(themeFromDocument)
  const [navQuery, setNavQuery] = useState("")
  const activePage = settingsPageIdOf(page ?? innerPage)
  const activeTheme = theme ?? documentTheme
  const { toast, show: showToast } = useSettingsToast()
  const [prefs, prefActions] = useSettingsLocalState({
    onPersistError: (next, prev, reason) => {
      if (reason !== "unavailable") {
        showToast(t("Could not safely update existing settings. Check the app version and try again."), "bad")
        return
      }
      showToast(
        next.language !== prev.language ? t("Unable to save language. Allow browser storage and try again.") : t("Unable to save settings. Please allow browser storage."),
        "bad",
      )
    },
  })

  const setPage = useCallback(
    (next: SettingsPageId) => {
      // Remember every tab the user lands on so a remount restores it.
      lastSettingsPage = next
      setRememberedSettingsPage(next)
      if (page === undefined) setInnerPage(next)
      onPageChange?.(next)
    },
    [page, onPageChange],
  )

  const act = useMemo<SettingsActions>(
    () => ({
      ...prefActions,
      back: () => {
        if (onBack) onBack()
        else if (p.act.closeSettings) p.act.closeSettings()
        else p.act.openSession()
      },
      notify: showToast,
      openPairing: () => openPiDialog(p, { id: PI_UI_IDS.pairing }),
      openHostDiag: (deviceId) => openPiDialog(p, { id: PI_UI_IDS.hostDiag, arg: deviceId }),
      reconnect: () => p.relay.reconnectNow(),
    }),
    [prefActions, p, onBack, showToast],
  )

  const rootRef = useRef<HTMLDivElement | null>(null)
  // Dialog semantics (A11Y-01): focus first nav item on open, trap Tab inside Settings, Esc returns to session, restore focus to trigger on close.
  // Nested pairing / diagnostics / menu dialogs sit above Settings: yield Esc when detected via piDialogOf / DOM.
  useSettingsDialogFocus({
    rootRef,
    initialFocusSelector: ".settings-nav-item",
    onEscape: act.back,
    escapeBlocked: () => piDialogOf(p) != null || p.ui.paletteOpen || p.ui.menu != null,
  })

  const ActivePage = PAGE_COMPONENTS[activePage]
  const wide = SETTINGS_PAGES.find((entry) => entry.id === activePage)?.wide === true
  const indexedPages = useMemo(
    () =>
      SETTINGS_PAGES.map((entry) => ({
        entry,
        haystack: `${entry.label} ${SETTINGS_PAGE_GROUP_LABELS[entry.group]} ${entry.id}`.toLowerCase(),
      })),
    [],
  )
  const trimmedQuery = navQuery.trim().toLowerCase()
  const groupedNav = useMemo(() => {
    const matched = trimmedQuery
      ? indexedPages.filter((item) => item.haystack.includes(trimmedQuery)).map((item) => item.entry)
      : indexedPages.map((item) => item.entry)
    return NAV_GROUP_ORDER.map((group) => ({
      group,
      label: SETTINGS_PAGE_GROUP_LABELS[group],
      items: matched.filter((entry) => entry.group === group),
    })).filter((section) => section.items.length > 0)
  }, [indexedPages, trimmedQuery])

  return (
    <SettingsProvider
      p={p}
      theme={activeTheme}
      page={activePage}
      setPage={setPage}
      prefs={prefs}
      act={act}
    >
      <div
        ref={rootRef}
        className="settings-root"
        data-pi-settings=""
        // Always "cursor": color blocks in tokens.css and focus rings in settings.css match this attribute (removing alters specificity)
        data-pi-settings-style="cursor"
        data-pi-theme={activeTheme}
        data-pi-settings-page={activePage}
        role="dialog"
        aria-modal="true"
        aria-label={t("Settings")}
        tabIndex={-1}
      >
        {!identityOnly && <aside className="settings-rail" aria-label={t("Settings navigation")}>
          <div className="settings-rail-title">{t("Settings")}</div>
          <div className="settings-rail-top">
            <SettingsBackButton onClick={act.back} />
            <div className="settings-rail-search">
              <Search size={15} strokeWidth={1.65} aria-hidden="true" className="settings-rail-search-icon" />
              <input
                type="search"
                className="settings-rail-search-input"
                aria-label={t("Search settings")}
                placeholder={t("Search settings")}
                value={navQuery}
                data-settings-local-escape={navQuery ? "" : undefined}
                onChange={(event) => setNavQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && navQuery) {
                    event.preventDefault()
                    event.stopPropagation()
                    setNavQuery("")
                  }
                }}
              />
              {navQuery ? (
                <button
                  type="button"
                  className="settings-rail-search-clear"
                  aria-label={t("Clear")}
                  onClick={() => setNavQuery("")}
                >
                  <X size={13} strokeWidth={2} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
          <nav className="settings-nav" aria-label={t("Settings page")}>
            {groupedNav.length === 0 ? (
              <p className="settings-nav-empty">{t("No matching settings")}</p>
            ) : (
              groupedNav.map((section) => {
                const showHeading = section.group !== "about"
                return (
                  <div
                    key={section.group}
                    className={
                      showHeading
                        ? "settings-nav-section"
                        : "settings-nav-section settings-nav-section--footer"
                    }
                  >
                    {showHeading ? (
                      <div className="settings-nav-group-label">{section.label}</div>
                    ) : null}
                    {section.items.map((entry) => {
                      const current = entry.id === activePage
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          className="settings-nav-item"
                          data-settings-page-id={entry.id}
                          aria-current={current ? "page" : undefined}
                          onClick={() => {
                            if (!current) setPage(entry.id)
                          }}
                        >
                          <SettingsIcon name={entry.icon} size={18} />
                          <span>{entry.label}</span>
                        </button>
                      )
                    })}
                  </div>
                )
              })
            )}
          </nav>
          <SettingsRailRestart />
        </aside>}
        <main className="settings-main">
          <div className={wide ? "settings-column settings-column--wide" : "settings-column"}>
            {identityOnly ? <>
              <SettingsBackButton label={t("Back")} onClick={act.back} />
              <IdentitySection />
            </> : <>
              <ProfileAccess page={activePage} />
              <ActivePage />
            </>}
          </div>
        </main>
        <SettingsToast toast={toast} prefix="settings-toast" />
      </div>
    </SettingsProvider>
  )
}

function SettingsRailRestart() {
  const { p, act } = useSettings()
  const restart = useSettingsPiRestart(p.relay, act.notify)
  const piUpdate = useSettingsPiUpdate(p.relay, act.notify, { autoCheck: false })
  const now = useNow(piUpdate.running ? 1000 : 60_000)

  const updateFailed = piUpdate.status.state === "failed" && piUpdate.status.kind === "update_pi"
  const updateAvailable = Boolean(piUpdate.update?.canUpdate && piUpdate.update.latestVersion)
  const showUpdateCard = piUpdate.running || updateFailed || updateAvailable
  const showRestartCard = (restart.pendingRestart || restart.phase === "running" || restart.phase === "failed") && !piUpdate.running

  if (!showUpdateCard && !showRestartCard && !restart.confirmOpen && !piUpdate.confirmOpen) return null

  const updateRow = settingsPiUpdateRowOf({
    target: piUpdate.target,
    checking: piUpdate.checking,
    update: piUpdate.update,
    checkError: piUpdate.checkError,
    status: piUpdate.status,
    otherRunning: restart.running,
    now,
  })
  const updateTone = updateFailed ? "bad" : "warn"
  const updateTitle = piUpdate.running
    ? t("Updating Pi…")
    : updateFailed
      ? t("Failed to update Pi")
      : tpl`New Pi version available: ${piUpdate.update?.latestVersion ?? ""}`

  const banner = settingsPiRestartBannerOf({
    pendingRestart: restart.pendingRestart,
    phase: restart.phase,
    error: restart.error,
    canRestart: restart.target.canRestart,
    unsupportedReason: restart.target.reason,
  })
  return (
    <>
      {showUpdateCard ? (
        <div className="settings-rail-restart" data-restart-tone={updateTone} role="status">
          <div className="settings-rail-restart-head">
            <ArrowUpCircle size={13} strokeWidth={2} aria-hidden="true" />
            <span>{updateTitle}</span>
          </div>
          <p className="settings-rail-restart-desc">{updateRow.description}</p>
          <button
            type="button"
            className="settings-rail-restart-btn"
            data-settings-rail-update-btn=""
            disabled={updateRow.disabled}
            title={!piUpdate.target.canRestart ? piUpdate.target.reason : undefined}
            onClick={() => piUpdate.triggerPrimaryAction(restart.running)}
          >
            {updateRow.actionLabel}
          </button>
        </div>
      ) : null}
      {showRestartCard ? (
        <div className="settings-rail-restart" data-restart-tone={banner.tone} role="status">
          <div className="settings-rail-restart-head">
            <RotateCw size={13} strokeWidth={2} aria-hidden="true" />
            <span>{banner.title}</span>
          </div>
          <p className="settings-rail-restart-desc">{banner.description}</p>
          <button
            type="button"
            className="settings-rail-restart-btn"
            data-settings-rail-restart-btn=""
            disabled={banner.buttonDisabled}
            title={!restart.target.canRestart ? restart.target.reason : undefined}
            onClick={restart.requestRestart}
          >
            {banner.buttonLabel}
          </button>
        </div>
      ) : null}
      <SettingsPiUpdateDialog viewport="desktop" piUpdate={piUpdate} />
      <SettingsPiRestartDialog viewport="desktop" restart={restart} />
    </>
  )
}

export default SettingsPage
