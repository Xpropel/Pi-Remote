/** Device pairing and revocation requests that need the admin token. */
import { useCallback, type MutableRefObject } from "react"
import type { CommandChannel } from "./commands"
import { ADMIN_TOKEN_COPY, RelayError, adminTokenReady, errorCode } from "./devices"
import type { LoginSession } from "./loginSession"
import type { PairLookupInfo } from "./pairLink"
import { deviceRevokeFrame, hasCap, pairApproveFrame, pairCreateFrame, type ServerInfo } from "./protocol"
import { parsePairCreateReply } from "./relayFrameParsers"
import type { ViewerIdentityCore } from "./viewerIdentity"
import { t } from "../i18n/index.ts"

export function useRelayDeviceAdmin({
  loginId, loginSession, channel, setAdminToken, authedRef, serverRef, adminTokenRef,
  pairLookupStashRef, identityCoreRef,
}: {
  loginId: LoginSession["id"]
  loginSession: LoginSession
  channel: CommandChannel
  setAdminToken: (next: string) => void
  authedRef: MutableRefObject<boolean>
  serverRef: MutableRefObject<ServerInfo>
  adminTokenRef: MutableRefObject<string>
  pairLookupStashRef: MutableRefObject<{ code: string; info: PairLookupInfo } | null>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
}) {
  const adminRequest = useCallback(async (frame: Record<string, unknown>, lost: string) => {
    if (!authedRef.current || loginSession.id !== loginId) throw new RelayError("offline", t("Connection closed"))
    try { return await channel.raw(frame, lost) }
    catch (error) {
      if (errorCode(error) === "admin_required" && loginSession.id === loginId && frame.adminToken === adminTokenRef.current) {
        setAdminToken("")
      }
      throw error
    }
  }, [loginId, loginSession, channel, setAdminToken, authedRef, adminTokenRef])

  /** Create one-time pairing code (DOC/71 §4.1): requires admin token; relay replies ack{data:{code, expiresAt}}, stored in relay memory only */
  const createPairCode = useCallback(async (adminToken: string, replacePairRef?: string): Promise<{ code: string; expiresAt: number; pairRef?: string }> => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", t("The current server does not support device pairing"))
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    const frame = pairCreateFrame(secret)
    const request = replacePairRef && hasCap(serverRef.current, "device.pair-status") ? { ...frame, replacePairRef } : frame
    const data = await adminRequest(request, t("No pairing code received. Please try again."))
    const parsed = parsePairCreateReply(data)
    if (!parsed) throw new RelayError("server_error", t("The server did not provide a pairing code"))
    return parsed
  }, [adminRequest, serverRef])

  /** Revoke device: requires admin token; invalidates all its tokens, relay drops its sockets, roster updates via room_list */
  const revokeDevice = useCallback(async (deviceId: string, adminToken: string) => {
    if (!hasCap(serverRef.current, "device.token")) throw new RelayError("unsupported", t("The current server does not support device revocation"))
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    await adminRequest(deviceRevokeFrame(deviceId, secret), t("No response received. Revocation status is unknown; check the device list to confirm."))
  }, [adminRequest, serverRef])

  /**
   * Step 2 of QR device link: only after admin confirms does relay consume the code, issue a device token, and push it down to the pending pi runtime.
   * Same gate as pair_create: requires admin token (returns admin_required locally without sending if missing/short).
   * Crypto Phase 2: when the lookup was a keyed pairing and this viewer holds
   * the ACK, a locally computed contentKeyGrant (the ACK wrapped to the new
   * device's box key) rides along for the relay to pass through untouched.
   * When any precondition is missing the frame is unchanged, and the device
   * can still fetch the ACK later via content_key_request.
   */
  const approvePairLink = useCallback(async (code: string, adminToken: string) => {
    const secret = adminToken.trim()
    if (!adminTokenReady(secret)) throw new RelayError("admin_required", ADMIN_TOKEN_COPY.required)
    let grant: { to: string; nonce: string; ct: string } | undefined
    const core = identityCoreRef.current
    const server = serverRef.current
    const stash = pairLookupStashRef.current
    if (server.auth === "key" && core && core.accountId() === server.accountId && core.hasAckFor(server.accountId) &&
        !core.snapshot().keyMismatch && stash?.code === code && stash.info.keyFp && stash.info.boxPub) {
      grant = (await core.wrapAckGrant(server.accountId, stash.info.keyFp, stash.info.boxPub)) ?? undefined
      if (serverRef.current !== server || core !== identityCoreRef.current || stash !== pairLookupStashRef.current ||
          !grant || grant.to !== stash.info.keyFp || core.snapshot().keyMismatch) {
        throw new RelayError("key_mismatch", t("Could not verify the content key. Reconnect or restore a backup in Settings."))
      }
    }
    await adminRequest(pairApproveFrame(code, secret, grant), t("No response received. Linking status is unknown; check the device list to confirm."))
    pairLookupStashRef.current = null
  }, [adminRequest, identityCoreRef, pairLookupStashRef, serverRef])

  return { createPairCode, revokeDevice, approvePairLink }
}
