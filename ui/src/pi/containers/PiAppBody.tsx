import { useEffect, useLayoutEffect, useRef } from "react"
import { clearHighlightCache } from "@/components/pi/conversation/highlightCache"
import { usePiFrame, usePiStatic } from "@/components/pi/shared"
import type { PiTheme } from "@/components/pi/shared/viewport"
import { hasHubDeepLink, readDeviceHubPicked, shouldAutoOpenDeviceHub } from "@/pi/model/deviceHub"
import { readPiSettingsPrefs } from "@/pi/model/settingsHost"
import { purgeSignalDecision } from "./purgeSignal"
import { DesktopApp } from "./DesktopApp"
import { DeviceHubContainer } from "./DeviceHubContainer"
import { LoginContainer } from "./LoginContainer"
import { ViewerRecovery } from "./ViewerRecovery"
import { PhoneApp } from "./PhoneApp"
import type { PiAppProps, PiVariant } from "./types"

/**
 * Root of the container tree (plan P5.3: no token -> LoginContainer, otherwise DesktopApp / PhoneApp by breakpoint).
 * Shared by the product entry PiApp and gallery #/live (LiveRoute), so both mount the exact same tree. Owned by p5-base.
 *
 * P9 B (spec §4.7.1 #5): when the active session is deleted and no other session on the same device can be selected, useRelay only emits a one-shot
 * signal `relay.purgedRoom` (without touching UI state), and this root switches to the new-session view (both desktop and phone pass through here).
 * Fires once per signal change; normal "no session selected yet" (initial empty roomId) has no signal and won't trigger it.
 */
export function PiAppBody(props: PiAppProps & { variant: PiVariant; theme?: PiTheme }) {
  const { variant, theme, ...app } = props
  const { relay, ui, act } = app
  useLayoutEffect(() => clearHighlightCache, [relay.viewerGrant, relay.draftKey, relay.historyEpoch])
  const historyEpoch = useRef(relay.historyEpoch)
  useLayoutEffect(() => {
    if (historyEpoch.current === relay.historyEpoch) return
    historyEpoch.current = relay.historyEpoch
    act.clearSessionViews()
  }, [relay.historyEpoch, act])
  /** Last processed signal timestamp (dedupes so StrictMode double-effects only call newSession once) */
  const handledPurgeAt = useRef(0)
  // Stale signals are only marked consumed without navigating (low-severity UI bug: late signal hijacking view to new-session).
  // Must run before the navigation effect below: if user already left session view or opened another session, mark `at` handled so it can't hijack later.
  useEffect(() => {
    const purge = relay.purgedRoom
    if (!purge) return
    const decision = purgeSignalDecision({ purge, handledAt: handledPurgeAt.current, roomId: relay.roomId, view: ui.view })
    if (decision === "consume") handledPurgeAt.current = purge.at
  }, [relay.purgedRoom, relay.roomId, ui.view])
  useEffect(() => {
    const purge = relay.purgedRoom
    if (!purge || purge.at === handledPurgeAt.current) return
    // Room cleanup still pending (roomId still points at deleted room) -> wait for the effect after clearRoom lands
    if (relay.roomId) return
    // User is off session view (settings / new page): defer until returning to session view (ui.view is in deps)
    if (ui.view !== "session") return
    handledPurgeAt.current = purge.at
    act.newSession()
  }, [relay.purgedRoom, relay.roomId, ui.view, act])
  // Room-scoped notice dismissal on leaving the session view lives in
  // PiApp (the one root every variant shares); this container only serves
  // the cursor tree and the dev gallery, so the hook is not repeated here.
  const frame = usePiFrame()
  const isStatic = usePiStatic()
  const checkedAutoHub = useRef(false)
  useEffect(() => {
    if (!relay.token) {
      checkedAutoHub.current = false
      return
    }
    if (checkedAutoHub.current) return
    checkedAutoHub.current = true
    const search = typeof location === "undefined" ? "" : location.search
    const picked = readDeviceHubPicked(typeof sessionStorage === "undefined" ? null : sessionStorage)
    const startView = readPiSettingsPrefs(typeof localStorage === "undefined" ? null : localStorage).startView
    if (shouldAutoOpenDeviceHub({ isProduct: frame.mode === "product", isStatic, token: relay.token, search, hubPicked: picked, startView })) {
      act.openDeviceHub()
    } else if (frame.mode === "product" && !isStatic && !hasHubDeepLink(search) && startView === "list") {
      if (variant === "desktop") act.newSession()
      else act.setPhonePage("list")
    }
  }, [relay.token, frame.mode, isStatic, variant, act])
  if (!app.relay.token) return <LoginContainer {...props} />
  if (!relay.authed && relay.authError && relay.viewerIdentity.registered) return <ViewerRecovery {...props} />
  if (ui.deviceHub && !isStatic) return <DeviceHubContainer {...app} variant={variant} theme={theme} />
  return variant === "desktop" ? <DesktopApp {...app} theme={theme} /> : <PhoneApp {...app} theme={theme} />
}
