/**
 * Pure logic for QR device pairing links (design: findings/qr-pairing-design.md §3.2 flow, §5 security, §6 fallback).
 *
 * Flow: pi host `attach --link` displays a QR code for `<viewer origin>/#pair=<rawCode>`; scanning opens this page,
 * SPA boot extracts the code and immediately clears the hash, entering the device-link confirmation view (pi/PairLinkLanding.tsx):
 * `pair_lookup` fetches device metadata -> admin verifies name / platform / check digits -> `pair_approve` consumes & issues token.
 * Uses relay's existing one-time pairing code table (10 min, single use, rate-limited per source); this module handles only
 * hash parsing, format validation, lookup sanitization, expiry checks, and error-code mapping (no React).
 * Only `takePairLinkFromLocation` performs side effects (reads `location`, clears hash via `replaceState`).
 */
import { ADMIN_TOKEN_COPY, RelayError, deviceErrorText, errorCode } from "./devices.ts"
import { t } from "../i18n/index.ts"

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

/** `pair_lookup` response: non-secret metadata only; `checkDigits` is the relay-issued 2-digit check code (displayed verbatim, never computed). */
export type PairLookupInfo = {
  name: string
  platform: string
  expiresAt: number
  checkDigits: string
  /**
   * Keyed pairing only (crypto Phase 2): the pending device's signing-key
   * fingerprint and box public key, when the relay includes them. They let
   * the approving viewer compute pair_approve's contentKeyGrant locally;
   * both are public values. Absent for token pairings and older relays.
   */
  keyFp?: string
  boxPub?: string
}

/** Sanitize lookup response: both `expiresAt` and `checkDigits` are required; other fields default permissively. */
export function parsePairLookup(data: unknown): PairLookupInfo {
  const rec = data && typeof data === "object" ? (data as Record<string, unknown>) : {}
  const expiresAt = typeof rec.expiresAt === "number" && Number.isFinite(rec.expiresAt) ? rec.expiresAt : 0
  const checkDigits = typeof rec.checkDigits === "string" ? rec.checkDigits.trim() : ""
  if (!(expiresAt > 0) || !/^\d{2}$/.test(checkDigits)) throw new RelayError("server_error", t("Incomplete server response. Please try again."))
  const keyFp = typeof rec.keyFp === "string" && rec.keyFp ? rec.keyFp : ""
  const boxPub = typeof rec.boxPub === "string" && rec.boxPub ? rec.boxPub : ""
  return {
    name: typeof rec.name === "string" ? rec.name : "",
    platform: typeof rec.platform === "string" ? rec.platform : "",
    expiresAt,
    checkDigits,
    ...(keyFp ? { keyFp } : {}),
    ...(boxPub ? { boxPub } : {}),
  }
}

/** Remaining ms (may be negative). Countdown copy uses `pairRemainText` from devices.ts. */
export function pairLinkRemainMs(expiresAt: number, now: number): number {
  return expiresAt - now
}

/** Expiry check: remaining <= 0 is expired (matches `pair.expiresAt - now <= 0` in PiDevicePairing). */
export function pairLinkExpired(expiresAt: number, now: number): boolean {
  return pairLinkRemainMs(expiresAt, now) <= 0
}

/**
 * Error handling for landing view: `kind` decides UI transition (invalid/expired full-page state, admin token prompt,
 * unknown-result directs user to device list); `text` is user-facing copy. Error codes align with protocol/v5.json.
 */
export type PairLinkErrorKind = "invalid" | "expired" | "admin" | "mismatch" | "unsupported" | "offline" | "unknown-result" | "generic"

export function pairLinkError(error: unknown): { kind: PairLinkErrorKind; text: string } {
  switch (errorCode(error)) {
    case "pair_invalid":
      return { kind: "invalid", text: t("This link is invalid or has already been used") }
    case "pair_expired":
      return { kind: "expired", text: t("This link has expired") }
    case "admin_required":
      return { kind: "admin", text: ADMIN_TOKEN_COPY.invalid }
    case "device_mismatch":
      return { kind: "mismatch", text: t("Device identity does not match the original token. Link canceled") }
    case "unknown_type":
      return { kind: "unsupported", text: t("This server does not support QR code linking (version too old). Upgrade relay or link on a computer by entering the pairing code manually") }
    case "offline":
      return { kind: "offline", text: t("Connection lost. Check your network and try again") }
    case "result_unknown":
      return { kind: "unknown-result", text: t("No confirmation received from the server. Linking may have succeeded; check the device list") }
    default:
      return { kind: "generic", text: deviceErrorText(error) }
  }
}
