import type { Relay } from "@/relay/useRelay"
import { entryForAddress } from "./sidebarSource.ts"

type Source = Pick<Relay, "roomId" | "rooms" | "roomCryptoStatus" | "selectedDeviceId" | "selectedDevice" | "lazySession">

/** A local preview is never an interactive process. An identically named
 * session on a different computer cannot determine this shell's status. */
export function shellAccessOf(relay: Source) {
  const owner = relay.lazySession?.deviceId ?? relay.selectedDeviceId ?? relay.selectedDevice?.id
  const room = entryForAddress(relay.rooms, relay.roomId, owner)
  const encrypted = room?.enc === true || relay.roomCryptoStatus != null
  const live = room && !room.previewOnly && relay.lazySession?.id !== relay.roomId
  const available = !!live && (encrypted ? relay.roomCryptoStatus === "ready" : room.enc === false)
  return { available, encrypted }
}
