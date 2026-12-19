/**
 * s3/stopped: previous reply was stopped mid-stream inside inline code ("The key line is: `total(items"):
 * auto-closes the backtick so it renders as a chip instead of leaking a stray backtick.
 * That turn's thinking uses Markdown (heading, inline code, code block, bullets) with muted compact styling.
 * The current turn is still thinking and likewise stops mid-inline-code ("`discount"): the live tail closes it before the remaining tokens arrive.
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, roomsWith, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 5 * M
const T1 = MOCK_NOW - 20 * S
const MODEL = "claude-sonnet-4-5"

function assistant(key: string, at: number, durationMs: number, stopReason: string, blocks: Block[]): Item {
  return { kind: "assistant", key, model: MODEL, startedAt: at, durationMs, endedAt: at + durationMs, timestamp: at, stopReason, blocks }
}

const CART_JS = [
  "function total(items, discount = 0) {",
  "  const sum = items.reduce((s, i) => s + i.price * i.qty, 0)",
  "  return sum - discount",
  "}",
  "",
  "module.exports = { total }",
  "",
].join("\n")

const THINKING_DONE = [
  "**Read cart.js**",
  "",
  "`total` sums with `reduce` using `price * qty` for each item, then subtracts the discount:",
  "",
  "```js",
  "const sum = items.reduce((s, i) => s + i.price * i.qty, 0)",
  "return sum - discount",
  "```",
  "",
  "Edge cases to watch:",
  "",
  "- On an empty array, `reduce` starts at 0 and won't throw",
  "- `discount` is not validated, so **a negative value increases the total**",
].join("\n")

const REPLY_STOPPED = [
  "`total()` runs in two steps:",
  "",
  "1. Computes `price * qty` for each item and sums with `reduce` (initial value 0, so empty cart returns 0);",
  "2. Subtracts `discount`.",
  "",
  "The key line is: `total(items",
].join("\n")

const THINKING_LIVE = [
  "**Check tests**",
  "",
  "Two things to confirm:",
  "",
  "1. Does `cart.test.js` cover an empty cart",
  "2. Does `total` grow larger when discount is negative",
  "",
  "Let's grep the tests for `discount",
].join("\n")

const ITEMS: Item[] = [
  { kind: "user", key: "u-s3s-1", text: "How does total in cart.js calculate the sum?", images: [], timestamp: T0, from: "remote", status: "delivered" },
  assistant("a-s3s-2", T0 + 2 * S, 3 * S, "toolUse", [
    { kind: "thinking", text: THINKING_DONE },
    tool("t-s3s-read", "read", { path: "cart.js" }, CART_JS),
  ]),
  assistant("a-s3s-3", T0 + 6 * S, 7 * S, "aborted", [{ kind: "text", text: REPLY_STOPPED }]),
  { kind: "user", key: "u-s3s-4", text: "Continue, and check whether the tests cover those cases", images: [], timestamp: T1, from: "remote", status: "delivered" },
  { kind: "assistant", key: "a-s3s-5", model: MODEL, startedAt: T1 + S, timestamp: T1 + S, live: true, blocks: [{ kind: "thinking", text: THINKING_LIVE }] },
]

const fixture: PiLiveFixture = {
  id: "s3-stopped",
  now: MOCK_NOW,
  note: "S3 round 4: aborted reply stops inside inline code (auto-closed so no stray backtick shows); thinking renders as Markdown and live thinking tail is likewise auto-closed.",
  relay: {
    ...BASE,
    busy: true,
    rooms: roomsWith({ "r-s1": { busy: true, lastActivity: T1 + S } }),
    transcript: transcriptOf(ITEMS, "a-s3s-5"),
  },
}
export default fixture
