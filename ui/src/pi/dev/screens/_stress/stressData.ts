/**
 * Stress-screen dataset (PLAN 4.3 verification; .ts helper under underscore folder, not registered as a screen). Shared by long-transcript dev screen and #/play/long-transcript.
 * 10,000 items (= TRANSCRIPT_MAX_ITEMS in relay/transcript.ts, the state-layer cap), 10 items per turn:
 * user card -> thinking + 2 searches (explore rows) -> read -> prose -> terminal card -> prose with ts code block -> diff card (details.patch) -> test terminal card -> prose -> closing prose.
 * Only the last 300 items (30 turns) mount in the render window, so first-frame cost covers 30 turns instead of 10,000 items.
 */
import { EDIT_VIEWPORT_2, NOW, tool, VIEWPORT_PATH } from "@/pi/dev/fixtures/gallery/b"
import type { PiBlock, PiItem } from "@/components/pi/shared/types"

/** = TRANSCRIPT_MAX_ITEMS in relay/transcript.ts (checked in test/pi-p4-b.test.mjs) */
export const STRESS_ITEMS = 10_000

const S = 1000
const MODEL = "claude-sonnet-4-5"
const TEST_OUT = ["✔ keyboard open (0.8ms)", "✔ collapse waits until offsetTop returns to 0 (1.1ms)", "✔ 120ms debounce (121.4ms)", "ℹ tests 23", "ℹ pass 23", "ℹ fail 0"].join("\n")
const TS_CODE = [
  "export function closeDelta(vv: VisualViewport, base: number): number {",
  "  // Keyboard closed: height back to baseline and offsetTop back to 0",
  "  const delta = base - vv.height",
  "  return vv.offsetTop <= 1 ? delta : Number.POSITIVE_INFINITY",
  "}",
].join("\n")

function blocksOf(n: number, k: number): PiBlock[] {
  const id = (s: string) => `st-${n}-${s}`
  switch (k) {
    case 1:
      return [
        { kind: "thinking", observedMs: 3 * S, text: `**Pass ${n} investigation**\n\nCheck the visualViewport listener first, then inspect the collapse check.` },
        tool(id("g1"), "grep", { pattern: "visualViewport", path: "ui/src" }, `${VIEWPORT_PATH}:18`),
        tool(id("g2"), "find", { pattern: "*Viewport*", path: "ui/src" }, VIEWPORT_PATH),
      ]
    case 2:
      return [tool(id("r"), "read", { path: VIEWPORT_PATH, offset: 1, limit: 92 }, "…")]
    case 3:
    case 8:
      return [
        {
          kind: "text",
          text: "Notes",
          prose: [
            { p: [`Item ${n}: the collapse check only looked at height delta without waiting for `, { code: "offsetTop" }, " to settle; updated ", { file: VIEWPORT_PATH }, " to use two steps."] },
            { p: ["During debounce, keep the previous position and only update height and offset; read latest values in the timeout callback."] },
          ],
        },
      ]
    case 4:
      return [tool(id("b1"), "bash", { command: "git status --short" }, " M ui/src/mobile/useMobileViewport.ts", { exitCode: 0 })]
    case 5:
      return [{ kind: "text", text: "Code", prose: [{ p: ["Helper function:"] }, { code: TS_CODE, lang: "ts" }] }]
    case 6:
      return [
        tool(id("e"), "edit", { path: VIEWPORT_PATH, oldText: "a", newText: "b" }, "Successfully replaced text.", { details: { patch: EDIT_VIEWPORT_2 } }),
      ]
    case 7:
      return [tool(id("b2"), "bash", { command: "npm test -- mobile" }, TEST_OUT, { exitCode: 0 })]
    default:
      return [{ kind: "text", text: "Summary", prose: [{ p: [`Turn ${n} done: all 23 tests passed.`] }] }]
  }
}

/** Item i (0-based): 10 items per turn, k = 0 is the user card; timestamps step back 6s per item from now */
export function stressItems(count: number = STRESS_ITEMS, now: number = NOW): PiItem[] {
  const items: PiItem[] = []
  for (let i = 0; i < count; i++) {
    const at = now - (count - i) * 6 * S
    const k = i % 10
    const n = Math.floor(i / 10) + 1
    if (k === 0) {
      items.push({ kind: "user", key: `su-${i}`, text: `Turn ${n}: does the input still jump when the mobile keyboard dismisses? Check again.`, images: [], timestamp: at, from: "remote", status: "delivered" })
    } else {
      items.push({
        kind: "assistant",
        key: `sa-${i}`,
        model: MODEL,
        startedAt: at,
        durationMs: 5 * S,
        timestamp: at,
        usage: { totalTokens: 18_000 + k * 1_000 },
        stopReason: k === 9 ? "stop" : "toolUse",
        blocks: blocksOf(n, k),
      })
    }
  }
  return items
}
