import { useMemo } from "react"
import { attentionRoomTitle } from "@/relay/attention"
import { sessionEncryptionOf } from "@/relay/devices"
import { entryForAddress } from "../model/sidebarSource"
import type { PiContainerProps } from "../containers/types"

/** The header reuses the directory projection. Streaming a new token does
 * not change the selected copy or require another scan of the library. */
export function useSessionHead({ relay }: PiContainerProps) {
  const { rooms, roomId, sessionDirectory } = relay
  const owner = relay.lazySession?.deviceId ?? relay.selectedDeviceId ?? relay.selectedDevice?.id
  const room = useMemo(() => entryForAddress(rooms, roomId, owner), [rooms, roomId, owner])
  const { row, device } = useMemo(() => {
    const row = entryForAddress(sessionDirectory.sessions, roomId, owner ?? room?.deviceId)
    const deviceId = owner ?? room?.deviceId ?? row?.deviceId
    const device = sessionDirectory.devices.find(item => item.id === deviceId) ?? null
    return { row, device }
  }, [sessionDirectory, roomId, owner, room?.deviceId])
  const title = roomId ? (row?.title ?? attentionRoomTitle(room)) : ""
  const encryption = roomId
    ? sessionEncryptionOf({
        enc: room?.enc,
        encReason: room?.encReason,
        cryptoStatus: relay.roomCryptoStatus,
        live: relay.authed && relay.online && !relay.lazySession,
        hasTranscript: relay.transcript.items.length > 0,
      })
    : null
  return { encryption, room, row, device, title, cwd: row?.cwd || room?.cwd || "" }
}
