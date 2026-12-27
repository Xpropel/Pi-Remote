/**
 * Mobile settings standalone shell.
 *
 * Structure (board-mobile.png):
 *   top bar (back + page title, inside safe area) -> full-width scrollable column -> bottom safe area.
 * 13 screens = settings index + 11 pages matching desktop + "Interaction".
 * Index <-> content pages use local page state; back from index exits settings back to the prior session.
 *
 * Root sets data-pi-settings / data-pi-settings-style / data-pi-theme, reusing tokens.css --st-* (light/dark).
 * Desktop SettingsPage and shared model / context / ui atoms stay untouched.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentType } from "react"
import { ArrowLeft, Search, X } from "lucide-react"
import { hapticSelection } from "@/platform/haptics"
import { openPiDialog, PI_UI_IDS, piDialogOf, type PiContainerProps } from "@/pi/containers/types"
import { ProfileAccess } from "../ProfileAccess.tsx"
import { MobilePageBody } from "./atoms.tsx"
import { MobileIdentitySection } from "./pages/IdentitySection.tsx"
import { useSettingsDialogFocus } from "../dialogFocus.ts"
import { SettingsProvider } from "../SettingsContext.tsx"
import { useSettingsLocalState } from "../useSettingsLocalState.ts"
import { getRememberedMobileSettingsPage, rememberMobileSettingsPage as setRememberedMobileSettingsPage } from "../rememberPage.ts"
import {
  settingsThemeOf,
  type SettingsActions,
  type SettingsPageId,
  type SettingsTheme,
  type SettingsThemePref,
} from "../types.ts"
import { SettingsToast } from "../toast.tsx"
import { useSettingsToast } from "../useSettingsToast.ts"
import { MOBILE_SETTINGS_COPY, MOBILE_SETTINGS_PAGE_LABELS, mobileContentPageOf, mobilePageIdOf, type MobileSettingsPageId } from "./types.ts"
import { MobileIndexPage } from "./pages/IndexPage.tsx"
import { GeneralPage } from "./pages/GeneralPage.tsx"
import { ModelPage } from "./pages/ModelPage.tsx"
import { ApprovalPage } from "./pages/ApprovalPage.tsx"
import { ExtensionsPage } from "./pages/ExtensionsPage.tsx"
import { AppearancePage } from "./pages/AppearancePage.tsx"
import { DevicesPage } from "./pages/DevicesPage.tsx"
import { NotificationsPage } from "./pages/NotificationsPage.tsx"
import { ShortcutsPage } from "./pages/ShortcutsPage.tsx"
import { PrivacyPage } from "./pages/PrivacyPage.tsx"
import { UsagePage } from "./pages/UsagePage.tsx"
import { AboutPage } from "./pages/AboutPage.tsx"
import { InteractionPage } from "./pages/InteractionPage.tsx"
import "../tokens.css"
import "../settings.css"
import "./mobile.css"
import { t } from "../../../i18n/index.ts"

const CONTENT_COMPONENTS: Record<SettingsPageId | "interaction", ComponentType<{ onPreviewTheme?: (theme: SettingsThemePref) => void }>> = {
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
  interaction: InteractionPage,
}

function systemTheme(): SettingsTheme {
  try {
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"
  } catch {
    return "dark"
  }
}

function documentTheme(): SettingsTheme | null {
  try {
    return settingsThemeOf(document.documentElement.dataset.piTheme)
  } catch {
    return null
  }
}

/** Prefer document theme (<html data-pi-theme> set by host); otherwise follow system preference. */
function useResolvedTheme(): SettingsTheme {
  const [theme, setTheme] = useState<SettingsTheme>(() => documentTheme() ?? systemTheme())
  useEffect(() => {
    const read = () => setTheme(documentTheme() ?? systemTheme())
    const observer = new MutationObserver(read)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-pi-theme"] })
    const media = window.matchMedia?.("(prefers-color-scheme: dark)")
    media?.addEventListener("change", read)
    read()
    return () => {
      observer.disconnect()
      media?.removeEventListener("change", read)
    }
  }, [])
  return theme
}

export interface MobileSettingsPageProps {
  identityOnly?: boolean
  p: PiContainerProps
  /** Explicit light/dark; defaults to <html data-pi-theme>, then system preference. */
  theme?: SettingsTheme
  /** Controlled active page; uses internal page state when omitted. */
  page?: MobileSettingsPageId
  /** Initial page (uncontrolled mode only); defaults to index. */
  initialPage?: MobileSettingsPageId
  /** Page change callback (fired in both controlled and uncontrolled modes). */
  onPageChange?: (page: MobileSettingsPageId) => void
  /** Back from index; defaults to p.act.openSession() (returns to previous session without creating one). */
  onExit?: () => void
}

/**
 * Last active mobile settings page, kept at module level for the same
 * reason as the desktop SettingsPage (F1): a remount restores it instead
 * of resetting to the index. An explicit `page` / `initialPage` still wins.
 */
let lastMobileSettingsPage: MobileSettingsPageId | null = null

/** Preselect the page the mobile settings shell opens on next (the
 *  deep-link counterpart of the desktop rememberSettingsPage). */
export function rememberMobileSettingsPage(page: MobileSettingsPageId): void {
  lastMobileSettingsPage = mobilePageIdOf(page)
  setRememberedMobileSettingsPage(lastMobileSettingsPage)
}

export function MobileSettingsPage({ p, theme, page, initialPage, onPageChange, onExit, identityOnly }: MobileSettingsPageProps) {
  const [innerPage, setInnerPage] = useState<MobileSettingsPageId>(() =>
    mobilePageIdOf(page ?? initialPage ?? getRememberedMobileSettingsPage() ?? lastMobileSettingsPage ?? "index"),
  )
  const [previewTheme, setPreviewTheme] = useState<SettingsThemePref | null>(null)
  const [indexQuery, setIndexQuery] = useState("")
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
  const documentOrSystemTheme = useResolvedTheme()
  const mainRef = useRef<HTMLElement | null>(null)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const activePage = mobilePageIdOf(page ?? innerPage)
  const activeTheme =
    theme ??
    (previewTheme === null
      ? documentOrSystemTheme
      : previewTheme === "system"
        ? systemTheme()
        : previewTheme)
  const contentPage = mobileContentPageOf(activePage)
  const providerPage: SettingsPageId = contentPage ?? "general"

  const navigate = useCallback(
    (next: MobileSettingsPageId) => {
      // Remember the page so a remount restores it (F1).
      lastMobileSettingsPage = next
      setRememberedMobileSettingsPage(next)
      if (page === undefined) setInnerPage(next)
      onPageChange?.(next)
    },
    [page, onPageChange],
  )

  const exit = useCallback(() => {
    if (onExit) onExit()
    else if (p.act.closeSettings) p.act.closeSettings()
    else p.act.openSession()
  }, [onExit, p.act])

  const back = useCallback(() => {
    if (identityOnly || activePage === "index") {
      exit()
      return
    }
    navigate("index")
  }, [activePage, exit, navigate, identityOnly])

  const act = useMemo<SettingsActions>(
    () => ({
      ...prefActions,
      back,
      notify: showToast,
      openPairing: () => openPiDialog(p, { id: PI_UI_IDS.pairing }),
      openHostDiag: (deviceId) => openPiDialog(p, { id: PI_UI_IDS.hostDiag, arg: deviceId }),
      reconnect: () => p.relay.reconnectNow(),
    }),
    [prefActions, back, p, showToast],
  )

  useEffect(() => {
    mainRef.current?.scrollTo({ top: 0 })
  }, [activePage])

  // Dialog semantics (A11Y-01): focus back button on open, trap Tab inside page, restore focus on close.
  // Pairing / host-diag sheets opened from here sit above: let them handle Esc so both layers don't close at once.
  useSettingsDialogFocus({
    rootRef,
    initialFocusSelector: ".sm-back",
    onEscape: back,
    escapeBlocked: () => piDialogOf(p) != null || p.ui.paletteOpen || p.ui.menu != null,
  })

  const renderPage = () => {
    if (activePage === "index") return <MobileIndexPage query={indexQuery} onNavigate={navigate} />
    const Component = CONTENT_COMPONENTS[activePage === "interaction" ? "interaction" : activePage]
    if (activePage === "appearance") {
      return <AppearancePage onPreviewTheme={setPreviewTheme} />
    }
    return <Component />
  }

  return (
    <SettingsProvider p={p} theme={activeTheme} page={providerPage} setPage={(next) => navigate(next)} prefs={prefs} act={act}>
      <div
        ref={rootRef}
        className="settings-mobile"
        data-pi-settings=""
        data-pi-settings-mobile=""
        // Always "cursor": tokens.css color blocks and mobile.css focus-ring selectors match this attribute (removing changes specificity)
        data-pi-settings-style="cursor"
        data-pi-theme={activeTheme}
        data-pi-settings-page={activePage}
        data-sm-reduced-motion={prefs.reducedMotion ? "true" : undefined}
        aria-label={t("Settings")}
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
      >
        <header className="sm-topbar">
          <button
            type="button"
            className="sm-back"
            aria-label={activePage === "index" ? MOBILE_SETTINGS_COPY.exit : MOBILE_SETTINGS_COPY.back}
            onClick={() => {
              hapticSelection()
              back()
            }}
          >
            <ArrowLeft size={21} strokeWidth={2} aria-hidden="true" />
          </button>
          <h1 className="sm-topbar-title">{MOBILE_SETTINGS_PAGE_LABELS[activePage]}</h1>
        </header>
        <main ref={mainRef} className="sm-main" data-sm-scroll="">
          {identityOnly ? (
            <MobilePageBody page="devices"><MobileIdentitySection /></MobilePageBody>
          ) : <>
            <ProfileAccess page={activePage} phone />
            {renderPage()}
          </>}
        </main>
        {activePage === "index" ? (
          <div className="sm-index-search-wrap" role="search">
            <div className="sm-index-search">
              <Search size={20} strokeWidth={1.9} aria-hidden="true" className="sm-index-search-icon" />
              <input
                type="search"
                className="sm-index-search-input"
                value={indexQuery}
                placeholder={t("Search settings")}
                aria-label={t("Search settings")}
                onChange={(event) => setIndexQuery(event.currentTarget.value)}
              />
              {indexQuery ? (
                <button
                  type="button"
                  className="sm-index-search-clear"
                  aria-label={t("Clear search")}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => setIndexQuery("")}
                >
                  <X size={16} strokeWidth={2.2} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        <SettingsToast toast={toast} prefix="sm-toast" />
      </div>
    </SettingsProvider>
  )
}

export default MobileSettingsPage
