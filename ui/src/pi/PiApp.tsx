import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { PiSettingsHost } from "@/pi/hooks/PiSettingsHost"
import { usePiDevice } from "@/pi/hooks/usePiDevice"
import { MOBILE_BACK_EVENT, parseMobileRoute } from "@/mobile/model"
import { useFormFactor } from "@/pi/tablet/useFormFactor"
import { usePiTheme } from "@/pi/hooks/usePiTheme"
import { usePiUiState } from "@/pi/hooks/usePiUiState"
import { setSidebarDrawerOpen, sidebarDrawerState, toggleSidebarOrDrawer } from "@/pi/hooks/useSidebarDrawer"
import type { PiMobileNavMode } from "@/pi/mobile/types"
import type { PiApprovalGateTier } from "@/pi/model/prefs"
import { PI_UI_IDS } from "@/pi/containers/types"
import { PairLinkLanding } from "@/pi/PairLinkLanding"
import { PiVariantBoundary } from "@/pi/PiVariantBoundary"
import { CursorApp } from "@/pi/variants/cursor/CursorApp"
import type { VariantAppProps } from "@/pi/variants/types"
import { TUNNEL_COPY } from "@/relay/devices"
import { releasePairLink, takePairLinkFromLocation } from "@/relay/pairLink"
import { isAndroidNative, isIosNative, parseRelayInput, releaseViewerLink, resolveRelayWsUrl, takeViewerTokenFromLocation } from "@/relay/relayEndpoint"
import { useRelay } from "@/relay/useRelay"
import { useRelayLogin } from "@/relay/useRelayLogin"
import { attachAndroidAppListeners, resolveAndroidBackAction, resolveDeXShortcut } from "@/platform/android"
import { androidLiveUpdateRequestPermission, androidLiveUpdateRunDemo } from "@/platform/liveActivity"
import "@/pi/styles/privacy.css"
import { t } from "../i18n/index.ts"

/**
 * New UI entry point (index.html, since P7 B1; plan §7.0, P5.3, P5.7): calls useRelay() once; UI state usePiUiState lives here too (preserved across desktop/phone switches).
 * No token -> login, otherwise enters desktop/phone shell at the 768px breakpoint (PiAppBody, shared with gallery #/live);
 * 6-tier `data-pi-form-factor` is maintained by `useFormFactor()` for tablets and foldables.
 * Attention indicators (P5.7): title prefix, completion badge, and sound still reuse the legacy hooks, now wired through PiSettingsHost,
 * which reads local v2 preferences (pi_remote_pi_settings_v2) for notification/away-only/always/badge/sound/privacy behavior,
 * plus default device and shortcuts. P9 "waiting for you" derivation stays in the host (attentionItemsOf is the single source).
 * P6.1 (p6-base): PiRoot runs in product mode (device = usePiDevice(): 768px breakpoint + useMobileViewport keyboard/visualViewport;
 * safe areas from env(), root height 100dvh, see PiRoot / pi-theme.css); keyboardOpen passes down to containers.
 * P6.4 (lane a): theme = usePiTheme(prefs.theme); index.html writes the first frame with the same rule, then this hook takes over (live updates + matchMedia for system).
 * Single presentation tree: CursorApp (PiRoot + PiAppBody), wrapped in PiVariantBoundary to catch render errors.
 */
export default function PiApp() {
  const formFactorState = useFormFactor()
  useLayoutEffect(() => {
    if (!isIosNative() || typeof document === "undefined") return
    document.documentElement.dataset.piPlatform = "ios"
    return () => {
      delete document.documentElement.dataset.piPlatform
    }
  }, [])
  return <PersonalApp formFactorState={formFactorState} />
}

function PersonalApp({ formFactorState }: { formFactorState: ReturnType<typeof useFormFactor> }) {
  // Consume both fragments before useRelay can restore another server's
  // credentials. Browser join and pair links belong to the serving origin.
  const [hashJoinToken, setHashJoinToken] = useState(() => takeViewerTokenFromLocation())
  const [pairEntry, setPairEntry] = useState(() => {
    const entry = takePairLinkFromLocation()
    return entry && { ...entry, visit: 0 }
  })
  const reviewPair = useCallback((code?: string) => {
    // A second scan may target the same login. Retire the previous
    // review without exposing the one-time code in a component key.
    setPairEntry(previous => code ? { code, visit: (previous?.visit ?? 0) + 1 } : null)
  }, [])
  const origin = resolveRelayWsUrl("", location, null)
  const device = usePiDevice()
  const [phoneEntry] = useState(() => device.viewport === "phone" ? parseMobileRoute(location.search) : undefined)
  const account = useRelayLogin(origin && (hashJoinToken || pairEntry) ? { url: origin, join: !!hashJoinToken } : undefined)
  const relay = useRelay(account, phoneEntry)
  const [ui, act] = usePiUiState({
    // Pin the list until navigation resolves a deliberate destination. A
    // fast initial roster can arrive before the phone shell is mounted.
    seed: phoneEntry ? { phonePage: "list" } : undefined,
    onPersistError: () => relay.pushNotice({
      level: "warning", dedupeKey: "local-prefs-save",
      title: t("This change may be lost on reload. Check browser storage and the app version."),
    }),
  })
  const hashJoinAppliedRef = useRef(false)
  useEffect(() => {
    releaseViewerLink()
    releasePairLink()
  }, [])
  useEffect(() => {
    if (!hashJoinToken || hashJoinAppliedRef.current) return
    hashJoinAppliedRef.current = true
    setHashJoinToken("")
    relay.login(hashJoinToken)
  }, [hashJoinToken, relay])
  // A missing server preference leaves this device alone.
  // Ordinary writes are initiated by the interaction setting, never by rendering a server update.
  const { syncedMobileNav: syncedNav } = relay
  const lastAdoptedNav = useRef<typeof syncedNav>(null)
  const localNavRef = useRef<PiMobileNavMode>(ui.prefs.mobileNav)
  useLayoutEffect(() => {
    localNavRef.current = ui.prefs.mobileNav
  }, [ui.prefs.mobileNav])
  useLayoutEffect(() => {
    if (!syncedNav || syncedNav === lastAdoptedNav.current) return
    lastAdoptedNav.current = syncedNav
    if (localNavRef.current !== syncedNav.mode) act.setPref("mobileNav", syncedNav.mode)
  }, [syncedNav, act])
  // E5: device-report adoption dual-write. useRelay rewrites the legacy
  // key (pi_remote_style) itself when a report is adopted; the PiPrefs
  // copy belongs to usePiUiState, so the adopted values are applied
  // here through act.setPref -- the same owner channel as the mobileNav
  // adoption above. A raw localStorage write from the relay side would
  // be clobbered by the next whole-object prefs write-back and would
  // never reach direct readers of ui.prefs. Fields absent from an
  // adoption (their fold protected an in-flight push) are left alone.
  const adoptedSwitches = relay.adoptedSwitches
  const localSwitchPrefsRef = useRef(ui.prefs)
  useLayoutEffect(() => {
    localSwitchPrefsRef.current = ui.prefs
  }, [ui.prefs])
  useEffect(() => {
    if (!adoptedSwitches) return
    const local = localSwitchPrefsRef.current
    if (adoptedSwitches.dialogRemoteAnswer !== undefined && adoptedSwitches.dialogRemoteAnswer !== local.dialogRemoteAnswer) {
      act.setPref("dialogRemoteAnswer", adoptedSwitches.dialogRemoteAnswer)
    }
    if (adoptedSwitches.askUserEnabled !== undefined && adoptedSwitches.askUserEnabled !== local.askUserEnabled) {
      act.setPref("askUserEnabled", adoptedSwitches.askUserEnabled)
    }
    if (adoptedSwitches.approvalGateEnabled !== undefined && adoptedSwitches.approvalGateEnabled !== local.approvalGateEnabled) {
      act.setPref("approvalGateEnabled", adoptedSwitches.approvalGateEnabled)
    }
    if (adoptedSwitches.approvalGateTier !== undefined && adoptedSwitches.approvalGateTier !== local.approvalGateTier) {
      act.setPref("approvalGateTier", adoptedSwitches.approvalGateTier as PiApprovalGateTier)
    }
  }, [adoptedSwitches, act])
  // Room-scoped notices (e.g. the encrypted-room notice) describe the room
  // on screen. Leaving the session view ends that context on desktop and
  // phone alike, so retract them here at the app root: the current room's
  // scope, plus any room-scoped notice that landed late (a crypto_required frame from a
  // background room restore) — swept whenever the visible notice list
  // changes while off the session view. Unscoped (global) notices are
  // untouched.
  useEffect(() => {
    if (ui.view === "session") return
    if (relay.roomId) relay.retractNoticeScope(`room:${relay.roomId}`)
    for (const n of relay.notices ?? []) {
      if (n.scope && n.scope.startsWith("room:")) relay.retractNoticeScope(n.scope)
    }
  }, [ui.view, relay.roomId, relay.notices, relay])
  const theme = usePiTheme(ui.prefs.theme, act)
  // Native callbacks should observe only committed state, including after a session switch.
  const nativeState = { ui, pairEntry, isPhone: device.viewport === "phone", formFactor: formFactorState.formFactor, snapshot: formFactorState.snapshot, relay }
  const androidStateRef = useRef(nativeState)
  useLayoutEffect(() => {
    androidStateRef.current = nativeState
  })
  // iPadOS native UIKeyCommand shortcuts dispatched by PiBridgeViewController (`pi:native-shortcut`).
  useEffect(() => {
    if (!isIosNative() || typeof window === "undefined") return
    const onShortcut = (event: Event) => {
      const action = (event as CustomEvent<{ action?: string }>).detail?.action
      if (!action) return
      const cur = androidStateRef.current
      switch (action) {
        case "palette":
          act.setPaletteOpen(!cur.ui.paletteOpen)
          break
        case "new-session":
          act.newSession()
          break
        case "toggle-sidebar":
          act.toggleSidebar()
          break
        case "toggle-pane":
          act.setPane(cur.ui.pane ? null : "changes")
          break
        case "pane:shell":
          act.setPane("shell")
          break
        case "pane:terminal":
          act.setPane("terminal")
          break
        case "pane:changes":
          act.setPane("changes")
          break
        case "pane:file":
          act.setPane("file")
          break
        case "stop":
          cur.relay.abort()
          break
        case "prev-session":
        case "next-session": {
          const onlineRooms = cur.relay.rooms.filter((room) => room.online)
          if (onlineRooms.length < 2) break
          const idx = onlineRooms.findIndex((room) => room.id === cur.relay.roomId)
          const delta = action === "next-session" ? 1 : -1
          const next = onlineRooms[(idx < 0 ? 0 : idx + delta + onlineRooms.length) % onlineRooms.length]
          if (next) {
            cur.relay.selectRoom(next.id)
            act.openSession()
          }
          break
        }
        default:
          break
      }
    }
    window.addEventListener("pi:native-shortcut", onShortcut)
    return () => window.removeEventListener("pi:native-shortcut", onShortcut)
  }, [act])
  // Native Android lifecycle: hardware/gesture back stack, foreground reconnect, and pi-remote:// deep links.
  useEffect(() => {
    if (!isAndroidNative() || typeof window === "undefined") return
    const onKeyDown = (event: KeyboardEvent) => {
      const cur = androidStateRef.current
      if (cur.formFactor === "compact") return
      if (cur.snapshot.windowMode !== "dex" && !cur.snapshot.hardwareKeyboardConnected) return
      const target = event.target as HTMLElement | null
      const inEditable = Boolean(
        target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable),
      )
      const shortcut = resolveDeXShortcut(event)
      if (!shortcut) return
      if (inEditable && shortcut !== "escape" && shortcut !== "palette") return
      event.preventDefault()
      switch (shortcut) {
        case "palette":
          act.setPaletteOpen(true)
          break
        case "new-session":
          act.newSession()
          break
        case "toggle-sidebar":
          toggleSidebarOrDrawer(act.toggleSidebar)
          break
        case "toggle-pane":
          act.togglePane()
          break
        case "tab-1":
          act.setPane("changes")
          break
        case "tab-2":
          act.setPane("terminal")
          break
        case "tab-3":
          act.setPane("shell")
          break
        case "tab-4":
          act.setPane("file")
          break
        case "abort":
          void cur.relay.abort()
          break
        case "escape": {
          const drawer = sidebarDrawerState()
          if (cur.ui.paletteOpen) act.setPaletteOpen(false)
          else if (cur.ui.dialog) act.closeDialog()
          else if (cur.ui.sheet) act.closeSheet()
          else if (cur.ui.menu) act.closeMenu()
          else if (drawer.active && drawer.open) setSidebarDrawerOpen(false)
          else if (cur.ui.pane) act.setPane(null)
          break
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [act])
  useEffect(() => {
    return attachAndroidAppListeners({
      onBack: () => {
        if (typeof document !== "undefined") {
          const nestedBack =
            document.querySelector<HTMLButtonElement>(".settings-modal-close") ??
            document.querySelector<HTMLButtonElement>('[data-cw-id="pi-qr-scanner-close"]') ??
            document.querySelector<HTMLButtonElement>('[data-cw-id="pi-qr-source-cancel"]') ??
            document.querySelector<HTMLButtonElement>('[data-cw-id="pi-model-sheet-back"]') ??
            document.querySelector<HTMLButtonElement>(`[data-pi-hub-qr-panel] button[aria-label="${t("Close QR code panel")}"]`) ??
            document.querySelector<HTMLButtonElement>(`[data-controller-qr-panel] button[aria-label="${t("Close QR code panel")}"]`) ??
            document.querySelector<HTMLButtonElement>('[data-pi-settings-mobile] .sm-ops-back') ??
            document.querySelector<HTMLButtonElement>('[data-pi-settings-mobile]:not([data-pi-settings-page="index"]) .sm-back')
          if (nestedBack) {
            nestedBack.click()
            return true
          }
        }
        const cur = androidStateRef.current
        // Phone-local actions, menus and pending links are below native
        // dialogs and sheets, but above the underlying chat or list.
        if (cur.isPhone && !cur.pairEntry && !cur.ui.dialog && !cur.ui.sheet && !cur.ui.menu && !cur.ui.paletteOpen) {
          if (!window.dispatchEvent(new Event(MOBILE_BACK_EVENT, { cancelable: true }))) return true
        }
        const drawer = sidebarDrawerState()
        const action = resolveAndroidBackAction({
          hasPairEntry: !!cur.pairEntry,
          hasMenu: !!cur.ui.menu,
          hasSheet: !!cur.ui.sheet,
          hasDialog: !!cur.ui.dialog,
          paletteOpen: cur.ui.paletteOpen,
          hasSearch: cur.ui.search !== null,
          view: cur.ui.view,
          hasPane: cur.ui.pane !== null,
          hasTabletOverlayPane: cur.formFactor === "tablet-compact" && cur.ui.pane !== null,
          hasTabletOverlaySidebar: drawer.active && drawer.open,
          deviceHub: cur.ui.deviceHub,
          phonePage: cur.ui.phonePage,
          isPhone: cur.isPhone,
        })
        switch (action) {
          case "close-pair":
            setPairEntry(null)
            return true
          case "close-menu":
            act.closeMenu()
            return true
          case "close-sheet":
            act.closeSheet()
            return true
          case "close-dialog":
            act.closeDialog()
            return true
          case "close-palette":
            act.setPaletteOpen(false)
            return true
          case "close-search":
            act.setSearch(null)
            return true
          case "close-settings":
            if (act.closeSettings) act.closeSettings()
            else act.openSession()
            return true
          case "close-subview":
            act.openSession()
            return true
          case "close-overlay-pane":
          case "close-pane":
            act.setPane(null)
            return true
          case "close-overlay-sidebar":
            setSidebarDrawerOpen(false)
            return true
          case "back-to-list":
            act.setPhonePage("list")
            return true
          case "exit":
            return false
        }
      },
      onExitWarn: () => {
        androidStateRef.current.relay.notify(t("Press back again to exit Pi-Remote"), "warn")
      },
      onResume: () => {
        const curRelay = androidStateRef.current.relay
        if (curRelay.token && !curRelay.authed) curRelay.reconnectNow()
      },
      onDeepLink: (url) => {
        const trimmedUrl = String(url || "").trim()
        if (/^pi-remote:\/\/live-demo\b/i.test(trimmedUrl)) {
          const phaseMatch = /[?&]phase=([a-z]+)/i.exec(trimmedUrl)
          const demoPhase = phaseMatch?.[1]?.toLowerCase() === "asking" ? "asking" : undefined
          void (async () => {
            await androidLiveUpdateRequestPermission()
            await androidLiveUpdateRunDemo(demoPhase)
          })()
          return
        }
        const parsed = parseRelayInput(url)
        if ("error" in parsed) return
        const selected = androidStateRef.current.relay.switchServer?.(parsed.wsUrl, {
          ...(parsed.token ? { token: parsed.token } : {}),
          ...(parsed.name ? { name: parsed.name } : {}),
        })
        if (!selected?.ok) return
        reviewPair(parsed.pairCode)
      },
    })
  }, [act, reviewPair])
  const app: VariantAppProps = {
    onReviewPair: reviewPair,
    relay,
    ui,
    act,
    keyboardOpen: device.frame.keyboard,
    theme,
    layout: device.viewport,
    device: device.frame,
  }
  // Serverless mode §4.3: when opened via a Cloudflare quick tunnel, show a subtle top-center badge explaining the connection mode.
  // Pure frontend check (relay.isViaTunnel inspects page origin hostname), informational only;
  // shown on both the landing page (tunnel QR scan for linking a new device) and the main app.
  const tunnelBadge = relay.isViaTunnel ? (
    <div className="pointer-events-none fixed inset-x-0 top-2 z-[90] flex justify-center px-4">
      <span className="rounded-full border border-solid border-(--cw-border) bg-(--cw-surface) px-3 py-1 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary) shadow-lg">
        {TUNNEL_COPY.badge}
      </span>
    </div>
  ) : null
  if (pairEntry) {
    // "View devices" after success: set pairing overlay open in ui state before leaving landing page so it mounts open immediately
    const showDevices = () => {
      const overlay = { id: PI_UI_IDS.pairing }
      if (device.viewport === "phone") act.openSheet(overlay)
      else act.openDialog(overlay)
      setPairEntry(null)
    }
    return (
      <>
        {tunnelBadge}
        <PairLinkLanding
          key={JSON.stringify([relay.settingsSession.id, pairEntry.visit])}
          relay={relay}
          initialCode={pairEntry.code}
          onExit={() => setPairEntry(null)}
          onShowDevices={showDevices}
        />
      </>
    )
  }
  return (
    <PiSettingsHost relay={relay} ui={ui} act={act} keyboardOpen={device.frame.keyboard}>
      {tunnelBadge}
      <PiVariantBoundary>
        <CursorApp {...app} />
      </PiVariantBoundary>
    </PiSettingsHost>
  )
}
