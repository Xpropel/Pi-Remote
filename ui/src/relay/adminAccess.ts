import { t } from "../i18n/index.ts"
import { RelayError, adminTokenReady } from "./devices.ts"
import type { ServerInfo } from "./protocol.ts"
import type { ViewerIdentityState } from "./viewerIdentity.ts"

type Identity = Pick<ViewerIdentityState, "registered" | "admin" | "accountId" | "viewerId">
type Signer = {
  snapshot: () => Identity
  signAdminFrame: <T extends Record<string, unknown>>(frame: T) => Promise<T>
}

export type AdminAccess = "viewer" | "signature" | "token" | "required"
export type Authorize = <T extends Record<string, unknown>>(frame: T) => Promise<T>

export function adminAccess(server: ServerInfo, identity: Identity | undefined, token: string): AdminAccess {
  if (!server.auth) return "required"
  if (!server.requireAdminForCommands) return "viewer"
  if (server.auth === "key" && identity?.registered && identity.admin && identity.viewerId &&
      identity.accountId === server.accountId) return "signature"
  return adminTokenReady(token) ? "token" : "required"
}

/** Choose exactly one authority for each privileged operation. A stale
 * signature, rejected secret, lost login or owner change cannot fall
 * through to a different credential. Reads never pass this boundary. */
export function authorizeWrites(
  server: ServerInfo, current: () => boolean, getSigner: () => Signer | null, getToken: () => string,
): Authorize {
  return async frame => {
    const signer = getSigner()
    const identity = signer?.snapshot()
    const token = getToken()
    const mode = adminAccess(server, identity, token)
    if (!current()) throw new RelayError("closed", t("Connection closed"))
    if (mode === "viewer") return frame
    if (mode === "token") return { ...frame, adminToken: token.trim() }
    if (mode === "signature" && signer) {
      const signed = await signer.signAdminFrame(frame)
      const latest = getSigner()?.snapshot()
      if (!current() || getSigner() !== signer || latest?.viewerId !== identity?.viewerId ||
          adminAccess(server, latest, getToken()) !== mode) throw new RelayError("closed", t("Connection closed"))
      if (signed.adminSig && signed.adminBy === identity?.viewerId && !("adminToken" in signed)) return signed
    }
    throw new RelayError("admin_required", t("Admin token required"))
  }
}
