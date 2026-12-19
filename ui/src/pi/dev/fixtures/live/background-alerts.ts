/** a/background-alerts: returned from background; relay restarted and a command with side effects has an unknown result (warning card), with 2 more queued behind it. */
import { emptyNotices, pushNotice, type NoticeInput } from "../../../../chat/noticeCore.ts"
import { BASE, commandTable, PI_REMOTE } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

/** Notice inputs (replica a/mock.ts A_NOTICE + 2 queued behind it); visible card and queue are reduced by the real noticeCore */
export const NOTICE_INPUTS: NoticeInput[] = [
  {
    level: "warning",
    title: "Previous action outcome unknown",
    body: "The server restarted, so \"Compact context\" may not have run. Check the session before acting again.",
    actions: [
      { id: "open", label: "View session", kind: "primary" },
      { id: "ok", label: "Got it" },
    ],
    dedupeKey: "relay-restart",
  },
  { level: "info", title: "\"Tidy up pairing steps in README\" completed", actions: [{ id: "view", label: "View" }], dedupeKey: "turn:r-s4:7" },
  { level: "info", title: "\"Refund reconciliation script error\" failed", actions: [{ id: "view", label: "View" }], dedupeKey: "turn:r-s6:12" },
]

const notices = NOTICE_INPUTS.reduce((state, input, k) => pushNotice(state, input, MOCK_NOW - (NOTICE_INPUTS.length - k) * 100), emptyNotices())

const fixture: PiLiveFixture = {
  id: "background-alerts",
  now: MOCK_NOW,
  note: "Replica's mobile back button \"‹ 4\" counts MOCK_ATTENTION; relay has 2 attention items + sidebar ThinkPad offline (G2) = 3, missing the waiting-approval item from another room (G1).",
  relay: {
    ...BASE,
    notices: notices.visible,
    noticeQueue: notices.queue.length,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: PI_REMOTE, detached: false } }),
  },
}
export default fixture
