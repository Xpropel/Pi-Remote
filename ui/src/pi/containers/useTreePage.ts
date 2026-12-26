import { useEffect, useMemo, useState } from "react"
import type { TreeFilterMode } from "@/chat/treeFlatten"
import { readTreePage, treeError, type TreePage, type TreeRead } from "@/relay/branchTree"
import { commandErrorText } from "./cShared"
import type { Relay } from "./types"

type View = "tree" | "fork" | "clone"

/** Never display results under a different query, owner or branch. Offset
 * changes preserve the version the user saw. A refresh starts at the
 * current leaf and requires a new, explicit user selection. */
export function useTreePage(relay: Relay, open: boolean, view: View) {
  const { runCommand, roomId, draftKey, historyEpoch, selectionNonce, captureDraft, settingsSession } = relay
  const [query, setText] = useState("")
  const [mode, setMode] = useState<TreeFilterMode>(view === "fork" ? "user-only" : "default")
  const [position, move] = useState<TreeRead["position"]>()
  const [refresh, setRefresh] = useState(0)
  const owner = JSON.stringify([settingsSession.id, draftKey, historyEpoch, selectionNonce])
  const search = query.trim()
  const request = useMemo(() => open ? {
    owner, refresh,
    params: { sessionId: roomId, position, mode, query: search, activeOnly: view === "fork", summary: view === "clone" },
  } : null, [owner, refresh, open, roomId, position, mode, search, view])
  const [reply, setReply] = useState<{ request: typeof request; page?: TreePage; error?: string }>()
  const current = request && reply?.request === request ? reply : null
  const page = current?.page
  const phase: "error" | "ready" | "loading" = current?.error ? "error" : page ? "ready" : "loading"
  useEffect(() => {
    if (!request) return
    let disposed = false
    const selection = captureDraft()
    const live = () => !disposed && selection.active()
    const fetchPage = () => {
      if (!live()) return
      readTreePage(runCommand, request.params).then(
        page => { if (live()) setReply({ request, page }) },
        error => { if (live()) setReply({ request, error: treeError(error) || commandErrorText(error) }) },
      )
    }
    const timer = window.setTimeout(fetchPage, request.params.query && !request.params.position ? 220 : 0)
    return () => {
      disposed = true
      window.clearTimeout(timer)
    }
  }, [runCommand, request, captureDraft])

  return {
    page, query, mode,
    phase,
    error: current?.error,
    setQuery: (value: string) => { move(undefined); setText(value) },
    setFilter: (value: TreeFilterMode) => { move(undefined); setMode(value) },
    reload: () => { move(undefined); setRefresh(n => n + 1) },
    invalidate: (error: string) => setReply({ request, error }),
    pager: page && {
      offset: page.offset, count: page.rows.length, total: page.total,
      focus: position || search ? "first" as const : view === "fork" ? "last" as const : "current" as const,
      move: (offset: number) => move({ offset, ifRevision: page.revision }),
    },
  }
}
