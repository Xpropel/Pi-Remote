/** Pairing link input and address-bar cleanup, shared by the startup form and native app. */
/** Matches protocol/v5.json limits: 8 chars from unambiguous alphabet (same set as relay/pairing.js). */
export const PAIR_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
export const PAIR_CODE_LENGTH = 8

/**
 * User-side code normalization (matches relay/pairing.js `normalizePairCode`): case-insensitive, strips spaces, hyphens,
 * and other separators; returns empty string on wrong length or characters. Used for both scanned codes and manual XXXX-XXXX input.
 */
export function normalizePairCodeInput(raw: unknown): string {
  if (typeof raw !== "string") return ""
  const s = raw.toUpperCase().replace(/[^0-9A-Z]/g, "")
  return s.length === PAIR_CODE_LENGTH && [...s].every((ch) => PAIR_CODE_ALPHABET.includes(ch)) ? s : ""
}

/** Format check (8 chars inside allowed alphabet). Pre-validates manual input before hitting relay rate limits. */
export function isPairCodeShape(raw: unknown): boolean {
  return normalizePairCodeInput(raw) !== ""
}

/** Raw value of `pair` key in hash (unnormalized), or null if absent. Matches "#pair=K7Q4MX2P" (ignores routes like "#/live"). */
function pairParamOf(hash: string): string | null {
  const body = (hash || "").replace(/^#/, "")
  if (!body) return null
  for (const part of body.split("&")) {
    const eq = part.indexOf("=")
    if (eq < 0 || part.slice(0, eq) !== "pair") continue
    let value = part.slice(eq + 1)
    try {
      value = decodeURIComponent(value)
    } catch {
      /* If decode fails, pass raw text to normalizer (will fail format validation anyway). */
    }
    return value
  }
  return null
}

/** Whether hash contains a `pair` key (even if empty/invalid): enters landing view (with manual fallback) when true. */
export function pairHashHit(hash: string): boolean {
  return pairParamOf(hash) !== null
}

/** Extract and normalize pairing code from `location.hash`; null if key absent or code fails format validation. */
export function pairCodeFromHash(hash: string): string | null {
  const raw = pairParamOf(hash)
  if (raw === null) return null
  return normalizePairCodeInput(raw) || null
}

/** Landing entry: `code` = scanned code; `code: null` = `pair` key present but invalid, so prompt for manual entry. */
export type PairLinkEntry = { code: string | null }

type LocationLike = { hash: string; pathname: string; search: string }
type HistoryLike = { replaceState: (data: unknown, unused: string, url?: string | null) => void }

let takenEntry: PairLinkEntry | null | undefined

function readPairLink(loc: LocationLike, hist: HistoryLike | null): PairLinkEntry | null {
  if (!pairHashHit(loc.hash || "")) return null
  const code = pairCodeFromHash(loc.hash || "")
  // Fragment never goes to the server; still clear hash immediately to limit exposure in address bar / browser history.
  if (hist) {
    try {
      hist.replaceState(null, "", loc.pathname + loc.search)
    } catch {
      /* Safe to ignore if replaceState fails: code is one-time and expires in 10 min. */
    }
  }
  return { code }
}

/**
 * Extract pairing link once on SPA boot. Zero-arg production call memoizes the result
 * so StrictMode double-runs or remounts never lose the code after hash clearing.
 * Tests may pass fake `location` / `history` to bypass memoization and avoid touching real `window`.
 */
export function takePairLinkFromLocation(loc?: LocationLike, hist?: HistoryLike): PairLinkEntry | null {
  if (!loc && takenEntry !== undefined) return takenEntry
  const l = loc ?? (typeof window !== "undefined" ? window.location : null)
  const h = hist ?? (typeof window !== "undefined" ? window.history : null)
  const result = l ? readPairLink(l, h) : null
  if (!loc) takenEntry = result
  return result
}

export function releasePairLink(): void {
  takenEntry = undefined
}
