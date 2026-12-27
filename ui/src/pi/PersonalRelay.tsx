import { useEffect, useLayoutEffect, useRef } from "react"
import { useRelay } from "@/relay/useRelay"
import { isAndroidNative, isIosNative, parseRelayInput } from "@/relay/relayEndpoint"
import { MOBILE_BACK_EVENT } from "@/mobile/model"
import { PiSettingsHost } from "@/pi/hooks/PiSettingsHost"
import { CursorApp } from "@/pi/variants/cursor/CursorApp"
import type { useFormFactor } from "@/pi/tablet/useFormFactor"
import type { PersonalEntry } from "./PiApp"
import { t } from "../i18n/index.ts"
import { setSidebarDrawerOpen, sidebarDrawerState, toggleSidebarOrDrawer } from "@/pi/hooks/useSidebarDrawer"
import type { PiMobileNavMode } from "@/pi/mobile/types"
import type { PiApprovalGateTier } from "@/pi/model/prefs"
import { PI_UI_IDS } from "@/pi/containers/types"
import { PairLinkLanding } from "@/pi/PairLinkLanding"
import { PiVariantBoundary } from "@/pi/PiVariantBoundary"
import type { VariantAppProps } from "@/pi/variants/types"
import { attachAndroidAppListeners, resolveAndroidBackAction, resolveDeXShortcut } from "@/platform/android"
import { androidLiveUpdateRequestPermission, androidLiveUpdateRunDemo } from "@/platform/liveActivity"

/** The transport, native events and authenticated UI share a single
 * controller. Keep it mounted while reconnecting and on sign-out. */
export default function PersonalRelay({ formFactorState, entry }: {
  formFactorState: ReturnType<typeof useFormFactor>; entry: PersonalEntry
}) {
  const relay = useRelay(entry.account, entry.phoneEntry)
  const { device, ui, act, theme, bindNotices, hashJoinToken, setHashJoinToken, pairEntry, setPairEntry, reviewPair } = entry
  useLayoutEffect(() => bindNotices(relay.pushNotice), [bindNotices, relay.pushNotice])
  const hashJoinAppliedRef = useRef(false)
  useLayoutEffect(() => {
    if (!hashJoinToken || hashJoinAppliedRef.current) return
    hashJoinAppliedRef.current = true
    setHashJoinToken("")
    relay.login(hashJoinToken)
  }, [hashJoinToken, relay, setHashJoinToken])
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
  }, [act, reviewPair, setPairEntry])
  if (hashJoinToken) return null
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
  if (pairEntry) {
    // "View devices" after success: set pairing overlay open in ui state before leaving landing page so it mounts open immediately
    const showDevices = () => {
      const overlay = { id: PI_UI_IDS.pairing }
      if (device.viewport === "phone") act.openSheet(overlay)
      else act.openDialog(overlay)
      setPairEntry(null)
    }
    return (
      <PairLinkLanding
        key={JSON.stringify([relay.settingsSession.id, pairEntry.visit])}
        relay={relay}
        initialCode={pairEntry.code}
        onExit={() => setPairEntry(null)}
        onShowDevices={showDevices}
      />
    )
  }
  return (
    <PiSettingsHost relay={relay} ui={ui} act={act} keyboardOpen={device.frame.keyboard}>
      <PiVariantBoundary>
        <CursorApp {...app} />
      </PiVariantBoundary>
    </PiSettingsHost>
  )
}
