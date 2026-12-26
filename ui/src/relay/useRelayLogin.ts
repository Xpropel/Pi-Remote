import { useCallback, useEffect, useState } from "react"
import { LoginSession, SIGN_OUT_KEY } from "./loginSession"
import {
  hasTeamCredential, RELAY_SERVERS_STORAGE_KEY, loadSavedServers, removeServerProfile, saveServerProfile, type RelayServerProfile,
} from "./relayEndpoint"
import { wsUrl } from "./relayHelpers"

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
    session, token, setToken, adminToken, setAdminToken, relayUrl, savedServers, beginLogin,
    acceptLogin, forgetLogin, removeSavedServer, restoreSavedServer,
  }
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
