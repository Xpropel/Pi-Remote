/**
 * s3/stopped-write: stopped write / edit cards.
 * - Turn 1: user stopped while `write` arguments were still streaming. pi saved the message with stopReason "aborted" and tool call arguments {} (partial args dropped,
 *   verbatim from real session D:\pi-e2e\s3): neither filename nor content to draw, so render a single line "Write file · Cancelled" instead of an empty diff card.
 * - Turn 2: first `edit` genuinely failed (oldText mismatch, verbatim pi error), header shows red "Not applied"; while retrying with a broader match the user stopped,
 *   returning pi's abort boilerplate "Operation aborted", followed by an error + AbortSignal message: header shows muted "Cancelled".
 *   Neither edit card has details.patch, so the card draws changed lines from oldText -> newText in arguments (without line numbers).
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 6 * M
const T1 = MOCK_NOW - 2 * M
const MODEL = "claude-sonnet-4-5"

type Extra = { errorMessage?: string }
function assistant(key: string, at: number, durationMs: number, stopReason: string, blocks: Block[], extra: Extra = {}): Item {
  return { kind: "assistant", key, model: MODEL, startedAt: at, durationMs, endedAt: at + durationMs, timestamp: at, stopReason, blocks, ...extra }
}

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3w-1", text: "Extract the usage section from README into USAGE.md", images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3w-2", T0 + 2 * S, 9 * S, "aborted", [
    { kind: "thinking", text: "README has three usage sections; organize them into USAGE.md starting with subtotal, then discounts." },
    tool("t-s3w-write", "write", {}, "", { state: "input-available" }),
  ]),
  { kind: "user", key: "u-s3w-3", text: "Hold off on docs — add a shipping parameter to total", images: [], timestamp: T1, from: "remote", status: "delivered" },
  assistant("a-s3w-4", T1 + 2 * S, 4 * S, "toolUse", [
    tool(
      "t-s3w-edit-1",
      "edit",
      { path: "cart.js", edits: [{ oldText: "\treturn sum - discount", newText: "\treturn sum - discount + shipping" }] },
      "Could not find the exact text in cart.js. The old text must match exactly including all whitespace and newlines.",
      { state: "output-error" },
    ),
  ]),
  assistant("a-s3w-5", T1 + 7 * S, 5 * S, "toolUse", [
    { kind: "text", text: "Indentation didn't match — updating the function signature together:" },
    tool(
      "t-s3w-edit-2",
      "edit",
      {
        path: "cart.js",
        edits: [
          {
            oldText: "function total(items, discount = 0) {\n  const sum = items.reduce((s, i) => s + i.price * i.qty, 0)\n  return sum - discount\n}",
            newText:
              "function total(items, discount = 0, shipping = 0) {\n  const sum = items.reduce((s, i) => s + i.price * i.qty, 0)\n  return sum - discount + shipping\n}",
          },
        ],
      },
      "Operation aborted",
      { state: "output-error" },
    ),
  ]),
  assistant("a-s3w-6", T1 + 12 * S, 1 * S, "error", [], { errorMessage: "The operation was aborted." }),
]

const fixture: PiLiveFixture = {
  id: "s3-stopped-write",
  now: MOCK_NOW,
  note: "S3 round 6: stopped writes/edits show muted 'Cancelled' (a write aborted mid-stream with dropped args renders a single row; an edit interrupted during execution renders a card), while genuine edit failures stay red 'Not applied'; edit cards without a patch draw changed lines from arguments.",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
  },
}
export default fixture
