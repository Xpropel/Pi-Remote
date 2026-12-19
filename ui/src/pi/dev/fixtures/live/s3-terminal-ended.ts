/**
 * s3/terminal-ended: commands finished minutes ago and the page reloaded (relay only restores commands that ended within the last 60s); right-hand terminal pane is open.
 * terminalItems is empty: the terminal pane reconstructs history from the three command cards in the transcript (terminalSessionItems in terminalModel);
 * the failed entry matches the card label "Failed · exit 1"; reconstructed entries lack start/end timestamps so no duration is shown. In round 4 this still showed the empty state "All finished".
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 8 * M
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
  `✔ Add to cart (0.5ms)`,
  `✖ Total amount (0.4ms)`,
  `  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`,
  `  + 29.9`,
  `  - 30`,
  `✔ Empty cart (0.1ms)`,
  `ℹ tests 3`,
  `ℹ pass 2`,
  `ℹ fail 1`,
].join("\n")
const PASSED = [`✔ Add to cart (0.5ms)`, `✔ Total amount (0.2ms)`, `✔ Empty cart (0.1ms)`, `ℹ tests 3`, `ℹ pass 3`, `ℹ fail 0`, ``].join("\n")

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3t-1", text: "Run tests and lint", images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3t-2", T0 + 2 * S, 5 * S, "toolUse", [
    { kind: "text", text: "Running tests first:" },
    tool("t-s3t-test1", "bash", { command: "node --test" }, `${FAILED}\n\nCommand exited with code 1`, { state: "output-error" }),
  ]),
  assistant("a-s3t-3", T0 + 9 * S, 4 * S, "toolUse", [
    { kind: "text", text: "Total amount missed shipping — adding it in `total()` and rerunning:" },
    tool("t-s3t-test2", "bash", { command: "node --test" }, PASSED),
  ]),
  assistant("a-s3t-4", T0 + 15 * S, 3 * S, "toolUse", [tool("t-s3t-lint", "bash", { command: "npx eslint ." }, "")]),
  assistant("a-s3t-5", T0 + 20 * S, 4 * S, "stop", [{ kind: "text", text: "Fixed: all 3 tests pass and lint is clean." }], 4_200),
]

const fixture: PiLiveFixture = {
  id: "s3-terminal-ended",
  now: MOCK_NOW,
  note: "S3 round 5: commands ended long ago and terminalItems is empty after reload; terminal pane reconstructs 3 entries from transcript command cards (exit code shown on failure, no duration).",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
    terminalItems: [],
  },
}
export default fixture
