import { useCallback, type MutableRefObject } from "react"
import type { RoomCommandKeyOf } from "./data/roomCommands.ts"
import type { RoomInfo } from "./devices.ts"
import type { LoginSession } from "./loginSession.ts"
import type { ServerInfo } from "./protocol.ts"
import type { RoomCryptoEntry } from "./relayTypes.ts"
import { roomTarget, sameTarget } from "./sessionTarget.ts"
import type { ViewerIdentityCore } from "./viewerIdentity.ts"

/** A command belongs to the original owner, not to the foreground tab.
 * An accepted command may reply after a room switch or reconnect. */
export function useRoomCommandKey({
  loginSession, serverRef, identityCoreRef, roomsRef, roomCryptoRef, awaitRoomKey,
}: {
  loginSession: LoginSession
  serverRef: MutableRefObject<ServerInfo>
  identityCoreRef: MutableRefObject<ViewerIdentityCore | null>
  roomsRef: MutableRefObject<RoomInfo[]>
  roomCryptoRef: MutableRefObject<Map<string, RoomCryptoEntry>>
  awaitRoomKey: (room: string, park: boolean) => Promise<CryptoKey | null>
}) {
  const commandTarget = useCallback((room: string) => {
    const target = roomTarget(roomsRef.current.find(item => item.id === room), "")
    if (target && roomCryptoRef.current.get(room)?.enc) target.enc = true
    return target
  }, [roomsRef, roomCryptoRef])

  const roomCommandKey = useCallback<RoomCommandKeyOf>(async id => {
    const target = commandTarget(id)
    const core = identityCoreRef.current
    const identity = core?.snapshot()
    if (!core || !identity?.registered || !identity.keyFp || !target?.enc) return null
    const login = loginSession.id
    const current = () => {
      const now = commandTarget(id)
      const server = serverRef.current
      const viewer = core.snapshot()
      return loginSession.id === login && server.auth === "key" && server.accountId === target.accountId &&
        core === identityCoreRef.current && core.accountId() === target.accountId &&
        viewer.registered && viewer.hasAck && viewer.keyFp === identity.keyFp && !!now?.enc && sameTarget(target, now)
    }
    if (!current()) return null
    const key = await awaitRoomKey(id, true)
    return key && current() ? { key, current } : null
  }, [commandTarget, identityCoreRef, loginSession, serverRef, awaitRoomKey])
  return { commandTarget, roomCommandKey }
}
