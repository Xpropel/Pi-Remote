import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react"
import { createDisplayClock } from "./displayClock.ts"

/*
 * Container clock (plan §7.0: "containers displaying relative time call useNow(1000) and pass now into view models; view models never read the clock").
 * Dev gallery #/live route wraps a PiNowProvider pinning now to fixture's now for stable L2 comparison; product omits provider and ticks at intervalMs.
 */

const PiNowContext = createContext<number | null>(null)

/** Fixed clock: when provided, useNow inside the subtree returns this value with no timer */
export function PiNowProvider({ now, children }: { now: number; children?: ReactNode }) {
  return createElement(PiNowContext.Provider, { value: now }, children)
}

/** Keep relative labels deterministic in gallery fixtures, including live devices. */
export function useFixedNow() {
  return useContext(PiNowContext)
}

/** A zero interval pauses display updates. On activation, always sample
 * the current time before rendering the next clock-dependent component. */
export function useNow(intervalMs = 1000): number {
  const fixed = useFixedNow()
  const clock = useMemo(() => createDisplayClock(intervalMs, fixed), [intervalMs, fixed])
  return useSyncExternalStore(clock.subscribe, clock.snapshot, clock.snapshot)
}
