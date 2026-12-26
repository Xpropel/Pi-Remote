/** Version five is the only online contract. Session reads, usage,
 * previews, cleanup and roster updates are part of the base protocol.
 * The remaining flags describe optional host or account features. */
import { DATA_PROTOCOL, type RosterData } from "./data/contract.generated.ts"
import { grantOptions, type GrantOptions } from "./ackGrant.ts"
import { validRoster } from "./rosterSync.ts"

export const PROTO = DATA_PROTOCOL
export const CLIENT_VERSION = "5.0.0"

export const VIEWER_CAPS = [
  "err.v5", "device.token", "device.pair-status", "dialog.respond", "dialog.multiselect",
  "room.attention", "room.dialogs", "room.activity", "prefs.sync", "prefs.confirm", "room.inbox",
  "inbox.dismiss", "inbox.read", "room.schedule", "schedule.stop", "room.storage", "viewer.controllers",
  "viewer.live-replay", "shell.input",
] as const

export type Cap = (typeof VIEWER_CAPS)[number]
  | "command.lookup" | "schedule.createKey" | "crypto.auth" | "crypto.content" | "crypto.dialog"
  | "room.label" | "sync.v3" | "health"

export type ServerInfo = {
  proto: 0 | typeof PROTO
  auth: "token" | "key" | null
  requireAdminForCommands: boolean
  viewerId?: string
  viewerAdmin?: boolean
  transcriptPersistence?: boolean
  accountId: string
  boot: string
  caps: string[]
  serverName?: string
}

export const SIGNED_OUT_SERVER: ServerInfo = { proto: 0, auth: null, requireAdminForCommands: true, accountId: "", boot: "", caps: [] }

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
  return { type: "content_key_request", id: "content-key" }
}

/** Sender identity and account are always assigned by the relay. */
export function contentKeyGrantFrame(input: { to: string; blob: { nonce: string; ct: string } & GrantOptions }) {
  const purpose = grantOptions(input.blob)
  if (!purpose) throw new TypeError("Invalid content key grant")
  return { type: "content_key_grant", to: input.to, nonce: input.blob.nonce, ct: input.blob.ct, ...purpose }
}

/**
 * Report this end's ACK fingerprint after key auth (design 3.5 / 7). The
 * relay stores fingerprints only (never key material) and warns every end
 * with an error frame code=key_mismatch while the account disagrees.
 */
export function ackReportFrame(ackFp: string) {
  return { type: "ack_report", ackFp }
}

/** Only an explicit rejection of the credential we sent can invalidate
 * it. Configuration or registry failures must leave the profile intact. */
export function viewerLoginFailure(mode: "key" | "token", frame: Record<string, unknown>) {
  if (frame.code === "server_error" && frame.retryable === true) return "retry"
  if (frame.code === "auth_failed") return mode === "key" ? "reject_key" : "reject_token"
  if (mode === "key" && (frame.code === "device_revoked" || frame.code === "device_mismatch")) return "reject_key"
  return "keep_profile"
}

/** Validate the complete roster before activating a login, replaying
 * queued work or changing local ownership. */
export function viewerHandshake(msg: Record<string, unknown>, expected?: "token" | "key"): { server: ServerInfo; roster: RosterData } | null {
  const { proto, auth, requireAdminForCommands, accountId, boot, caps, serverName, rosterRev, rooms, devices, inbox, cleanupPending } = msg
  if (msg.type !== "auth_result" || msg.ok !== true || proto !== PROTO ||
      (auth !== "token" && auth !== "key") || (expected !== undefined && expected !== auth) ||
      typeof requireAdminForCommands !== "boolean" ||
      (msg.transcriptPersistence !== undefined && typeof msg.transcriptPersistence !== "boolean") ||
      typeof accountId !== "string" || !accountId.trim() || accountId !== accountId.trim() ||
      typeof boot !== "string" || !boot.trim() || !Array.isArray(caps) ||
      !caps.every(cap => typeof cap === "string" && !!cap)) return null
  const { viewerId, viewerAdmin } = msg
  if (auth === "key") {
    if (typeof viewerAdmin !== "boolean" || typeof viewerId !== "string" ||
        !/^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,128}$/.test(viewerId)) return null
  } else if (viewerId !== undefined || viewerAdmin !== undefined) return null
  const roster = { rosterRev, rooms, devices, inbox, cleanupPending,
    ...(msg.transportLimited !== undefined && { transportLimited: msg.transportLimited }) }
  if (!validRoster(roster, accountId)) return null
  const server: ServerInfo = { proto, auth, requireAdminForCommands, accountId, boot, caps: [...new Set(caps)] }
  if (typeof viewerId === "string" && typeof viewerAdmin === "boolean") {
    server.viewerId = viewerId
    server.viewerAdmin = viewerAdmin
  }
  if (typeof msg.transcriptPersistence === "boolean") server.transcriptPersistence = msg.transcriptPersistence
  if (typeof serverName === "string" && serverName.trim()) {
    server.serverName = serverName.replace(/[^\x20-\x7e\u0080-\uffff]/g, "").trim().slice(0, 64)
  }
  return { server, roster }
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
