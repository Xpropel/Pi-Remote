/**
 * Shared raw data for live fixtures (plan P5.2): matches real relay types (RoomInfo / Device / SessionEntry / Item …),
 * with values copied from R/replica/src/components/pi/{shared,a,b,c}/mock*.ts (ids, titles, and timestamps computed from MOCK_NOW, traceable per §1.9).
 * No precomputed UI rows live here: groups, markers, tray, and placeholders are computed by real functions from these fields.
 * Fields not emitted by relay (thinking observedMs, image aspect ratio, prose AST) are omitted; gaps are recorded in R2/logs/side-fixtures/report.md.
 * edit's details.patch is already sent with toolResult and promoted to the tool block by transcript (frontend fix G5, R2/logs/side-g5g12/report.md), so it is included in its real shape here.
 */
import type { TaskListItem } from "../../../chat/composer/taskList.ts"
import type { DialogCard } from "../../../chat/composer/promptModel.ts"
import type { TerminalItem } from "../../../chat/capsules/terminalModel.ts"
import type { AgentEntry } from "../../../chat/capsules/workingModel.ts"
import type { RemoteQueueState } from "../../../relay/remoteQueue.ts"
import type { Device, RoomInfo, SessionEntry } from "../../../relay/devices.ts"
import type { Block, Item, Transcript } from "../../../relay/transcript.ts"
import { MOCK_NOW, type Relay } from "./types.ts"

const S = 1000
const M = 60 * S
const H = 60 * M
const D = 24 * H
const NOW = MOCK_NOW

/* ---------------- Devices (room_list.devices; replica shared/mock.ts MOCK_DEVICES) ---------------- */

export const MBP: Device = {
  id: "d-mbp",
  accountId: "acct-dev",
  name: "MacBook Pro",
  features: ["session.files"],
  platform: "darwin",
  online: true,
  projects: ["/Users/dev/code/pi-remote", "/Users/dev/code/notes-app", "/Users/dev/code/dotfiles"],
  // P9 C: browse root reported by newer attach (defaults to the device user's home directory)
  browseRoots: ["/Users/dev"],
  lastAttachAt: NOW - 3 * H,
  firstSeenAt: NOW - 52 * D,
  windowExpiresAt: null,
  auth: "token",
  paired: true,
  // Device heartbeat RTT sample (smoothed integer ms from relay ping/pong)
  latencyMs: 38,
}
export const STUDIO: Device = {
  id: "d-studio",
  accountId: "acct-dev",
  name: "Mac Studio",
  platform: "darwin",
  online: true,
  projects: ["/Users/dev/work/billing-service", "/Users/dev/work/infra"],
  browseRoots: ["/Users/dev/work"],
  lastAttachAt: NOW - 9 * H,
  firstSeenAt: NOW - 40 * D,
  windowExpiresAt: null,
  auth: "token",
  paired: true,
  latencyMs: null,
}
export const THINKPAD: Device = {
  id: "d-win",
  accountId: "acct-dev",
  name: "ThinkPad",
  platform: "win32",
  online: false,
  projects: ["C:\\Users\\dev\\src\\game-tools"],
  browseRoots: ["C:\\Users\\dev"],
  lastAttachAt: NOW - 27 * H,
  firstSeenAt: NOW - 12 * D,
  windowExpiresAt: null,
  auth: null,
  paired: true,
  latencyMs: null,
}
export const DEVICES: Device[] = [MBP, STUDIO, THINKPAD]

/* ---------------- Sessions (session_list, per device; replica MOCK_SESSIONS) ---------------- */

export const PI_REMOTE = "/Users/dev/code/pi-remote"
export const NOTES = "/Users/dev/code/notes-app"
export const BILLING = "/Users/dev/work/billing-service"
export const INFRA = "/Users/dev/work/infra"
export const GAME = "C:\\Users\\dev\\src\\game-tools"

type MockSession = { id: string; deviceId: string; cwd: string; title: string; online: boolean; busy?: boolean; messageCount: number; updatedAt: number }

/** 17 sessions; online = room is online. Replica has a separate sessionId (UUID), whereas relay uses room id as session id, so only one id is stored here. */
const SESSIONS: MockSession[] = [
  { id: "r-s1", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Fix composer jump when mobile keyboard dismisses", online: true, messageCount: 48, updatedAt: NOW - 2 * M },
  { id: "r-s2", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Show unknown-result notice after relay restart", online: true, busy: true, messageCount: 17, updatedAt: NOW - 20 * S },
  { id: "r-s3", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Add tests for history-backfill", online: true, messageCount: 9, updatedAt: NOW - 1 * M },
  { id: "r-s4", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Tidy up pairing steps in README", online: true, messageCount: 31, updatedAt: NOW - 14 * M },
  { id: "r-s10", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Keyboard issue · Fork", online: true, messageCount: 52, updatedAt: NOW - 1 * H },
  { id: "s12", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Copy for device token rotation", online: false, messageCount: 23, updatedAt: NOW - 6 * H },
  { id: "s13", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Conflict hint in queue panel", online: false, messageCount: 36, updatedAt: NOW - 19 * H },
  { id: "s14", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Add session search to command palette", online: false, messageCount: 44, updatedAt: NOW - 2 * D },
  { id: "s15", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Soft-wrap terminal output", online: false, messageCount: 15, updatedAt: NOW - 3 * D },
  { id: "s16", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Read details.patch in diff card", online: false, messageCount: 28, updatedAt: NOW - 4 * D },
  { id: "s17", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Pairing code countdown", online: false, messageCount: 12, updatedAt: NOW - 5 * D },
  { id: "s18", deviceId: "d-mbp", cwd: PI_REMOTE, title: "Upgrade to Vite 8", online: false, messageCount: 57, updatedAt: NOW - 6 * D },
  { id: "r-s5", deviceId: "d-mbp", cwd: NOTES, title: "Add offline cache to journal page", online: true, messageCount: 22, updatedAt: NOW - 5 * H },
  { id: "r-s6", deviceId: "d-studio", cwd: BILLING, title: "Refund reconciliation script error", online: true, messageCount: 14, updatedAt: NOW - 38 * M },
  { id: "r-s11", deviceId: "d-studio", cwd: BILLING, title: "Stream billing exports", online: true, messageCount: 40, updatedAt: NOW - 3 * H },
  { id: "s7", deviceId: "d-studio", cwd: INFRA, title: "Upgrade nginx config", online: false, messageCount: 64, updatedAt: NOW - 1 * D },
  { id: "r-s8", deviceId: "d-win", cwd: GAME, title: "Map editor export bug", online: false, messageCount: 27, updatedAt: NOW - 27 * H },
]

function entryOf(x: MockSession): SessionEntry {
  return {
    id: x.id,
    name: "",
    firstMessage: x.title,
    path: `/Users/dev/.pi/agent/sessions/${x.id}.jsonl`,
    cwd: x.cwd,
    messageCount: x.messageCount,
    // Session file size: mock has no source and UI does not display it; matches parseSession's default 0
    sizeBytes: 0,
    updatedAt: x.updatedAt,
    active: x.online,
    online: x.online,
    parentSession: x.id === "r-s10" ? "/Users/dev/.pi/agent/sessions/r-s1.jsonl" : null,
  }
}

/** sessionsByDevice (result of get_sessions / session_list, keyed by device) */
export const SESSIONS_BY_DEVICE: Record<string, SessionEntry[]> = Object.fromEntries(
  DEVICES.map((d) => [d.id, SESSIONS.filter((x) => x.deviceId === d.id).map(entryOf)]),
)

/** room_list.rooms: only online sessions have rooms; busy comes from the room (replica MOCK_ROOMS) */
export const ROOMS: RoomInfo[] = SESSIONS.filter((x) => x.online).map((x) => ({
  id: x.id,
  label: null,
  name: x.title,
  firstMessage: x.title,
  cwd: x.cwd,
  online: true,
  busy: !!x.busy,
  viewers: 1,
  lastActivity: x.updatedAt,
  accountId: "acct-dev",
  deviceId: x.deviceId,
}))

export function roomsWith(patch: Record<string, Partial<RoomInfo>>): RoomInfo[] {
  return ROOMS.map((room) => (patch[room.id] ? { ...room, ...patch[room.id] } : room))
}

/**
 * Other-room turn ends (roomTurnEnds, settled records seeded by room_list / room_attention):
 * r-s6 errored (seq 12, 38m ago), r-s4 completed (seq 7, 14m ago). The other two entries in replica MOCK_ATTENTION
 * (r-s3 waiting for answer, ThinkPad offline) are only emitted for the active room / selected device; see gaps G1 / G2 in the report.
 */
export const ROOM_TURN_ENDS = [
  { seq: 12, at: NOW - 38 * M, roomId: "r-s6", error: true },
  { seq: 7, at: NOW - 14 * M, roomId: "r-s4", error: false },
]

/* ---------------- Models & usage (replica shared/mock.ts) ---------------- */

export const MODEL_META = { provider: "anthropic", modelId: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }
export const THINKING_LEVEL = "medium"
/** usage_state for r-s1; cache hit = cacheRead / (input + cacheRead) = 87% */
export const USAGE: NonNullable<Relay["usage"]> = {
  tokens: { input: 182340, output: 24410, cacheRead: 1203300, cacheWrite: 40220, total: 1450270 },
  cost: 3.84,
  costByModel: { "anthropic/claude-sonnet-4-5": 3.61, "anthropic/claude-haiku-4-5": 0.23 },
  contextUsage: { tokens: 61800, contextWindow: 200000, percent: 30.9 },
}

/* ---------------- Transcript (transcript.items; replica b/mockConvo.ts, mockOther.ts) ---------------- */

const MODEL = "claude-sonnet-4-5"
export const VIEWPORT_PATH = "ui/src/mobile/useMobileViewport.ts"
export const CONVERSATION_PATH = "ui/src/mobile/MobileConversation.tsx"
export const KEYBOARD_TEST_PATH = "test/mobile-keyboard.test.mjs"

type ToolBlock = Extract<Block, { kind: "tool" }>

export function tool(id: string, name: string, input: Record<string, unknown>, outputText = "", extra: Partial<ToolBlock> = {}): ToolBlock {
  return { kind: "tool", id, name, argsText: JSON.stringify(input), input, outputText, state: "output-available", ...extra }
}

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

export function transcriptOf(items: Item[], liveKey: string | null = null): Transcript {
  return { items, liveKey, seq: items.length, bashKey: null, pendingTools: {} }
}

export const KEYBOARD_TEST_CONTENT = [
  `import assert from "node:assert/strict"`,
  `import { test } from "node:test"`,
  `import { KEYBOARD_CLOSE_DELTA, keyboardLikelyOpen } from "../ui/src/mobile/useMobileViewport.ts"`,
  ``,
  `test("keyboard open: height delta > 120 and ratio < 0.82", () => {`,
  `  assert.equal(keyboardLikelyOpen(844, 508), true)`,
  `  assert.equal(keyboardLikelyOpen(844, 760), false)`,
  `})`,
  ``,
  `test("collapse threshold is 48", () => {`,
  `  assert.equal(KEYBOARD_CLOSE_DELTA, 48)`,
  `})`,
  ``,
].join("\n")

/*
 * details.patch on edit tool results (G5: transcript promotes it to patch / firstChangedLine on the tool block).
 * Two viewport edits: generated with pi 1.3.0's generateUnifiedPatch (edit-diff.js, context 4, ---/+++ headers only)
 * from replica b/mockFiles.ts VIEWPORT_V0 -> V1 -> V2; firstChangedLine matches pi's generateDiffString.
 * One MobileConversation edit: replica's hand-written CONVERSATION_PATCH (snippet only, no full file), with pi-style headers.
 * Combined: viewport +16 −6, MobileConversation +4 −3, plus write +12 = replica's +32 −9.
 * Tool inputs (oldText / newText) are preserved from replica mockConvo as excerpts of the patch.
 */
export const VIEWPORT_PATCH_1 = [
  `--- ${VIEWPORT_PATH}`,
  `+++ ${VIEWPORT_PATH}`,
  "@@ -30,8 +30,9 @@",
  " ",
  " export function useMobileViewport(enabled: boolean): MobileViewport {",
  "   const [state, setState] = useState<MobileViewport>(readViewport)",
  "   const closeTimer = useRef<number | null>(null)",
  "+  const focused = useRef(false)",
  " ",
  "   useEffect(() => {",
  "     if (!enabled) return",
  "     const vv = window.visualViewport",
  "@@ -46,9 +47,9 @@",
  "     const update = () => {",
  "       const height = vv.height",
  "       const offsetTop = vv.offsetTop",
  "       const delta = window.innerHeight - height",
  "-      if (keyboardLikelyOpen(window.innerHeight, height)) {",
  "+      if (focused.current && keyboardLikelyOpen(window.innerHeight, height)) {",
  "         clearClose()",
  "         setState({ height, offsetTop, keyboardOpen: true })",
  "         return",
  "       }",
  "@@ -62,10 +63,17 @@",
  "       }",
  "       setState({ height, offsetTop, keyboardOpen: state.keyboardOpen })",
  "     }",
  " ",
  "-    const onFocusIn = () => update()",
  "-    const onFocusOut = () => update()",
  "+    const onFocusIn = (e: FocusEvent) => {",
  "+      const t = e.target as HTMLElement | null",
  '+      focused.current = !!t && (t.tagName === "TEXTAREA" || t.isContentEditable)',
  "+      update()",
  "+    }",
  "+    const onFocusOut = () => {",
  "+      focused.current = false",
  "+      update()",
  "+    }",
  " ",
  '     vv.addEventListener("resize", update)',
  '     vv.addEventListener("scroll", update)',
  '     document.addEventListener("focusin", onFocusIn)',
  "",
].join("\n")
export const VIEWPORT_PATCH_2 = [
  `--- ${VIEWPORT_PATH}`,
  `+++ ${VIEWPORT_PATH}`,
  "@@ -52,17 +52,19 @@",
  "         clearClose()",
  "         setState({ height, offsetTop, keyboardOpen: true })",
  "         return",
  "       }",
  "-      if (delta < KEYBOARD_CLOSE_DELTA) {",
  "+      // Two-step collapse: after height delta drops, wait for offsetTop to return to 0",
  "+      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {",
  "         clearClose()",
  "         closeTimer.current = window.setTimeout(() => {",
  "           closeTimer.current = null",
  "-          setState({ height, offsetTop, keyboardOpen: false })",
  "+          setState({ height: vv.height, offsetTop: vv.offsetTop, keyboardOpen: false })",
  "         }, KEYBOARD_CLOSE_DEBOUNCE_MS)",
  "         return",
  "       }",
  "-      setState({ height, offsetTop, keyboardOpen: state.keyboardOpen })",
  "+      // Keep previous state during debounce, updating only height and offset",
  "+      setState((prev) => ({ ...prev, height, offsetTop }))",
  "     }",
  " ",
  "     const onFocusIn = (e: FocusEvent) => {",
  "       const t = e.target as HTMLElement | null",
  "",
].join("\n")
export const CONVERSATION_PATCH = [
  `--- ${CONVERSATION_PATH}`,
  `+++ ${CONVERSATION_PATH}`,
  "@@ -61,9 +61,10 @@",
  "   const dockRef = useRef<HTMLDivElement>(null)",
  "   const keyboardOpen = viewport.keyboardOpen",
  " ",
  "-  const dockStyle = keyboardOpen",
  "-    ? { transform: `translateY(${viewport.offsetTop}px)` }",
  "-    : undefined",
  "+  // Pin to visual viewport while keyboard is open; clear transform on close to avoid a leftover frame",
  "+  const dockStyle: CSSProperties = keyboardOpen",
  "+    ? { height: viewport.height, transform: `translateY(${viewport.offsetTop}px)` }",
  '+    : { transform: "none" }',
  " ",
  "   return (",
  '     <div className="mobile-conversation" style={{ height: keyboardOpen ? viewport.height : undefined }}>',
  "",
].join("\n")

/** Earlier turn in r-s1: first three edits of replica EDIT_RECORDS (write new test, first viewport edit, MobileConversation edit) */
export const CONVO_EARLIER: Item[] = [
  { kind: "user", key: "u-r1-30", text: "First add a test for keyboard detection, then pin the dock to the visual viewport.", images: [], timestamp: NOW - 26 * M, from: "remote", status: "delivered" },
  assistant("a-r1-31", NOW - 26 * M + 2 * S, 48 * S, "stop", [
    tool("toolu_01W3n8", "write", { path: KEYBOARD_TEST_PATH, content: KEYBOARD_TEST_CONTENT }, `Wrote 12 lines to ${KEYBOARD_TEST_PATH}`),
    tool(
      "toolu_01Kp2q",
      "edit",
      {
        path: VIEWPORT_PATH,
        edits: [
          { oldText: "      if (keyboardLikelyOpen(window.innerHeight, height)) {", newText: "      if (focused.current && keyboardLikelyOpen(window.innerHeight, height)) {" },
          {
            oldText: "    const onFocusIn = () => update()\n    const onFocusOut = () => update()",
            newText:
              "    const onFocusIn = (e: FocusEvent) => {\n      const t = e.target as HTMLElement | null\n      focused.current = !!t && (t.tagName === \"TEXTAREA\" || t.isContentEditable)\n      update()\n    }\n    const onFocusOut = () => {\n      focused.current = false\n      update()\n    }",
          },
        ],
      },
      `Successfully replaced 2 blocks in ${VIEWPORT_PATH}.`,
      { patch: VIEWPORT_PATCH_1, firstChangedLine: 34 },
    ),
    tool(
      "toolu_01Rz7c",
      "edit",
      {
        path: CONVERSATION_PATH,
        oldText: "  const dockStyle = keyboardOpen\n    ? { transform: `translateY(${viewport.offsetTop}px)` }\n    : undefined",
        newText:
          "  // Pin to visual viewport while keyboard is open; clear transform on close to avoid a leftover frame\n  const dockStyle: CSSProperties = keyboardOpen\n    ? { height: viewport.height, transform: `translateY(${viewport.offsetTop}px)` }\n    : { transform: \"none\" }",
      },
      `Successfully replaced text in ${CONVERSATION_PATH}.`,
      { patch: CONVERSATION_PATCH, firstChangedLine: 64 },
    ),
    { kind: "text", text: "The test and dock pinning changes are in place." },
  ]),
]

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

/** Last completed turn in r-s1 (replica CONVO_DONE): user card with 1 web screenshot -> thinking -> 2 grep + find + read -> text -> edit -> bash -> summary */
export const CONVO_DONE: Item[] = [
  {
    kind: "user",
    key: "u-r1-46",
    text: "On mobile, the input box jumps when the keyboard dismisses. Can you check the logic in useMobileViewport?",
    // Full image omitted from snapshot; fetched via get_image by entryId + blockIndex; fixture carries no pixels
    images: [{ data: "", mimeType: "image/png", omitted: true, bytes: 182_400, entryId: "u-r1-46", blockIndex: 1 }],
    timestamp: NOW - 259 * S,
    from: "remote",
    cid: "c-8f2k1",
    status: "delivered",
  },
  assistant(
    "a-r1-47",
    NOW - 257 * S,
    21 * S,
    "toolUse",
    [
      { kind: "thinking", text: "**Pinpointing the jump on dismiss**\n\nThe user reports the input box jumps when dismissing the keyboard. Let's look for the visualViewport listener and collapse check to see if the dock resets to the bottom before the debounce finishes." },
      tool("toolu_01Gr1a", "grep", { pattern: "visualViewport", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts:18\nui/src/mobile/useMobileViewport.ts:39\nui/src/mobile/MobileConversation.tsx:64"),
      tool("toolu_01Gr1b", "grep", { pattern: "KEYBOARD_CLOSE", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts:6\nui/src/mobile/useMobileViewport.ts:7"),
      tool("toolu_01Fd1c", "find", { pattern: "*Viewport*", path: "ui/src" }, "ui/src/mobile/useMobileViewport.ts\nui/src/mobile/MobileViewportProvider.tsx\nui/src/mobile/viewportModel.ts"),
      tool("toolu_01Rd1d", "read", { path: VIEWPORT_PATH }, "…"),
    ],
    18_420,
  ),
  assistant(
    "a-r1-48",
    NOW - 235 * S,
    41 * S,
    "toolUse",
    [
      {
        kind: "text",
        text: "The collapse check only looked at height delta without waiting for `visualViewport.offsetTop` to settle: on iOS dismissal, height recovers before offset returns to 0, so the dock briefly drops to the bottom and gets pushed back up for a frame. Split it into two steps:\n\n1. After the height delta drops, wait for `offsetTop` to return to 0 before marking collapsed;\n2. During debounce, keep the previous position and only update height and offset.",
      },
      tool(
        "toolu_01Hd5v",
        "edit",
        { path: VIEWPORT_PATH, oldText: "      if (delta < KEYBOARD_CLOSE_DELTA) {", newText: "      if (delta < KEYBOARD_CLOSE_DELTA && offsetTop <= 1) {" },
        `Successfully replaced text in ${VIEWPORT_PATH}.`,
        { patch: VIEWPORT_PATCH_2, firstChangedLine: 56 },
      ),
      tool("toolu_01Bs1e", "bash", { command: "npm test -- mobile" }, TEST_OUTPUT, { exitCode: 0 }),
    ],
    24_100,
  ),
  assistant(
    "a-r1-49",
    NOW - 151 * S,
    26 * S,
    "stop",
    [
      {
        kind: "text",
        text: `## Changes\n\n- \`${VIEWPORT_PATH}\`: require \`offsetTop <= 1\` in the collapse check so debounce waits for offset to return to 0\n- Use functional \`setState\` during debounce to avoid reading stale \`state\`\n- Read the latest \`vv.height\` / \`vv.offsetTop\` values inside the timeout callback\n\n## Tests\n\n- ✅ \`npm test -- mobile\`: all 23 tests passed`,
      },
    ],
    29_600,
  ),
]

/** All items for r-s1 (earlier turn + last completed turn) */
export const R1_ITEMS: Item[] = [...CONVO_EARLIER, ...CONVO_DONE]

export const LIVE_TEST_ID = "toolu_01Tt9k"
export const LIVE_LINT_ID = "toolu_01Ln8j"
export const LIVE_DIFF_ID = "toolu_01Gd7h"
const GIT_DIFF_STAT = [
  ` ${CONVERSATION_PATH} |  7 ++++---`,
  ` ${VIEWPORT_PATH}   | 22 ++++++++++++++++------`,
  ` ${KEYBOARD_TEST_PATH}        | 12 ++++++++++++`,
  ` 3 files changed, 32 insertions(+), 9 deletions(-)`,
].join("\n")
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
const LINT_STDERR = "ui/src/mobile/MobileConversation.tsx:61:9  error  'dockRef' is assigned a value but never used  @typescript-eslint/no-unused-vars\n✖ 1 problem (1 error, 0 warnings)"

/** In-progress turn appended after CONVO_DONE (replica CONVO_LIVE): a-r1-52 is a live message and the last bash call is still running */
export const CONVO_LIVE: Item[] = [
  { kind: "user", key: "u-r1-50", text: "Also test landscape mode and make sure the composer stays pinned when the keyboard opens.", images: [], timestamp: NOW - 42 * S, from: "remote", cid: "c-9a3m7", status: "delivered" },
  assistant(
    "a-r1-51",
    NOW - 41 * S,
    9 * S,
    "toolUse",
    [
      { kind: "thinking", text: "**Checking visual viewport in landscape**\n\nIn landscape, visualViewport.height is only around 320, so the 0.82 ratio check might trigger false positives. Let's check how MobileConversation positions the dock with offsetTop, then run the landscape tests; delegate caller tracing to explorer." },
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
    31_200,
  ),
  {
    kind: "assistant",
    key: "a-r1-52",
    model: MODEL,
    startedAt: NOW - 32 * S,
    timestamp: NOW - 32 * S,
    live: true,
    blocks: [
      { kind: "text", text: "The dock also uses `offsetTop` in landscape, so the check itself is fine. Let's inspect the diff, run lint, and run the landscape tests:" },
      tool(LIVE_DIFF_ID, "bash", { command: "git diff --stat" }, GIT_DIFF_STAT, { exitCode: 0 }),
      tool(LIVE_LINT_ID, "bash", { command: "npm run lint" }, LINT_STDOUT, { state: "output-error", exitCode: 1, stderr: LINT_STDERR }),
      tool(LIVE_TEST_ID, "bash", { command: "npm test -- mobile --grep landscape" }, LIVE_TEST_OUTPUT, { state: "input-available" }),
    ],
  },
]

/** Running r-s1 (shared by conversation-streaming / task-panel / terminal-pane / queue-panel) */
export const R1_STREAMING_ITEMS: Item[] = [...R1_ITEMS, ...CONVO_LIVE]

/** terminalItems (same source as the 3 bash calls in CONVO_LIVE; replica TERMINALS) */
export const TERMINALS: TerminalItem[] = [
  { id: LIVE_DIFF_ID, toolName: "bash", command: "git diff --stat", startedAt: NOW - 30 * S, endedAt: NOW - 30 * S + 400, durationMs: 400, state: "succeeded", exitCode: 0, output: GIT_DIFF_STAT, outputTruncated: false, inferredEnd: false },
  { id: LIVE_LINT_ID, toolName: "bash", command: "npm run lint", startedAt: NOW - 29_500, endedAt: NOW - 25 * S, durationMs: 4_500, state: "failed", exitCode: 1, output: LINT_STDOUT, stderr: LINT_STDERR, outputTruncated: false, inferredEnd: false },
  { id: LIVE_TEST_ID, toolName: "bash", command: "npm test -- mobile --grep landscape", startedAt: NOW - 25 * S, endedAt: null, durationMs: null, state: "running", output: LIVE_TEST_OUTPUT, outputTruncated: false, inferredEnd: false },
]

/** task_list_state (replica TASKS: 2 completed / 1 in progress / 1 pending) */
export const TASKS: TaskListItem[] = [
  { id: "t1", content: "Check visualViewport values in landscape", status: "completed" },
  { id: "t2", content: "Inspect how MobileConversation positions the dock", status: "completed" },
  { id: "t3", content: "Run landscape tests", status: "in_progress", activeForm: "Running landscape tests" },
  { id: "t4", content: "Add landscape keyboard-anchor test", status: "pending" },
]

/** agent_state (replica LIVE_SUBAGENTS): currently has no producer in the product; fixture matches AgentEntry shape */
export const AGENTS: AgentEntry[] = [
  {
    id: "ag-1",
    seq: 1,
    name: "explorer",
    status: "running",
    task: "Trace callers of useMobileViewport",
    description: "",
    startedAt: NOW - 36 * S,
    endedAt: null,
    durationMs: null,
    currentActivity: "",
    finalOutput: "",
    error: "",
    model: "",
    mode: "",
    step: null,
  },
]

/** remote_queue_state (replica C_REMOTE_QUEUE): q1 waits for this turn to end, q2 is already injected into the current turn */
export const REMOTE_QUEUE: RemoteQueueState = {
  rev: 12,
  items: [
    { id: "q1", segment: "follow_up", source: "web", text: "After testing, also add the keyboard note to README", images: [], status: "pending", at: NOW - 40 * S },
    { id: "q2", segment: "steer", source: "web", text: "Don't touch shell.css yet", images: [], status: "injected", at: NOW - 38 * S, injectedAt: NOW - 32 * S },
  ],
}
/** queue_update (queued in the local terminal, read-only; replica C_HOST_QUEUE) */
export const HOST_QUEUE: Relay["queue"] = {
  steering: [],
  followUp: [{ role: "user", content: [{ type: "text", text: "Run lint" }], timestamp: NOW - 25 * S }],
}

/* ---------------- r-s3: waiting for your answer (replica mockOther APPROVAL_DIALOG / CONVO_APPROVAL) ---------------- */

export const BACKFILL_TEST = [
  `import assert from "node:assert/strict"`,
  `import { test } from "node:test"`,
  `import { planBackfill } from "../ui/src/relay/history.ts"`,
  ``,
  `test("truncated: fills only up to the top edge of the render window", () => {`,
  `  const plan = planBackfill({ loaded: 300, total: 420, window: 300 })`,
  `  assert.deepEqual(plan, { from: 0, count: 120, truncated: true })`,
  `})`,
  ``,
  `test("reached top: stops requesting when no earlier messages exist", () => {`,
  `  assert.equal(planBackfill({ loaded: 42, total: 42, window: 300 }), null)`,
  `})`,
  ``,
].join("\n")

export const APPROVAL_DIALOG: DialogCard = {
  dialogId: "dlg-7f3",
  kind: "select",
  title: "Allow pi to run this command?",
  message: "npm test -- history-backfill",
  options: ["Allow once", "Allow for this session", "Deny"],
  timeout: 120_000,
  startedAt: NOW - 38 * S,
  answerable: true,
}

export const CONVO_APPROVAL: Item[] = [
  { kind: "user", key: "u-r3-6", text: "Add a few tests for history-backfill covering both truncation and reaching the top.", images: [], timestamp: NOW - 190 * S, from: "remote", status: "delivered" },
  assistant("a-r3-7", NOW - 188 * S, 14 * S, "toolUse", [
    { kind: "thinking", text: "Read the backfill planner in history.ts first to verify what truncation and top-of-history return." },
    tool("toolu_02Rd1a", "read", { path: "ui/src/relay/history.ts", offset: 1, limit: 160 }, "…"),
  ], 12_800),
  assistant("a-r3-8", NOW - 172 * S, 30 * S, "toolUse", [
    { kind: "text", text: "Both cases can be built directly on `planBackfill`; write a new test file:" },
    tool("toolu_02Wr1b", "write", { path: "test/history-backfill.test.mjs", content: BACKFILL_TEST }, "Wrote 12 lines to test/history-backfill.test.mjs"),
  ], 15_300),
  {
    kind: "assistant",
    key: "a-r3-9",
    model: MODEL,
    startedAt: NOW - 41 * S,
    timestamp: NOW - 41 * S,
    live: true,
    blocks: [
      { kind: "text", text: "Run this file:" },
      // In the current protocol a tool block paused by an approval dialog stays in input-available (shown as running); replica's waiting_approval has no data source (gap G6)
      tool("toolu_02Bs1c", "bash", { command: "npm test -- history-backfill" }, "", { state: "input-available" }),
    ],
  },
]

/* ---------------- r-s6: errors inside the conversation (replica CONVO_ERRORS) ---------------- */

export const CONVO_ERRORS: Item[] = [
  { kind: "user", key: "u-r6-9", text: "Run the reconciliation script to check September refunds.", images: [], timestamp: NOW - 44 * M, from: "remote", status: "delivered" },
  assistant("a-r6-10", NOW - 44 * M + 2 * S, 6 * S, "toolUse", [
    { kind: "text", text: "Run the reconciliation script first:" },
    tool("toolu_03Bs1a", "bash", { command: "node scripts/reconcile.mjs --month 2026-09" }, "Reconciling refunds for 2026-09…\nConnecting to postgres://127.0.0.1:5432/billing", {
      state: "output-error",
      exitCode: 1,
      stderr: "Error: connect ECONNREFUSED 127.0.0.1:5432",
    }),
  ], 9_400),
  assistant("a-r6-11", NOW - 43 * M, 8 * S, "toolUse", [
    { kind: "text", text: "Local Postgres isn't running. Clear the previous temp export files, then run the check SQL directly:" },
    tool("toolu_03Bs1b", "bash", { command: "rm -rf tmp/exports" }, "Tool execution was blocked: User denied this command", { state: "output-error", outcome: "denied" }),
    tool("toolu_03Bs1c", "bash", { command: "psql -f checks.sql", timeout: 120 }, "Command timed out after 120 seconds", { state: "output-error", outcome: "timeout" }),
  ], 10_900),
  // Replica includes an "Auto-retry 3/3 failed" receipt here (kind: "receipt"); relay Item has no such kind (gap G8)
  { kind: "assistant", key: "a-r6-13", model: MODEL, startedAt: NOW - 38 * M - 12 * S, durationMs: 2 * S, endedAt: NOW - 38 * M - 10 * S, timestamp: NOW - 38 * M - 12 * S, stopReason: "error", errorMessage: "overloaded_error", blocks: [] },
  { kind: "user", key: "u-r6-14", text: "Database is up now, try again", images: [], timestamp: NOW - 37 * M, from: "remote", cid: "c-2b7q0", status: "sending", failed: "ack timeout" },
]

/* ---------------- r-s8: last snapshot on an offline device (replica CONVO_OFFLINE) ---------------- */

export const CONVO_OFFLINE: Item[] = [
  { kind: "user", key: "u-r8-24", text: "Tile coordinates are off by half a cell when exporting the map; check the exporter.", images: [], timestamp: NOW - 27 * H - 6 * M, from: "local" },
  assistant("a-r8-25", NOW - 27 * H - 5 * M, 48 * S, "stop", [
    { kind: "thinking", text: "A half-cell offset usually means mixing up pixel centers and tile top-left corners." },
    tool("toolu_05Rd1a", "read", { path: "src/export/tiles.ts", offset: 1, limit: 140 }, "…"),
    { kind: "text", text: "Found it: `toTileCoord` uses the pixel center, and export adds another half-cell offset." },
  ], 14_200),
]

/* ---------------- Connection baseline ---------------- */

/** Connected baseline viewing r-s1 on MacBook Pro (most screens override a few fields on top of this) */
export const BASE: Partial<Relay> = {
  token: "fixture-viewer-token",
  authed: true,
  status: "Connected",
  everConnected: true,
  retryAt: null,
  retryCount: 0,
  trying: false,
  authError: "",
  serverProto: 5,
  serverCaps: ["device.token", "msg.cid"],
  canManageDevices: true,
  deviceMode: true,
  devices: DEVICES,
  rooms: ROOMS,
  sessionsByDevice: SESSIONS_BY_DEVICE,
  sessionsLoading: false,
  sessionsTruncated: false,
  selectedDeviceId: "d-mbp",
  roomId: "r-s1",
  online: true,
  roomDown: false,
  busy: false,
  snapshotPending: false,
  turnEnd: null,
  roomTurnEnds: ROOM_TURN_ENDS,
  uiPrompt: null,
  dialogs: [],
  dialogReceipts: [],
  model: MODEL,
  modelMeta: MODEL_META,
  thinkingLevel: THINKING_LEVEL,
  usage: USAGE,
  sendMode: "steer",
  draft: "",
  pendingImages: [],
  pendingFiles: [],
  transcript: transcriptOf(R1_ITEMS),
  taskList: [],
  terminalItems: [],
  agentState: [],
  queue: { steering: [], followUp: [] },
  remoteQueue: { rev: 0, items: [] },
}

/** r-s1 running (shared by conversation-streaming / task-panel / terminal-pane / queue-panel): turn is active, last bash call hasn't finished */
export const STREAMING: Partial<Relay> = {
  ...BASE,
  busy: true,
  rooms: roomsWith({ "r-s1": { busy: true, lastActivity: NOW - 25 * S } }),
  activity: "Running npm test -- mobile --grep landscape",
  transcript: transcriptOf(R1_STREAMING_ITEMS, "a-r1-52"),
  taskList: TASKS,
  terminalItems: TERMINALS,
  agentState: AGENTS,
}

/** Response table for runCommand: command name -> payload; unlisted commands reject with relay's unknown_command */
export function commandTable(table: Record<string, unknown>): Relay["runCommand"] {
  return async (command: string) => {
    if (command in table) return table[command]
    throw Object.assign(new Error(`No fixture response for ${command}`), { code: "unknown_command" })
  }
}
