/**
 * Settings > Devices: viewer identity + authorized viewers, pure logic layer.
 *
 * Everything here is presentation shaping and user-facing copy: no React, no
 * DOM, no storage, no network. Inputs are `unknown` on purpose -- the identity
 * core (ui/src/relay/viewerIdentity.ts) and the relay roster reply are owned
 * by other modules, and this layer must degrade honestly instead of crashing
 * or inventing fields when their shapes drift.
 *
 * Copy rules that come straight from the design (do not soften them):
 * - Enabling identity must carry the unrecoverable-history warning verbatim
 *   in spirit: no backup + all key-holding devices lost + browser data
 *   cleared = history is gone, and neither the relay nor the admin token can
 *   bring it back (the admin token only restores access, never content keys).
 * - Revoking a viewer only removes access. The revoked viewer keeps its ACK
 *   copy and can still unwrap room keys sealed before the revocation; real
 *   removal requires an ACK rotation. The UI must say so, not imply otherwise.
 * - Phase 3 ships body encryption: conversation bodies are end-to-end
 *   encrypted and the relay only forwards and stores ciphertext. Tier-b
 *   honesty still applies: session metadata and dialog (ask/answer) text
 *   cross the relay in plaintext, and the copy must keep saying so.
 * - Keys that exist locally but were never registered with the relay (the
 *   registration was refused or never finished) are an error state, never
 *   the waiting-for-ACK state: an unregistered viewer has no roster row,
 *   so no ACK can ever be delivered to it.
 */
import { lastOnlineTextOf } from "./devicesLogic.ts"
import { t, tpl } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* User-facing copy (product language: Chinese).                       */
/* ------------------------------------------------------------------ */

/** Plain-language explanation shown before the user enables viewer identity. */
export const IDENTITY_ENABLE_INTRO =
  t("When enabled, this browser will generate a unique identity key pair: when signing in to the relay service, it proves its identity by signing with the private key, rather than relying only on a token that anyone who obtains it can use. The private key is managed by the browser and cannot be exported; no script can read its bytes. Each browser has its own key pair, which cannot be shared.")

/** Mandatory warning shown in the enable confirmation step, before keys exist. */
export const IDENTITY_UNRECOVERABLE_WARNING =
  t("Think this through carefully: if all devices holding the content key are lost, this browser's site data is cleared, and you don't have a passphrase backup, your history will be permanently unrecoverable—the relay server and admin token can't restore it. The admin token can only restore access (re-pair or revoke); it cannot unlock the content key. So we strongly recommend creating a passphrase backup immediately after enabling this, and storing the backup file and passphrase separately.")

/** Strong backup prompt shown immediately after identity is enabled. */
export const IDENTITY_BACKUP_RECOMMENDATION =
  t("Identity enabled. Create a passphrase backup now: if your browser data is lost later, you can recover the content key using the backup file and passphrase. Without a backup, you'll have to rely on another device that holds the key coming online to deliver it.")

/** State copy while the identity exists but no content key has been delivered yet. */
export const IDENTITY_WAITING_ACK_TEXT =
  t("This device's identity is registered, but it hasn't received the account content key (ACK) yet. When a device holding the key is online, the system will automatically request delivery from it, but delivery time is uncertain and may take a while. If it doesn't arrive after a long time, open any encrypted room to trigger another request, or import a passphrase backup below to restore the content key directly.")

/** Honest notice attached to the viewer revoke confirmation. */
export const VIEWER_REVOKE_ACK_NOTICE =
  t("Note: revoking only prevents this viewer from signing in again. It does not invalidate any copies of the content key it has already received—it can still decrypt room keys wrapped before revocation. To truly remove it, you must also rotate the account content key (ACK rotation). To be clear, this page will not pretend that revocation is the same as cryptographic removal.")

/** Phase-3 note: identity plus body encryption, with the tier-b caveats. */
export const IDENTITY_PHASE_NOTE =
  t("Devices and viewers prove their identities using keys, and conversation messages are end-to-end encrypted: the relay service can only forward and store ciphertext, not decrypt the messages. To be clear, at this stage encryption covers message contents only—session metadata (such as titles and times) and the text in question-and-answer pop-ups still pass through the relay service in plaintext.")

/**
 * Error copy for keys that exist locally but are NOT registered with the
 * relay: the registration was refused or never completed, so this viewer
 * has no roster row -- it cannot key-auth, and no ACK delivery can ever
 * reach it. Registration is an admin operation: it needs the admin token
 * saved through the pairing dialog (the "Add device" flow on this page).
 */
export const IDENTITY_NOT_REGISTERED_TEXT =
  t("This device's identity key has been generated, but registration with the relay service has not succeeded. You cannot sign in with the key or receive the content key (ACK) yet—please don't just wait; the ACK will never be delivered unless registration succeeds. Registration requires admin credentials: first save the admin token in the pairing dialog under “Add device” on this page, then click “Re-register” below. If all else fails, you can also click “Forget this device's identity” to clear this key pair and start over.")

/** One-line refusal reason for the not-registered state, from the core's lastError code. */
export function registrationErrorTextOf(view: IdentityStateView): string {
  if (view.phase !== "not-registered" || !view.lastError) return ""
  if (view.lastError === "admin_required") return t("The relay service rejected the last registration attempt: admin credentials were not accepted (most likely because the admin token hasn't been saved or is incorrect).")
  return tpl`The last registration attempt failed (${view.lastError}).`
}

/** Roster unavailable note (old relay or identity core not wired up yet). */
export const VIEWERS_UNSUPPORTED_TEXT = t("The current connection did not provide a viewer roster (legacy relay service, or identity core not yet connected); this page will not pretend to list one.")

/** Roster is admin-only: denial for regular viewers is expected, not a load failure. */
export const VIEWERS_ADMIN_ONLY_TEXT = t("Only admins can view the list of authorized viewers.")

/** Gentle notice when WebCrypto is unavailable in insecure HTTP context (disables key generation without erroring). */
export const IDENTITY_INSECURE_CONTEXT_NOTE =
  t("You are accessing this page over an insecure context (HTTP), so the browser has disabled the WebCrypto key API. Switch to HTTPS or localhost before enabling viewer identity.")

/** Relay denial carries only a text message on the roster channel with no guaranteed error code, so accept either form. */
export function viewerRosterAdminOnlyOf(error: unknown): boolean {
  if (error && typeof error === "object" && (error as { code?: unknown }).code === "admin_required") return true
  return error instanceof Error && /admin(?:istrator)?(?: token)? required/i.test(error.message)
}

/* ------------------------------------------------------------------ */
/* Identity state shaping                                              */
/* ------------------------------------------------------------------ */

export type ViewerIdentityPhase =
  /** Identity core module could not be loaded in this build. */
  | "unavailable"
  /** No identity in this browser yet; the enable flow is offered. */
  | "none"
  /**
   * Keys exist locally but the relay roster does NOT hold this identity:
   * the registration was refused or never completed. An error state with
   * recovery actions (re-register / forget), never a "just wait" state.
   */
  | "not-registered"
  /** Identity registered, but no ACK has been delivered to this browser. */
  | "waiting-ack"
  /** Identity registered and the ACK is held locally. */
  | "ready"

export interface IdentityStateView {
  phase: ViewerIdentityPhase
  viewerId: string | null
  /** This viewer's signing-key fingerprint (grouping applied at render time). */
  keyFp: string | null
  /** ACK fingerprint once held, else null. */
  ackFp: string | null
  accountId: string | null
  /** True only when the core states the relay roster holds this identity. */
  registered: boolean
  /** Last failure code worth surfacing (e.g. a refused registration), else null. */
  lastError: string | null
  /** True once a passphrase backup has been created from this browser. */
  backedUp: boolean
  backedUpAt: number | null
  /** True unless the host explicitly reports an insecure context without WebCrypto. */
  webCryptoSupported: boolean
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

function timeOf(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Shape whatever the identity core reports into one honest view model.
 * `hasIdentity` falls back to "a viewerId exists"; `hasAck` falls back to
 * "an ackFp exists". Unknown or empty input reads as phase "none"; the
 * "unavailable" phase is decided by the caller (identity core failed to
 * load), never guessed from state contents.
 */
export function identityStateViewOf(raw: unknown): IdentityStateView {
  const state = recordOf(raw)
  const viewerId = state ? stringOf(state.viewerId ?? state.id) : null
  const ackFp = state ? stringOf(state.ackFp) : null
  const hasIdentity = state ? state.hasIdentity === true || viewerId !== null : false
  const hasAck = state ? state.hasAck === true || ackFp !== null : false
  // Registration is claimed ONLY when the core explicitly states it. Keys
  // without a confirmed registration derive the not-registered error state:
  // deriving waiting-ack here is what once presented a relay-refused
  // registration as "registered, just wait for the ACK".
  const registered = state ? state.registered === true : false
  const backedUpAt = state ? timeOf(state.backedUpAt) : null
  const phase: ViewerIdentityPhase = !hasIdentity ? "none" : !registered ? "not-registered" : hasAck ? "ready" : "waiting-ack"
  return {
    phase,
    viewerId,
    keyFp: state ? stringOf(state.keyFp ?? state.signFp) : null,
    ackFp,
    accountId: state ? stringOf(state.accountId) : null,
    registered,
    lastError: state ? stringOf(state.lastError) : null,
    backedUp: state ? state.backedUp === true || backedUpAt !== null : false,
    backedUpAt,
    webCryptoSupported: state ? state.webCryptoSupported !== false : true,
  }
}

/** One-line backup status for the identity card. */
export function backupStatusTextOf(view: IdentityStateView): string {
  if (view.phase !== "ready") return ""
  return view.backedUp ? t("Passphrase backup created") : t("Not backed up (creation recommended now)")
}

/* ------------------------------------------------------------------ */
/* Fingerprint display                                                 */
/* ------------------------------------------------------------------ */

/** Group a hex fingerprint in fours, e.g. "3f9a c41d 77b0 02e5" (display only). */
export function formatFingerprintText(fp: string | null | undefined): string {
  const value = (fp ?? "").trim()
  if (!value) return "—"
  if (!/^[0-9a-fA-F]+$/.test(value)) return value
  return value.toLowerCase().replace(/(.{4})(?=.)/g, "$1 ")
}

/* ------------------------------------------------------------------ */
/* Authorized viewers roster shaping                                   */
/* ------------------------------------------------------------------ */

export interface AuthorizedViewerRow {
  viewerId: string
  name: string
  keyFp: string | null
  admin: boolean
  createdAt: number | null
  revoked: boolean
  revokedAt: number | null
}

/**
 * Shape one roster row from the relay `viewer_list` reply. Rows without a
 * usable viewerId are dropped (null) instead of rendered as ghosts.
 */
export function authorizedViewerRowOf(raw: unknown): AuthorizedViewerRow | null {
  const row = recordOf(raw)
  if (!row) return null
  const viewerId = stringOf(row.viewerId ?? row.id)
  if (!viewerId) return null
  const revokedAt = timeOf(row.revokedAt)
  return {
    viewerId,
    name: stringOf(row.name) ?? viewerId,
    keyFp: stringOf(row.keyFp ?? row.signFp),
    admin: row.admin === true,
    createdAt: timeOf(row.createdAt),
    revoked: revokedAt !== null || row.revoked === true,
    revokedAt,
  }
}

/** Shape a whole `viewer_list` reply; accepts an array or a wrapping object. */
export function authorizedViewerRowsOf(raw: unknown): AuthorizedViewerRow[] {
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(recordOf(raw)?.viewers)
      ? (recordOf(raw)?.viewers as unknown[])
      : Array.isArray(recordOf(recordOf(raw)?.data)?.viewers)
        ? (recordOf(recordOf(raw)?.data)?.viewers as unknown[])
        : []
  const rows: AuthorizedViewerRow[] = []
  for (const item of list) {
    const row = authorizedViewerRowOf(item)
    if (row) rows.push(row)
  }
  // Live viewers first (newest first), revoked ones sink to the bottom.
  return rows.sort((a, b) => Number(a.revoked) - Number(b.revoked) || (b.createdAt ?? 0) - (a.createdAt ?? 0))
}

/** Roster row status: revoked / admin / plain member, plus registration time. */
export function viewerStatusTextOf(row: AuthorizedViewerRow, now: number): string {
  const parts: string[] = []
  if (row.revoked) parts.push(t("Revoked"))
  else if (row.admin) parts.push(t("Manageable"))
  else parts.push(t("Authorized"))
  const created = row.createdAt ? lastOnlineTextOf(row.createdAt, now) : ""
  if (created) parts.push(tpl`Registered ${created}`)
  return parts.join(" · ")
}

/** True when the row describes this browser's own viewer identity. */
export function isSelfViewerRow(row: AuthorizedViewerRow, view: IdentityStateView): boolean {
  return view.viewerId !== null && row.viewerId === view.viewerId
}
