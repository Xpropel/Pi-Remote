/** S6 r5: pi-remote group has pending rows beyond the 5 online rows — r-s20 waiting for confirmation (dialog opened 2.5h ago, 6th) and offline s12 turn error; both stay visible past the 5-row cap while the rest collapse into "6 more". */
import type { RoomInfo, SessionEntry } from "../../../../relay/devices.ts"
import type { InboxEntry } from "../../../../relay/inbox.ts"
import { BASE, PI_REMOTE, ROOM_TURN_ENDS, ROOMS, SESSIONS_BY_DEVICE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const M = 60_000
const H = 60 * M
const TITLE = "Run npm publish --dry-run before releasing"
const OPENED = MOCK_NOW - 150 * M

const session: SessionEntry = {
  id: "r-s20",
  name: "",
  firstMessage: TITLE,
  path: "/Users/dev/.pi/agent/sessions/r-s20.jsonl",
  cwd: PI_REMOTE,
  messageCount: 11,
  sizeBytes: 0,
  updatedAt: OPENED,
  active: true,
  online: true,
  parentSession: null,
}

const room: RoomInfo = {
  id: "r-s20",
  label: null,
  name: TITLE,
  firstMessage: TITLE,
  cwd: PI_REMOTE,
  online: true,
  busy: true,
  viewers: 0,
  lastActivity: OPENED,
  accountId: "acct-dev",
  deviceId: "d-mbp",
  waiting: [{ dialogId: "dlg-s6-r20", kind: "confirm", title: "Allow running npm publish --dry-run?", startedAt: OPENED, answerable: true }],
}

// "Waiting for you" in other rooms is counted solely from the inbox ledger (attentionItemsOf), while room.waiting drives the status line: populate both
const ledger: InboxEntry = {
  key: "dialog:r-s20:dlg-s6-r20",
  accountId: "acct-dev",
  roomId: "r-s20",
  deviceId: "d-mbp",
  kind: "waiting",
  subkind: "dialog",
  dialogKind: "confirm",
  title: "Allow running npm publish --dry-run?",
  answerable: true,
  at: OPENED,
}

const fixture: PiLiveFixture = {
  id: "s6-pending-past-cap",
  now: MOCK_NOW,
  note: "Within a group, online rows sort first then recent activity, capped at 5 rows: r-s20 is online but oldest (6th), s12 is offline (7th). Pending rows (waiting / error) bypass the 5-row cap; 'more' collapses only the remaining 6 rows.",
  relay: {
    ...BASE,
    rooms: [...ROOMS, room],
    sessionsByDevice: { ...SESSIONS_BY_DEVICE, "d-mbp": [...SESSIONS_BY_DEVICE["d-mbp"], session] },
    roomTurnEnds: [...ROOM_TURN_ENDS, { seq: 15, at: MOCK_NOW - 6 * H, roomId: "s12", error: true }],
    inbox: [ledger],
  },
}
export default fixture
