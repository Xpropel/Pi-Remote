/**
 * Pending-answer inbox view model (design D section 1.5): the grouping /
 * labelling logic lives here as pure functions over the relay ledger
 * (metadata only -- the ledger deliberately carries no question options
 * or message bodies).
 *
 * Answering: only confirm-kind waiting entries can be answered in place
 * (they need no payload). Ask / select / input entries jump into their
 * room, where the live dialog card carries the payload.
 *
 * Desktop InboxContainer and phone MobileInboxPage share this single rule set (inboxViewOf / openInboxEntry);
 * the two shells only handle layout, icons, and in-flight answering state.
 */
import { indexSessions, openSessionRow, sessionForTarget, type PiOpenSessionRelay, type SessionDirectory } from "./sidebarSource.ts"
import { attentionRoomTitle } from "../../relay/attention.ts"
import type { Device, ListedSession, RoomInfo } from "../../relay/devices.ts"
import { inboxDialogIdOf, type InboxEntry } from "../../relay/inbox.ts"
import { relativeTimeLabel, sidebarWorkspaceLabel } from "../sidebar/model.ts"
import { localizeServerMessage } from "../../i18n/serverMessages.ts"
import { t, tpl } from "../../i18n/index.ts"

export type InboxViewGroup = { kind: InboxEntry["kind"]; label: string; entries: InboxEntry[] }

/**
 * Row title for a ledger entry: the merged sidebar row for the same
 * session id comes first, so the inbox shows exactly the sidebar's title
 * (same chain -- session name, first message, workspace -- plus the
 * same-folder start-time suffix). A live room missing from the listing
 * resolves through attentionRoomTitle; with neither (turn entries whose
 * room has left room_list on a device whose sessions are not loaded) the
 * owning device's name is the last informative fallback.
 */
export function inboxEntryTitleOf(
  entry: InboxEntry,
  roomsById: ReadonlyMap<string, RoomInfo>,
  sessionsById: ReadonlyMap<string, ListedSession>,
  devicesById: ReadonlyMap<string, Device>,
): string {
  const session = sessionForTarget(sessionsById, entry)
  if (session?.title) return session.title
  const room = sessionForTarget(roomsById, entry)
  if (room) return attentionRoomTitle(room)
  const device = entry.deviceId ? devicesById.get(entry.deviceId) : undefined
  if (device?.name) return device.name
  return t("Sessions")
}

const GROUP_LABELS: { kind: InboxEntry["kind"]; label: string }[] = [
  { kind: "waiting", label: t("Waiting for your response") },
  { kind: "error", label: t("Something went wrong") },
  { kind: "done", label: t("Completed, unread") },
]

/** Non-empty groups in display order: waiting, error, done-unread. */
export function inboxGroupsOf(entries: readonly InboxEntry[]): InboxViewGroup[] {
  return GROUP_LABELS.map((group) => ({ ...group, entries: entries.filter((entry) => entry.kind === group.kind) })).filter((group) => group.entries.length > 0)
}

/** One-line status text for a ledger row (same wording as the Cursor inbox). */
export function inboxDetailOf(entry: InboxEntry): string {
  if (entry.kind === "error") {
    if (entry.subkind === "schedule") return entry.title ? localizeServerMessage(entry.title) : t("Scheduled message failed to send")
    return t("Turn errored, not yet viewed")
  }
  if (entry.kind === "done") return t("Turn completed, not yet viewed")
  if (entry.subkind === "ask") return entry.title || t("Waiting for your response")
  if (entry.subkind === "prompt") return entry.title || t("A popup is waiting for your response")
  if (entry.title) return tpl`Waiting for your response: ${entry.title}`
  switch (entry.dialogKind) {
    case "confirm":
      return t("Waiting for your confirmation")
    case "select":
      return t("Waiting for your selection")
    case "input":
    case "editor":
      return t("Waiting for your input")
    default:
      return t("A popup is waiting for your response")
  }
}

/** In-place answer affordance for a row: only live confirm dialogs qualify
 *  (same gate as the Cursor inbox: waiting + dialog subkind + confirm kind
 *  + relay says answerable + a dialog id to answer). */
export function inboxConfirmAnswerOf(entry: InboxEntry): { dialogId: string; allowLabel: string; denyLabel: string } | null {
  if (entry.kind !== "waiting" || entry.subkind !== "dialog" || entry.dialogKind !== "confirm" || entry.answerable !== true) return null
  const dialogId = inboxDialogIdOf(entry)
  if (!dialogId) return null
  return { dialogId, allowLabel: t("Allow"), denyLabel: t("Deny") }
}

export type InboxViewRow = {
  entry: InboxEntry
  key: string
  title: string
  /** Workspace name · status line (untitled sessions often share titles; workspace disambiguates), or status line alone if cwd missing */
  detail: string
  timeLabel: string
  /** Only for answerable confirm-kind waiting entries: in-place allow / deny */
  confirm: { dialogId: string; allowLabel: string; denyLabel: string } | null
  /** Error / done-unread can be dismissed; waiting entries cannot (relay ledger rejects them too, preventing fake zeroing) */
  dismissible: boolean
}
export type InboxViewSection = { kind: InboxEntry["kind"]; label: string; rows: InboxViewRow[] }

/** View data for the inbox page: non-empty groups ordered waiting / error / done-unread, with title, status line, time, and actions computed here. */
export function inboxViewOf(input: {
  entries: readonly InboxEntry[]
  rooms: readonly RoomInfo[]
  /** Merged sidebar session list (sidebarSessionsOf), keeping titles on the same chain as the sidebar */
  sessions: readonly ListedSession[]
  devices: readonly Device[]
  now: number
}): InboxViewSection[] {
  const roomsById = indexSessions(input.rooms.filter(room => !room.previewOnly))
  const sessionsById = indexSessions(input.sessions)
  const devicesById = new Map(input.devices.map((device) => [device.id, device]))
  return inboxGroupsOf(input.entries).map((group) => ({
    kind: group.kind,
    label: group.label,
    rows: group.entries.map((entry) => {
      const cwd = sessionForTarget(roomsById, entry)?.cwd || sessionForTarget(sessionsById, entry)?.cwd
      const status = inboxDetailOf(entry)
      return {
        entry,
        key: entry.key,
        title: inboxEntryTitleOf(entry, roomsById, sessionsById, devicesById),
        detail: cwd ? `${sidebarWorkspaceLabel(cwd)} · ${status}` : status,
        timeLabel: relativeTimeLabel(input.now, entry.at),
        confirm: inboxConfirmAnswerOf(entry),
        dismissible: entry.kind !== "waiting",
      }
    }),
  }))
}

/** Minimal relay switching surface needed to open a session from a row (structural type so model doesn't depend on useRelay) */
export type InboxOpenTarget = PiOpenSessionRelay & { sessionDirectory?: SessionDirectory; rooms?: readonly RoomInfo[] }

/** A switch clears the previous editor immediately. Resolve the whole
 * target first so a stale inbox entry cannot open a copied session. */
export function openInboxEntry(relay: InboxOpenTarget, entry: InboxEntry): void {
  const row = relay.sessionDirectory?.sessions.find(item =>
    item.id === entry.roomId && item.deviceId === entry.deviceId)
  if (row) {
    openSessionRow(relay, row, () => {})
    return
  }
  if (relay.rooms && !relay.rooms.some(room => !room.previewOnly && room.id === entry.roomId &&
      (!entry.deviceId || room.deviceId === entry.deviceId))) return
  const change = !!entry.deviceId && entry.deviceId !== relay.selectedDeviceId
  if (change) relay.selectDevice(entry.deviceId!)
  if (change || entry.roomId !== relay.roomId) relay.selectRoom(entry.roomId)
}
