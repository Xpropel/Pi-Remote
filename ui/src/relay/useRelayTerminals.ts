/** Terminal capsule and active tool-call state, with coalesced terminal updates. */
import { useCallback, useEffect, useRef, useState } from "react"
import {
  TERMINAL_UPDATE_FLUSH_MS,
  TOOL_END_META_MAX,
  applyToolEndMeta,
  isTerminalToolName,
  parseToolEndMetaFrame,
  reduceTerminalEvent,
  reduceTerminalEvents,
  settleTerminalItems,
  shiftTerminalEvent,
  shiftToolEndMeta,
  terminalClockOffset,
  type TerminalEvent,
  type TerminalItem,
  type ToolEndMeta,
} from "@/chat/capsules/terminalModel"

export function useRelayTerminals() {
  const [terminalItems, setTerminalItems] = useState<TerminalItem[]>([])
  const [activeToolCalls, setActiveToolCalls] = useState<Array<{ id: string; name: string; command?: string }>>([])
  const [terminalMetaRevision, setTerminalMetaRevision] = useState(0)
  const terminalPendingRef = useRef<TerminalEvent[]>([])
  const terminalTimerRef = useRef<number | null>(null)
  const terminalIdsRef = useRef(new Set<string>())
  const terminalOffsetRef = useRef<number | null>(null)
  const terminalEndMetaRef = useRef(new Map<string, ToolEndMeta>())
  const terminalHistoryIdsRef = useRef(new Set<string>())
  const terminalHistoryPendingRef = useRef(false)
  const flushTerminalUpdates = useCallback(() => {
    if (terminalTimerRef.current !== null) { window.clearTimeout(terminalTimerRef.current); terminalTimerRef.current = null }
    const pending = terminalPendingRef.current
    if (!pending.length) return
    terminalPendingRef.current = []
    const now = Date.now()
    const offset = terminalOffsetRef.current ?? 0
    setTerminalItems((cur) => reduceTerminalEvents(cur, offset ? pending.map((e) => shiftTerminalEvent(e, offset)) : pending, now))
  }, [])
  const applyTerminalEventNow = useCallback((event: TerminalEvent) => {
    flushTerminalUpdates()
    const now = Date.now()
    let offset = terminalOffsetRef.current
    if (offset === null) {
      const next = terminalClockOffset(event, now)
      if (next !== null) { offset = next; terminalOffsetRef.current = next }
    }
    const aligned = shiftTerminalEvent(event, offset ?? 0)
    const id = typeof event.toolCallId === "string" ? event.toolCallId : ""
    setTerminalItems((current) => {
      let next = reduceTerminalEvent(current, aligned, now)
      const meta = id ? terminalEndMetaRef.current.get(id) : undefined
      if (meta) next = applyToolEndMeta(next, [meta], now)
      return next
    })
    if (!id) return
    if (event.type === "tool_execution_end") terminalIdsRef.current.delete(id)
    else if (isTerminalToolName(event.toolName)) terminalIdsRef.current.add(id)
  }, [flushTerminalUpdates])
  const scheduleTerminalUpdate = useCallback((event: TerminalEvent) => {
    const id = typeof event.toolCallId === "string" ? event.toolCallId : ""
    if (id && isTerminalToolName(event.toolName)) terminalIdsRef.current.add(id)
    terminalPendingRef.current.push(event)
    if (terminalPendingRef.current.length >= 64) { flushTerminalUpdates(); return }
    if (terminalTimerRef.current !== null) return
    terminalTimerRef.current = window.setTimeout(() => { terminalTimerRef.current = null; flushTerminalUpdates() }, TERMINAL_UPDATE_FLUSH_MS)
  }, [flushTerminalUpdates])
  const consumeToolEndMeta = useCallback((frame: TerminalEvent) => {
    const parsed = parseToolEndMetaFrame(frame)
    if (!parsed?.length) return
    const now = Date.now()
    let offset = terminalOffsetRef.current
    if (offset === null) {
      const next = terminalClockOffset(frame, now)
      if (next !== null) { offset = next; terminalOffsetRef.current = next }
    }
    const metas = parsed.map((meta) => shiftToolEndMeta(meta, offset ?? 0))
    for (const meta of metas) terminalEndMetaRef.current.set(meta.toolCallId, meta)
    while (terminalEndMetaRef.current.size > TOOL_END_META_MAX) {
      const oldest = terminalEndMetaRef.current.keys().next().value
      if (typeof oldest !== "string") break
      terminalEndMetaRef.current.delete(oldest)
    }
    const applicable = metas.filter((m) => m.exitCode !== undefined || m.termStatus != null || m.isError !== undefined)
    if (applicable.length) setTerminalItems((cur) => applyToolEndMeta(cur, applicable, now))
    terminalHistoryPendingRef.current = true
    setTerminalMetaRevision((n) => n + 1)
  }, [])
  const settleTerminalsNow = useCallback(() => {
    flushTerminalUpdates()
    setTerminalItems((cur) => settleTerminalItems(cur, Date.now()))
    setActiveToolCalls([])
  }, [flushTerminalUpdates])
  const resetTerminals = useCallback(() => {
    if (terminalTimerRef.current !== null) { window.clearTimeout(terminalTimerRef.current); terminalTimerRef.current = null }
    terminalPendingRef.current = []
    terminalIdsRef.current.clear()
    terminalOffsetRef.current = null
    terminalEndMetaRef.current.clear()
    terminalHistoryIdsRef.current.clear()
    terminalHistoryPendingRef.current = false
    setTerminalItems([])
    setActiveToolCalls([])
  }, [])
  useEffect(() => () => { if (terminalTimerRef.current !== null) window.clearTimeout(terminalTimerRef.current); terminalPendingRef.current = [] }, [])

  return {
    terminalItems, setTerminalItems, activeToolCalls, setActiveToolCalls, terminalMetaRevision,
    terminalIdsRef, terminalEndMetaRef, terminalHistoryIdsRef, terminalHistoryPendingRef,
    applyTerminalEventNow, scheduleTerminalUpdate, consumeToolEndMeta, settleTerminalsNow, resetTerminals,
  }
}
