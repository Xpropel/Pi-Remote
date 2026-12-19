/**
 * React wiring for shiki highlighting (PLAN 4.4, D12): used by PiCodeBlock / PiCodeView for languages outside kit tokenizer (python, bash, go...).
 * Kit's 6 languages and plain text bypass this hook (routed by `highlightRouteOf`), keeping gallery L1 unchanged.
 *
 * - shiki is dynamically imported via `loadShiki()` in highlight.ts (excluded from initial index.html chunk).
 * - Results are bound to the code/lang that produced them: returns null (plain text) while stale so old output never leaks onto new code;
 *   effect cleanup discards superseded runs (same race guard as components/ui/code-block.tsx).
 * - Unknown languages or load failures stay null (plain text).
 */
import { useEffect, useState } from "react"
import { highlightToLines, type HighlightLine } from "@/pi/model/highlight"

/** Skip highlighting (return null) when code or lang is null. */
export function useHighlightLines(code: string | null, lang: string | null): HighlightLine[] | null {
  const [result, setResult] = useState<{ code: string; lang: string; lines: HighlightLine[] } | null>(null)
  useEffect(() => {
    if (code == null || lang == null) return
    let cancelled = false
    void highlightToLines(code, lang).then((lines) => {
      if (!cancelled && lines) setResult({ code, lang, lines })
    })
    return () => {
      cancelled = true
    }
  }, [code, lang])
  return result != null && result.code === code && result.lang === lang ? result.lines : null
}
