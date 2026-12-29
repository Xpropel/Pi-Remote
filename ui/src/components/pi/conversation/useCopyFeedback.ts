import { useLayoutEffect, useRef, useState } from "react"
import { PI_COPIED_MS } from "./clipboard"

// Keep the timer cleanup outside the reply and code renderers. A retained
// cleanup in their render scope can keep the original transcript alive.
export function useCopyFeedback(source: unknown) {
  const [copied, setCopied] = useState(false)
  const status = useRef<{ sequence: number; timer?: number }>({ sequence: 0 })

  useLayoutEffect(() => {
    const current = status.current
    if (current.timer !== undefined) {
      current.timer = undefined
      setCopied(false)
    }
    return () => {
      // The system clipboard can finish after a different reply or
      // code sample has replaced the one at the same position.
      current.sequence++
      if (current.timer !== undefined) window.clearTimeout(current.timer)
    }
  }, [source])

  async function confirm(write: Promise<boolean>, onSuccess?: () => void) {
    const current = status.current
    const sequence = ++current.sequence
    const ok = await write
    if (!ok || current.sequence !== sequence) return
    onSuccess?.()
    setCopied(true)
    window.clearTimeout(current.timer)
    current.timer = window.setTimeout(() => {
      current.timer = undefined
      setCopied(false)
    }, PI_COPIED_MS)
  }

  return { copied, confirm }
}
