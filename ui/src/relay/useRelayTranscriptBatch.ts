/**
 * Transcript delta batching hook extracted from `useRelay.ts`.
 * Coalesces streaming `message-update` actions within a 50ms window (~20fps)
 * and flushes immediately before any non-delta action so event ordering is
 * preserved verbatim.
 */
import { useCallback, useEffect, useReducer, useRef } from "react"
import { TRANSCRIPT_DELTA_FLUSH_MS, TRANSCRIPT_DELTA_MAX_PENDING } from "./relayTypes.ts"
import { emptyTranscript, reduceTranscript, type AssistantEvent, type TranscriptAction } from "./transcript.ts"

export function useRelayTranscriptBatch() {
  const [transcript, dispatchTranscriptNow] = useReducer(reduceTranscript, undefined, emptyTranscript)
  const pendingDeltasRef = useRef<AssistantEvent[]>([])
  const deltaTimerRef = useRef<number | null>(null)

  const flushPendingDeltas = useCallback(() => {
    if (deltaTimerRef.current !== null) {
      window.clearTimeout(deltaTimerRef.current)
      deltaTimerRef.current = null
    }
    const events = pendingDeltasRef.current
    if (!events.length) return
    pendingDeltasRef.current = []
    dispatchTranscriptNow({ type: "message-update-batch", events })
  }, [dispatchTranscriptNow])

  const dispatch = useCallback(
    (action: TranscriptAction) => {
      if (action.type === "message-update") {
        pendingDeltasRef.current.push(action.event)
        if (pendingDeltasRef.current.length >= TRANSCRIPT_DELTA_MAX_PENDING) {
          flushPendingDeltas()
          return
        }
        if (deltaTimerRef.current === null) {
          deltaTimerRef.current = window.setTimeout(() => {
            deltaTimerRef.current = null
            flushPendingDeltas()
          }, TRANSCRIPT_DELTA_FLUSH_MS)
        }
        return
      }
      if (action.type === "reset" || action.type === "snapshot") {
        if (deltaTimerRef.current !== null) {
          window.clearTimeout(deltaTimerRef.current)
          deltaTimerRef.current = null
        }
        pendingDeltasRef.current = []
      } else {
        flushPendingDeltas()
      }
      dispatchTranscriptNow(action)
    },
    [flushPendingDeltas, dispatchTranscriptNow],
  )

  useEffect(
    () => () => {
      if (deltaTimerRef.current !== null) window.clearTimeout(deltaTimerRef.current)
      pendingDeltasRef.current = []
    },
    [],
  )

  return { transcript, dispatch }
}
