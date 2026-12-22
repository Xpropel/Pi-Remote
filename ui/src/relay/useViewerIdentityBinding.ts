import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  EMPTY_VIEWER_IDENTITY_STATE, getDefaultViewerIdentityCore, type ViewerIdentityCore,
} from "./viewerIdentity"

/** Select one identity before the first dial. A storage read started on
 * another relay must never become this socket's authentication provider. */
export function useViewerIdentityBinding(targetUrl: string, legacyUrl: string) {
  const [binding, setBinding] = useState({ url: targetUrl, value: EMPTY_VIEWER_IDENTITY_STATE })
  const viewerIdentity = binding.url === targetUrl ? binding.value : EMPTY_VIEWER_IDENTITY_STATE
  const identityCoreRef = useRef<ViewerIdentityCore | null>(null)
  const ready = useRef<Promise<ViewerIdentityCore | null> | null>(null)
  const keyAuthBlockedFpRef = useRef<string | null>(null)
  const revision = useRef(0)
  useLayoutEffect(() => {
    const nextRevision = revision.current + 1
    keyAuthBlockedFpRef.current = null
    return () => {
      revision.current = nextRevision
      identityCoreRef.current = null
      ready.current = null
    }
  }, [targetUrl])
  const syncIdentityState = useCallback(() => {
    setBinding({ url: targetUrl, value: identityCoreRef.current?.snapshot() ?? EMPTY_VIEWER_IDENTITY_STATE })
  }, [targetUrl])
  const ensureIdentityReady = useCallback(() => {
    if (!ready.current) {
      const started = revision.current
      ready.current = getDefaultViewerIdentityCore(targetUrl, legacyUrl).then(core => {
        if (started !== revision.current) return null
        identityCoreRef.current = core
        syncIdentityState()
        return core
      })
    }
    return ready.current
  }, [targetUrl, legacyUrl, syncIdentityState])
  useEffect(() => { void ensureIdentityReady() }, [ensureIdentityReady])
  return { viewerIdentity, identityCoreRef, syncIdentityState, ensureIdentityReady, keyAuthBlockedFpRef }
}
