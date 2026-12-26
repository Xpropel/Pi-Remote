import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import type { ComputerMcp, McpCommit, McpTarget } from "../../../relay/data/computerMcp.ts"
import { mcpError } from "./mcpEdits.ts"
import { MCP_VISIBLE, patchMcpWindow, readMcpWindow, type McpWindow } from "./mcpWindow.ts"

type View = {
  phase: "loading" | "ready" | "error"
  page?: McpWindow
  offset: number
  error?: string
}
const loading: View = { phase: "loading", offset: 0 }

/** Each request, including a delayed filter, belongs to the exact
 * login + device + project + search. Render only one bounded page on
 * either screen size and reuse the loaded rows when moving back. */
export function useMcpPage(client: ComputerMcp, target: McpTarget) {
  const [text, setText] = useState("")
  const query = text.trim()
  const [attempt, setAttempt] = useState(0)
  const scope = useMemo(() => ({ client, target, query, attempt }), [client, target, query, attempt])
  const [result, setResult] = useState<{ scope: object; view: View }>()
  const state = result?.scope === scope ? result.view : loading
  const current = useRef<typeof scope | null>(null)
  const pending = useRef<AbortController | null>(null)
  const latest = useRef(state)
  const publish = useCallback((view: View) => {
    if (current.current !== scope) return
    latest.current = view
    setResult({ scope, view })
  }, [scope])

  const reload = useCallback(() => setAttempt(value => value + 1), [])
  useLayoutEffect(() => {
    current.current = scope
    latest.current = loading
    const onUpdate = (commit?: McpCommit) => {
      const view = latest.current
      const page = commit && view.page && !pending.current && patchMcpWindow(view.page, commit)
      if (page) publish({ ...view, page })
      else reload()
    }
    let stop: (() => void) | undefined
    try { stop = client.observe(target, onUpdate) }
    catch (error) { publish({ phase: "error", error: mcpError(error), offset: 0 }) }
    return () => {
      stop?.()
      current.current = null
      pending.current?.abort()
      pending.current = null
    }
  }, [client, target, publish, reload, scope])

  const read = useCallback(async (before?: McpWindow) => {
    if (pending.current || current.current !== scope) return
    const operation = new AbortController()
    pending.current = operation
    const offset = latest.current.offset
    if (before) publish({ phase: "loading", offset, page: before })
    try {
      const page = await readMcpWindow(client, target, query, operation.signal, before)
      if (operation.signal.aborted) return
      const next = before ? offset + MCP_VISIBLE : 0
      publish({ phase: "ready", page, offset: next < page.servers.length ? next : 0 })
    } catch (error) {
      if (!operation.signal.aborted) publish({ phase: "error", error: mcpError(error), offset: 0 })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }, [client, target, scope, query, publish])

  useEffect(() => {
    const timer = window.setTimeout(() => { void read() }, query ? 220 : 0)
    return () => window.clearTimeout(timer)
  }, [query, read])

  const { page, offset, phase } = state
  const move = (direction: -1 | 1) => {
    if (!page || phase !== "ready") return
    const desired = offset + direction * MCP_VISIBLE
    if (desired < 0 || desired >= page.total) return
    if (desired < page.servers.length) publish({ phase: "ready", page, offset: desired })
    else if (page.nextCursor) void read(page)
  }
  return { ...state, text, setText, move, reload }
}
