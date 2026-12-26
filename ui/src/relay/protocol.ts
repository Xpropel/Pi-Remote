/**
 * Web client side of protocol v4 (contract in DOC/71; machine-readable source of truth: protocol/v4.json).
 * Pure logic with no React dependency for easy unit testing.
 */

export const PROTO = 4

/** Capabilities declared by the web viewer:
 *  - device.token: roster auth/paired fields, pairing and revoke;
 *  - dialog.respond: O2 dialog response surface (relay keeps answerable true only for declaring clients);
 *  - dialog.multiselect: G3 multiselect dialog extension (returns values array);
 *  - room.attention: R3-1 attention recovery (lastTurnEnd summary and room_attention frames);
 *  - room.dialogs: P9 A room waiting summaries (waiting/waitingPrompt and room_waiting frames);
 *  - room.delta: apply versioned roster changes or explicitly request a new baseline.
 *  - session.preview-status: correlate unloaded-session reads and expose failures without launching Pi.
 *  - usage.cancel: withdraw the final outstanding read when leaving usage settings.
 *  - session.changes: refresh a previously loaded window from a small change set.
 *  - session.search: search indexed metadata beyond a loaded page.
 *  - session.pages: read stable pages and validate cached device session lists.
 *  - room.activity: design D §2.3 room lastEvent summary for busy status phrases (falls back to "Running");
 *  - session.purge: P9 B server-copy purge after delete (broadcasts session_removed);
 *  - prefs.confirm: correlate receipts and guard replay of offline navigation edits.
 *  - prefs.sync: R4-1 cross-device preference sync (prefs_set, prefs snapshot, prefs_changed/prefs_saved);
 *  - room.inbox: design D §1 global pending-answer inbox ledger (inbox snapshot, inbox_update, inbox_dismiss);
 *  - room.storage: transcript and delivery receipt storage warnings in room lists.
 *  - room.schedule: design D §3 scheduled/heartbeat messages (schedules, schedule_update, schedule_create/cancel/list).
 *  Declarations must ship with implementation so relay capability gating never strips active features.
 *  room.label / sync.v3 / session.files / fs.browse are local / device-channel capabilities not declared by web. */
export const VIEWER_CAPS = ["err.v4", "msg.cid", "device.token", "device.pair-status", "dialog.respond", "dialog.multiselect", "room.attention", "room.delta", "room.dialogs", "room.activity", "session.cleanup", "session.pages", "session.changes", "session.search", "session.preview", "session.preview-status", "session.purge", "prefs.sync", "prefs.confirm", "room.inbox", "inbox.dismiss", "inbox.read", "room.schedule", "schedule.stop", "room.storage", "viewer.controllers", "viewer.live-replay", "usage.cancel"] as const

export const CLIENT_VERSION = "4.0.0"

export type Cap =
  | "command.lookup"
  | "err.v4"
  | "msg.cid"
  | "device.pair-status"
  | "device.token"
  | "dialog.respond"
  | "dialog.multiselect"
  | "room.attention"
  | "room.delta"
  | "room.dialogs"
  | "room.activity"
  | "session.preview"
  | "session.preview-status"
  | "session.cleanup"
  | "session.pages"
  | "session.changes"
  | "session.search"
  | "session.purge"
  | "prefs.confirm"
  | "prefs.sync"
  | "room.inbox"
  | "inbox.dismiss"
  | "inbox.read"
  | "room.storage"
  | "schedule.stop"
  | "room.schedule"
  | "schedule.createKey"
  | "viewer.live-replay"
  | "viewer.controllers"
  | "usage.cancel"
  | "crypto.auth"
  | "crypto.content"
  | "crypto.dialog"
  | "room.label"
  | "sync.v3"
  | "health"

/** Relay protocol version and capabilities from auth_result. Legacy relays without proto default to v3 / empty caps. */
export type ServerInfo = { proto: number; caps: string[]; accountId?: string; /** P11 identity row: optional relay display name (absent on legacy relays) */ serverName?: string }

export const V3_SERVER: ServerInfo = { proto: 3, caps: [] }

export function authFrame(token: string, clientMeta?: Record<string, string | undefined>) {
  return {
    type: "auth",
    role: "viewer",
    proto: PROTO,
    caps: [...VIEWER_CAPS],
    client: { kind: "viewer", version: CLIENT_VERSION, ...(clientMeta ?? null) },
    token,
  }
}

/** Error code when an admin command fails passphrase check; viewing/sending does not need adminToken. */
export const ADMIN_REQUIRED = "admin_required"

/**
 * Attach the stored admin token to a management frame that carries no
 * adminSig (crypto Phase 2): a viewer that cannot sign (not registered, or
 * not an admin viewer) falls back to the token track. The adminToken field
 * is excluded from the adminSig canonical form, so attaching it after
 * signing never invalidates a signature; a frame that already carries a
 * signature is returned untouched so a stray token can never shadow it.
 */
export function frameWithAdminToken<T extends Record<string, unknown>>(frame: T, adminToken: string): T {
  return typeof frame.adminSig === "string" && frame.adminSig ? frame : { ...frame, adminToken }
}

/** Create pairing code: adminToken travels only on this frame (never in viewer handshake or URL). */
export function pairCreateFrame(adminToken: string) {
  return { type: "pair_create", adminToken }
}

/** Revoke device: adminToken travels only on this frame (never in viewer handshake or URL). */
export function deviceRevokeFrame(deviceId: string, adminToken: string) {
  return { type: "device_revoke", deviceId, adminToken }
}

/**
 * QR device-linking step 1 (qr-pairing §3.2): look up non-secret metadata for a pending device
 * (name / platform / expiresAt / checkDigits; checkDigits is computed by relay and displayed verbatim).
 * Read-only: missing / expired / non-pending codes return pair_invalid / pair_expired.
 */
export function pairLookupFrame(code: string) {
  return { type: "pair_lookup", code } as const
}

/**
 * QR device-linking step 2: consume the pairing code and issue a device token only after admin confirmation.
 * adminToken shares the same gate as pair_create and travels only on this frame.
 * contentKeyGrant (crypto Phase 2, design section 7): the ACK wrap {to, nonce, ct}
 * computed locally by the approving viewer; attached only when the approver
 * holds the ACK and the lookup reply carried the new device's boxPub/keyFp.
 * The relay passes it through without parsing or persisting it.
 */
export function pairApproveFrame(code: string, adminToken: string, contentKeyGrant?: { to: string; nonce: string; ct: string }) {
  const frame: Record<string, unknown> = { type: "pair_approve", code, adminToken }
  if (contentKeyGrant) frame.contentKeyGrant = contentKeyGrant
  return frame
}

/**
 * Viewer key auth, first move (crypto Phase 2, design 3.3): same hello shape
 * as the token auth frame, but the credential is viewerId + keyFp +
 * clientNonce; the relay answers with auth_challenge and the signature
 * follows in auth_response. Declares crypto.auth -- the token frame above
 * deliberately does not, so non-identity behavior stays byte-identical.
 */
export function viewerAuthFrame(
  input: { viewerId: string; keyFp: string; clientNonce: string },
  clientMeta?: Record<string, string | undefined>,
) {
  return {
    type: "auth",
    role: "viewer",
    proto: PROTO,
    // crypto.content (Phase 3) depends on crypto.auth (design 7): only a
    // keyed viewer can hold an ACK and decrypt envelopes, so the content
    // cap rides on the key-auth frame only -- the token frame stays
    // byte-identical and token viewers keep getting plaintext service.
    // crypto.dialog ((b+)) rides on the same condition: the relay only
    // forwards sealed dialog text to connections declaring it, and only
    // a keyed viewer can open or seal it.
    caps: [...VIEWER_CAPS, "crypto.auth", "crypto.content", "crypto.dialog"],
    client: { kind: "viewer", version: CLIENT_VERSION, ...(clientMeta ?? null) },
    viewerId: input.viewerId,
    keyFp: input.keyFp,
    clientNonce: input.clientNonce,
  }
}

/** Viewer key auth, second move: the VIK signature over the pinned auth payload. */
export function authResponseFrame(sig: string) {
  return { type: "auth_response", sig }
}

/**
 * Ask the account's keyed ends for a wrapped ACK delivery (design 3.2).
 * The viewer form is bare: the relay stamps from/fromBoxPub/accountId from
 * the sender's roster row and never trusts frame-supplied copies.
 */
export function contentKeyRequestFrame() {
  return { type: "content_key_request" }
}

/**
 * Deliver a wrapped ACK to one end, routed by its key fingerprint (design 3.2).
 * The wire shape is FLAT -- { type, to, nonce, ct } -- the canonical shape the
 * relay's shared grant cleaner (cleanKeyGrant) accepts and the device bridge
 * itself sends; a nested blob is rejected by the relay as bad_args. No
 * accountId rides the frame: the relay derives the account from the sender's
 * connection and the cleaner drops frame-supplied copies anyway, while
 * receivers (bridge unwrapAckGrant, viewer acceptAckGrant) unwrap against
 * their own account context -- so the field could never reach a consumer.
 */
export function contentKeyGrantFrame(input: { to: string; blob: { nonce: string; ct: string } }) {
  return { type: "content_key_grant", to: input.to, nonce: input.blob.nonce, ct: input.blob.ct }
}

/**
 * Report this end's ACK fingerprint after key auth (design 3.5 / 7). The
 * relay stores fingerprints only (never key material) and warns every end
 * with an error frame code=key_mismatch while the account disagrees.
 */
export function ackReportFrame(ackFp: string) {
  return { type: "ack_report", ackFp }
}

export function serverInfo(msg: { proto?: unknown; caps?: unknown; serverName?: unknown; accountId?: unknown }): ServerInfo {
  const proto = typeof msg.proto === "number" && Number.isInteger(msg.proto) && msg.proto > 0 ? msg.proto : 3
  if (proto < 4) return V3_SERVER
  const caps = Array.isArray(msg.caps) ? msg.caps.filter((cap): cap is string => typeof cap === "string" && !!cap) : []
  const info: ServerInfo = { proto, caps: [...new Set(caps)] }
  if (caps.includes("session.cleanup") && typeof msg.accountId === "string") info.accountId = msg.accountId
  // P11 additive: optional relay server display name (no user identity); absent on legacy relays
  if (typeof msg.serverName === "string" && msg.serverName.trim()) info.serverName = msg.serverName.replace(/[^\x20-\x7e\u0080-\uffff]/g, "").trim().slice(0, 64)
  return info
}

export function hasCap(info: ServerInfo, cap: Cap): boolean {
  return info.caps.includes(cap)
}

const CID_RE = /^[A-Za-z0-9_-]{1,64}$/

export function isCid(value: unknown): value is string {
  return typeof value === "string" && CID_RE.test(value)
}

let cidSeq = 0

/** Message correlation id: timestamp + per-page counter + random suffix (unique per page, negligible cross-device collision). */
export function newCid(now = Date.now()): string {
  cidSeq = (cidSeq + 1) % 1_000_000
  const random = Math.random().toString(36).slice(2, 10).padEnd(8, "0")
  return `w${now.toString(36)}-${cidSeq.toString(36)}-${random}`
}
