/** Only presentation refreshes belong here. The relay has its own heartbeat
 * and delivery timers, which must keep working in a hidden tab. */
type Tick = (now: number) => void
type Group = { listeners: Set<Tick>; timer: number | null }

const groups = new Map<number, Group>()

/** React needs a stable value between notifications. Each new cadence
 * samples once, including a timer reactivated after minutes of idle time. */
export function createDisplayClock(intervalMs: number, fixed: number | null) {
  let now = fixed
  const snapshot = () => now ??= Date.now()
  const subscribe = (notify: () => void) => {
    if (fixed != null) return () => {}
    return watchDisplayClock(intervalMs, tick => {
      now = tick
      notify()
    })
  }
  return { snapshot, subscribe }
}

function publish(group: Group) {
  const now = Date.now()
  // A notification may mount another subscriber or detach a sibling.
  // Only tick those present at the beginning of this publication.
  for (const listener of Array.from(group.listeners)) {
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
  cancelAlarm()
  for (const group of groups.values()) stop(group)
}

function updateVisibility() {
  if (document.hidden) return suspend()
  // A foregrounded page or a restored back/forward cache entry can be
  // hours behind. Publish now even for a one-minute display interval.
  for (const [intervalMs, group] of Array.from(groups)) {
    if (groups.get(intervalMs) !== group) continue
    start(group, intervalMs)
    publish(group)
  }
  refreshLabels(true)
}

function observePage() {
  if (groups.size || labels.size) return
  document.addEventListener("visibilitychange", updateVisibility)
  window.addEventListener("pagehide", suspend)
  window.addEventListener("pageshow", updateVisibility)
}

function releasePage() {
  if (groups.size || labels.size) return
  document.removeEventListener("visibilitychange", updateVisibility)
  window.removeEventListener("pagehide", suspend)
  window.removeEventListener("pageshow", updateVisibility)
}

/** Share a single timer for subscribers with the same update frequency. */
export function watchDisplayClock(intervalMs: number, tick: Tick) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {}
  observePage()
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
    releasePage()
  }
}

// Relative labels (minutes, hours, days) share a single timeout. Their
// next change depends on the reply timestamp, not the time we opened it.
type Label = { next: (now: number) => number | null; at: number; tick: Tick }
const labels = new Map<Element, Label>()
const shown = new Set<Label>()
let observer: IntersectionObserver | null = null
let alarm: number | undefined
let due = Infinity

function cancelAlarm() {
  if (alarm !== undefined) window.clearTimeout(alarm)
  alarm = undefined
  due = Infinity
}

function scheduleLabels() {
  let first = Infinity
  for (const label of shown) first = Math.min(first, label.at)
  if (first === due || document.hidden) return
  cancelAlarm()
  if (!Number.isFinite(first)) return
  due = first
  alarm = window.setTimeout(() => {
    alarm = undefined
    due = Infinity
    refreshLabels(false)
  }, Math.max(1, Math.min(0x7fff_ffff, first - Date.now())))
}

function refreshLabels(force: boolean) {
  if (document.hidden || !shown.size) return cancelAlarm()
  const now = Date.now()
  for (const label of shown) {
    if (!force && now < label.at) continue
    label.at = label.next(now) ?? Infinity
    label.tick(now)
  }
  scheduleLabels()
}

function visibleRows(entries: IntersectionObserverEntry[]) {
  for (const { target, isIntersecting } of entries) {
    const label = labels.get(target)
    if (!label) continue
    if (isIntersecting) shown.add(label)
    else {
      shown.delete(label)
      label.at = 0
    }
  }
  refreshLabels(false)
}

export function watchVisibleClock(node: Element, next: Label["next"], tick: Tick) {
  if (typeof IntersectionObserver === "undefined") return watchDisplayClock(1000, tick)
  const label: Label = { next, at: 0, tick }
  observePage()
  labels.set(node, label)
  observer ??= new IntersectionObserver(visibleRows)
  observer.observe(node)
  return () => {
    if (labels.get(node) !== label) return
    observer?.unobserve(node)
    labels.delete(node)
    if (shown.delete(label)) scheduleLabels()
    if (!labels.size) {
      observer?.disconnect()
      observer = null
      releasePage()
    }
  }
}
