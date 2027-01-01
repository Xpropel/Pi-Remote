import { TRANSCRIPT_DELTA_FLUSH_MS, TRANSCRIPT_DELTA_MAX_PENDING } from "./relayTypes.ts"
import { BASH_OUTPUT_MAX_CHARS, type TranscriptAction } from "./transcript.ts"

type Batch = Extract<TranscriptAction, { type: "message-update-batch" | "bash-delta-batch" }>

/** Buffer only a contiguous run from one writer. Switching writers or
 * settling a message must preserve the original order. A full snapshot
 * or room reset supersedes any unpublished output from the old view. */
export function createTranscriptBatch(apply: (action: TranscriptAction) => void) {
  let pending: Batch | undefined
  let bashChars = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  function clear() {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    pending = undefined
    bashChars = 0
  }

  function openBashWindow() {
    pending = { type: "bash-delta-batch", deltas: [] }
    timer = setTimeout(() => flush(true), TRANSCRIPT_DELTA_FLUSH_MS)
  }

  function flush(continueBash = false) {
    if (!pending) return
    const batch = pending
    clear()
    if (batch.type === "bash-delta-batch") {
      if (!batch.deltas.length) return
      if (continueBash) openBashWindow()
    }
    apply(batch)
  }

  function dispatch(action: TranscriptAction) {
    if (action.type === "message-update") {
      if (pending?.type !== "message-update-batch") {
        flush()
        pending = { type: "message-update-batch", events: [] }
      }
      pending.events.push(action.event)
      if (pending.events.length >= TRANSCRIPT_DELTA_MAX_PENDING) return flush()
    } else if (action.type === "bash-delta") {
      if (!action.delta) return
      if (pending?.type !== "bash-delta-batch") {
        flush()
        // Keep a lone line and the first sign of progress immediate.
        openBashWindow()
        apply(action)
        return
      }
      // Clip only after joining the previous output. Trimming a split
      // surrogate first would make room for one stale character.
      pending.deltas.push(action.delta)
      bashChars += action.delta.length
      if (bashChars >= BASH_OUTPUT_MAX_CHARS || pending.deltas.length >= TRANSCRIPT_DELTA_MAX_PENDING) return flush(true)
    } else {
      if (action.type === "reset" || action.type === "snapshot") clear()
      else flush()
      apply(action)
      return
    }
    timer ??= setTimeout(flush, TRANSCRIPT_DELTA_FLUSH_MS)
  }

  return { dispatch, clear }
}
