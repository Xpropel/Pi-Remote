import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { Relay } from "@/relay/useRelay"
import { t } from "@/i18n"
import {
  authorizedViewerRowsOf, viewerRosterAdminOnlyOf, type AuthorizedViewerRow,
} from "./identityLogic"

type Grant = Relay["viewerGrant"]
export type RosterState =
  | { phase: "loading" | "offline" | "unsupported" | "admin-only" }
  | { phase: "error"; text: string }
  | { phase: "ready"; rows: AuthorizedViewerRow[] }

/** Viewer permissions and content-key backup are independent. A new ACK,
 * backup or live chat event must not cause another privileged list read. */
export function useViewerRegistry(relay: Relay) {
  const { viewerGrant: grant, listViewers } = relay
  const available = relay.viewerIdentity.available
  const current = useRef<Grant | null>(null)
  const request = useRef(0)
  const [result, setResult] = useState<{ grant: Grant; roster: RosterState } | null>(null)
  const [picked, setRevokeTarget] = useState<AuthorizedViewerRow | null>(null)
  const isCurrent = useCallback(() => grant === current.current, [grant])

  useLayoutEffect(() => {
    current.current = grant
    return () => {
      current.current = null
    }
  }, [grant])

  const refreshRoster = useCallback(async () => {
    if (!isCurrent() || !available || grant.mode === "required" || grant.mode === "offline") return
    const ticket = ++request.current
    let roster: RosterState
    try {
      const raw = await listViewers()
      if (ticket !== request.current || !isCurrent()) return
      roster = { phase: "ready", rows: authorizedViewerRowsOf(raw) }
    } catch (error) {
      if (ticket !== request.current || !isCurrent()) return
      roster = viewerRosterAdminOnlyOf(error) ? { phase: "admin-only" } : {
        phase: "error", text: error instanceof Error ? error.message : t("Request failed"),
      }
    }
    setResult({ grant, roster })
  }, [available, grant, listViewers, isCurrent])

  if (result && result.grant !== grant) {
    setRevokeTarget(null)
    setResult(null)
  }
  useEffect(() => { void refreshRoster() }, [refreshRoster])

  // The previous list and its confirmation dialog disappear in the first
  // render of a new authorization, before any asynchronous cleanup.
  const roster: RosterState = !available ? { phase: "unsupported" }
    : grant.mode === "offline" ? { phase: "offline" }
    : grant.mode === "required" ? { phase: "admin-only" }
    : result?.grant === grant ? result.roster : { phase: "loading" }
  const revokeTarget = roster.phase === "ready" && picked && roster.rows.includes(picked) ? picked : null
  return { roster, refreshRoster, revokeTarget, setRevokeTarget, isCurrent }
}
