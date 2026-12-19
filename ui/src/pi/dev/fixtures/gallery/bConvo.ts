/**
 * Section B mock: transcript, terminals, tasks, and files for r-s1 "Fix composer jump when mobile keyboard dismisses"
 * (MacBook Pro/pi-remote).
 * Shapes match Item / Block, TerminalItem, and TaskListItem in ui/src/relay; timestamps are relative to NOW (= shared MOCK_NOW, §3.2).
 * One turn = one user message + several assistant messages (each model call in pi is an AssistantMessage; tool results merge into their tool blocks).
 */
import { EDIT_VIEWPORT_2, GIT_DIFF_STAT, VIEWPORT_V1_TEXT, VIEWPORT_V2_TEXT } from "@/pi/dev/fixtures/gallery/bChanges"
import { CONVERSATION_PATH, VIEWPORT_PATH } from "@/pi/dev/fixtures/gallery/bFiles"
import type { PiFileResult, PiItem, PiSubagent, PiTaskListItem, PiTerminalItem, PiToolBlock } from "@/components/pi/shared/types"

/** = MOCK_NOW from components/pi/shared/mock.ts: 2026-10-24 10:42 (+08:00) */
export const NOW = 1792809720000
const S = 1000

export function tool(
  id: string,
  name: string,
  input: Record<string, unknown>,
  outputText = "",
  extra: Partial<PiToolBlock> = {},
): PiToolBlock {
  return { kind: "tool", id, name, argsText: JSON.stringify(input), input, outputText, state: "output-available", ...extra }
}

const MODEL = "claude-sonnet-4-5"

/* ------------------------------------------------------------------ CONVO_DONE: one completed turn */

const TEST_OUTPUT = [
  "> pi-remote-ui@0.9.0 test",
  "> node scripts/test.mjs mobile",
  "",
  "✔ keyboard open: height delta > 120 and ratio < 0.82 (0.8ms)",
  "✔ collapse waits until offsetTop returns to 0 (1.1ms)",
  "✔ holds dock position during 120ms debounce (121.4ms)",
  "ℹ tests 23",
  "ℹ pass 23",
  "ℹ fail 0",
  "ℹ duration_ms 812.5",
].join("\n")

export const CONVO_DONE: PiItem[] = [
  {
    kind: "user",
    key: "u-r1-46",
    text: "On mobile, the input box jumps when the keyboard dismisses. Can you check the logic in useMobileViewport?",
    images: [{ data: "", mimeType: "image/png", bytes: 182_400, aspect: 390 / 844 }],
    timestamp: NOW - 259 * S,
    from: "remote",
    cid: "c-8f2k1",
    status: "delivered",
  },
  {
    kind: "assistant",
    key: "a-r1-47",
    model: MODEL,
    startedAt: NOW - 257 * S,
    durationMs: 21 * S,
    timestamp: NOW - 257 * S,
    usage: { totalTokens: 18_420 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "thinking",
        observedMs: 6 * S,
        text: "**Pinpointing the jump on dismiss**\n\nThe user reports the input box jumps when dismissing the keyboard. Let's look for the visualViewport listener and collapse check to see if the dock resets to the bottom before the debounce finishes.",
      },
      tool("toolu_01Gr1a", "grep", { pattern: "visualViewport", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts:18\nui/src/mobile/useMobileViewport.ts:39\nui/src/mobile/MobileConversation.tsx:64"),
      tool("toolu_01Gr1b", "grep", { pattern: "KEYBOARD_CLOSE", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts:6\nui/src/mobile/useMobileViewport.ts:7"),
      tool("toolu_01Fd1c", "find", { pattern: "*Viewport*", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts\nui/src/mobile/MobileViewportProvider.tsx\nui/src/mobile/viewportModel.ts"),
      tool("toolu_01Rd1d", "read", { path: VIEWPORT_PATH }, VIEWPORT_V1_TEXT),
    ],
  },
  {
    kind: "assistant",
    key: "a-r1-48",
    model: MODEL,
    startedAt: NOW - 235 * S,
    durationMs: 41 * S,
    timestamp: NOW - 235 * S,
    usage: { totalTokens: 24_100 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "text",
        text: "The collapse check only looked at height delta…",
        prose: [
          {
            p: [
              "The collapse check only looked at height delta without waiting for ",
              { code: "visualViewport.offsetTop" },
              " to settle: on iOS dismissal, height recovers before offset returns to 0, so the dock briefly drops to the bottom and gets pushed back up for a frame. Split it into two steps:",
            ],
          },
          { ol: [["After the height delta drops, wait for ", { code: "offsetTop" }, " to return to 0 before marking collapsed;"], ["During debounce, keep the previous position and only update height and offset."]] },
        ],
      },
      tool(
        "toolu_01Hd5v",
        "edit",
        { path: VIEWPORT_PATH, oldText: "      if (delta < KEYBOARD_CLOSE_DELTA) {", newText: "      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {" },
        "Successfully replaced text in ui/src/mobile/useMobileViewport.ts.",
        { details: { patch: EDIT_VIEWPORT_2 } },
      ),
      tool("toolu_01Bs1e", "bash", { command: "npm test -- mobile" }, TEST_OUTPUT, { exitCode: 0 }),
    ],
  },
  {
    kind: "assistant",
    key: "a-r1-49",
    model: MODEL,
    startedAt: NOW - 151 * S,
    durationMs: 26 * S,
    timestamp: NOW - 151 * S,
    usage: { totalTokens: 29_600 },
    stopReason: "stop",
    blocks: [
      {
        kind: "text",
        text: "Changes / Tests",
        prose: [
          { h: ["Changes"] },
          {
            ul: [
              [{ file: VIEWPORT_PATH }, ": require ", { code: "offsetTop <= 1" }, " in the collapse check so debounce waits for offset to return to 0"],
              ["Use functional ", { code: "setState" }, " during debounce to avoid reading stale ", { code: "state" }],
              ["Read the latest ", { code: "vv.height" }, " / ", { code: "vv.offsetTop" }, " values inside the timeout callback"],
            ],
          },
          { h: ["Tests"] },
          { ul: [["✅ ", { code: "npm test -- mobile" }, ": all 23 tests passed"]] },
        ],
      },
    ],
  },
]

/** Used as the main area in Section A session-list: last turn of r-s1 */
export const CONVO_SHORT = CONVO_DONE

/* ------------------------------------------------------------------ CONVO_LIVE: appended after CONVO_DONE, in progress */

const LIVE_TEST_ID = "toolu_01Tt9k"
const LIVE_LINT_ID = "toolu_01Ln8j"
const LIVE_DIFF_ID = "toolu_01Gd7h"

const LIVE_TEST_OUTPUT = [
  "> pi-remote-ui@0.9.0 test",
  "> node scripts/test.mjs mobile --grep landscape",
  "",
  "▶ landscape keyboard",
  "  ✔ vv.height ≈ 320 still counts as open in landscape (0.9ms)",
  "  ✔ offsetTop returns to 0 after landscape dismiss (1.2ms)",
  "  ✔ composer stays anchored to top edge of keyboard (2.4ms)",
  "  ▶ recalculates dock height after rotating back to portrait",
  "    · waiting for visualViewport resize…",
].join("\n")

const LINT_STDOUT = "> pi-remote-ui@0.9.0 lint\n> eslint ui/src test"
const LINT_STDERR =
  "ui/src/mobile/MobileConversation.tsx:61:9  error  'dockRef' is assigned a value but never used  @typescript-eslint/no-unused-vars\n✖ 1 problem (1 error, 0 warnings)"

export const CONVO_LIVE: PiItem[] = [
  {
    kind: "user",
    key: "u-r1-50",
    text: "Also test landscape mode and make sure the composer stays pinned when the keyboard opens.",
    images: [],
    timestamp: NOW - 42 * S,
    from: "remote",
    cid: "c-9a3m7",
    status: "delivered",
  },
  {
    kind: "assistant",
    key: "a-r1-51",
    model: MODEL,
    startedAt: NOW - 41 * S,
    durationMs: 9 * S,
    timestamp: NOW - 41 * S,
    usage: { totalTokens: 31_200 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "thinking",
        observedMs: 5 * S,
        text:
          "**Checking visual viewport in landscape**\n\nIn landscape, visualViewport.height is only around 320, so the 0.82 ratio check might trigger false positives. Let's check how MobileConversation positions the dock with offsetTop, then run the landscape tests; delegate caller tracing to explorer.",
      },
      // The todo tool does not enter the transcript stream: it feeds tray "Tasks 2/4" and the task panel (§1.5)
      tool("toolu_01Td2a", "todo", {
        todos: [
          { content: "Check visualViewport values in landscape", status: "in_progress" },
          { content: "Inspect how MobileConversation positions the dock", status: "pending" },
          { content: "Run landscape tests", status: "pending" },
          { content: "Add landscape keyboard-anchor test", status: "pending" },
        ],
      }),
      tool("toolu_01Rd2b", "read", { path: CONVERSATION_PATH, offset: 40, limit: 79 }, "…"),
    ],
  },
  {
    kind: "assistant",
    key: "a-r1-52",
    model: MODEL,
    startedAt: NOW - 32 * S,
    durationMs: 2 * S,
    timestamp: NOW - 32 * S,
    usage: { totalTokens: 33_900 },
    stopReason: "toolUse",
    blocks: [
      {
        kind: "text",
        text: "The dock also uses offsetTop in landscape…",
        prose: [{ p: ["The dock also uses ", { code: "offsetTop" }, " in landscape, so the check itself is fine. Let's inspect the diff, run lint, and run the landscape tests:"] }],
      },
      tool(LIVE_DIFF_ID, "bash", { command: "git diff --stat" }, GIT_DIFF_STAT, { exitCode: 0 }),
      tool(LIVE_LINT_ID, "bash", { command: "npm run lint" }, LINT_STDOUT, { state: "output-error", exitCode: 1, stderr: LINT_STDERR }),
      tool(LIVE_TEST_ID, "bash", { command: "npm test -- mobile --grep landscape" }, LIVE_TEST_OUTPUT, { state: "input-available" }),
    ],
  },
]

/** Streaming screen: CONVO_DONE + CONVO_LIVE */
export const CONVO_STREAMING: PiItem[] = [...CONVO_DONE, ...CONVO_LIVE]
export const LIVE_RUNNING = { since: NOW - 42 * S }
export const LIVE_SUBAGENTS: PiSubagent[] = [{ name: "explorer", task: "Trace callers of useMobileViewport", startedAt: NOW - 36 * S }]
/** Expanded blocks on the streaming screen: this turn's thinking block (kept expanded while running) + the running terminal card */
export const LIVE_EXPANDED = ["a-r1-51:0", LIVE_TEST_ID]

/* ------------------------------------------------------------------ Terminal view (TerminalItem[], same source as the 3 bash calls in CONVO_LIVE) */

export const TERMINALS: PiTerminalItem[] = [
  {
    id: LIVE_DIFF_ID,
    toolName: "bash",
    command: "git diff --stat",
    startedAt: NOW - 30 * S,
    endedAt: NOW - 30 * S + 400,
    durationMs: 400,
    state: "succeeded",
    exitCode: 0,
    output: GIT_DIFF_STAT,
    outputTruncated: false,
    inferredEnd: false,
  },
  {
    id: LIVE_LINT_ID,
    toolName: "bash",
    command: "npm run lint",
    startedAt: NOW - 29_500,
    endedAt: NOW - 25 * S,
    durationMs: 4_500,
    state: "failed",
    exitCode: 1,
    output: LINT_STDOUT,
    stderr: LINT_STDERR,
    outputTruncated: false,
    inferredEnd: false,
  },
  {
    id: LIVE_TEST_ID,
    toolName: "bash",
    command: "npm test -- mobile --grep landscape",
    startedAt: NOW - 25 * S,
    endedAt: null,
    durationMs: null,
    state: "running",
    output: LIVE_TEST_OUTPUT,
    outputTruncated: false,
    inferredEnd: false,
  },
]

/* ------------------------------------------------------------------ Tasks (task_list_state) */

export const TASKS: PiTaskListItem[] = [
  { id: "t1", content: "Check visualViewport values in landscape", status: "completed" },
  { id: "t2", content: "Inspect how MobileConversation positions the dock", status: "completed" },
  { id: "t3", content: "Run landscape tests", status: "in_progress", activeForm: "Running landscape tests" },
  { id: "t4", content: "Add landscape keyboard-anchor test", status: "pending" },
]

/* ------------------------------------------------------------------ File view (get_file result) */

export const FILE_RESULT: PiFileResult = {
  path: VIEWPORT_PATH,
  size: new TextEncoder().encode(VIEWPORT_V2_TEXT).length,
  mime: "text/typescript",
  encoding: "utf-8",
  truncated: false,
  text: VIEWPORT_V2_TEXT,
}
