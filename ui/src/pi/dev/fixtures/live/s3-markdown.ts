/**
 * s3/markdown: replaces r-s1 with a markdown-rich completed turn for verifying prose typography and card geometry in the conversation stream.
 * Turn contains: thinking, exploration (grep + read), a failed terminal card (ending with pi's "Command exited with code 1"), and a passing terminal card;
 * final message = headings, nested list (3 levels), long table (8 rows x 4 columns with inline code), fenced code blocks (with and without language), two blockquote paragraphs, links, and a long URL.
 * Shape modeled after a real session (DeepSeek output in D:\pi-e2e\s3) using a fictional sample project.
 */
import type { Block, Item } from "../../../../relay/transcript.ts"
import { BASE, tool, transcriptOf } from "../shared.ts"
import { MOCK_NOW, type PiLiveFixture } from "../types.ts"

const S = 1000
const M = 60 * S
const T0 = MOCK_NOW - 6 * M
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

const FORMAT_JS = [
  `// Format integer cents as a currency string such as "¥12.30"`,
  `function formatPrice(cents) {`,
  `  const sign = cents < 0 ? "-" : ""`,
  `  const abs = Math.abs(cents)`,
  `  const yuan = Math.floor(abs / 100)`,
  `  const fen = String(abs % 100).padStart(2, "0")`,
  `  return sign + "¥" + yuan + "." + fen`,
  `}`,
  ``,
  `module.exports = { formatPrice }`,
  ``,
].join("\n")

const FAILED_RUN = [
  `✔ regular price (0.4ms)`,
  `✔ negative number (0.1ms)`,
  `✖ thousands separator (0.6ms)`,
  `  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:`,
  `  + actual - expected`,
  ``,
  `  + '¥12345.00'`,
  `  - '¥12,345.00'`,
  `ℹ tests 3`,
  `ℹ pass 2`,
  `ℹ fail 1`,
  ``,
  `Command exited with code 1`,
].join("\n")

const PASSED_RUN = [`✔ regular price (0.4ms)`, `✔ negative number (0.1ms)`, `✔ thousands separator (0.2ms)`, `ℹ tests 3`, `ℹ pass 3`, `ℹ fail 0`, ``].join("\n")

const EXPLAIN = `## How formatPrice works

Formats an **integer amount in cents** as a CNY string: adds \`-\` for negatives, inserts a comma every three digits in the integer part, and zero-pads cents to two digits. Follows the same idea as [Intl.NumberFormat](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Intl/NumberFormat) with \`currency\` style, without depending on runtime locale settings.

### Steps

1. **Extract sign**: when \`cents < 0\`, record \`-\` and compute everything else on the absolute value.
   - Example: \`-1230\` → sign \`-\`, abs \`1230\`
   - Sign goes before \`¥\` (\`-¥12.30\`), matching financial statements
2. **Split whole units and cents**: pure integer math with no floating-point arithmetic.
   - \`yuan = Math.floor(abs / 100)\`
   - \`fen = abs % 100\`, padded to two digits:
     - \`5\` → \`05\`
     - \`50\` → \`50\`
3. **Add thousands separators**: regex \`\\B(?=(\\d{3})+(?!\\d))\` inserts a comma every three digits from right to left.

### Rules summary

| Case | Input (cents) | Output | Notes |
| --- | --- | --- | --- |
| Regular price | \`1230\` | \`¥12.30\` | Cents padded to two digits |
| Zero | \`0\` | \`¥0.00\` | Not formatted as \`¥0\` |
| Negative | \`-1230\` | \`-¥12.30\` | Sign precedes currency symbol |
| Thousands | \`1234500\` | \`¥12,345.00\` | Comma every three digits |
| Millions | \`123456789\` | \`¥1,234,567.89\` | Supports multiple commas |
| One cent | \`1\` | \`¥0.01\` | Whole part defaults to \`0\` |
| Non-integer | \`12.5\` | throws \`TypeError\` | Caller must round first to avoid hiding float error |
| Huge value | \`Number.MAX_SAFE_INTEGER\` | \`¥90,071,992,547,409.91\` | Unreliable past safe integer range; validate upstream |

### Core code

\`\`\`ts
export function formatPrice(cents: number): string {
  if (!Number.isInteger(cents)) throw new TypeError(\`cents must be an integer: \${cents}\`)
  const sign = cents < 0 ? "-" : ""
  const abs = Math.abs(cents)
  const yuan = String(Math.floor(abs / 100)).replace(/\\B(?=(\\d{3})+(?!\\d))/g, ",")
  const fen = String(abs % 100).padStart(2, "0")
  return \`\${sign}¥\${yuan}.\${fen}\`
}
\`\`\`

Last few lines of test output (verbatim, no language tag):

\`\`\`
✔ thousands separator (0.2ms)
ℹ tests 3
ℹ pass 3
ℹ fail 0
\`\`\`

> Thousands separators apply to any integer part with ≥ 4 digits (e.g. \`¥5,000.00\`), covering the "over ten thousand" note in the comment.
>
> If you only want commas above 10,000, use a lookbehind assertion instead; see [MDN: Assertions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_expressions/Assertions).

For CLI usage see https://nodejs.org/api/test.html#running-tests-from-the-command-line — pass \`--test-reporter=spec\` in CI for cleaner output.`

const ITEMS: Item[] = [
  {
    kind: "user",
    key: "u-s3-1",
    text: "Add thousands separators to format.js, run the tests, and explain formatPrice using headings, nested lists, a table, code blocks, and blockquotes.",
    images: [],
    timestamp: T0,
    from: "remote",
    status: "delivered",
  },
  assistant("a-s3-2", T0 + 2 * S, 5 * S, "toolUse", [
    { kind: "thinking", text: "**Locate definition and tests**\n\nTo update formatPrice, grep for its definition and test call sites first, then read the source file." },
    tool("t-s3-grep", "grep", { pattern: "formatPrice", path: "." }, `format.js:2:function formatPrice(cents) {\nformat.test.js:3:const { formatPrice } = require("./format")\n`),
    tool("t-s3-read", "read", { path: "format.js" }, FORMAT_JS),
  ], 2_100),
  assistant("a-s3-3", T0 + 8 * S, 4 * S, "toolUse", [
    { kind: "text", text: "The source doesn't add thousands separators yet. Run the tests first to see where it fails:" },
    tool("t-s3-test1", "bash", { command: "cd D:/pi-e2e/s3 && node --test 2>&1" }, FAILED_RUN, { state: "output-error" }),
  ], 3_400),
  assistant("a-s3-4", T0 + 14 * S, 6 * S, "toolUse", [
    { kind: "thinking", text: "The thousands separator test failed because the integer part has no commas. Insert a comma every three digits from the right with regex and re-run." },
    { kind: "text", text: "After adding thousands separators, re-run the tests:" },
    tool("t-s3-test2", "bash", { command: "cd D:/pi-e2e/s3 && node --test 2>&1" }, PASSED_RUN),
  ], 4_200),
  assistant("a-s3-5", T0 + 22 * S, 18 * S, "stop", [{ kind: "text", text: EXPLAIN }], 9_800),
]

const fixture: PiLiveFixture = {
  id: "s3-markdown",
  now: MOCK_NOW,
  note: "S3 round 2: markdown-rich completed turn (headings, 3-level nested list, 8-row table, ts / plain code blocks, blockquotes, links, long URL); failed terminal card expands per latest-turn rule.",
  relay: {
    ...BASE,
    transcript: transcriptOf(ITEMS),
  },
}
export default fixture
