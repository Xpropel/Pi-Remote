import { t } from "../i18n/index.ts"
import { RelayError, adminTokenReady } from "./devices.ts"
import type { ServerInfo } from "./protocol.ts"
import { isDeviceAdminMutation, isUpdateFrame } from "./data/contract.generated.ts"
import type { ViewerIdentityState } from "./viewerIdentity.ts"

type Identity = Pick<ViewerIdentityState, "registered" | "admin" | "accountId" | "viewerId">
type Signer = {
  snapshot: () => Identity
  signAdminFrame: <T extends Record<string, unknown>>(frame: T) => Promise<T>
}

export type AdminAccess = "viewer" | "signature" | "token" | "required"
export type Authorize = <T extends Record<string, unknown>>(frame: T) => Promise<T>

/** Viewer management always requires an administrator, including on
 * relays where ordinary computer commands are open to all viewers. */
export function managementAccess(server: ServerInfo, identity: Identity | undefined, token: string): Exclude<AdminAccess, "viewer"> {
  if (!server.auth) return "required"
  if (server.auth === "key") {
    if (!identity?.registered || !server.viewerId || identity.viewerId !== server.viewerId ||
        identity.accountId !== server.accountId || identity.admin !== server.viewerAdmin) return "required"
    if (server.viewerAdmin) return "signature"
  }
  return adminTokenReady(token) ? "token" : "required"
}

export function adminAccess(server: ServerInfo, identity: Identity | undefined, token: string): AdminAccess {
  if (server.auth && !server.requireAdminForCommands) return "viewer"
  return managementAccess(server, identity, token)
}

export function accessUpdate(server: ServerInfo, message: unknown): ServerInfo | null {
  if (server.auth !== "key" || !isUpdateFrame(message) || message.op !== "viewer.access") return null
  const { accountId, viewerId, viewerAdmin } = message.data
  if (server.accountId !== accountId || server.viewerId !== viewerId || server.viewerAdmin === viewerAdmin) return null
  return { ...server, viewerAdmin }
}

function signedFor(frame: Record<string, unknown>, viewer: string | undefined) {
  return !!viewer && frame.adminBy === viewer && typeof frame.adminSig === "string" && !!frame.adminSig &&
    typeof frame.adminNonce === "string" && frame.adminNonce.length >= 8 && frame.adminNonce.length <= 128 &&
    Number.isSafeInteger(frame.adminTs) && Number(frame.adminTs) > 0 && !("adminToken" in frame)
}

function unsigned(frame: Record<string, unknown>) {
  return !("adminBy" in frame || "adminSig" in frame || "adminNonce" in frame ||
    "adminTs" in frame || "adminToken" in frame)
}

/** Choose exactly one authority for each privileged operation. A stale
 * signature, rejected secret, lost login or owner change cannot fall
 * through to a different credential. Only a viewer directory read can carry a management proof. */
export function authorizeWrites(
  policy: ServerInfo | (() => ServerInfo), current: () => boolean, getSigner: () => Signer | null, getToken: () => string,
): Authorize {
  const currentPolicy = typeof policy === "function" ? policy : () => policy
  return async frame => {
    const server = currentPolicy()
    const signer = getSigner()
    const identity = signer?.snapshot()
    const token = getToken()
    const management = frame.type === "query" && frame.op === "viewers.list" ||
      frame.type === "mutation" && isDeviceAdminMutation(frame.op)
    if (frame.type === "query" && !management) throw new RelayError("bad_args", t("Request failed"))
    const policyFor = management ? managementAccess : adminAccess
    const mode = policyFor(server, identity, token)
    if (!current()) throw new RelayError("closed", t("Connection closed"))
    if (!unsigned(frame)) throw new RelayError("admin_required", t("Admin token required"))
    if (mode === "viewer") return frame
    if (mode === "token") return { ...frame, adminToken: token.trim() }
    if (mode === "signature" && signer) {
      const signed = await signer.signAdminFrame(frame)
      const latest = getSigner()?.snapshot()
      if (!current() || currentPolicy() !== server || getSigner() !== signer || latest?.viewerId !== identity?.viewerId ||
          policyFor(server, latest, getToken()) !== mode) throw new RelayError("closed", t("Connection closed"))
      if (signedFor(signed, server.viewerId)) return signed
    }
    throw new RelayError("admin_required", t("Admin token required"))
  }
}
