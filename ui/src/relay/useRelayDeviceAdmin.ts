/** Pairing and revocation always require current administrator authority. */
import { useCallback, useRef, useState, type MutableRefObject } from "react"
import type { CommandChannel } from "./commands"
import { ADMIN_TOKEN_COPY, RelayError, adminTokenReady, canRevoke, errorCode, type Device } from "./devices"
import type { LoginSession } from "./loginSession"
import type { PairLookupInfo } from "./pairLink"
import { hasCap, pairApproveFrame, type ServerInfo } from "./protocol"
import { resultUnknown, type Mutate } from "./data/mutationClient"
import { randomBinding } from "./data/binding"
import type { ViewerIdentityCore } from "./viewerIdentity"
import { t } from "../i18n/index.ts"

type Grant = { mode: "required" | "signature" | "token" | "offline"; owner: string }
type PairingTicket = {
  owner: string
  key: string
  replacePairRef?: string
  pairRef?: string
  expiresAt?: number
  cancelKey?: string
}

export function useRelayDeviceAdmin({
  grant, grantRef, devicesRef, mutate,
  loginId, loginSession, channel, setAdminToken, authedRef, serverRef, adminTokenRef,
  pairLookupStashRef, identityCoreRef,
}: {
  grant: Grant
  grantRef: MutableRefObject<Grant>
  devicesRef: MutableRefObject<Device[]>
  mutate: Mutate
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

  // Keep only the intent and public receipt across dialog closes. The
  // actual code belongs to the visible dialog and is never stored on disk.
  const [savedTicket, setTicket] = useState<PairingTicket | null>(null)
  const [pairingBusy, setBusy] = useState(false)
  const pending = useRef(false)
  const ticket = savedTicket?.owner === grant.owner ? savedTicket : null
  const current = useCallback(() => authedRef.current && loginSession.id === loginId &&
    grantRef.current === grant && (grant.mode === "token" || grant.mode === "signature"),
  [authedRef, loginId, loginSession, grant, grantRef])

  const target = useCallback(() => {
    if (!current()) throw new RelayError("admin_required", t("Admin token required"))
    const server = serverRef.current
    if (!hasCap(server, "device.token")) throw new RelayError("unsupported", t("The current server does not support device pairing"))
    return { ifBoot: server.boot, ifAccountId: server.accountId }
  }, [current, serverRef])

  const managementError = useCallback((error: unknown) => {
    if (errorCode(error) === "admin_required" && current() && grant.mode === "token") setAdminToken("")
    return error
  }, [current, grant, setAdminToken])

  const createPairCode = useCallback(async (replacePairRef?: string) => {
    const scope = target()
    if (pending.current) throw new RelayError("busy", t("Too many requests"))
    const consumed = !!ticket?.pairRef && devicesRef.current.some(d => d.paired && d.pairRef === ticket.pairRef)
    const active = ticket && !consumed && (!ticket.expiresAt || ticket.expiresAt > Date.now()) ? ticket : null
    if (active?.cancelKey || (replacePairRef && active?.pairRef !== replacePairRef)) throw resultUnknown()
    const intent: PairingTicket = active && !replacePairRef ? active :
      { owner: grant.owner, key: randomBinding(), replacePairRef }
    pending.current = true
    setBusy(true)
    const started = Date.now()
    try {
      const result = await mutate("pairings.create", {
        ...scope, ...(intent.replacePairRef && { replacePairRef: intent.replacePairRef }),
      }, current, intent.key)
      if (!current() || result.accountId !== scope.ifAccountId || result.boot !== scope.ifBoot ||
          (intent.pairRef && result.pairRef !== intent.pairRef)) throw resultUnknown()
      // Measure the TTL against the relay's clock, conservatively including
      // time spent waiting for a response. Do not extend a retried code.
      const expiresAt = Math.min(intent.expiresAt ?? Infinity, started + result.expiresAt - result.serverTime)
      if (expiresAt <= Date.now()) throw new RelayError("pair_expired", t("Pairing code expired. Please generate a new one"))
      setTicket({ ...intent, pairRef: result.pairRef, expiresAt })
      return { code: result.code, expiresAt, pairRef: result.pairRef }
    } catch (error) {
      if (loginSession.id === loginId) {
        const code = errorCode(error)
        if (code === "result_unknown") setTicket(intent)
        else if (["already_applied", "pair_expired", "pair_invalid", "stale_generation"].includes(code)) setTicket(null)
      }
      throw managementError(error)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [target, current, ticket, devicesRef, grant, mutate, loginSession, loginId, managementError])

  const cancelPairCode = useCallback(async (pairRef: string) => {
    const scope = target()
    if (pending.current || !ticket || ticket.pairRef !== pairRef) throw resultUnknown()
    const cancelKey = ticket.cancelKey ?? randomBinding()
    pending.current = true
    setBusy(true)
    try {
      const result = await mutate("pairings.cancel", { ...scope, pairRef }, current, cancelKey)
      if (!current() || result.accountId !== scope.ifAccountId || result.boot !== scope.ifBoot || result.pairRef !== pairRef) {
        throw resultUnknown()
      }
      setTicket(null)
      return result.cancelled
    } catch (error) {
      if (loginSession.id === loginId && errorCode(error) === "result_unknown") setTicket({ ...ticket, cancelKey })
      throw managementError(error)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }, [target, current, ticket, mutate, loginSession, loginId, managementError])

  const revokeDevice = useCallback(async (deviceId: string, pairRef?: string) => {
    const scope = target()
    const reviewed = () => current() && devicesRef.current.some(d => d.id === deviceId && canRevoke(d) && d.pairRef === pairRef)
    if (!reviewed()) throw new RelayError("access_changed", t("The selected computer changed. Review the target before continuing."))
    try {
      const result = await mutate("devices.revoke", { ...scope, deviceId, ifPairRef: pairRef ?? null }, reviewed)
      if (!current() || result.accountId !== scope.ifAccountId || result.boot !== scope.ifBoot ||
          result.deviceId !== deviceId || result.pairRef !== (pairRef ?? null)) throw resultUnknown()
      if (pairRef && ticket?.pairRef === pairRef) setTicket(null)
    } catch (error) { throw managementError(error) }
  }, [current, target, devicesRef, mutate, ticket, managementError])

  /**
   * Step 2 of QR device link: only after admin confirms does relay consume the code, issue a device token, and push it down to the pending pi runtime.
   * Same gate as pairings.create: requires admin token (returns admin_required locally without sending if missing/short).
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

  return { createPairCode, cancelPairCode, pairingBusy, pairingTicket: ticket, revokeDevice, approvePairLink }
}
