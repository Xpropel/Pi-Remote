import type { AttentionTurnEnd } from "../../relay/attention.ts"
import { roomDeviceId, type DeviceSession, type RoomInfo } from "../../relay/devices.ts"
import type { PiSidebarRow } from "../model/sidebarGroups.ts"
import { sessionStatusLineOf } from "../model/sidebarSource.ts"
import { fullTimeLabel, relativeTimeLabel, sidebarSessionKeyOf, sidebarStatusOf, storedTimeLabel } from "./model.ts"
import type { PiSidebarSession } from "./types.ts"

/** Selection, search and archive counts share one index. A live update
 * with no such requests doesn't need to materialize every address. */
export function sidebarSessionLookup(sessions: readonly DeviceSession[]) {
  let index: Map<string, DeviceSession> | undefined
  return {
    get(key: string) {
      if (!index) {
        index = new Map()
        for (const session of sessions) index.set(sidebarSessionKeyOf(session.deviceId, session.id), session)
      }
      return index.get(key)
    },
  }
}

/** Match status on the originating device, including when two devices
 * own sessions with the same ID. Preview-only rooms carry no live state. */
export function sidebarRoomLookup(rooms: readonly RoomInfo[], selectedDeviceId?: string | null) {
  const devices = new Map<string, Map<string, RoomInfo>>()
  for (const room of rooms) {
    const owner = roomDeviceId(room)
    if (selectedDeviceId && owner !== selectedDeviceId) continue
    let mine = devices.get(owner)
    if (!mine) {
      mine = new Map()
      devices.set(owner, mine)
    }
    mine.set(room.id, room)
  }
  return (device: string, id: string) => {
    const room = devices.get(device)?.get(id)
    return room?.previewOnly ? undefined : room
  }
}

type DisplayState = Pick<PiSidebarSession, "source" | "key" | "cwd" | "deviceName" | "groupId" | "selected" | "pinned" | "archived"> & {
  room?: RoomInfo
  turnEnd?: AttentionTurnEnd
}
type SavedRow = {
  row: PiSidebarRow
  room?: RoomInfo
  turnEnd?: AttentionTurnEnd
  view: PiSidebarSession
}

function unchanged(saved: SavedRow, row: PiSidebarRow, state: DisplayState) {
  const { view, room, turnEnd, row: before } = saved
  return room === state.room && turnEnd === state.turnEnd &&
    before.marker === row.marker && before.trailingText === row.trailingText && before.subtitle === row.subtitle &&
    view.id === row.id && view.title === row.title && view.eventAt === row.at &&
    view.key === state.key && view.cwd === state.cwd && view.deviceName === state.deviceName && view.groupId === state.groupId &&
    view.selected === state.selected && view.pinned === state.pinned && view.archived === state.archived
}

/** One list and one clock tick. A new grant, file or room yields a new
 * immutable source. Never use the session ID alone to reuse a display. */
export function createSidebarRowFormatter(now: number, phone: boolean) {
  const cache = new WeakMap<DeviceSession, SavedRow>()
  return (row: PiSidebarRow, state: DisplayState): PiSidebarSession => {
    const { source, room, turnEnd } = state
    const saved = source && cache.get(source)
    if (saved && unchanged(saved, row, state)) return saved.view

    const status = sessionStatusLineOf({ room, session: source, turnEnd, now })
    const marker = row.marker === "idle" ? status.tone : row.marker
    const view: PiSidebarSession = {
      key: state.key, id: row.id, title: row.title, source,
      status: sidebarStatusOf({ running: marker === "running", waiting: marker === "waiting", error: marker === "error" }),
      unread: row.marker === "unread" || status.tone === "done",
      eventAt: row.at,
      timeLabel: row.trailingText ?? (source && !source.online ? storedTimeLabel(now, row.at) : relativeTimeLabel(now, row.at)),
      dateTimeLabel: fullTimeLabel(row.at),
      summary: phone && (status.tone !== "idle" || !row.subtitle) ? status.text : row.subtitle ?? "",
      statusLine: status.text,
      cwd: state.cwd, deviceName: state.deviceName, groupId: state.groupId,
      selected: state.selected, pinned: state.pinned, archived: state.archived,
      enc: source?.enc, encReason: source?.encReason,
    }
    if (source) cache.set(source, { row, room, turnEnd, view })
    return view
  }
}
