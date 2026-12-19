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
import { useEffect, useState } from "react"
import type { HighlightLine } from "@/pi/model/highlight"
import { cachedHighlight, highlightLinesFor, touchCachedHighlight } from "./highlightCache"

type Resolved = { code: string; lang: string; lines: HighlightLine[] }

export function useCachedHighlightLines(code: string | null, lang: string | null): HighlightLine[] | null {
  const [resolved, setResolved] = useState<Resolved | null>(null)
  useEffect(() => {
    if (code == null || lang == null) return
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
  }, [code, lang])
  if (code == null || lang == null) return null
  const hit = cachedHighlight(code, lang)
  if (hit !== undefined) return hit
  return resolved != null && resolved.code === code && resolved.lang === lang ? resolved.lines : null
}
