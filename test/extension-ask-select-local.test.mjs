// A-1: ask_user single-select at the terminal. pi's own selector drops
// typed characters and resolves any Enter as "confirm option 1", so a
// message typed while a question was pending vanished and answered the
// question by accident. These tests pin the safe local semantics: the
// pure key state machine, the custom component built on it, and
// executeAskUser's routing (custom component in TUI mode, host select
// everywhere else, remote hold unchanged).
import test from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const LOG_PATH = path.join(os.tmpdir(), `pi-remote-ask-select-test-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-attach-ask-select-${process.pid}-missing.json`)
process.env.PI_REMOTE_TOKEN = "ask-select-test-token"
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
test.after(() => { try { fs.rmSync(LOG_PATH, { force: true }) } catch {} })

const DISPLAY = ["Noodles", "Rice", ext.ASK_FREE_TEXT_SENTINEL]
const feedKeys = (state, display, chunks, allowFreeText, kb) => {
  let outcome = { type: "continue" }
  for (const chunk of chunks) {
    for (const key of ext.normalizeAskSelectKeys(chunk, kb)) {
      outcome = ext.askSelectApplyKey(state, display, key, allowFreeText)
      if (outcome.type !== "continue") return outcome
    }
  }
  return outcome
}

/* ---------------- normalizeAskSelectKeys ---------------- */

test("A-1 normalize: arrows / enter / esc / backspace map to semantic keys", () => {
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1b[A"), [{ kind: "up" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1b[B"), [{ kind: "down" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1bOA"), [{ kind: "up" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\r"), [{ kind: "confirm" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\n"), [{ kind: "confirm" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1b"), [{ kind: "cancel" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x03"), [{ kind: "cancel" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x7f"), [{ kind: "backspace" }])
})

test("A-1 normalize: text chunks, batched trailing Enter, paste, ignored sequences", () => {
  assert.deepEqual(ext.normalizeAskSelectKeys("abc"), [{ kind: "chars", text: "abc" }])
  // send-keys style batch: text and Enter in one chunk still confirm after the text
  assert.deepEqual(ext.normalizeAskSelectKeys("abc\r"), [{ kind: "chars", text: "abc" }, { kind: "confirm" }])
  // bracketed paste: newlines become spaces, never a mid-paste confirm
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1b[200~line1\nline2\x1b[201~"), [{ kind: "chars", text: "line1 line2" }])
  assert.deepEqual(ext.normalizeAskSelectKeys("\x1b[<0;10;20M"), [], "mouse sequence ignored")
  assert.deepEqual(ext.normalizeAskSelectKeys(""), [])
  // host keybindings win when provided
  const kb = { matches: (data, action) => data === "K_OK" && action === "tui.select.confirm" }
  assert.deepEqual(ext.normalizeAskSelectKeys("K_OK", kb), [{ kind: "confirm" }])
})

/* ---------------- askSelectApplyKey ---------------- */

test("A-1 machine: Enter on an empty buffer picks the highlighted option; arrows clamp", () => {
  const s = ext.createAskSelectState()
  assert.deepEqual(feedKeys(s, DISPLAY, ["\r"], true), { type: "pick", value: "Noodles" })
  const s2 = ext.createAskSelectState()
  assert.deepEqual(feedKeys(s2, DISPLAY, ["\x1b[B", "\x1b[B", "\x1b[B", "\r"], true), { type: "pick", value: ext.ASK_FREE_TEXT_SENTINEL }, "down clamps at the last row")
  const s3 = ext.createAskSelectState()
  feedKeys(s3, DISPLAY, ["\x1b[A"], true)
  assert.equal(s3.selectedIndex, 0, "up clamps at the first row")
})

test("A-1 machine: typed text + Enter is the free-text answer, never option 1", () => {
  const s = ext.createAskSelectState()
  const out = feedKeys(s, DISPLAY, ["Hold on, typing a new message", "\r"], true)
  assert.deepEqual(out, { type: "text", value: "Hold on, typing a new message" })
})

test("A-1 machine: without a free-text slot, typed Enter is ignored and the text stays editable", () => {
  const display = ["A", "B"]
  const s = ext.createAskSelectState()
  const out = feedKeys(s, display, ["oops", "\r"], false)
  assert.equal(out.type, "continue", "Enter must not submit anything")
  assert.equal(s.typed, "oops", "typed text is preserved, not swallowed into an answer")
  // backspace it away, then Enter picks explicitly again
  const out2 = feedKeys(s, display, ["\x7f", "\x7f", "\x7f", "\x7f", "\r"], false)
  assert.deepEqual(out2, { type: "pick", value: "A" })
})

test("A-1 machine: j/k and leading digits are typed characters, not selection shortcuts", () => {
  const s = ext.createAskSelectState()
  feedKeys(s, DISPLAY, ["just wait"], true)
  assert.equal(s.selectedIndex, 0, "j must not move the highlight")
  assert.equal(s.typed, "just wait")
  const s2 = ext.createAskSelectState()
  const out = feedKeys(s2, DISPLAY, ["3rd option", "\r"], true)
  assert.deepEqual(out, { type: "text", value: "3rd option" }, "a digit-leading message must not select option 3/1")
})

test("A-1 machine: Esc cancels even with text in the buffer", () => {
  const s = ext.createAskSelectState()
  assert.deepEqual(feedKeys(s, DISPLAY, ["abc", "\x1b"], true), { type: "cancel" })
})

/* ---------------- the custom component (thin shell over the machine) ---------------- */

function runComponent(script, { display = DISPLAY, allowFreeText = true, opts = {} } = {}) {
  const factory = ext.askSelectComponentFactory("What's for dinner?", display, opts, allowFreeText)
  let settled = false
  let value
  const comp = factory({ requestRender() {} }, {}, null, (v) => { settled = true; value = v })
  for (const chunk of script) comp.handleInput(chunk)
  return { settled, value, comp }
}

test("A-1 component: typing a message + Enter settles as free text (the A-1 repro)", () => {
  const { settled, value } = runComponent(["DEEPQ2B follow-up message", "\r"])
  assert.equal(settled, true)
  assert.deepEqual(value, { __askLocalFreeText: "DEEPQ2B follow-up message" })
  assert.equal(ext.isAskLocalFreeText(value), true)
})

test("A-1 component: bare Enter picks the highlight; arrows then Enter picks row 2; Esc cancels", () => {
  assert.equal(runComponent(["\r"]).value, "Noodles")
  assert.equal(runComponent(["\x1b[B", "\r"]).value, "Rice")
  const esc = runComponent(["\x1b"])
  assert.equal(esc.settled, true)
  assert.equal(esc.value, undefined)
})

test("A-1 component: render shows the typed buffer instead of hiding it", () => {
  const { comp } = runComponent(["hello"])
  const text = comp.render(80).join("\n")
  assert.ok(text.includes("Typing: hello"), "the user can see what they typed")
  assert.ok(text.includes("→ Noodles"), "highlight still on row 1")
})

test("A-1 component: timeout settles as cancel (undefined), like pi's selector", async () => {
  const factory = ext.askSelectComponentFactory("q", DISPLAY, { timeout: 30 }, true)
  const value = await new Promise((resolve) => { factory({ requestRender() {} }, {}, null, resolve) })
  assert.equal(value, undefined)
})

/* ---------------- executeAskUser routing ---------------- */

// A ui whose custom() actually mounts the component and feeds it a key script.
function scriptedUi(script, extra = {}) {
  const calls = []
  const ui = {
    select: async (title, options) => { calls.push("select"); return extra.selectResult ? extra.selectResult(options) : options[0] },
    confirm: async () => { calls.push("confirm"); return true },
    input: async () => { calls.push("input"); return extra.inputResult ?? "Free text" },
    custom: (factory) => {
      calls.push("custom")
      return new Promise((resolve) => {
        const comp = factory({ requestRender() {} }, {}, null, (v) => resolve(v))
        for (const chunk of script) comp.handleInput(chunk)
      })
    },
  }
  return { ui, calls }
}

test("A-1 execute: TUI typed message + Enter answers with the text; host select never runs", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = scriptedUi(["Something else, this is a new message", "\r"])
  const r = await b.executeAskUser({ question: "What's for dinner?", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui })
  assert.equal(r.details.answer, "Something else, this is a new message")
  assert.equal(r.details.kind, "select+input")
  assert.deepEqual(calls, ["custom"], "only the safe component is used")
  b.clearTimers()
})

test("A-1 execute: TUI bare Enter and arrow+Enter pick options through the component", async () => {
  const b = new ext.Bridge()
  const a = scriptedUi(["\r"])
  const r1 = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui: a.ui })
  assert.equal(r1.details.answer, "Noodles")
  assert.equal(r1.details.kind, "select")
  const c = scriptedUi(["\x1b[B", "\r"])
  const r2 = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui: c.ui })
  assert.equal(r2.details.answer, "Rice")
  b.clearTimers()
})

test("A-1 execute: TUI explicit sentinel pick still runs the two-stage input", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = scriptedUi(["\x1b[B", "\x1b[B", "\r"], { inputResult: "Hand-pulled noodles" })
  const r = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui })
  assert.equal(r.details.answer, "Hand-pulled noodles")
  assert.equal(r.details.kind, "select+input")
  assert.deepEqual(calls, ["custom", "input"])
  b.clearTimers()
})

test("A-1 execute: RPC mode keeps the host select (custom is not usable there)", async () => {
  const b = new ext.Bridge()
  const { ui, calls } = scriptedUi(["\r"], { selectResult: (options) => options[1] })
  const r = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "rpc", ui })
  assert.equal(r.details.answer, "Rice")
  assert.equal(r.details.kind, "select")
  assert.deepEqual(calls, ["select"], "no custom component in RPC mode")
  b.clearTimers()
})

test("A-1 execute: TUI host without custom(), or a host that swallows it, falls back to select", async () => {
  const b = new ext.Bridge()
  const noCustom = { select: async (t, options) => options[1], confirm: async () => true, input: async () => "x" }
  const r1 = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui: noCustom })
  assert.equal(r1.details.answer, "Rice")
  const swallow = {
    select: async (t, options) => options[1], confirm: async () => true, input: async () => "x",
    custom: async () => undefined, // host resolves without ever showing the component
  }
  const r2 = await b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui: swallow })
  assert.equal(r2.details.answer, "Rice", "a swallowed component must not fake a cancel")
  assert.equal(r2.details.cancelled, false)
  b.clearTimers()
})

test("A-1 execute: remote hold still wins in TUI mode; local renderers stay untouched", async () => {
  const b = new ext.Bridge()
  const sent = []
  b.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.connected = true
  b.roomId = "room-ask-select"
  b.dialogAnswerEnabled = true
  b.dialogGateHasViewers = true
  b.tapState = "ok"
  const { ui, calls } = scriptedUi(["\r"])
  const p = b.executeAskUser({ question: "q", options: ["Noodles", "Rice"] }, { hasUI: true, mode: "tui", ui })
  assert.ok(b.dialogActiveId, "the select is held for remote answer")
  assert.deepEqual(calls, [], "no local renderer while held")
  b.noteDialogAnswer({ aid: "a1", dialogId: b.dialogActiveId, action: "submit", value: "Rice" })
  const r = await p
  assert.equal(r.details.answer, "Rice")
  assert.equal(r.details.kind, "select")
  b.clearTimers()
})

test("ask_user headless mode (hasUI:false) answers remotely as soon as remote gate is ready (single / sentinel two-stage / multi / confirm / free text)", async () => {
  const b = new ext.Bridge()
  const sent = []
  b.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  b.connected = true
  b.roomId = "room-headless-ask"
  // dialogAnswerEnabled defaults ON without toggling; remote answer works even while tapState stays off
  assert.equal(b.dialogAnswerEnabled, true)
  assert.equal(b.tapState, "off")
  await b.handle({ type: "dialog_gate", hasViewers: true })

  // 1) Single-select + sentinel two-stage free input
  const p1 = b.executeAskUser({ question: "What to eat?", options: ["Noodles", "Rice"] }, { hasUI: false })
  assert.ok(b.dialogActiveId)
  const firstId = b.dialogActiveId
  b.noteDialogAnswer({ aid: "h1", dialogId: firstId, action: "submit", value: ext.ASK_FREE_TEXT_SENTINEL })
  await new Promise((r) => setImmediate(r))
  assert.ok(b.dialogActiveId && b.dialogActiveId !== firstId, "picking the sentinel should enter the second-stage input hold immediately")
  b.noteDialogAnswer({ aid: "h2", dialogId: b.dialogActiveId, action: "submit", value: "Stir-fried noodles" })
  const r1 = await p1
  assert.equal(r1.details.answer, "Stir-fried noodles")
  assert.equal(r1.details.kind, "select+input")

  // 2) Multi-select
  const p2 = b.executeAskUser({ question: "Toppings?", options: ["Scallion", "Cilantro", "Garlic"], multi: true }, { hasUI: false })
  assert.ok(b.dialogActiveId)
  b.noteDialogAnswer({ aid: "h3", dialogId: b.dialogActiveId, action: "submit", values: ["Scallion", "Garlic"] })
  const r2 = await p2
  assert.deepEqual(r2.details.answers, ["Scallion", "Garlic"])

  // 3) Binary confirm
  const p3 = b.executeAskUser({ question: "Confirm execution?", kind: "confirm", detail: "Details" }, { hasUI: false })
  assert.ok(b.dialogActiveId)
  b.noteDialogAnswer({ aid: "h4", dialogId: b.dialogActiveId, action: "allow" })
  const r3 = await p3
  assert.equal(r3.details.answer, "Yes")

  // 4) Free text
  const p4 = b.executeAskUser({ question: "Enter a note" }, { hasUI: false })
  assert.ok(b.dialogActiveId)
  b.noteDialogAnswer({ aid: "h5", dialogId: b.dialogActiveId, action: "submit", value: "No spice" })
  const r4 = await p4
  assert.equal(r4.details.answer, "No spice")

  // 5) When free text is allowed on single-select, submit custom text in one step (no second-stage empty card); allowFreeText:false still rejects out-of-list values
  const p5 = b.executeAskUser({ question: "What to eat?", options: ["Noodles", "Rice"] }, { hasUI: false })
  assert.ok(b.dialogActiveId)
  b.noteDialogAnswer({ aid: "h6", dialogId: b.dialogActiveId, action: "submit", value: "I'll cook dumplings" })
  const r5 = await p5
  assert.equal(r5.details.answer, "I'll cook dumplings")
  assert.equal(r5.details.kind, "select+input")

  const p6 = b.executeAskUser({ question: "Strict choice", options: ["A", "B"], allowFreeText: false }, { hasUI: false })
  const strictId = b.dialogActiveId
  assert.ok(strictId)
  b.noteDialogAnswer({ aid: "h7", dialogId: strictId, action: "submit", value: "C" })
  const badRes = sent.filter((f) => f.type === "dialog_answer_result" && f.aid === "h7").at(-1)
  assert.equal(badRes.ok, false)
  assert.equal(badRes.code, "bad_args")
  b.noteDialogAnswer({ aid: "h8", dialogId: strictId, action: "submit", value: "B" })
  const r6 = await p6
  assert.equal(r6.details.answer, "B")

  b.clearTimers()
})

test("ask_user hot reclaim: viewer joining / reconnect / enabling web answer during local wait immediately promotes to remote answerable card", async () => {
  const b = new ext.Bridge()
  const events = []
  b.emitEvent = (ev) => events.push(ev)
  b.send = () => true
  b.roomId = "room-reclaim"
  b.tapState = "ok"

  // A TUI custom component that stays open until closed (simulates a real terminal wait)
  const liveUi = {
    select: async () => undefined,
    confirm: async () => true,
    input: async () => undefined,
    custom: async (factory) => new Promise((resolve) => {
      factory({ requestRender() {} }, {}, null, (val) => resolve(val))
    }),
  }

  // Scenario A: no viewer when asked (user was in another session), starts in local observe mode; viewer joins (dialog_gate: true) -> hot reclaimed as remote answerable
  b.dialogGateHasViewers = false
  const pA = b.executeAskUser({ question: "Which plan?", options: ["Plan A", "Plan B"], allowFreeText: false, timeoutSec: 60 }, { hasUI: true, mode: "tui", ui: liveUi })
  await new Promise((r) => setImmediate(r))
  assert.equal(b.dialogActiveId, null, "uses local renderer when no viewer is present")
  const obsA = events.filter((e) => e.type === "dialog_open").at(-1)
  assert.equal(obsA.answerable, undefined, "initially in observe mode")

  await b.handle({ type: "dialog_gate", hasViewers: true })
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.ok(b.dialogActiveId, "should hot reclaim as remote hold when viewer joins")
  const promotedA = events.filter((e) => e.type === "dialog_open").at(-1)
  assert.equal(promotedA.answerable, true, "reopened card should include answerable:true")
  assert.ok(events.some((e) => e.type === "dialog_close" && e.dialogId === obsA.dialogId), "previous observe card should close in pairs")

  // Scenario B: simulate F5 refresh before answering (viewer leaves briefly then reconnects) -> hands back to local, then reclaims again on reconnect
  await b.handle({ type: "dialog_gate", hasViewers: false })
  await new Promise((r) => setImmediate(r))
  assert.equal(b.dialogActiveId, null, "hands back to local when viewer disconnects")
  await b.handle({ type: "dialog_gate", hasViewers: true })
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.ok(b.dialogActiveId, "hot reclaims as remote hold after reconnect")
  b.noteDialogAnswer({ aid: "rec-1", dialogId: b.dialogActiveId, action: "submit", value: "Plan B" })
  const rA = await pA
  assert.equal(rA.details.answer, "Plan B")

  // Scenario C: web answer was turned off, question fell back to local read-only; user clicks "Enable web answering" (dialog_answer_switch: true) -> hot reclaims immediately
  await b.handle({ type: "dialog_answer_switch", enabled: false })
  const pC = b.executeAskUser({ question: "Enable the switch now?", options: ["A", "B"], allowFreeText: false }, { hasUI: true, mode: "tui", ui: liveUi })
  await new Promise((r) => setImmediate(r))
  assert.equal(b.dialogActiveId, null, "uses local renderer when switch is off")
  await b.handle({ type: "dialog_answer_switch", enabled: true })
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.ok(b.dialogActiveId, "hot reclaims immediately after enabling web answering")
  b.noteDialogAnswer({ aid: "rec-2", dialogId: b.dialogActiveId, action: "submit", value: "A" })
  const rC = await pC
  assert.equal(rC.details.answer, "A")

  // Scenario D: user clicks stop during local wait (caller signal abort) -> cancels unanswered immediately without triggering reclaim
  await b.handle({ type: "dialog_gate", hasViewers: false })
  const ac = new AbortController()
  const pD = b.executeAskUser({ question: "Will this abort?", options: ["A", "B"], allowFreeText: false }, { hasUI: true, mode: "tui", ui: liveUi }, ac.signal)
  await new Promise((r) => setImmediate(r))
  ac.abort()
  const rD = await pD
  assert.equal(rD.details.cancelled, true)

  b.clearTimers()
})
