/**
 * React hook for shiki highlighting with cross-mount cache (UI low-19).
 *
 * Differs from ui/src/pi/hooks/useHighlightLines.ts only in where results come from:
 *  - On cache hit, returns highlighted lines on the **first render** (no plain-text flash when scrolling back);
 *  - On cache miss, still binds result to code/lang so stale results never leak onto new code;
 *  - Concurrent mounts of the same block share one highlight pass (in-flight dedup in highlightCache).
 *
 * Unknown languages / load failures still return null (plain text) and are not cached so retries remain possible.
 * Blocks exceeding cache cap stay in local state for the current mount only.
 */
import { useEffect, useState, useSyncExternalStore, type RefObject } from "react"
import type { HighlightLine } from "@/pi/model/highlight"
import { cachedHighlight, clearHighlightCache, highlightLinesFor, touchCachedHighlight } from "./highlightCache"

const watchers = new Set<() => void>()
const visible = () => !document.hidden
const active = () => true
const passive = () => () => {}
function onVisibility() {
  if (document.hidden) clearHighlightCache()
  for (const update of watchers) update()
}
function watch(notify: () => void) {
  if (watchers.size === 0) {
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", clearHighlightCache)
  }
  watchers.add(notify)
  return () => {
    watchers.delete(notify)
    if (watchers.size === 0) {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", clearHighlightCache)
      clearHighlightCache()
    }
  }
}

type Resolved = { code: string; lang: string; lines: HighlightLine[] }

export function useCachedHighlightLines(code: string | null, lang: string | null): HighlightLine[] | null {
  const [resolved, setResolved] = useState<Resolved | null>(null)
  const shown = useSyncExternalStore(code && lang ? watch : passive, code && lang ? visible : active, active)
  if (resolved && (!shown || resolved.code !== code || resolved.lang !== lang)) setResolved(null)
  useEffect(() => {
    if (!shown || code == null || lang == null) return
    if (cachedHighlight(code, lang) !== undefined) {
      touchCachedHighlight(code, lang)
      return
    }
    let alive = true
    void highlightLinesFor(code, lang).then((next) => {
      if (alive && next) setResolved({ code, lang, lines: next })
    })
    return () => {
      alive = false
    }
  }, [shown, code, lang])
  if (!shown || code == null || lang == null) return null
  const hit = cachedHighlight(code, lang)
  if (hit !== undefined) return hit
  return resolved != null && resolved.code === code && resolved.lang === lang ? resolved.lines : null
}

// A late grammar or a browser search must not replace a selected text node.
export function useCodeColors(box: RefObject<HTMLDivElement | null>, available: boolean) {
  const [paint, setPaint] = useState(available)
  useEffect(() => {
    const el = box.current
    if (!available) {
      if (paint) setPaint(false)
      return
    }
    if (!el || paint) return
    const reveal = () => {
      const selection = el.ownerDocument.getSelection()
      if (selection && !selection.isCollapsed && selection.containsNode(el, true)) {
        el.ownerDocument.addEventListener("selectionchange", reveal, { once: true })
      } else setPaint(true)
    }
    reveal()
    return () => el.ownerDocument.removeEventListener("selectionchange", reveal)
  }, [box, available, paint])
  return available && paint
}
