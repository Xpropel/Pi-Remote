import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useAppearance } from "@/pi/hooks/useAppearance"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { usePiDevice } from "@/pi/hooks/usePiDevice"
import { parseMobileRoute } from "@/mobile/model"
import { useFormFactor } from "@/pi/tablet/useFormFactor"
import { usePiTheme } from "@/pi/hooks/usePiTheme"
import { usePiUiState } from "@/pi/hooks/usePiUiState"
import { CursorFrame } from "@/pi/variants/cursor/CursorFrame"
import { LoginContainer } from "@/pi/containers/LoginContainer"
import { releasePairLink, takePairLinkFromLocation } from "@/relay/pairEntry"
import {
  isIosNative, isNativeApp, releaseViewerLink,
  resolveRelayWsUrl, takeViewerTokenFromLocation, TUNNEL_COPY,
} from "@/relay/relayEndpoint"
import type { Relay } from "@/relay/useRelay"
import { useLoginCommands, useRelayLogin } from "@/relay/useRelayLogin"
import "@/pi/styles/privacy.css"
import { t } from "../i18n/index.ts"
import { loadPersonalRelay, preparePersonalRelay } from "./personalEntry"

const PersonalRelay = lazy(loadPersonalRelay)

function Connecting() {
  return <div className="pi-mode-loading"><span role="status">{t("Connecting…")}</span></div>
}

/** A single login, preference state and viewport survive sign-in and
 * desktop/phone changes. The first web form has no socket or history. */
export default function PiApp() {
  const formFactorState = useFormFactor()
  useLayoutEffect(() => {
    if (!isIosNative() || typeof document === "undefined") return
    document.documentElement.dataset.piPlatform = "ios"
    return () => {
      delete document.documentElement.dataset.piPlatform
    }
  }, [])
  const entry = useEntry()
  // Native launches also own Back, foreground and incoming link handlers.
  // Keep the runtime mounted on sign-out to retain transport errors and
  // account cleanup until the person leaves this mode.
  const started = isNativeApp() || entry.account.started || !!entry.hashJoinToken || !!entry.pairEntry
  return (
    <>
      {entry.account.isViaTunnel && <TunnelBadge />}
      {started ? (
        <Suspense fallback={<Connecting />}>
          <PersonalRelay formFactorState={formFactorState} entry={entry} />
        </Suspense>
      ) : <FirstLogin entry={entry} />}
    </>
  )
}

function useEntry() {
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
  const notify = useRef<Relay["pushNotice"] | undefined>(undefined)
  const bindNotices = useCallback((push: Relay["pushNotice"]) => {
    notify.current = push
    return () => { notify.current = undefined }
  }, [])
  const [ui, act] = usePiUiState({
    // Pin the list until navigation resolves a deliberate destination. A
    // fast initial roster can arrive before the phone shell is mounted.
    seed: phoneEntry ? { phonePage: "list" } : undefined,
    onPersistError: () => notify.current?.({
      level: "warning", dedupeKey: "local-prefs-save",
      title: t("This change may be lost on reload. Check browser storage and the app version."),
    }),
  })
  const theme = usePiTheme(ui.prefs.theme, act)
  useEffect(() => {
    releaseViewerLink()
    releasePairLink()
  }, [])
  return { account, device, phoneEntry, ui, act, theme, bindNotices, hashJoinToken, setHashJoinToken, pairEntry, setPairEntry, reviewPair }
}

export type PersonalEntry = ReturnType<typeof useEntry>

function FirstLogin({ entry }: { entry: PersonalEntry }) {
  const { account, ui, act, theme, device, reviewPair } = entry
  const commands = useLoginCommands(account)
  const { targetUrl, relayUrl, authError, savedServers, removeSavedServer, restoreSavedServer } = account
  const prefs = usePiSettingsPrefs()
  useAppearance(ui, act, prefs)
  return (
    <CursorFrame layout={device.viewport} theme={theme} keyboardOpen={device.frame.keyboard} device={device.frame}>
      <LoginContainer variant={device.viewport} act={act} onReviewPair={reviewPair} prepare={preparePersonalRelay} relay={{
        ...commands, authError, savedServers, removeSavedServer, restoreSavedServer,
        relayUrl: targetUrl, customRelayUrl: relayUrl,
      }} />
    </CursorFrame>
  )
}

function TunnelBadge() {
  return (
    <div className="pointer-events-none fixed inset-x-0 top-2 z-[90] flex justify-center px-4">
      <span className="rounded-full border border-solid border-(--cw-border) bg-(--cw-surface) px-3 py-1 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary) shadow-lg">
        {TUNNEL_COPY.badge}
      </span>
    </div>
  )
}
