import { useCallback, useRef, useState } from "react"
import {
  autoRetryActivityText,
  autoRetryReasonOf,
  isRetryableTurnError,
  type AutoRetryState,
} from "@/chat/composer/noticeBridge"

/**
 * Tracks auto-retry indicator state for both real `auto_retry_*` wire events
 * and the client-side fallback when older device extensions emit only
 * retryable `message_end(error)` frames without `auto_retry_start`.
 */
export function useRelayAutoRetry(setActivity: (value: string | ((prev: string) => string)) => void) {
  const [autoRetry, setAutoRetry] = useState<AutoRetryState | null>(null)
  const nativeAutoRetryRef = useRef(false)
  const countRef = useRef(0)
  const timerRef = useRef<number | null>(null)

  const clearTimer = useCallback(() => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  const clearRetryFallback = useCallback((resetNative = false) => {
    clearTimer()
    countRef.current = 0
    if (resetNative) nativeAutoRetryRef.current = false
    setAutoRetry(null)
  }, [clearTimer])

  const markNativeAutoRetry = useCallback(() => {
    nativeAutoRetryRef.current = true
    clearTimer()
  }, [clearTimer])

  const hasPendingRetryFallback = useCallback(() => timerRef.current != null, [])

  const scheduleFallbackRetry = useCallback((errorMessage: unknown, stopped: boolean) => {
    if (stopped || nativeAutoRetryRef.current || !isRetryableTurnError(errorMessage)) {
      clearRetryFallback(false)
      setActivity("")
      return
    }
    const nextAttempt = countRef.current + 1
    if (nextAttempt > 3) {
      clearRetryFallback(false)
      setActivity("")
      return
    }
    countRef.current = nextAttempt
    clearTimer()
    const fallback: AutoRetryState = {
      attempt: nextAttempt,
      maxAttempts: 3,
      retryAt: null,
      reason: autoRetryReasonOf(errorMessage),
      synthetic: true,
    }
    const label = autoRetryActivityText(fallback)
    setAutoRetry(fallback)
    setActivity(label)
    const waitMs = nextAttempt === 1 ? 6000 : nextAttempt === 2 ? 9000 : 14000
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      countRef.current = 0
      setAutoRetry((cur) => (cur?.synthetic ? null : cur))
      setActivity((cur) => (cur === label ? "" : cur))
    }, waitMs)
  }, [clearRetryFallback, clearTimer, setActivity])

  return {
    autoRetry,
    setAutoRetry,
    clearRetryFallback,
    markNativeAutoRetry,
    hasPendingRetryFallback,
    scheduleFallbackRetry,
  }
}
