/** Only presentation refreshes belong here. The relay has its own heartbeat
 * and delivery timers, which must keep working in a hidden tab. */
type Tick = (now: number) => void
type Group = { listeners: Set<Tick>; timer: number | null }

const groups = new Map<number, Group>()

function publish(group: Group) {
  const now = Date.now()
  for (const listener of [...group.listeners]) {
    if (group.listeners.has(listener)) listener(now)
  }
}

function start(group: Group, intervalMs: number) {
  if (group.timer != null || document.hidden) return
  group.timer = window.setInterval(() => publish(group), intervalMs)
}

function stop(group: Group) {
  if (group.timer != null) window.clearInterval(group.timer)
  group.timer = null
}

function suspend() {
  for (const group of groups.values()) stop(group)
}

function updateVisibility() {
  if (document.hidden) return suspend()
  // A foregrounded page or a restored back/forward cache entry can be
  // hours behind. Publish now even for a one-minute display interval.
  for (const [intervalMs, group] of [...groups]) {
    if (groups.get(intervalMs) !== group) continue
    start(group, intervalMs)
    publish(group)
  }
}

/** Share a single timer for subscribers with the same update frequency. */
export function watchDisplayClock(intervalMs: number, tick: Tick) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {}
  if (!groups.size) {
    document.addEventListener("visibilitychange", updateVisibility)
    window.addEventListener("pagehide", suspend)
    window.addEventListener("pageshow", updateVisibility)
  }
  let group = groups.get(intervalMs)
  if (!group) {
    group = { listeners: new Set(), timer: null }
    groups.set(intervalMs, group)
    start(group, intervalMs)
  }
  // Give two subscriptions to the same callback independent lifetimes.
  const listener = (now: number) => tick(now)
  group.listeners.add(listener)
  return () => {
    if (!group.listeners.delete(listener) || group.listeners.size) return
    stop(group)
    groups.delete(intervalMs)
    if (!groups.size) {
      document.removeEventListener("visibilitychange", updateVisibility)
      window.removeEventListener("pagehide", suspend)
      window.removeEventListener("pageshow", updateVisibility)
    }
  }
}
