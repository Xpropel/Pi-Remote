import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from "react"

/*
 * Container clock (plan §7.0: "containers displaying relative time call useNow(1000) and pass now into view models; view models never read the clock").
 * Dev gallery #/live route wraps a PiNowProvider pinning now to fixture's now for stable L2 comparison; product omits provider and ticks at intervalMs.
 */

const PiNowContext = createContext<number | null>(null)

/** Fixed clock: when provided, useNow inside the subtree returns this value with no timer */
export function PiNowProvider({ now, children }: { now: number; children?: ReactNode }) {
  return createElement(PiNowContext.Provider, { value: now }, children)
}

/** Current timestamp (ms): returns fixed value when PiNowProvider is present; else updates every intervalMs */
export function useNow(intervalMs = 1000): number {
  const fixed = useContext(PiNowContext)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (fixed != null) return
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(timer)
  }, [fixed, intervalMs])
  return fixed ?? now
}
