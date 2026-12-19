/**
 * s3/turn-error: last turn ended with an error. Error line displays human-readable text ("This turn failed: model service busy (529)") with muted "Details ›" expanding the formatted error payload;
 * "Regenerate" only attaches to this turn (not the prior succeeded turn); because the turn ended in error, the mid-turn failed terminal card stays expanded.
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 12 * M
const T1 = MOCK_NOW - 3 * M
const MODEL = "claude-sonnet-4-5"

type Extra = { errorMessage?: string; usage?: { totalTokens: number } }
function assistant(key: string, at: number, durationMs: number, stopReason: string, blocks: Block[], extra: Extra = {}): Item {
  return { kind: "assistant", key, model: MODEL, startedAt: at, durationMs, endedAt: at + durationMs, timestamp: at, stopReason, blocks, ...extra }
}

const FAILED = [
  `✔ regular price (0.4ms)`,
  `✖ thousands separator (0.6ms)`,
  `  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`,
  `  + '¥12345.00'`,
  `  - '¥12,345.00'`,
  `ℹ tests 2`,
  `ℹ pass 1`,
  `ℹ fail 1`,
  ``,
  `Command exited with code 1`,
].join("\n")

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3e-1", text: "What does format.js do?", images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3e-2", T0 + 2 * S, 6 * S, "stop", [{ kind: "text", text: "`format.js` only exports `formatPrice(cents)`: formats integer cents into a price string like `¥12.30`." }], {
    usage: { totalTokens: 3_100 },
  }),
  { kind: "user", key: "u-s3e-3", text: "Implement the TODO in format.js and run the tests", images: [], timestamp: T1, from: "remote", status: "delivered" },
  assistant("a-s3e-4", T1 + 2 * S, 4 * S, "toolUse", [
    { kind: "text", text: "Run the tests first to check the current state:" },
    tool("t-s3e-test", "bash", { command: "node --test format.test.js" }, FAILED, { state: "output-error" }),
  ]),
  assistant("a-s3e-5", T1 + 8 * S, 2 * S, "toolUse", [tool("t-s3e-read", "read", { path: "format.js" }, "function formatPrice(cents) {\n  // TODO: thousands separator\n}\n")]),
  assistant("a-s3e-6", T1 + 12 * S, 1 * S, "error", [], {
    errorMessage:
      '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_011CV8x2k7QmZbN3pTfHw4Ye"}',
  }),
]

const fixture: PiLiveFixture = {
  id: "s3-turn-error",
  now: MOCK_NOW,
  note: "S3 round 3: final turn ends with 529 error: human-readable error line + details (formatted body) + regenerate only on this turn; failed card stays expanded because the turn errored.",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
  },
}
export default fixture
