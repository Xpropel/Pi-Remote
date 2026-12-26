type MediaQueryListLike = {
  matches: boolean
  addEventListener?: (type: "change", listener: () => void) => void
  removeEventListener?: (type: "change", listener: () => void) => void
  addListener?: (listener: () => void) => void
  removeListener?: (listener: () => void) => void
}

export type MatchMediaLike = (query: string) => MediaQueryListLike

// A query list stays live when the viewport or preferences change. Reuse
// that object across snapshots without retaining other windows, or caching
// a boolean which would go stale between the last read and subscription.
export function mediaQuery(query: string) {
  const sources = new WeakMap<Window, MediaQueryList>()
  function source(matchMedia?: MatchMediaLike | null) {
    try {
      if (matchMedia !== undefined) return matchMedia?.(query)
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
      const current = sources.get(window)
      if (current) return current
      const next = window.matchMedia(query)
      sources.set(window, next)
      return next
    } catch {
      return undefined
    }
  }
  function read(matchMedia?: MatchMediaLike | null) {
    try { return source(matchMedia)?.matches === true } catch { return false }
  }
  function subscribe(notify: () => void, matchMedia?: MatchMediaLike | null) {
    const list = source(matchMedia)
    if (typeof list?.addEventListener === "function" && typeof list.removeEventListener === "function") {
      list.addEventListener("change", notify)
      return () => list.removeEventListener?.("change", notify)
    }
    // Older web views expose only the original MediaQueryList API.
    if (typeof list?.addListener === "function" && typeof list.removeListener === "function") {
      list.addListener(notify)
      return () => list.removeListener?.(notify)
    }
    return () => {}
  }
  return { read, subscribe }
}
