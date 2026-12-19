/**
 * s3/terminal-held: two commands finished 3 minutes ago (past retention: 30s succeeded, 60s failed), with the right-hand terminal pane open.
 * The terminal pane keeps every command run in the session without evicting by retention: both have live entries, so live entries are used (with duration and exit code); previously this showed the empty state "No commands run yet".
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import type { TerminalItem } from "../../../../chat/capsules/terminalModel.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 3 * M
const MODEL = "claude-sonnet-4-5"

function assistant(key: string, at: number, durationMs: number, stopReason: string, blocks: Block[], totalTokens?: number): Item {
  return {
    kind: "assistant",
    key,
    model: MODEL,
    startedAt: at,
    durationMs,
    endedAt: at + durationMs,
    timestamp: at,
    stopReason,
    blocks,
    ...(totalTokens ? { usage: { totalTokens } } : {}),
  }
}

const FAILED = [
  `✔ Regular price (0.4ms)`,
  `✖ Thousands separator (0.6ms)`,
  `  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`,
  `  + '¥12345.00'`,
  `  - '¥12,345.00'`,
  `ℹ tests 2`,
  `ℹ pass 1`,
  `ℹ fail 1`,
  ``,
].join("\n")
const PASSED = [`✔ Regular price (0.4ms)`, `✔ Thousands separator (0.5ms)`, `ℹ tests 2`, `ℹ pass 2`, `ℹ fail 0`, ``].join("\n")

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3h-1", text: "Fix the thousands separator and verify with tests", images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3h-2", T0 + 2 * S, 4 * S, "toolUse", [
    { kind: "text", text: "Running tests first to see current behavior:" },
    tool("t-s3h-test1", "bash", { command: "node --test format.test.js" }, `${FAILED}\nCommand exited with code 1`, { state: "output-error" }),
  ]),
  assistant("a-s3h-3", T0 + 9 * S, 5 * S, "toolUse", [
    { kind: "text", text: "Thousands separator was missing — adding `toLocaleString` in `formatPrice` and rerunning:" },
    tool("t-s3h-test2", "bash", { command: "node --test format.test.js" }, PASSED),
  ]),
  assistant("a-s3h-4", T0 + 16 * S, 4 * S, "stop", [{ kind: "text", text: "Fixed; both tests pass." }], 5_600),
]

const TERMINALS: TerminalItem[] = [
  {
    id: "t-s3h-test1",
    toolName: "bash",
    command: "node --test format.test.js",
    startedAt: T0 + 3 * S,
    endedAt: T0 + 3 * S + 900,
    durationMs: 900,
    state: "failed",
    exitCode: 1,
    output: FAILED,
    outputTruncated: false,
    inferredEnd: false,
  },
  {
    id: "t-s3h-test2",
    toolName: "bash",
    command: "node --test format.test.js",
    startedAt: T0 + 11 * S,
    endedAt: T0 + 11 * S + 700,
    durationMs: 700,
    state: "succeeded",
    exitCode: 0,
    output: PASSED,
    outputTruncated: false,
    inferredEnd: false,
  },
]

const fixture: PiLiveFixture = {
  id: "s3-terminal-held",
  now: MOCK_NOW,
  note: "S3 round 4: two commands that finished 3 minutes ago (past retention) remain listed in the terminal pane using their live entries with duration, instead of falling back to the 'No commands run yet' empty state.",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
    terminalItems: TERMINALS,
  },
}
export default fixture
