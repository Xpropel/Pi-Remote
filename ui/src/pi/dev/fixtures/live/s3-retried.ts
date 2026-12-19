/**
 * s3/retried: clicked "Regenerate" after an error. pi's regenerate resends the previous user message verbatim as a new turn (does not replace),
 * and the stream folds the failed turn into the retried turn: "Previous attempt failed, retried ›" (expands to show its steps and error line, without a second "Regenerate").
 * In the retried turn, probing `ls test` fails (exit 2) before the agent finds the right path and passes: turn succeeds, probe card collapses to its "Failed · exit 2" header.
 * Error text mirrors a real session (stepfun 401 in D:\pi-e2e).
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 9 * M
const T1 = MOCK_NOW - 4 * M
const MODEL = "claude-sonnet-4-5"
const ASK = "Run the tests and fix anything that fails"

type Extra = { errorMessage?: string; usage?: { totalTokens: number } }
function assistant(key: string, at: number, durationMs: number, stopReason: string, blocks: Block[], extra: Extra = {}): Item {
  return { kind: "assistant", key, model: MODEL, startedAt: at, durationMs, endedAt: at + durationMs, timestamp: at, stopReason, blocks, ...extra }
}

const PASSED = [`✔ add to cart (0.5ms)`, `✔ total amount (0.2ms)`, `✔ empty cart (0.1ms)`, `ℹ tests 3`, `ℹ pass 3`, `ℹ fail 0`, ``].join("\n")

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3r-1", text: ASK, images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3r-2", T0 + 2 * S, 3 * S, "toolUse", [
    { kind: "thinking", text: "Let's check where the test files live in the repo." },
    tool("t-s3r-ls0", "ls", { path: "." }, "README.md\ncart.js\ncart.test.js\nformat.js\n"),
  ]),
  assistant("a-s3r-3", T0 + 6 * S, 1 * S, "error", [], {
    errorMessage: '401: {"message":"Incorrect API key provided","type":"invalid_api_key"}',
  }),
  { kind: "user", key: "u-s3r-4", text: ASK, images: [], timestamp: T1, from: "remote", status: "delivered" },
  assistant("a-s3r-5", T1 + 2 * S, 3 * S, "toolUse", [
    { kind: "thinking", text: "Tests might be in a test directory; let's check." },
    tool("t-s3r-ls", "bash", { command: "ls test" }, "ls: cannot access 'test': No such file or directory\n\nCommand exited with code 2", {
      state: "output-error",
    }),
  ]),
  assistant("a-s3r-6", T1 + 7 * S, 4 * S, "toolUse", [
    { kind: "text", text: "No test directory; tests are at the root in `cart.test.js`. Running them directly:" },
    tool("t-s3r-test", "bash", { command: "node --test" }, PASSED),
  ]),
  assistant("a-s3r-7", T1 + 13 * S, 5 * S, "stop", [{ kind: "text", text: "All 3 tests pass, no code changes needed." }], { usage: { totalTokens: 6_400 } }),
]

const fixture: PiLiveFixture = {
  id: "s3-retried",
  now: MOCK_NOW,
  note: "S3 round 3: succeeded on regenerate after a 401 raw JSON error; failed turn folds into \"Previous attempt failed, retried\"; mid-turn failed probe command collapses to its header.",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
  },
}
export default fixture
