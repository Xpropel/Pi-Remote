/** Pairing and revocation always require current administrator authority. */
import { useCallback, useRef, useState, type MutableRefObject } from "react"
import type { Query } from "./data/queryClient"
import type { MutationMap } from "./data/contract.generated"
import { RelayError, canRevoke, errorCode, type Device } from "./devices"
import type { LoginSession } from "./loginSession"
import { localReview, type PairLookupInfo } from "./pairLink"
import { hasCap, type ServerInfo } from "./protocol"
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

type Approval = {
  owner: string
  key: string
  params?: MutationMap["pairings.approve"]["params"]
  ackFp?: string | null
}

export function useRelayDeviceAdmin({
  grant, devicesRef, mutate, query, viewerCurrent,
  loginId, loginSession, setAdminToken, serverRef, identityCoreRef,
}: {
  grant: Grant
  devicesRef: MutableRefObject<Device[]>
  mutate: Mutate
  query: Query
  viewerCurrent: () => boolean
  loginId: LoginSession["id"]
  loginSession: LoginSession
  setAdminToken: (next: string) => void
  serverRef: MutableRefObject<ServerInfo>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
}) {
  // Keep only the intent and public receipt across dialog closes. The
  // actual code belongs to the visible dialog and is never stored on disk.
  const [savedTicket, setTicket] = useState<PairingTicket | null>(null)
  const [pairingBusy, setBusy] = useState(false)
  const pending = useRef(false)
  const ticket = savedTicket?.owner === grant.owner ? savedTicket : null
  const current = useCallback(() => viewerCurrent() && (grant.mode === "token" || grant.mode === "signature"),
    [viewerCurrent, grant])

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

  // A displayed review owns one approval intent. Neither the short code
  // nor a credential is retained here. The review and optional wrapped
  // grant are collectible as soon as the landing page drops its reference.
  const [reviews] = useState(() => new WeakMap<PairLookupInfo, Approval>())
  const lookupPairLink = useCallback(async (code: string, signal?: AbortSignal) => {
    if (!viewerCurrent()) throw new RelayError("offline", t("Connection closed"))
    const { boot, accountId } = serverRef.current
    const started = Date.now()
    const data = await query("pairings.lookup", { ifBoot: boot, ifAccountId: accountId, code }, { signal })
    if (!viewerCurrent()) throw new RelayError("closed", t("Connection closed"))
    const info = localReview(data, started)
    reviews.set(info, { owner: grant.owner, key: randomBinding() })
    return info
  }, [viewerCurrent, serverRef, query, reviews, grant.owner])

  const approvePairLink = useCallback(async (info: PairLookupInfo) => {
    const scope = target()
    const ticket = reviews.get(info)
    if (!ticket || ticket.owner !== grant.owner || info.boot !== scope.ifBoot || info.accountId !== scope.ifAccountId) {
      throw new RelayError("pair_invalid", t("This link is invalid or has already been used"))
    }
    if (pending.current) throw new RelayError("busy", t("Too many requests"))
    const core = identityCoreRef.current
    const server = serverRef.current
    const valid = () => current() && reviews.get(info) === ticket && serverRef.current === server &&
      (ticket.ackFp === undefined || (core === identityCoreRef.current && core?.snapshot().ackFp === ticket.ackFp &&
        !core?.snapshot().keyMismatch))
    pending.current = true
    try {
      // Preserve the exact sealed envelope across an explicit retry. A new
      // envelope for the same idempotency key is a different intent.
      if (!ticket.params) {
        const params: Approval["params"] = { ...scope, ifPairRef: info.pairRef }
        if ("keyFp" in info && server.auth === "key" && core?.accountId() === server.accountId &&
            core.hasAckFor(server.accountId) && !core.snapshot().keyMismatch) {
          ticket.ackFp = core.snapshot().ackFp
          const wrapped = await core.wrapAckGrant(server.accountId, info.keyFp, info.boxPub)
          if (!valid() || !wrapped || wrapped.to !== info.keyFp) {
            throw new RelayError("key_mismatch", t("Could not verify the content key. Reconnect or restore a backup in Settings."))
          }
          params.contentKeyGrant = wrapped
        }
        ticket.params = params
      }
      if (!valid()) throw new RelayError("pair_invalid", t("This link is invalid or has already been used"))
      const receipt = await mutate("pairings.approve", ticket.params, valid, ticket.key)
      if (!valid() || receipt.accountId !== info.accountId || receipt.boot !== info.boot ||
          receipt.pairRef !== info.pairRef || receipt.name !== info.name) throw resultUnknown()
      reviews.delete(info)
    } catch (error) { throw managementError(error) }
    finally { pending.current = false }
  }, [target, current, reviews, grant.owner, serverRef, identityCoreRef, mutate, managementError])

  return { createPairCode, cancelPairCode, pairingBusy, pairingTicket: ticket, revokeDevice, lookupPairLink, approvePairLink }
}
