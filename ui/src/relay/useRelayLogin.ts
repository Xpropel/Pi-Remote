import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { LoginSession, SIGN_OUT_KEY } from "./loginSession"
import {
  hasTeamCredential, isViaTunnelHostname, parseRelayInput, relayDisplayHostFromUrl, teamCredentialHint,
  RELAY_SERVERS_STORAGE_KEY, loadSavedServers, removeServerProfile, saveServerProfile, type RelayServerProfile,
} from "./relayEndpoint"
import { t } from "../i18n/index.ts"
import { wsUrl } from "./targetUrl.ts"

export type RelayLanding = { url: string; join: boolean }

/** Shared storage contains a last successful login. Each tab keeps its own
 * endpoint until that tab switches. Only explicit sign-out closes peers. */
export function useRelayLogin(landing?: RelayLanding) {
  const [session] = useState(() => {
    let storage: Storage | null = null
    try { storage = window.localStorage } catch { /* session-only login */ }
    return new LoginSession(storage, wsUrl(""), landing)
  })
  const [relayUrl, setRelayUrl] = useState(session.custom)
  const [token, setToken] = useState(session.viewer)
  const [started, setStarted] = useState(() => !!session.viewer || !!landing)
  const tokenRef = useRef(token)
  const [authError, setAuthError] = useState("")
  const targetUrl = useMemo(() => wsUrl(relayUrl), [relayUrl])
  const isViaTunnel = useMemo(() => {
    const host = relayDisplayHostFromUrl(targetUrl).replace(/:\d+$/, "")
    return isViaTunnelHostname(location.hostname) || isViaTunnelHostname(host)
  }, [targetUrl])
  const [adminToken, setAdminTokenValue] = useState(session.admin)
  const [savedServers, setSavedServers] = useState(() => loadSavedServers())
  const loginId = session.id
  const setAdminToken = useCallback((next: string) => {
    if (hasTeamCredential(next) || (next && loginId !== session.id)) return
    session.setAdmin(next)
    setAdminTokenValue(session.admin)
  }, [loginId, session])

  const beginLogin = useCallback((custom: string, next: string, name?: string) => {
    session.begin(custom, wsUrl(custom))
    setStarted(true)
    setRelayUrl(custom)
    setAdminTokenValue("")
    setToken(next)
    if (custom) setSavedServers(saveServerProfile({ url: custom, name }))
  }, [session])
  const acceptLogin = useCallback((url: string, viewer: string, name?: string) => {
    const list = session.accept(url, viewer, name)
    if (list) setSavedServers(list)
  }, [session])
  const forgetLogin = useCallback((current: string, explicit: boolean) => {
    setSavedServers(session.forget(current, explicit))
    setAdminTokenValue("")
  }, [session])

  const removeSavedServer = useCallback((idOrUrl: string) => {
    setSavedServers(removeServerProfile(idOrUrl))
  }, [])
  const restoreSavedServer = useCallback((profile: RelayServerProfile) => {
    // Never restore a token from an undo snapshot. Another tab may already
    // have signed out. Keep the address and ask for the current credential.
    setSavedServers(saveServerProfile({ url: profile.url, name: profile.name }))
  }, [])

  useEffect(() => {
    const refresh = (e: StorageEvent) => {
      if (e.key === RELAY_SERVERS_STORAGE_KEY || e.key === null) setSavedServers(loadSavedServers())
    }
    window.addEventListener("storage", refresh)
    return () => window.removeEventListener("storage", refresh)
  }, [])

  return {
    session, started, token, setToken, adminToken, setAdminToken, relayUrl, savedServers, beginLogin,
    acceptLogin, forgetLogin, removeSavedServer, restoreSavedServer, targetUrl, tokenRef, authError, setAuthError, isViaTunnel,
  }
}

export type RelayLoginState = ReturnType<typeof useRelayLogin>

/** Login and server selection share a single credential check and session
 * transition. Only a mounted connection has a previous socket to retire. */
export function useLoginCommands(
  account: RelayLoginState,
  { resetLogin, setEverConnected }: { resetLogin?: () => void; setEverConnected?: (value: boolean) => void } = {},
) {
  const { targetUrl, relayUrl, session: loginSession, beginLogin, tokenRef, setAuthError } = account
  const login = useCallback((value: string) => {
    const next = value.trim()
    if (hasTeamCredential(next)) { setAuthError(teamCredentialHint()); return }
    if (!next) { setAuthError(t("Enter viewerToken")); return }
    tokenRef.current = next
    setEverConnected?.(false)
    setAuthError("")
    beginLogin(relayUrl, next)
  }, [beginLogin, relayUrl, setAuthError, setEverConnected, tokenRef])

  /** Switching only selects a server. A successful handshake remembers its token. */
  const switchServer = useCallback(
    (rawUrl: string, opts?: { token?: string; name?: string }): { ok: true; url: string; host: string } | { ok: false; error: string } => {
      const parsed = parseRelayInput(rawUrl)
      if ("error" in parsed) return { ok: false, error: parsed.error }
      const next = (opts?.token ?? parsed.token ?? "").trim()
      if (hasTeamCredential(next)) return { ok: false, error: teamCredentialHint() }
      if (targetUrl === parsed.wsUrl && next && tokenRef.current === next) {
        return { ok: true, url: parsed.wsUrl, host: parsed.host }
      }
      if (tokenRef.current && resetLogin) { loginSession.detach(); resetLogin() }
      tokenRef.current = next
      beginLogin(parsed.wsUrl, next, opts?.name || parsed.name)
      setAuthError("")
      return { ok: true, url: parsed.wsUrl, host: parsed.host }
    },
    [targetUrl, resetLogin, beginLogin, loginSession, setAuthError, tokenRef],
  )

  return { login, switchServer }
}

export function usePeerLogout(session: LoginSession, reset: () => void) {
  useEffect(() => {
    const check = (event: StorageEvent) => {
      if (event.storageArea !== window.localStorage) return
      if (event.key !== null && (event.key !== SIGN_OUT_KEY || !session.signedOutElsewhere(event.newValue))) return
      session.detach()
      reset()
    }
    window.addEventListener("storage", check)
    return () => window.removeEventListener("storage", check)
  }, [session, reset])
}
