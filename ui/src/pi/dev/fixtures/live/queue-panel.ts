/** c/queue-panel: r-s1 running, remote_queue_state rev 12 (q1 waiting for turn end, q2 inserted) + local queue_update (1 followUp, read-only). */
import { HOST_QUEUE, REMOTE_QUEUE, STREAMING, commandTable } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const fixture: PiLiveFixture = {
  id: "queue-panel",
  now: MOCK_NOW,
  note: "The main screenshot has no outbox (the first \"Pending on this page\" section is omitted); see variant assertions in test/pi-fixtures.test.mjs for the offline outbox state. Branch main comes from get_git_branch (added in P5 track c).",
  relay: {
    ...STREAMING,
    remoteQueue: REMOTE_QUEUE,
    queue: HOST_QUEUE,
    runCommand: commandTable({ get_git_branch: { branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false } }),
  },
}
export default fixture
