/**
 * Pure logic for QR device pairing links (design: findings/qr-pairing-design.md §3.2 flow, §5 security, §6 fallback).
 *
 * Flow: pi host `attach --link` displays a QR code for `<viewer origin>/#pair=<rawCode>`; scanning opens this page,
 * SPA boot extracts the code and immediately clears the hash, entering the device-link confirmation view (pi/PairLinkLanding.tsx):
 * `pairings.lookup` fetches device metadata -> admin verifies name / platform / check digits -> `pairings.approve` consumes & issues token.
 * Uses relay's existing one-time pairing code table (10 min, single use, rate-limited per source); this module handles only
 * hash parsing, format validation, lookup sanitization, expiry checks, and error-code mapping (no React).
 * Only `takePairLinkFromLocation` performs side effects (reads `location`, clears hash via `replaceState`).
 */
import type { PairingReview } from "./data/contract.generated.ts"
import { ADMIN_TOKEN_COPY, deviceErrorText, errorCode } from "./devices.ts"
import { t } from "../i18n/index.ts"

export { PAIR_CODE_ALPHABET, PAIR_CODE_LENGTH, normalizePairCodeInput, isPairCodeShape, pairHashHit,
  pairCodeFromHash, releasePairLink, takePairLinkFromLocation, type PairLinkEntry } from "./pairEntry.ts"

/** The query client checks every field and the authenticated scope.
 * Adjust for clock skew without extending the lifetime by the round trip. */
export type PairLookupInfo = Readonly<PairingReview>
export function localReview(data: PairingReview, started: number): PairLookupInfo {
  return Object.freeze({ ...data, expiresAt: started + (data.expiresAt - data.serverTime) })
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
    case "stale_generation":
    case "session_switched":
    case "access_changed":
    case "pair_invalid":
      return { kind: "invalid", text: t("This link is invalid or has already been used") }
    case "pair_expired":
      return { kind: "expired", text: t("This link has expired") }
    case "admin_required":
      return { kind: "admin", text: ADMIN_TOKEN_COPY.invalid }
    case "device_mismatch":
      return { kind: "mismatch", text: t("Device identity does not match the original token. Link canceled") }
    case "unknown_operation":
      return { kind: "unsupported", text: t("This server does not support QR code linking (version too old). Upgrade relay or link on a computer by entering the pairing code manually") }
    case "offline":
      return { kind: "offline", text: t("Connection lost. Check your network and try again") }
    case "already_applied":
    case "result_unknown":
      return { kind: "unknown-result", text: t("No confirmation received from the server. Linking may have succeeded; check the device list") }
    default:
      return { kind: "generic", text: deviceErrorText(error) }
  }
}
