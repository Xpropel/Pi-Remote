import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import type { Relay } from "@/relay/useRelay"
import { errorCode } from "@/relay/devices"
import { t } from "@/i18n"
import {
  authorizedViewerRowsOf, viewerRosterAdminOnlyOf, type AuthorizedViewerRow,
} from "./identityLogic"

type Grant = Relay["viewerGrant"]
export type RosterState =
  | { phase: "loading" | "offline" | "unsupported" | "admin-only" }
  | { phase: "error"; text: string }
  | { phase: "ready"; rows: AuthorizedViewerRow[]; offset: number; total: number; revision: string; nextCursor: string | null; refreshing: boolean }

const PAGE = 40

/** Keep only the visible registration page. A request, its data and any
 * confirmation all belong to the same live authorization. */
export function useViewerRegistry(relay: Relay) {
  const { viewerGrant: grant, listViewers } = relay
  const available = relay.viewerIdentity.available
  const current = useRef<Grant | null>(null)
  const request = useRef<AbortController | null>(null)
  const [result, setResult] = useState<{ grant: Grant; roster: RosterState } | null>(null)
  const [selected, setSelected] = useState<{
    kind: "edit" | "revoke"; row: AuthorizedViewerRow; button: HTMLButtonElement
  } | null>(null)
  const isCurrent = useCallback(() => grant === current.current, [grant])

  useLayoutEffect(() => {
    current.current = grant
    return () => {
      current.current = null
      request.current?.abort()
      request.current = null
    }
  }, [grant])

  const readPage = useCallback(async (cursor?: string) => {
    if (!isCurrent() || !available || grant.mode === "required" || grant.mode === "offline") return
    request.current?.abort()
    const pending = new AbortController()
    request.current = pending
    const valid = () => request.current === pending && isCurrent()
    let roster: RosterState
    try {
      const page = await listViewers(cursor, pending.signal).catch(error => {
        if (!valid() || !cursor || errorCode(error) !== "stale_cursor") throw error
        // A changed registration invalidates the entire prior order. Never
        // append rows from a different revision or reuse its confirmation.
        setResult(null)
        return listViewers(undefined, pending.signal)
      })
      if (!valid()) return
      const { revision, total, offset, nextCursor } = page
      roster = { phase: "ready", rows: authorizedViewerRowsOf(page.viewers), revision,
        total, offset, nextCursor, refreshing: false }
    } catch (error) {
      if (!valid()) return
      roster = viewerRosterAdminOnlyOf(error) ? { phase: "admin-only" } : {
        phase: "error", text: error instanceof Error ? error.message : t("Request failed"),
      }
    }
    request.current = null
    setResult({ grant, roster })
  }, [available, grant, listViewers, isCurrent])

  if (result && result.grant !== grant) {
    setSelected(null)
    setResult(null)
  }
  useEffect(() => { void readPage() }, [readPage])
  const refreshRoster = useCallback(async (cursor?: string) => {
    if (!isCurrent()) return
    setSelected(null)
    setResult(last => last?.grant === grant && last.roster.phase === "ready"
      ? { grant, roster: { ...last.roster, refreshing: true } } : null)
    await readPage(cursor)
  }, [grant, isCurrent, readPage])

  const roster: RosterState = !available ? { phase: "unsupported" }
    : grant.mode === "offline" ? { phase: "offline" }
    : grant.mode === "required" ? { phase: "admin-only" }
    : result?.grant === grant ? result.roster : { phase: "loading" }
  const target = roster.phase === "ready" && !roster.refreshing && selected && roster.rows.includes(selected.row) ? selected : null
  const previousCursor = roster.phase === "ready" && roster.offset > PAGE ? roster.revision + "." + (roster.offset - PAGE) : undefined
  return { roster, refreshRoster, previousCursor, target, setSelected, isCurrent }
}
