import { entryCopyText } from "../ui/src/chat/entryCopy.ts"
// S3 round 2: cards in stream (code block, diff card, terminal card) share one geometry; unlabeled code block,
// terminal card collapse on completion, running -> done transitions (no jump, thinking timer, collapse when done); s3-markdown fixture
// S3 round 3: failed terminal card expansion (liveExpandedOf); human-readable error line (status -> reason, raw in detail); retried turn folding
// S3 round 4: formal tokens (--cw-pi-stream-fg / --cw-pi-menu-hl); thinking rendered as Markdown; terminal pane empty state & retention; partial inline markers
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { stripTypeScriptTypes } from "node:module"
import { closeOpenInline, closeOpenMarkdown, closeOpenTable } from "../ui/src/components/pi/conversation/streamChunks.ts"
import { abortedToolResult, terminalSessionItems, terminalToolBlocks, visibleTerminalItems } from "../ui/src/chat/capsules/terminalModel.ts"

const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let liveExpandedOf, turnStartOf, httpStatusOf, turnErrorOf
let retryTurnOf, runningTurnOf, splitTurns, turnDurationOf, turnViewsOf
let APPROVAL_ANNOUNCE_IDLE, approvalAnnounceStep
let APPROVAL_REASON_WAIT_MS, approvalEndedOf, endedReceiptView
let dialogCardState, settlePendingStarts, nextReplyTime, piAgo, piAgoEn, piThinkSeconds
try {
  ;({ liveExpandedOf, turnStartOf } = await import("../ui/src/pi/model/transcriptView.ts"))
  ;({ httpStatusOf, turnErrorOf } = await import("../ui/src/pi/model/turnError.ts"))
  ;({ retryTurnOf, runningTurnOf, splitTurns, turnDurationOf, turnViewsOf } = await import("../ui/src/components/pi/conversation/turns.ts"))
  ;({ APPROVAL_ANNOUNCE_IDLE, approvalAnnounceStep } = await import("../ui/src/pi/model/approvalAnnounce.ts"))
  ;({ APPROVAL_REASON_WAIT_MS, approvalEndedOf, endedReceiptView } = await import("../ui/src/pi/model/approvalReceipt.ts"))
  ;({ dialogCardState } = await import("../ui/src/pi/model/dialogCard.ts"))
  ;({ settlePendingStarts } = await import("../ui/src/relay/devices.ts"))
  ;({ nextReplyTime, piAgo, piAgoEn, piThinkSeconds } = await import("../ui/src/components/pi/shared/format.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
// Strip comments (block and line comments; preserve "://")
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")

const CONV = "ui/src/components/pi/conversation"
const card = code(read(`${CONV}/PiCard.tsx`))
const codeBlock = code(read(`${CONV}/PiCodeBlock.tsx`))
const diffCard = code(read(`${CONV}/PiDiffCard.tsx`))
const terminal = code(read(`${CONV}/PiTerminalCard.tsx`))
const lines = code(read(`${CONV}/PiStreamLines.tsx`))
const transcript = code(read(`${CONV}/PiTranscript.tsx`))
const tools = code(read(`${CONV}/tools.ts`))
const streamCss = read(`${CONV}/stream.css`)
const thinkingKit = code(read("ui/src/components/kit/stream/ThinkingBlock.tsx"))

describe("card geometry: defined once in PiCard and shared across all three cards", () => {
  test("frame, header, divider, icon, and collapsed peek constants", () => {
    assert.match(card, /export const CARD = "relative w-full min-w-0 overflow-hidden rounded-\(--cw-radius-card\) border border-\(--cw-border\) bg-\(--cw-surface\)"/)
    assert.match(card, /export const CARD_GAP = "my-\(--cw-space-2-5\)"/)
    // Header left padding 10, gap 8 between icon and title: all card titles align on the left edge
    assert.match(card, /export const CARD_HEAD =\s*"flex min-w-0 items-center gap-2 pr-2 pl-2\.5 /)
    assert.match(card, /export const CARD_HEAD_H = "h-\[31px\]"/)
    assert.match(card, /export const CARD_HEAD_H_PHONE = "h-9"/)
    assert.match(card, /export const CARD_TERMINAL_HEAD_H = "h-\[26px\]"/)
    assert.match(card, /export const CARD_DIVIDER = "border-b border-\(--cw-divider\)"/)
    assert.match(card, /export const CARD_ICON = 14\b/)
    assert.match(card, /export const CARD_PEEK = 10\b/)
  })

  test("code block / diff card / terminal card take frame and spacing from PiCard without custom radius or header height", () => {
    for (const [name, src] of [
      ["PiCodeBlock", codeBlock],
      ["PiDiffCard", diffCard],
      ["PiTerminalCard", terminal],
    ]) {
      assert.match(src, /className=\{cn\([^)]*\bCARD, CARD_GAP\b/, `${name} frame = CARD + CARD_GAP`)
      assert.doesNotMatch(src, /rounded-/, `${name} must not define custom radius`)
      assert.doesNotMatch(src, /\bh-\[3\dpx\]/, `${name} header height must use CARD_HEAD_H`)
    }
    assert.match(codeBlock, /cn\(CARD_HEAD, CARD_DIVIDER, CARD_HEAD_H,/)
    assert.match(diffCard, /cn\(CARD_HEAD, CARD_DIVIDER, phone \? CARD_HEAD_H_PHONE : CARD_HEAD_H\)/)
    // Terminal header stays compact single-line across viewports (CARD_TERMINAL_HEAD_H)
    assert.match(terminal, /\bCARD_TERMINAL_HEAD_H\b/)
    assert.doesNotMatch(terminal, /line-clamp-2/)
  })

  test("collapsed peek fade and footer expand bar are shared (code block, diff card)", () => {
    for (const src of [codeBlock, diffCard]) {
      assert.match(src, /<PiCardPeekFade \/>/)
      assert.match(src, /<PiCardFoot /)
      assert.match(src, /\$\{CARD_PEEK\}px/)
    }
  })
})

describe("code block without language", () => {
  test("header shows 'Plain text' (highlightLabelOf plain name, matching file view) instead of blank", () => {
    assert.match(codeBlock, /const label = highlightLabelOf\(lang\) \?\? lang/)
    assert.doesNotMatch(codeBlock, /route\.via === "plain" \? null/)
    assert.match(codeBlock, /data-pi-part="code-head"/)
  })
})

describe("terminal card: collapses on completion, keeps failures open", () => {
  test("default open state tracks container open prop; user click overrides", () => {
    assert.doesNotMatch(terminal, /const \[open, setOpen\] = useState/, "must not snapshot open only on mount")
    assert.match(terminal, /const \[userOpen, setUserOpen\] = useState<boolean \| null>\(null\)/)
    assert.match(terminal, /const open = userOpen \?\? !!openProp/)
    assert.doesNotMatch(terminal, /status !== "failed"/, "component must not special-case failed cards")
    assert.match(terminal, /setUserOpen\(!open\)/)
  })

  test("pi exit trailer (Command exited with code N): header shows 'Failed · Exit N' and strips trailer from output", () => {
    assert.match(tools, /export function splitExitTrailer\(/)
    assert.match(tools, /Command exited with code \(\\d\+\)/)
    assert.match(transcript, /const result = splitExitTrailer\(b\.outputText, b\.exitCode\)/)
    assert.match(transcript, /exitCode=\{result\.exitCode\}/)
    assert.match(transcript, /output=\{result\.output\}/)
  })

  test("summary phrase strips leading cd <dir> && / ; before matching command", () => {
    assert.match(tools, /\.replace\(\/\^\(cd\\s\+/)
  })

  test("hides partial JSON while args stream; missing tool name falls back to 'Calling tool'", () => {
    assert.match(tools, /function argsFallback\(b: PiToolBlock\): string \{\s*return b\.input == null && b\.argsText\.trimStart\(\)\.startsWith\("\{"\) \? "" : b\.argsText/)
    assert.match(tools, /return str\(b\.input\?\.command\) \?\? partialArg\(b, "command"\) \?\? argsFallback\(b\)/)
    assert.match(transcript, /name == null \? "Calling tool"/)
  })
})

describe("liveExpandedOf: when failed terminal cards stay expanded", () => {
  const user = (key) => ({ kind: "user", key, text: "Run tests", images: [] })
  const bash = (id, state, extra = {}) => ({ kind: "tool", id, name: "bash", argsText: "", input: { command: id }, outputText: "", state, ...extra })
  const edit = (id) => ({ kind: "tool", id, name: "edit", argsText: "", input: { path: "cart.js" }, outputText: "", state: "output-available" })
  const reply = (key, blocks, stopReason = "toolUse", extra = {}) => ({ kind: "assistant", key, blocks, stopReason, ...extra })
  const done = (key, stopReason = "stop", extra = {}) => reply(key, [{ kind: "text", text: "Done" }], stopReason, extra)
  const ENDED = { running: false, waiting: false, paneOpen: false }
  const RUNNING = { running: true, waiting: false, paneOpen: false }
  const failed = (id) => bash(id, "output-error", { exitCode: 2 })
  const ok = (id) => bash(id, "output-available", { exitCode: 0 })

  test("successful turn: collapses earlier failed command once agent runs another command", () => {
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe")]), reply("a2", [ok("test")]), done("a3")], ENDED), [])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe"), failed("test")]), done("a2")], ENDED), ["test"], "keeps only the last failure")
  })
  test("successful turn ending with failed command: stays expanded (trailing edit does not replace it)", () => {
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [ok("probe"), failed("test")]), done("a2")], ENDED), ["test"])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("test")]), reply("a2", [edit("e1")]), done("a3")], ENDED), ["test"])
  })
  test("errored turn keeps all failed cards expanded; aborted/length follow successful rule", () => {
    const items = [user("u1"), reply("a1", [failed("probe")]), reply("a2", [ok("test")])]
    assert.deepEqual(liveExpandedOf([...items, reply("a3", [], "error", { errorMessage: "overloaded_error" })], ENDED), ["probe"])
    assert.deepEqual(liveExpandedOf([...items, reply("a3", [], "aborted")], ENDED), [])
    assert.deepEqual(liveExpandedOf([...items, reply("a3", [], "error", { errorMessage: "This operation was aborted" })], ENDED), [], "AbortSignal text counts as stopped")
    assert.deepEqual(liveExpandedOf([...items, reply("a3", [], "length")], ENDED), [])
  })
  test("denied/timed-out rows are not failed cards and supersede earlier failures", () => {
    const denied = bash("rm", "output-error", { outcome: "denied" })
    const timeout = bash("psql", "output-error", { outcome: "timeout" })
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe"), denied]), done("a2")], ENDED), [])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe"), timeout]), done("a2")], ENDED), [])
  })
  test("aborted commands (pi stop boilerplate) are muted Cancelled rows, not failed cards", () => {
    const stopped = bash("sleep", "output-error", { outputText: "partial\n\nCommand aborted" })
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [stopped]), reply("a2", [], "error", { errorMessage: "The operation was aborted." })], ENDED), [])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe"), stopped]), done("a2")], ENDED), [])
  })
  test("running turn: failed card expands while last; collapses once next command starts", () => {
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe")], undefined, { live: true })], RUNNING), ["probe"])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe"), bash("test", "input-available")], undefined, { live: true })], RUNNING), ["test"])
    assert.deepEqual(liveExpandedOf([user("u1"), reply("a1", [failed("probe")], undefined, { live: true })], { ...RUNNING, paneOpen: true }), [])
  })
  test("inspects only the latest turn with a reply; earlier turns stay collapsed", () => {
    const earlier = [user("u0"), reply("a0", [failed("old")]), done("a0b")]
    assert.deepEqual(liveExpandedOf([...earlier, user("u1"), reply("a1", [ok("test")]), done("a2")], ENDED), [])
  })
})

describe("human-readable error lines: status -> short reason, raw body in detail", () => {
  const err = (raw) => turnErrorOf("error", raw)
  test("real-session 401 ('status: body'): inline reason + status, formatted body in detail", () => {
    const e = err('401: {"message":"Incorrect API key provided","type":"invalid_api_key"}')
    assert.equal(e.text, "Error in this turn:API key is invalid or expired (401)")
    assert.equal(e.error, true)
    assert.equal(e.detail, '401:\n{\n  "message": "Incorrect API key provided",\n  "type": "invalid_api_key"\n}')
  })
  test("older provider errors are masked before both short text and expandable details are rendered", () => {
    for (const raw of [
      "Authorization: Bearer example-diagnostic-value",
      '401: {"message":"Invalid api key","apiKey":"example-diagnostic-value"}',
      "fetch failed for https://example.invalid/path?token=example-diagnostic-value",
    ]) {
      const entry = { type: "message", message: { role: "assistant", content: [], errorMessage: raw } }
      assert.doesNotMatch(entryCopyText(entry), /example-diagnostic-value/)
      assert.equal(entryCopyText({ ...entry, message: { ...entry.message, content: raw } }), raw)
      const shown = err(raw)
      assert.equal(shown.error, true)
      assert.doesNotMatch(JSON.stringify(shown), /example-diagnostic-value/)
    }
  })
  test("429 distinguishes rate limit vs quota; 5xx maps error / unavailable / busy / timeout", () => {
    assert.equal(err("429 You exceeded your current quota, please check your plan and billing details.").text, "Error in this turn:Insufficient account quota (429)")
    assert.equal(err('OpenAI API error (429): {"error":{"message":"Rate limit reached for requests"}}').text, "Error in this turn:Too many requests (429)")
    assert.equal(err("429 status code (no body)").text, "Error in this turn:Too many requests (429)")
    assert.equal(err('500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}').text, "Error in this turn:Model provider error (500)")
    assert.equal(err("503 upstream connect error or disconnect/reset before headers. reset reason: connection timeout").text, "Error in this turn:Model provider is temporarily unavailable (503)")
    assert.equal(err("502 Bad Gateway").text, "Error in this turn:Model provider is temporarily unavailable (502)")
    assert.equal(err('529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}').text, "Error in this turn:Model provider is busy (529)")
    assert.equal(err("504 Gateway Timeout").text, "Error in this turn:Request timed out (504)")
    assert.equal(err('{"error":{"code":503,"message":"The model is overloaded.","status":"UNAVAILABLE"}}').text, "Error in this turn:Model provider is busy (503)")
  })
  test("network disconnect / unreachable / timeout: no status parens; raw text kept in detail", () => {
    for (const raw of ["Connection error.", "terminated", "socket hang up", "fetch failed", "read ECONNRESET", "The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()", "Connection closed by proxy server before the response completed"])
      assert.deepEqual(err(raw), { text: "Error in this turn:Network connection interrupted", error: true, detail: raw }, raw)
    for (const raw of ["getaddrinfo ENOTFOUND api.example.com", "connect ECONNREFUSED 127.0.0.1:443", "Unable to connect. Is the computer able to access the url?"])
      assert.equal(err(raw).text, "Error in this turn:Can't connect to model provider", raw)
    for (const raw of ["Request timed out.", "connect ETIMEDOUT 10.0.0.1:443", "The operation timed out."]) assert.equal(err(raw).text, "Error in this turn:Request timed out", raw)
  })
  test("unrecognized reason: JSON uses provider message (fallback 'Model service error'), never leaks braces or quotes", () => {
    const said = err('{"error":{"message":"This model has been retired, please switch"}}')
    assert.equal(said.text, "Error in this turn:This model has been retired, please switch")
    assert.match(said.detail, /^\{\n {2}"error": \{/)
    const cut = err(`{"foo":"${"z".repeat(40)}... [truncated 812 chars]`)
    assert.equal(cut.text, "Error in this turn:Model service error")
    assert.ok(cut.detail.startsWith('{"foo"'))
    const samples = ['401: {"message":"x"}', '400 {"error":{"type":"invalid_request_error"}}', '{"a":1}', '[{"error":{"code":429}}]', `{"x":"${"q".repeat(90)}"}`]
    for (const raw of samples) assert.doesNotMatch(err(raw).text, /[{}"[\]]/, raw)
  })
  test("abort messages map to muted 'Generation stopped'; unknown placeholder maps to 'Unknown reason'", () => {
    for (const raw of ["Operation aborted", "Aborted", "This operation was aborted", "The operation was aborted."])
      assert.deepEqual(err(raw), { text: "Generation stopped", error: false }, raw)
    assert.deepEqual(err("An unknown error occurred"), { text: "Error in this turn:Unknown reason", error: true })
  })
  test("httpStatusOf matches only 4xx/5xx and ignores token counts", () => {
    assert.equal(httpStatusOf("OpenAI API error (429): slow down"), 429)
    assert.equal(httpStatusOf('{"error":{"code":503}}'), 503)
    assert.equal(httpStatusOf("got status: 502 Bad Gateway"), 502)
    assert.equal(httpStatusOf("HTTP/1.1 504 Gateway Timeout"), 504)
    assert.equal(httpStatusOf("This model's maximum context length is 128000 tokens"), null)
    assert.equal(httpStatusOf("200 OK"), null)
  })
  test("PiTurnError: detail disclosure (aria-expanded/aria-controls), collapsed scrollable mono pre, optional Regenerate", () => {
    assert.match(lines, /detail\?: string/)
    assert.match(lines, /aria-expanded=\{open\}\s+aria-controls=\{detailId\}/)
    assert.match(lines, /id=\{detailId\} hidden=\{!open\} data-pi-part="turn-error-detail"/)
    assert.match(lines, /<pre\s+tabIndex=\{0\}\s+className="[^"]*max-h-60 overflow-y-auto[^"]*font-\(family-name:--cw-font-mono\)[^"]*whitespace-pre-wrap/)
    assert.match(lines, /action\?: string \| null/)
    assert.match(transcript, /<PiTurnError key="stop" detail=\{end\.detail\} action=\{retry \? "Regenerate" : null\} onAction=\{retry \? actions\?\.regenerate : undefined\}>/)
  })
})

describe("retried failed turns: folds exact-match resend attempts into the retry turn", () => {
  const user = (key, text, extra = {}) => ({ kind: "user", key, text, images: [], ...extra })
  const said = (key) => ({ kind: "assistant", key, blocks: [{ kind: "text", text: "Done" }], stopReason: "stop" })
  const failed = (key, errorMessage = "overloaded_error") => ({ kind: "assistant", key, blocks: [], stopReason: "error", errorMessage })
  const views = (items) => turnViewsOf(splitTurns(items)).map((v) => ({ user: v.turn.user?.key, attempts: v.attempts.map((a) => a.user?.key) }))

  test("exact-text retry folds failed attempt and consecutive failures into final turn", () => {
    assert.deepEqual(views([user("u1", "Run tests"), failed("a1"), user("u2", "Run tests "), said("a2")]), [{ user: "u2", attempts: ["u1"] }])
    assert.deepEqual(views([user("u1", "Run tests"), failed("a1"), user("u2", "Run tests"), failed("a2", "Connection error."), user("u3", "Run tests"), said("a3")]), [
      { user: "u3", attempts: ["u1", "u2"] },
    ])
  })
  test("does not fold non-errors, stops, different prompts, or undelivered retries", () => {
    const plain = [{ user: "u1", attempts: [] }, { user: "u2", attempts: [] }]
    assert.deepEqual(views([user("u1", "Run tests"), said("a1"), user("u2", "Run tests"), said("a2")]), plain)
    assert.deepEqual(views([user("u1", "Run tests"), failed("a1", "Operation aborted"), user("u2", "Run tests"), said("a2")]), plain)
    assert.deepEqual(views([user("u1", "Run tests"), failed("a1"), user("u2", "Try another way"), said("a2")]), plain)
    for (const mark of [{ failed: "ack timeout" }, { queued: true, queueId: "q1" }, { outbox: true }])
      assert.deepEqual(views([user("u1", "Run tests"), failed("a1"), user("u2", "Run tests", mark)]), plain, JSON.stringify(mark))
  })
  test("Regenerate attaches only to latest replied turn (and never while running)", () => {
    const turns = splitTurns([user("u1", "a"), failed("a1"), user("u2", "b"), failed("a2"), user("u3", "c", { failed: "ack timeout" })])
    assert.equal(retryTurnOf(turns, false), 1)
    assert.equal(retryTurnOf(turns, true), -1)
    assert.equal(retryTurnOf(splitTurns([user("u1", "a")]), false), -1)
  })
  test("PiTranscript renders via turnViewsOf with folded row under retried user card", () => {
    assert.match(transcript, /turnViewsOf\(turns\)\.map\(\(\{ turn, index: ti, attempts \}, vi\) =>/)
    assert.match(transcript, /vi > 0 && "mt-\(--cw-space-6\)"/, "turn gap uses rendered index so folded first turn adds no top gap")
    assert.match(transcript, /attempts\.length > 0 && <RetriedAttempts attempts=\{attempts\} retrying=\{isRunningTurn\} renderItem=\{renderAttemptItem\} \/>/)
    assert.match(transcript, /`\$\{attempts\.length > 1 \? `Failed \$\{attempts\.length\} times` : "Previous attempt failed"\}, \$\{retrying \? "retrying" : "retried"\}`/)
    assert.match(transcript, /showRetry=\{ti === retryTurn\}/)
    assert.match(transcript, /const retry = showRetry && replyMeta != null/, "omit retry on mid-turn auto-retry errors")
    assert.match(transcript, /replyMeta=\{null\}\s+showRetry=\{false\}/, "folded attempts omit action row and retry")
  })
})

describe("running -> done: stable row alignment, thinking timer, auto-collapse", () => {
  const toolLine = lines.slice(lines.indexOf("export function PiToolLine"), lines.indexOf("export function PiExploreRows"))
  const exploreRows = lines.slice(lines.indexOf("export function PiExploreRows"))

  test("light tool lines and explore rows drop leading spinner and shimmer while running", () => {
    assert.ok(toolLine.length > 0 && exploreRows.length > 0)
    for (const src of [toolLine, exploreRows]) assert.doesNotMatch(src, /<PiSpinner/)
    assert.match(lines, /data-pi-shimmer=\{on \? "" : undefined\}/)
    assert.match(toolLine, /const shimmer = !!running && !isStatic/)
    assert.match(exploreRows, /<Shimmer on=\{r\.running && !isStatic\}>/)
    // Explore row verbs stay non-progressive; running state is announced via sr-only
    assert.match(exploreRows, /className="sr-only">\(running\)/)
  })

  test("shimmer respects reduced-motion/forced-colors and uses only currentColor and tokens", () => {
    assert.match(streamCss, /@media \(prefers-reduced-motion: no-preference\) and \(forced-colors: none\)/)
    assert.doesNotMatch(streamCss, /#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    assert.match(streamCss, /var\(--cw-text\)/)
    assert.match(lines, /import "\.\/stream\.css"/)
  })

  test("live thinking shows elapsed seconds; completed block collapses by default unless static", () => {
    assert.match(lines, /function ThinkingElapsed\(\{ since \}: \{ since: number \}\)/)
    assert.match(lines, /const effective = userOpen \?\? \(live \|\| isStatic \? open : false\)/)
    assert.doesNotMatch(lines, /endedHere/)
    assert.match(transcript, /since=\{live \? thinkingSince\?\.get\(key\) : undefined\}/)
    assert.match(read("ui/src/pi/containers/TranscriptContainer.tsx"), /thinkingSince=\{thinkingSince\}/)
    // kit live header also renders duration
    const liveHead = thinkingKit.slice(thinkingKit.indexOf("const header = live ? ("), thinkingKit.indexOf(") : ("))
    assert.match(liveHead, /duration != null/)
  })

  test("thinking text renders Markdown with wrap and streaming split", () => {
    assert.match(lines, /typeof body === "string" \? <PiThinkingText text=\{body\} streaming=\{live\} cut=\{cut\} fold=\{!live\} \/> : body/)
    assert.match(code(read(`${CONV}/PiProse.tsx`)), /<div data-pi-part="thinking-text" className="min-w-0 \[overflow-wrap:anywhere\]">/)
  })
})

describe("real session polish", () => {
  test("reply metadata hides model name and tok suffix, keeping relative time only", () => {
    const fn = transcript.slice(transcript.indexOf("function replyMeta("), transcript.indexOf("function SubagentRows("))
    assert.match(fn, /piAgoEn\(end,\s*now\)/)
    assert.doesNotMatch(fn, /piModelShort|\btok\b|totalTokens/)
  })

  test(".js/.mjs/.cjs show JS badge while ts/jsx remain unchanged", async () => {
    const { fileKindOf } = await import("../ui/src/components/kit/diff/shared.ts")
    assert.deepEqual(["format.js", "a.mjs", "b.cjs", "c.ts", "d.mts", "e.tsx", "f.jsx"].map(fileKindOf), ["js", "js", "js", "ts", "ts", "tsx", "tsx"])
    assert.deepEqual(["a.cts", "config.jsonc", "NOTES.MD", "report.csv", "plot.svg"].map(fileKindOf), ["ts", "json", "markdown", "spreadsheet", "image"])
    for (const src of [diffCard, code(read("ui/src/pi/containers/PaneContainer.tsx")), code(read(`${CONV}/PiProse.tsx`)), code(read("ui/src/components/pi/composer/PiComposerMenu.tsx"))]) {
      assert.match(src, /import \{ fileKindOf \} from "@\/components\/kit\/diff\/shared"/)
      assert.match(src, /fileKindOf\((path|tabFilePath)\)/)
    }
    const icon = code(read("ui/src/components/kit/diff/FileTypeIcon.tsx"))
    assert.match(icon, /kind === "ts" \? "TS" : "JS"/)
    assert.match(icon, /js: "text-\[color:var\(--cw-file-icon-js,/)
  })
})

describe("prose tables", () => {
  test("inline code and file chips in table cells wrap only at word boundaries", () => {
    const prose = code(read(`${CONV}/PiProse.tsx`))
    assert.match(prose, /const CELL_CHIP = "\[&_\[data-stream-chip\]\]:\[word-break:normal\] \[&_\[data-stream-chip\]\]:\[overflow-wrap:break-word\]"/)
    assert.match(prose, /const TH = cn\([^\n]*TABLE_CELL_MIN, CELL_CHIP\)/)
    assert.match(prose, /const TD = cn\([^\n]*TABLE_CELL_MIN, CELL_CHIP\)/)
    assert.match(read("ui/src/components/kit/stream/styles.ts"), /box-decoration-clone break-all"/)
  })
})

describe("gallery: s3-markdown fixture", () => {
  test("includes headings, 3-level list, 8-row table, fenced/unfenced code, quote, link, and failed bash exit trailer", async () => {
    const { default: fx } = await import("../ui/src/pi/dev/fixtures/live/s3-markdown.ts")
    assert.equal(fx.id, "s3-markdown")
    const blocks = fx.relay.transcript.items.flatMap((it) => (it.kind === "assistant" ? it.blocks : []))
    const text = blocks
      .filter((b) => b.kind === "text")
      .map((b) => b.text)
      .join("\n")
    assert.match(text, /^## /m)
    assert.match(text, /^### /m)
    assert.match(text, /^ {5}- /m, "level-3 nested list")
    assert.ok((text.match(/^\| .* \|$/gm) ?? []).length >= 10, "header + separator + 8 rows")
    assert.match(text, /^```ts$/m)
    assert.match(text, /^```\n✔/m, "code fence without language")
    assert.match(text, /^> /m)
    assert.match(text, /\]\(https:\/\//)
    const bash = blocks.filter((b) => b.kind === "tool" && b.name === "bash")
    assert.ok(bash.some((b) => b.state === "output-error" && /\n\nCommand exited with code 1$/.test(b.outputText)))
    assert.ok(bash.some((b) => b.state === "output-available"))
  })
})

describe("round 4: formal tokens", () => {
  const walk = (dir) =>
    fs
      .readdirSync(path.join(ROOT, dir), { withFileTypes: true })
      .flatMap((d) => (d.isDirectory() ? walk(`${dir}/${d.name}`) : /\.(tsx?|css)$/.test(d.name) ? [`${dir}/${d.name}`] : []))
  const mine = [CONV, "ui/src/components/kit/stream", "ui/src/components/kit/diff"].flatMap(walk)

  test("temporary --stream-fg / STREAM_FG_SCOPE are gone; stream text reads --cw-pi-stream-fg", () => {
    assert.match(read("ui/src/components/pi/shared/pi-theme.css"), /--cw-pi-stream-fg:/)
    for (const file of mine) {
      const src = read(file)
      assert.doesNotMatch(src, /--stream-fg\b/, file)
      assert.doesNotMatch(src, /STREAM_FG_SCOPE/, file)
    }
    assert.match(read("ui/src/components/kit/stream/styles.ts"), /export const STREAM_FG = "text-\[color:var\(--cw-pi-stream-fg,var\(--cw-text\)\)\]"/)
    for (const file of [
      "ui/src/components/kit/diff/SyntaxHighlight.tsx",
      "ui/src/components/kit/diff/UnifiedDiff.tsx",
      `${CONV}/PiTerminalCard.tsx`,
      `${CONV}/PiCodeBlock.tsx`,
      `${CONV}/PiFilePane.tsx`,
      `${CONV}/PiApprovalCard.tsx`,
    ]) {
      assert.match(code(read(file)), /text-\[color:var\(--cw-pi-stream-fg,var\(--cw-text\)\)\]/, file)
    }
  })

  test("interactive rows use --cw-pi-menu-hl for hover/focus visibility", () => {
    const styles = code(read(`${CONV}/styles.ts`))
    assert.match(styles, /export const ROW_HL_HOVER = "hover:bg-\[color:var\(--cw-pi-menu-hl,var\(--cw-row-hover\)\)\]"/)
    assert.match(styles, /export const ROW_HL_FOCUS = "focus-visible:bg-\[color:var\(--cw-pi-menu-hl,var\(--cw-row-hover\)\)\]"/)
    assert.match(terminal, /hasOutput \? cn\(ROW_HL_HOVER, ROW_HL_FOCUS\) : "cursor-default"/)
    assert.match(card, /"group\/foot relative flex h-6 w-full items-center justify-center", ROW_HL_HOVER, INSET_FOCUS, FOOT_PHONE\)/)
    for (const src of [terminal, card]) assert.doesNotMatch(src, /hover:bg-\(--cw-row-hover\)/)
    assert.match(
      code(read(`${CONV}/PiApprovalCard.tsx`)),
      /enabled:hover:bg-\[color:var\(--cw-pi-menu-hl,var\(--cw-row-hover\)\)\] enabled:active:bg-\(--cw-row-selected\)/,
    )
    assert.match(code(read("ui/src/components/kit/diff/DiffFileSection.tsx")), /focus-visible:bg-\[color:var\(--cw-pi-menu-hl,var\(--cw-row-hover\)\)\]/)
  })
})

describe("round 4: thinking renders as Markdown", () => {
  const prose = code(read(`${CONV}/PiProse.tsx`))
  const thinking = prose.slice(prose.indexOf("const THINKING_COMPONENTS"), prose.indexOf("const REMARK_PLUGINS"))
  const entry = prose.slice(prose.indexOf("export function PiThinkingText"), prose.indexOf("export interface PiProseProps"))

  test("shares MarkdownBlock/StreamingMarkdown pipeline via LookContext with custom openCode", () => {
    assert.match(prose, /const LookContext = createContext<MarkdownLook>\(REPLY_LOOK\)/)
    assert.match(prose, /const \{ components \} = useContext\(LookContext\)/)
    assert.match(prose, /const THINKING_LOOK: MarkdownLook = \{ components: THINKING_COMPONENTS, openCode: \(text\) => <ThinkingCode text=\{text\} \/> \}/)
    assert.match(prose, /\{tail\.open != null && look\.openCode\(tail\.open, tail\.lang, activeBase \+ lineBreaks\(tail\.head\) \+ 1\)\}/)
    assert.match(entry, /<LookContext\.Provider value=\{THINKING_LOOK\}>/)
    assert.match(entry, /const body = streaming \? <StreamingMarkdown text=\{text\} \/> : <MarkdownBlock content=\{cut \? closeOpenMarkdown\(text\) : text\} \/>/)
    // Font size/color follow kit thinking block (--cw-thinking-body), not AgentProse
    assert.doesNotMatch(entry, /AgentProse/)
  })

  test("compact muted styling without file chips, code headers, or real headings", () => {
    assert.match(prose, /const THINKING_BLOCK = "my-\(--cw-space-1-5\) first:mt-0 last:mb-0"/)
    assert.match(prose, /const THINKING_STRONG = "font-\(--cw-weight-semibold\) text-\(--cw-thinking-phase\)"/)
    assert.match(prose, /const THINKING_CODE_BG = "bg-\(--cw-code-chip-bg\)\/60"/)
    assert.match(thinking, /code: \(\{ children \}\) => <CodeChip className=\{cn\(THINKING_CODE_BG, "text-inherit"\)\}>/)
    assert.match(thinking, /"list-disc pl-4"/)
    assert.match(thinking, /"list-decimal pl-5"/)
    assert.doesNotMatch(thinking, /PiFileChip|MdInlineCode|PiCodeBlock|<h[1-6]/)
    const pre = prose.slice(prose.indexOf("function ThinkingCode"), prose.indexOf("const ThinkingHeading"))
    assert.match(pre, /font-\(family-name:--cw-font-mono\) text-\(length:--cw-text-code\) leading-\[1\.5\] whitespace-pre-wrap \[overflow-wrap:anywhere\]/)
  })

  test("gallery: s3-stopped thinking has phase heading, inline code, code block, bullets, and live tail", async () => {
    const { default: fx } = await import("../ui/src/pi/dev/fixtures/live/s3-stopped.ts")
    const items = fx.relay.transcript.items
    const thoughts = items.flatMap((it) => (it.kind === "assistant" ? it.blocks : [])).filter((b) => b.kind === "thinking")
    assert.match(thoughts[0].text, /^\*\*.+\*\*\n/)
    assert.match(thoughts[0].text, /^```js$/m)
    assert.match(thoughts[0].text, /^- .*`/m)
    assert.equal(fx.relay.transcript.liveKey, items.at(-1).key)
    assert.equal(items.at(-1).live, true)
  })
})

describe("round 4: partial inline markers (closeOpenInline)", () => {
  test("closes open inline code or strips dangling opener", () => {
    assert.equal(closeOpenInline("Key line: `total(items"), "Key line: `total(items`")
    assert.equal(closeOpenInline("use `"), "use")
    assert.equal(closeOpenInline("``a ` b"), "``a ` b``", "closes with matching backtick count")
    assert.equal(closeOpenInline("`abc\n"), "`abc`\n", "preserves trailing newline")
  })

  test("closes bold (and nested inline code); ignores non-opening **", () => {
    assert.equal(closeOpenInline("**note"), "**note**")
    assert.equal(closeOpenInline("see **"), "see")
    assert.equal(closeOpenInline("**bold `code"), "**bold `code`**")
    assert.equal(closeOpenInline("***important"), "***important***")
    assert.equal(closeOpenInline("a ** b"), "a ** b")
    assert.equal(closeOpenInline("2 * 3 = 6"), "2 * 3 = 6")
  })

  test("only touches last block; leaves closed, escaped, fenced, and indented backticks alone", () => {
    for (const t of ["passing `null` or `0` will not trigger", "a \\` b", "`abc\n\n", "```js\nconst a = `x", "    indented `x", "> quote `a\n> cont` done"]) {
      assert.equal(closeOpenInline(t), t, JSON.stringify(t))
    }
    assert.equal(closeOpenInline("a ` b\n\nc `d"), "a ` b\n\nc `d`")
    assert.equal(closeOpenInline("intro\n\n```js\nconst a = 1\n```\n\nlater `x"), "intro\n\n```js\nconst a = 1\n```\n\nlater `x`")
    assert.equal(closeOpenInline("- one `a\n- two `b"), "- one `a\n- two `b`", "each list item is separate")
  })

  test("applies only to truncated tail / cut stopReasons; leaves normal replies untouched", () => {
    const prose = code(read(`${CONV}/PiProse.tsx`))
    assert.match(prose, /return \{ head: closeOpenMarkdown\(split\.tail\), open: null, lang: "plain" \}/)
    assert.match(prose, /<MarkdownBlock content=\{cut \? closeOpenMarkdown\(markdown\) : markdown\} lineOffset=\{lineOffset\} \/>/)
    assert.match(transcript, /const CUT_STOPS = new Set\(\["aborted", "error", "length"\]\)/)
    assert.match(transcript, /if \(item\.live \|\| !CUT_STOPS\.has\(item\.stopReason \?\? ""\)\) return -1/)
    assert.match(transcript, /if \(b\.kind !== "text" && b\.kind !== "thinking"\) return -1/)
    assert.equal((transcript.match(/cut=\{i === cutAt\}/g) ?? []).length, 2, "wired to both thinking and prose")
  })
})

describe("round 4: terminal pane", () => {
  const pane = code(read(`${CONV}/PiTerminalPane.tsx`))
  const container = code(read("ui/src/pi/containers/PaneContainer.tsx"))

  test("lists session commands via terminalSessionItems without retention eviction", () => {
    assert.match(container, /terminalSessionItems\(items, relay\.terminalItems, busy\)\.map\(withExitTrailer\)/)
    assert.doesNotMatch(container, /visibleTerminalItems|terminalOpen/)
  })

  test("empty state is only shown when session genuinely ran no commands", () => {
    assert.match(container, /<PiTerminalPane items=\{terminals\} now=\{now\}/)
    assert.doesNotMatch(container, /ranCount/)
    assert.match(pane, /\{unloaded \? __piT\("Session hasn’t loaded yet"\) : __piT\("No commands run in this session yet"\)\}/)
    assert.doesNotMatch(pane, /\u90fd\u5df2\u7ed3\u675f|ranCount/)
    assert.doesNotMatch(pane, /\u7ed3\u675f\u7684\u547d\u4ee4\u4fdd\u7559 30 \u79d2/)
  })

  test("unloaded session empty states say 'Session hasn’t loaded yet' in terminal and changes panes", () => {
    assert.match(container, /const unloaded = !sessionLoaded\(relay\)/)
    assert.match(container, /<PiChangesPane key=\{JSON\.stringify\(\[relay\.settingsSession\?\.id, relay\.roomId, relay\.historyEpoch\]\)\} files=\{files\} total=\{total\} variant=\{variant\} unloaded=\{unloaded\}(?: onOpenFile=\{[^}]+\})? \/>/)
    assert.match(container, /actions=\{terminalActions\} unloaded=\{unloaded\} \/>/)
    assert.match(code(read(`${CONV}/PiChangesPane.tsx`)), /\{unloaded \? t\("Session hasn’t loaded yet"\) : t\("No files edited in this session yet"\)\}/)
  })

  test("gallery: s3-terminal-held retains live items; s3-terminal-ended rebuilds 3 from transcript", async () => {
    const { default: held } = await import("../ui/src/pi/dev/fixtures/live/s3-terminal-held.ts")
    assert.equal(visibleTerminalItems(held.relay.terminalItems, held.now).length, 0, "capsule retention already expired")
    assert.deepEqual(terminalSessionItems(held.relay.transcript.items, held.relay.terminalItems), held.relay.terminalItems, "prefers live items when present")
    const { default: ended } = await import("../ui/src/pi/dev/fixtures/live/s3-terminal-ended.ts")
    assert.equal(ended.relay.terminalItems.length, 0)
    assert.equal(terminalToolBlocks(ended.relay.transcript.items).length, 3)
    assert.deepEqual(terminalSessionItems(ended.relay.transcript.items, []).map((t) => t.state), ["failed", "succeeded", "succeeded"])
    const seeds = code(read("ui/src/pi/dev/live/seeds-b.ts"))
    assert.match(seeds, /"s3-terminal-ended": \{ ui: \{ pane: "terminal" \} \}/)
    assert.match(seeds, /"s3-terminal-held": \{ ui: \{ pane: "terminal" \} \}/)
  })
})

describe("round 5: commands interrupted by stop show Cancelled", () => {
  const bash = (id, outputText) => ({ kind: "tool", id, name: "bash", argsText: "", input: { command: id }, outputText, state: "output-error" })
  const items = (blocks) => [{ kind: "user", key: "u1", text: "run", images: [] }, { kind: "assistant", key: "a1", stopReason: "toolUse", blocks }]

  test("pi abort boilerplate rebuilds as aborted while real failures stay failed", () => {
    const rebuilt = terminalSessionItems(items([bash("sleep 20", "Command aborted"), bash("tail -f log", "line 1\n\nCommand aborted"), bash("node --test", "not ok 1\n\nCommand exited with code 1")]), [])
    assert.deepEqual(rebuilt.map((t) => t.state), ["aborted", "aborted", "failed"])
    assert.equal(abortedToolResult("Operation aborted"), true)
    assert.equal(abortedToolResult("echo Command aborted\nexit 1"), false, "matches trailing boilerplate only")
  })

  test("stream uses streamToolStatus for all tool kinds", () => {
    assert.match(tools, /if \(status === "failed" && abortedToolResult\(b\.outputText\)\) return "aborted"/)
    assert.match(transcript, /const status = streamToolStatus\(b, stopped\)/)
    assert.doesNotMatch(transcript, /\btoolStatus\(/)
  })
})

describe("round 5: turn duration with steered queued message", () => {
  const T0 = 1_792_800_000_000
  const user = (key, at, extra = {}) => ({ kind: "user", key, text: key, images: [], ...(at != null ? { timestamp: at } : {}), ...extra })
  const bash = (id, state = "output-available") => ({ kind: "tool", id, name: "bash", argsText: "", input: { command: "sleep 90" }, outputText: "", state })
  const reply = (key, startedAt, durationMs, stopReason, blocks = [{ kind: "text", text: "Done" }], extra = {}) => ({
    kind: "assistant",
    key,
    blocks,
    stopReason,
    startedAt,
    durationMs,
    endedAt: startedAt + durationMs,
    timestamp: startedAt,
    ...extra,
  })
  // Scenario: sleep 90 issued at 6s; queued steer injected at 96.002s when tool finishes
  const sleepCall = (state) => reply("a1", T0 + 200, 5_800, "toolUse", [{ kind: "thinking", text: "Wait briefly" }, bash("t1", state)])
  const steered = ({ toolState = "output-available", next = {} } = {}) =>
    splitTurns([user("u1", T0), sleepCall(toolState), user("u2", T0 + 96_002, next), reply("a2", T0 + 96_300, 3_000, "stop")])

  test("previous turn runs until steered message injection; next turn starts at its own timestamp", () => {
    const turns = steered()
    assert.equal(turnDurationOf(turns, 0), 96_002)
    assert.equal(turnDurationOf(turns, 1), 99_300 - 96_002)
  })

  test("normal turn ends at assistant message regardless of gap before next user message", () => {
    const turns = splitTurns([user("u1", T0), sleepCall(), reply("a2", T0 + 96_100, 4_000, "stop"), user("u2", T0 + 3_600_000), reply("a3", T0 + 3_600_200, 1_000, "stop")])
    assert.equal(turnDurationOf(turns, 0), 100_100)
  })

  test("aborted mid-tool uses aborted message end; unfinished tool without stop yields null", () => {
    const stopped = splitTurns([user("u1", T0), sleepCall("output-error"), reply("a9", T0 + 40_000, 0, "aborted", []), user("u2", T0 + 7_200_000), reply("a2", T0 + 7_200_300, 1_000, "stop")])
    assert.equal(turnDurationOf(stopped, 0), 40_000)
    assert.equal(turnDurationOf(steered({ toolState: "input-available" }), 0), null)
  })

  test("between stop click and abort settlement shows no duration until tail arrives", () => {
    assert.equal(turnDurationOf(splitTurns([user("u1", T0), sleepCall("input-available")]), 0), null)
    assert.equal(turnDurationOf(splitTurns([user("u1", T0), sleepCall("output-error")]), 0), null, "tool error arrived before stop tail")
    const tail = reply("a9", T0 + 8_000, 0, "error", [], { errorMessage: "The operation was aborted." })
    assert.equal(turnDurationOf(splitTurns([user("u1", T0), sleepCall("output-error"), tail]), 0), 8_000)
  })

  test("undelivered next message (queued/awaiting/outbox/failed) does not end previous turn", () => {
    for (const next of [{ queued: true, queueId: "q1" }, { status: "awaiting" }, { outbox: true }, { failed: "Network disconnected" }]) {
      assert.equal(turnDurationOf(steered({ next }), 0), null, JSON.stringify(next))
    }
  })

  test("queued tail does not become running turn while pi is still executing previous turn", () => {
    const queued = splitTurns([user("u1", T0), sleepCall("input-available"), user("u2", undefined, { queued: true, queueId: "q1", status: "awaiting" })])
    assert.equal(runningTurnOf(queued, true), 0)
    assert.equal(runningTurnOf(queued, false), -1)
    const more = splitTurns([user("u1", T0), sleepCall("input-available"), user("u2", undefined, { outbox: true }), user("u3", undefined, { failed: "x" })])
    assert.equal(runningTurnOf(more, true), 0)
    assert.equal(runningTurnOf(splitTurns([user("u1", T0), sleepCall(), user("u2", T0 + 96_002)]), true), 1, "accepted by pi counts as running")
    assert.equal(runningTurnOf(splitTurns([user("u1", T0), sleepCall(), user("u2", undefined, { status: "awaiting" }), reply("a2", T0 + 96_300, 0, undefined, [], { live: true })]), true), 1, "turn with reply runs normally")
    const earlier = splitTurns([user("past", T0), reply("past-answer", T0 + 100, 3000, "stop")])
    assert.equal(runningTurnOf(earlier, true, 1), -1, "no live affordance on an older page")
    assert.equal(retryTurnOf(earlier, false, 1), -1, "no retry for the clipped page's final reply")
    assert.equal(retryTurnOf(earlier, false, 0), 0, "retry returns at the real tail")
    assert.match(transcript, /const isRunningTurn = ti === runningTurn/)
    assert.match(transcript, /const duration = isRunningTurn \? null : turnDurationOf\(turns, ti\)/)
  })

  test("container parity: queued tail keeps turnStartOf and liveExpandedOf on active turn", () => {
    const relayItems = [
      { kind: "user", key: "u1", text: "sleep 90s", images: [], timestamp: T0 },
      { kind: "assistant", key: "a1", live: true, startedAt: T0 + 200, blocks: [{ kind: "thinking", text: "Wait briefly" }, bash("t1", "input-available")] },
      { kind: "user", key: "e1", text: "reply received when seen", images: [], echo: "reply received when seen", cid: "c1", status: "awaiting" },
    ]
    assert.equal(turnStartOf(relayItems), T0)
    assert.deepEqual(liveExpandedOf(relayItems, { running: true, waiting: false, paneOpen: false }), ["a1:0", "t1"])
    const failedTail = [...relayItems.slice(0, 2), { kind: "user", key: "e2", text: "x", images: [], echo: "x", failed: "Network disconnected" }]
    assert.equal(turnStartOf(failedTail), T0)
  })
})

const approvalCard = code(read(`${CONV}/PiApprovalCard.tsx`))

describe("round 5: unified wording (tool approval vs question/dialog)", () => {
  test("terminal card awaiting approval says Awaiting approval; no legacy confirmation wording remains", () => {
    assert.match(terminal, /case "waiting":\s*return \{ text: "Awaiting approval", attention: true \}/)
    for (const f of fs.readdirSync(path.join(ROOT, CONV))) {
      if (/\.tsx?$/.test(f)) assert.doesNotMatch(read(`${CONV}/${f}`), /\u7b49\u4f60\u786e\u8ba4/, f)
    }
  })

  test("approval card header and screen reader announcement distinguish approval vs answer", () => {
    assert.match(approvalCard, /\{approval \? __piT\("pi is waiting for your approval"\) : __piT\("pi is waiting for your answer"\)\}/)
    assert.match(approvalCard, /approval: dialogIsApproval\(dialog\),/)
    assert.match(approvalCard, /A popup on your computer is waiting for your answer · waiting for /)
    const gate = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, { dialogId: "d1", active: true, question: "Allow bash?", remainingMs: null, approval: true })
    assert.equal(gate.text, "pi is waiting for your approval: Allow bash?")
    const ask = approvalAnnounceStep(APPROVAL_ANNOUNCE_IDLE, { dialogId: "d2", active: true, question: "Pick one", remainingMs: null })
    assert.equal(ask.text, "pi is waiting for your answer: Pick one")
  })
})

describe("round 5: unanswered card after turn stop", () => {
  const T0 = 1_792_800_000_000
  const dialog = { dialogId: "d1", startedAt: T0, timeout: 120_000, answerable: true }
  const asking = [
    { kind: "user", key: "u1", text: "Ask me a question", images: [], timestamp: T0 - 5_000 },
    { kind: "assistant", key: "a1", stopReason: "toolUse", startedAt: T0 - 4_000, blocks: [] },
  ]
  const stoppedTail = [...asking, { kind: "assistant", key: "a2", stopReason: "aborted", startedAt: T0 + 30_050, blocks: [] }]
  const closedAt = T0 + 30_000
  const closed = approvalEndedOf(dialog, null, [], closedAt).receipt

  test("card disappears before/after aborted tail: resolves to stopped", () => {
    assert.equal(closed.status, "answered-elsewhere", "at close time only known not answered here")
    assert.equal(endedReceiptView(closed, dialog, stoppedTail, closedAt)?.status, "stopped")
    assert.equal(endedReceiptView(closed, dialog, stoppedTail, closedAt + 5_000)?.status, "stopped")
  })

  test("unknown close reason waits briefly before showing answered-elsewhere", () => {
    assert.equal(endedReceiptView(closed, dialog, asking, closedAt), null)
    assert.equal(endedReceiptView(closed, dialog, asking, closedAt + APPROVAL_REASON_WAIT_MS)?.status, "answered-elsewhere")
  })

  test("stopped mid-tool error + AbortSignal text counts as stopped; real error does not", () => {
    const abortedCall = { kind: "assistant", key: "a2", stopReason: "error", errorMessage: "The operation was aborted.", startedAt: T0 + 30_006, blocks: [] }
    assert.equal(endedReceiptView(closed, dialog, [...asking, abortedCall], closedAt)?.status, "stopped")
    const failed = { ...abortedCall, errorMessage: "529 Overloaded" }
    assert.equal(endedReceiptView(closed, dialog, [...asking, failed], closedAt), null)
    assert.equal(endedReceiptView(closed, dialog, [...asking, failed], closedAt + APPROVAL_REASON_WAIT_MS)?.status, "answered-elsewhere")
  })

  test("older aborted turn ignored; denied/expired unchanged", () => {
    const older = [{ kind: "assistant", key: "a0", stopReason: "aborted", startedAt: T0 - 60_000, blocks: [] }]
    assert.equal(endedReceiptView(closed, dialog, older, closedAt + APPROVAL_REASON_WAIT_MS)?.status, "answered-elsewhere")
    const denied = approvalEndedOf(dialog, null, [{ dialogId: "d1", note: "No thanks" }], closedAt).receipt
    assert.equal(endedReceiptView(denied, dialog, stoppedTail, closedAt)?.status, "denied")
    const expired = approvalEndedOf(dialog, null, [], T0 + 120_000).receipt
    assert.equal(endedReceiptView(expired, dialog, stoppedTail, T0 + 120_000)?.status, "expired")
  })

  test("card renders stopped receipt (unblocking composer for 8s) and container recomputes each render", () => {
    assert.match(approvalCard, /if \(state === "stopped"\) \{/)
    assert.match(approvalCard, /\{dialogIsApproval\(dialog\) \? __piT\("Turn stopped, not approved"\) : __piT\("Turn stopped, no answer"\)\}/)
    const view = dialogCardState(dialog, { dialogId: "d1", status: "stopped", at: closedAt }, closedAt)
    assert.equal(view.blocksComposer, false)
    assert.equal(view.hideAt, closedAt + 8_000)
    const container = code(read("ui/src/pi/containers/ApprovalContainer.tsx"))
    assert.match(container, /endedReceiptView\(ended\.receipt, ended\.dialog, relay\.transcript\.items, now\)/)
  })
})

describe("round 5: rebuild terminal history from transcript command cards", () => {
  const T0 = 1_792_800_000_000
  const cmd = (id, command, outputText, extra = {}) => ({ kind: "tool", id, name: "bash", argsText: "", input: { command }, outputText, state: "output-available", ...extra })
  const turn = (key, blocks) => ({ kind: "assistant", key, blocks, stopReason: "toolUse", startedAt: T0, timestamp: T0 })
  const liveOf = (id, command, extra = {}) => ({
    id,
    toolName: "bash",
    command,
    startedAt: T0 + 1_000,
    endedAt: T0 + 1_900,
    durationMs: 900,
    state: "succeeded",
    exitCode: 0,
    output: "live",
    outputTruncated: false,
    inferredEnd: false,
    ...extra,
  })

  test("orders by transcript; maps states without fabricating missing timestamps", () => {
    const items = [
      { kind: "user", key: "u1", text: "run", images: [], timestamp: T0 },
      turn("a1", [
        { kind: "text", text: "Running first:" },
        cmd("ok", "npm test", "\u001b[32mpass\u001b[0m\n", { stderr: "warn" }),
        { kind: "tool", id: "rd", name: "read", input: { path: "a.ts" }, outputText: "x", state: "output-available" },
      ]),
      turn("a2", [
        cmd("bad", "npm run build", "boom\n\nCommand exited with code 2", { state: "output-error" }),
        cmd("slow", "sleep 999", "", { state: "output-error", outcome: "timeout" }),
        cmd("stop", "npm run dev", "", { state: "cancelled" }),
        cmd("ok2", "git status", "clean", { exitCode: 0 }),
        cmd("ok3", "false", "", { exitCode: 1 }),
      ]),
    ]
    const list = terminalSessionItems(items, [])
    assert.deepEqual(list.map((t) => [t.id, t.state]), [["ok", "succeeded"], ["bad", "failed"], ["slow", "timed_out"], ["stop", "aborted"], ["ok2", "succeeded"], ["ok3", "failed"]])
    assert.equal(list[0].command, "npm test")
    assert.equal(list[0].output, "pass", "normalizes output (strips ANSI and trailing newline)")
    assert.equal(list[0].stderr, "warn")
    assert.deepEqual([list[0].startedAt, list[0].endedAt, list[0].durationMs], [null, null, null], "omits duration when timestamps absent")
    assert.equal(list[0].inferredEnd, false)
    assert.equal(list[1].exitCode, undefined, "reads exitCode field only; trailer handled by splitExitTrailer in container")
    assert.equal(list[4].exitCode, 0)
    assert.equal(list[5].exitCode, 1)
  })

  test("omits denied/waiting/queued commands; unfinished shows running only during active turn", () => {
    const items = [
      turn("a1", [
        cmd("deny", "rm -rf /", "", { state: "denied" }),
        cmd("deny2", "rm -rf ~", "", { state: "output-error", outcome: "denied" }),
        cmd("wait", "git push", "", { state: "waiting_approval" }),
        cmd("q", "npm i", "", { state: "queued" }),
        cmd("typing", "npm ru", "", { state: "input-streaming" }),
        cmd("run", "npm run e2e", "partial", { state: "input-available" }),
      ]),
    ]
    assert.deepEqual(terminalSessionItems(items, []), [], "idle turn does not fake running state")
    const busy = terminalSessionItems(items, [], true)
    assert.deepEqual(busy.map((t) => [t.id, t.state]), [["run", "running"]], "lists active command while excluding streaming args")
    assert.equal(busy[0].startedAt, null, "does not fabricate start timestamp")
  })

  test("reuses live item object when present and appends live-only items sorted by startedAt", () => {
    const items = [turn("a1", [cmd("h1", "npm test", "old"), cmd("h2", "npm run lint", "old")])]
    const h2 = liveOf("h2", "npm run lint")
    const fresh2 = liveOf("n2", "b", { startedAt: T0 + 9_000, state: "running", endedAt: null, durationMs: null })
    const fresh1 = liveOf("n1", "a", { startedAt: T0 + 5_000 })
    const list = terminalSessionItems(items, [fresh2, h2, fresh1])
    assert.deepEqual(list.map((t) => t.id), ["h1", "h2", "n1", "n2"])
    assert.equal(list[1], h2)
    assert.equal(list[0].output, "old")
  })

  test("caches rebuilt entry by tool block identity and deduplicates matching ids", () => {
    const block = cmd("h1", "npm test", "x".repeat(10))
    const a = terminalSessionItems([turn("a1", [block])], [])
    const b = terminalSessionItems([turn("a1", [block]), turn("a2", [{ ...block }])], [])
    assert.equal(b.length, 1)
    assert.equal(a[0], b[0])
    const patched = terminalSessionItems([turn("a1", [{ ...block, outputText: "y" }])], [])
    assert.equal(patched[0].output, "y", "rebuilds when block reference changes")
  })

  test("container extracts exit trailer from rebuilt items (s3-terminal-ended first item exits 1)", async () => {
    const container = code(read("ui/src/pi/containers/PaneContainer.tsx"))
    assert.match(container, /const split = splitExitTrailer\(item\.output, item\.exitCode\)/)
    assert.match(container, /if \(item\.state === "running"\) return item/)
    const tools = code(read(`${CONV}/tools.ts`))
    assert.match(tools, /const m = output \? \/\\n\*Command exited with code \(\\d\+\)\\s\*\$\/\.exec\(output\) : null/)
    const { default: ended } = await import("../ui/src/pi/dev/fixtures/live/s3-terminal-ended.ts")
    const [first] = terminalSessionItems(ended.relay.transcript.items, [])
    const m = /\n*Command exited with code (\d+)\s*$/.exec(first.output)
    assert.equal(m?.[1], "1", "rebuilt entry keeps trailing exit line for container")
    assert.match(first.output.slice(0, m.index), /ℹ fail 1$/)
  })
})

describe("round 5: long completed thinking folds with Show more / Show less and folds long code blocks", () => {
  const prose = code(read(`${CONV}/PiProse.tsx`))
  const entry = prose.slice(prose.indexOf("export function PiThinkingText"), prose.indexOf("export interface PiProseProps"))

  test("completed thinking folds past ~12 lines with Show more / Show less toggle", () => {
    assert.match(prose, /const THINKING_FOLD_PX = 240/)
    assert.match(entry, /<PiFold maxHeight=\{THINKING_FOLD_PX\} auto toggle=\{\(open, onToggle\) => <ThinkingFoldToggle open=\{open\} onToggle=\{onToggle\} label=\{open \? "Show less" : "Show more"\} \/>\}>/)
    assert.match(entry, /<ThinkingFoldContext\.Provider value>/)
    const toggle = prose.slice(prose.indexOf("function ThinkingFoldToggle"), prose.indexOf("function ThinkingCode"))
    assert.match(toggle, /aria-expanded=\{open\}/)
    assert.match(toggle, /T_SECONDARY,\s+TOUCH_44_TEXT/, "muted text with >=44px hit target")
  })

  test("prose and thinking share PiFold with auto measurement and ResizeObserver", () => {
    const fold = prose.slice(prose.indexOf("function PiFold("), prose.indexOf("export function PiProse("))
    assert.match(fold, /const measure = \(\) => setTall\(el\.scrollHeight > maxHeight \+ FOLD_SLACK\)/)
    assert.match(fold, /useLayoutEffect\(/)
    assert.match(fold, /new ResizeObserver\(measure\)/)
    assert.match(prose, /<PiFold maxHeight=\{fold\.maxHeight\} auto=\{fold\.auto === true\} toggle=\{proseFoldToggle\}>/)
    assert.match(prose, /aria-label=\{open \? "Show less" : "Show more"\}/)
  })

  test("code blocks inside thinking fold past 12 lines only after thinking completes", () => {
    const thinkingCode = prose.slice(prose.indexOf("function ThinkingCode"), prose.indexOf("const ThinkingHeading"))
    assert.match(prose, /const THINKING_CODE_FOLD = 12/)
    assert.match(thinkingCode, /const lines = fold \? text\.split\("\\n"\)\.length : 0/)
    assert.match(thinkingCode, /maxHeight: `calc\(\$\{THINKING_CODE_FOLD\}lh \+ 12px\)`/)
    assert.match(thinkingCode, /label=\{open \? "Collapse code" : `Expand code \(\$\{lines\} lines\)`\}/)
  })
})

describe("round 5: streaming completion for strikethrough, links, and tables (closeOpenMarkdown)", () => {
  test("strikethrough closes ~~ or strips empty opener; single ~ is literal", () => {
    assert.equal(closeOpenInline("~~old text"), "~~old text~~")
    assert.equal(closeOpenInline("see ~~"), "see")
    assert.equal(closeOpenInline("**bold ~~strike"), "**bold ~~strike~~**", "closes inner to outer")
    assert.equal(closeOpenInline("about ~5 min"), "about ~5 min")
  })

  test("hides ambiguous trailing marker chars (*, `, \\) until next char resolves them", () => {
    assert.equal(closeOpenInline("**important*"), "**important**")
    assert.equal(closeOpenInline("**important *"), "**important**", "closer stays tight against text")
    assert.equal(closeOpenInline("~~old~"), "~~old~~")
    assert.equal(closeOpenInline("``a`"), "``a``")
    assert.equal(closeOpenInline("``"), "")
    assert.equal(closeOpenInline("C:\\"), "C:")
    assert.equal(closeOpenInline("**important** done"), "**important** done")
  })

  test("links close partial URL/parens/title quotes and partial link text", () => {
    assert.equal(closeOpenInline("see [docs](https://exa"), "see [docs](https://exa)")
    assert.equal(closeOpenInline("see [docs]("), "see [docs]()")
    assert.equal(closeOpenInline("see [docs](https://x.com/a_(b"), "see [docs](https://x.com/a_(b))")
    assert.equal(closeOpenInline('see [docs](https://x.com "ti'), 'see [docs](https://x.com "ti")')
    assert.equal(closeOpenInline("see [do"), "see [do]()")
    assert.equal(closeOpenInline("see [docs]"), "see [docs]()")
    assert.equal(closeOpenInline("see ["), "see")
    assert.equal(closeOpenInline("see [docs] ok"), "see [docs] ok")
    assert.equal(closeOpenInline("**see [docs](https://x"), "**see [docs](https://x)**")
    assert.equal(closeOpenInline("[**bold"), "[**bold**]()")
    assert.equal(closeOpenInline("[a](b) and `c"), "[a](b) and `c`")
    assert.equal(closeOpenInline("\\[not a link"), "\\[not a link")
  })

  test("task list hides bare checkbox opener until text arrives", () => {
    for (const t of ["- [", "- [ ", "- [x", "- [ ]", "- [x] "]) assert.equal(closeOpenMarkdown(t), "", JSON.stringify(t))
    assert.equal(closeOpenMarkdown("- [x] buy milk"), "- [x] buy milk")
    assert.equal(closeOpenMarkdown("steps:\n- [ ]"), "steps:\n")
  })

  test("hides trailing bare block marker until newline or text arrives", () => {
    for (const [t, want] of [
      ["steps:\n-", "steps:\n"],
      ["steps:\n- ", "steps:\n"],
      ["1. one\n2.", "1. one\n"],
      ["## ", ""],
      ["> ", ""],
      ["intro\n\n|", "intro\n\n"],
    ]) {
      assert.equal(closeOpenMarkdown(t), want, JSON.stringify(t))
    }
    assert.equal(closeOpenMarkdown("para\n---\n"), "para\n---\n")
  })

  test("tables complete missing or partial separator rows and hide bare trailing |", () => {
    assert.equal(closeOpenTable("| name | de"), "| name | de\n| --- | --- |")
    assert.equal(closeOpenTable("| name | desc |\n"), "| name | desc |\n| --- | --- |\n")
    assert.equal(closeOpenTable("| name | desc |\n| :-"), "| name | desc |\n| :- | --- |")
    assert.equal(closeOpenTable("| name | desc |\n| :"), "| name | desc |\n| :--- | --- |")
    assert.equal(closeOpenTable("| name | desc |\n| --- | --- |\n| a | b |\n|"), "| name | desc |\n| --- | --- |\n| a | b |")
    assert.equal(closeOpenTable("| name | desc |\n| --- | --- |\n| a"), "| name | desc |\n| --- | --- |\n| a", "partial row stays visible")
    assert.equal(closeOpenTable("## compare\n| a | b"), "## compare\n| a | b\n| --- | --- |")
    assert.equal(closeOpenTable("para\n| a | b"), "para\n| a | b", "pipe in paragraph continuation untouched")
    assert.equal(closeOpenTable("| a | b |\n| not a separator"), "| a | b |\n| not a separator")
    assert.equal(closeOpenTable("```\n| a | b"), "```\n| a | b", "ignored inside fence")
    assert.equal(closeOpenMarkdown("| **na"), "| **na**\n| --- |", "closes inline marker before adding separator")
  })

  test("streaming active tail waits for fence header newline and skips shiki while streaming", () => {
    const prose = code(read(`${CONV}/PiProse.tsx`))
    assert.match(prose, /if \(!last\.raw\.includes\("\\n"\)\) return \{ head, open: null, lang: "plain" \}/)
    assert.match(prose, /const lang = last\.lang\?\.trim\(\)\.split\(\/\\s\+\/\)\[0\] \|\| "plain"/)
    assert.match(prose, /openCode: \(text, lang, line\) => <PiCodeBlock key=\{line\} code=\{text\} lang=\{lang\} sourceLine=\{line\} streaming \/>/)
    assert.match(codeBlock, /const viaShiki = route\.via === "shiki" && !streaming/)
    assert.match(codeBlock, /useCachedHighlightLines\(viaShiki \? text : null, viaShiki \? route\.lang : null\)/)
  })
})

describe("round 6: stopped write/edit cards show Cancelled", () => {
  test("wiring: unfinished tools on user stop map to aborted across diff, read, other, and explore rows", () => {
    assert.match(transcript, /const stopped = !item\.live && stoppedEnd\(item\.stopReason, item\.errorMessage\)/)
    assert.match(transcript, /cancelled=\{status === "aborted"\}/)
    assert.match(transcript, /trailing=\{status === "failed" \? "Failed" : status === "aborted" \? "Cancelled" : undefined\}/)
    assert.match(transcript, /status === "denied" \? "Denied" : status === "aborted" \? "Cancelled" : undefined/)
    assert.match(transcript, /group\.some\(\(g\) => streamToolStatus\(g, stopped\) === "running"\)/)
    assert.match(transcript, /group\.map\(\(g\) => exploreRowOf\(g, stopped\)\)/)
    assert.match(tools, /return stopReason === "aborted" \|\| \(stopReason === "error" && turnErrorOf\("error", errorMessage\)\?\.error === false\)/)
    assert.match(diffCard, /\{failed \? "Failed" : "Cancelled"\}/)
  })

  test("edit without patch derives lines from args or falls back to single row instead of empty card", () => {
    assert.match(transcript, /const edits = patch \|\| content != null \? undefined : editsOf\(b\)/)
    assert.match(transcript, /if \(patch \|\| content != null \|\| edits\) \{\s*out\.push\(\s*<PiDiffCard/)
    assert.match(transcript, /const line = diffLineOf\(b, status === "running"\)/)
    assert.match(diffCard, /: edits\s*\? editsToLines\(edits\)/)
  })
})

describe("round 6: first message on unloaded session (roster before harness_start ack)", () => {
  const relay = read("ui/src/relay/useRelay.ts")
  const cut = (from, end) => {
    const at = relay.indexOf(from)
    assert.ok(at >= 0, from)
    const tail = relay.slice(at).match(end)
    assert.ok(tail, String(end))
    return relay.slice(at, at + tail.index + tail[0].length)
  }
  // Call the real roster transition directly, with the same start
  // watches and acknowledgement set that clearPending consumes.
  const clearSrc = cut("const clearPending = useCallback(", /\}, \[\]\)/)
  const starts = () => {
    const refs = { pendingWatchRef: { current: {} }, armingRef: { current: {} }, resolvedArmingAt: { current: new Set() } }
    const takePendingRooms = rooms => settlePendingStarts(
      rooms, [], refs.armingRef.current, refs.pendingWatchRef.current, refs.resolvedArmingAt.current,
    )
    const deps = { ...refs, useCallback: (fn) => fn, setCommandInFlight: () => {}, setPendingStarts: () => {} }
    const make = new Function(...Object.keys(deps), stripTypeScriptTypes(clearSrc) + "\nreturn clearPending")
    return { ...refs, takePendingRooms, clearPending: make(...Object.values(deps)) }
  }
  const watch = (at) => ({ kind: "session", key: "s1", at, seen: new Set() })
  const roster = [{ id: "s1", deviceId: "d1", online: true }]

  test("roster arrives before ack: keeps resolved marker so ack does not report Startup canceled", () => {
    const s = starts()
    s.armingRef.current.d1 = watch(100)
    const started = s.takePendingRooms(roster)
    assert.deepEqual(started.map((item) => item.room.id), ["s1"])
    for (const item of started) s.clearPending(item.deviceId, true)
    assert.equal(s.armingRef.current.d1, undefined)
    assert.equal(s.resolvedArmingAt.current.has(100), true)
  })

  test("real cancel/timeout/disconnect clears marker; ack-before-roster leaves no orphan marker", () => {
    const cancelled = starts()
    cancelled.armingRef.current.d1 = watch(200)
    cancelled.resolvedArmingAt.current.add(200)
    cancelled.clearPending("d1")
    assert.equal(cancelled.resolvedArmingAt.current.has(200), false)
    const acked = starts()
    acked.pendingWatchRef.current.d1 = watch(300)
    for (const item of acked.takePendingRooms(roster)) acked.clearPending(item.deviceId, true)
    assert.equal(acked.pendingWatchRef.current.d1, undefined)
    assert.equal(acked.resolvedArmingAt.current.size, 0)
  })

  test("wiring: only roster path passes keepResolved; ack checks resolvedArmingAt before Startup canceled", () => {
    assert.match(relay, /const clearPendingRef = useRef<\(deviceId: string, keepResolved\?: boolean\) => void>/)
    assert.match(relay, /const started = takePendingRooms\(list\)[\s\S]{0,400}for \(const item of started\) clearPendingRef\.current\(item\.deviceId, true\)/)
    const kept = relay.match(/clearPendingRef\.current\([^)]*\)/g).filter((call) => call.includes(", true"))
    assert.deepEqual(kept, ["clearPendingRef.current(item.deviceId, true)"])
    const begin = cut("const beginHarness = useCallback", /const flushLazySend = useCallback/)
    const resolved = begin.indexOf("if (resolvedArmingAt.current.has(at))")
    assert.ok(resolved > 0 && resolved < begin.indexOf('error: t("Startup canceled")'))
  })
})

describe("stream English status and compact terminal card regressions", () => {
  test("piAgoEn formats compact English relative time; piAgo uses English-first t() source strings", () => {
    const now = Date.UTC(2026, 9, 25, 12, 0, 0)
    assert.equal(piAgoEn(now - 20_000, now), "just now")
    assert.equal(piAgoEn(now - 5 * 60_000, now), "5m ago")
    assert.equal(piAgoEn(now - 3 * 3600_000, now), "3h ago")
    assert.equal(piAgoEn(now - 24 * 3600_000, now), "1d ago")
    assert.equal(piAgoEn(now - 10 * 24 * 3600_000, now), "Oct 15")
    assert.equal(piAgo(now - 20_000, now), "Just now")
    assert.equal(piAgo(now - 5 * 60_000, now), "5 minutes ago")
  })

  test("reply labels only wake at a display boundary, then stop after a week", () => {
    const at = Date.UTC(2026, 9, 25, 12)
    const minute = 60_000, hour = 60 * minute, day = 24 * hour
    for (const [elapsed, boundary] of [
      [-3000, minute], [0, minute], [minute - 1, minute], [minute, 2 * minute],
      [hour - 1, hour], [hour, 2 * hour], [day - 1, day], [day, 2 * day], [7 * day - 1, 7 * day],
    ]) {
      const next = nextReplyTime(at, at + elapsed)
      assert.equal(next, at + boundary)
      assert.equal(piAgoEn(at, at + elapsed), piAgoEn(at, next - 1))
      assert.notEqual(piAgoEn(at, next - 1), piAgoEn(at, next))
    }
    assert.equal(nextReplyTime(at, at + 7 * day), null)
    assert.equal(nextReplyTime(0, at), null)
  })

  test("piThinkSeconds formats compact English duration", () => {
    assert.equal(piThinkSeconds(6_000), "6s")
    assert.equal(piThinkSeconds(72_000), "1m 12s")
    assert.equal(piThinkSeconds(120_000), "2m")
  })

  test("pi-theme.css terminal card uses compact 10px radius and 6px vertical margin", () => {
    const theme = read("ui/src/components/pi/shared/pi-theme.css")
    assert.match(theme, /\[data-pi-part="terminal-card"\]\s*\{[^}]*margin-block:\s*6px;[^}]*border-radius:\s*10px;[^}]*corner-shape:\s*squircle;/s)
    assert.match(theme, /\[data-pi-part="terminal-card"\]\s*>\s*button\s*\{[^}]*border-top-left-radius:\s*9px;[^}]*border-top-right-radius:\s*9px;[^}]*corner-shape:\s*squircle;/s)
  })

  test("pi-theme.css aligns transcript terminal/diff cards with --stream-inset without shrinking right pane", () => {
    const theme = read("ui/src/components/pi/shared/pi-theme.css")
    assert.match(
      theme,
      /\[data-pi-part="transcript"\]\s*:is\(\[data-pi-part="terminal-card"\],\s*\[data-pi-part="diff-card"\]\)\s*\{[^}]*width:\s*auto;[^}]*max-width:\s*calc\(100%\s*-\s*2\s*\*\s*var\(--stream-inset,\s*0px\)\);[^}]*margin-inline:\s*var\(--stream-inset,\s*0px\);/s,
    )
  })

  test("terminal card command header stays single-line with hover horizontal scrollbar", () => {
    const theme = read("ui/src/components/pi/shared/pi-theme.css")
    assert.match(terminal, /data-pi-part="terminal-cmd-scroll"/)
    assert.match(terminal, /overflow-x-auto/)
    assert.match(terminal, /whitespace-nowrap/)
    assert.match(terminal, /data-pi-part="terminal-cmd-scrollbar"/)
    assert.match(terminal, /data-pi-part="terminal-cmd-thumb"/)
    assert.match(
      theme,
      /\[data-pi-root\]\s+\[data-pi-part="terminal-cmd-scrollbar"\]\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none;/s,
    )
    assert.match(
      theme,
      /\[data-pi-root\]\s+\[data-pi-part="terminal-card"\]:hover\s+\[data-pi-part="terminal-cmd-scrollbar"\][^}]*opacity:\s*1;[^}]*pointer-events:\s*auto;/s,
    )
  })

  test("PiApprovalCard read-only state previews options with Enable web answering; inline custom input blocks blank submit", () => {
    assert.match(approvalCard, /aria-label=\{__piT\("Options preview"\)\}/)
    assert.match(approvalCard, /Enable web answering/)
    assert.match(approvalCard, /onEnableRemoteAnswer/)
    assert.match(approvalCard, /data-pi-part="approval-inline-input"/)
    assert.match(approvalCard, /hasInlineFreeText/)
    assert.match(approvalCard, /disabled=\{sending \|\| \(kind === "input" && !text\.trim\(\)\)\}/)
    const approvalContainer = code(read("ui/src/pi/containers/ApprovalContainer.tsx"))
    assert.match(approvalContainer, /onEnableRemoteAnswer=\{canEnableRemoteAnswer \? \(\) => writePrefs\(\{ dialogRemote: true \}\) : undefined\}/)
  })

  test("mounting settings and reconnecting to a new room never apply another room's approval policy", async () => {
    const settingsHost = code(read("ui/src/pi/hooks/PiSettingsHost.tsx"))
    assert.doesNotMatch(settingsHost, /(?:get|set)_approval_policy/)
    const { RoomPolicyEditor } = await import("../ui/src/relay/data/roomPolicy.ts")
    const editor = new RoomPolicyEditor()
    const calls = []
    const link = (address, scope) => ({
      address, grant: {}, current: () => true, denied: () => assert.fail("unexpected denial"),
      read() { calls.push(address); return { revision: address.repeat(32), scope, allowlist: [] } },
      save() { assert.fail("automatic policy update") },
    })
    const settle = () => new Promise(resolve => setImmediate(resolve))
    const leave = editor.connect(link("a", "workspace"))
    await settle()
    assert.ok(editor.edit({ scope: "full", allowlist: ["draft only"] }))
    leave()
    editor.connect(link("b", "read-only"))
    await settle()
    assert.deepEqual(calls, ["a", "b"])
    assert.deepEqual(editor.snapshot().draft, { scope: "read-only", allowlist: [] })
    assert.equal(editor.snapshot().phase, "ready")
  })
})
