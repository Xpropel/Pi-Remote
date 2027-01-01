import { useCallback, useLayoutEffect, useRef, useState } from "react"
import type { Resource } from "./api"

// Only the two credential dialogs need a clock sample. Start before the
// request so a delayed status response cannot extend a code's lifetime.
export function timedStatus<T extends { asOf: number }>(source: Resource<T>) {
  return {
    key: source.key,
    async read(signal: AbortSignal) {
      const started = performance.now()
      const value = await source.read(signal)
      return { ...value, started }
    },
  }
}

// Each dialog is keyed by the issuance version. A directory refresh or
// lost socket must neither reset the timer nor revive the displayed code.
export function useTicketExpiry(forget: () => void) {
  const [expired, setExpired] = useState(false)
  const deadline = useRef(Infinity)
  const timer = useRef<number | undefined>(undefined)
  const latest = useRef(forget)
  useLayoutEffect(() => { latest.current = forget }, [forget])
  const onExpire = useCallback(() => {
    setExpired(true)
    latest.current()
  }, [])
  useLayoutEffect(() => () => {
    window.clearTimeout(timer.current)
    deadline.current = Infinity
  }, [])

  // Called only for a verified, still-pending response from useTeamData.
  function check({ started, asOf }: { started: number; asOf: number }, until: number | null) {
    if (expired || until === null) return
    const end = started + (until - asOf)
    if (end >= deadline.current) return
    deadline.current = end
    window.clearTimeout(timer.current)
    const remaining = end - performance.now()
    if (remaining <= 0) onExpire()
    else timer.current = window.setTimeout(onExpire, Math.ceil(remaining))
  }
  return { expired, check }
}
