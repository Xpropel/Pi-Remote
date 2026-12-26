// Approval-gate cluster fixes (2026-11-05):
//  1) the block reason distinguishes explicit refusal / bridge timeout /
//     cancelled instead of always claiming the user denied the tool call;
//  2) the local (terminal) approval prompt runs through the A-1 safe
//     selector, so typing a message can no longer approve by accident;
//  3) ext_status carries the device-side switch state (switches), and a
//     switch change re-emits it, so viewers adopt device state on
//     connect instead of pushing their own stored prefs over it.
import test from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const LOG_PATH = path.join(os.tmpdir(), `pi-remote-approval-cluster-test-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-attach-approval-cluster-${process.pid}-missing.json`)
process.env.PI_REMOTE_TOKEN = "approval-cluster-test-token"
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
test.after(() => { try { fs.rmSync(LOG_PATH, { force: true }) } catch {} })

const EVENT = { type: "tool_call", toolName: "bash", input: { command: "rm -rf build" } }
const REJECTED = "The user denied this tool call."

function gateBridge() {
  const b = new ext.Bridge()
  b.pi = { getAllTools: () => [{ name: "bash", annotations: { destructiveHint: true } }] }
  b.emitEvent = () => {}
  b.setApprovalGate({ enabled: true, tier: "high-risk" })
  return b
}

/* ---------------- approvalBlockReason (pure) ---------------- */

test("approval gate copy matrix: only explicit denial reports user denial", () => {
  assert.equal(ext.approvalBlockReason("Deny", "answered"), REJECTED, "local pick 'Deny'")
  assert.equal(ext.approvalBlockReason("Deny", "local"), REJECTED)
  assert.equal(ext.approvalBlockReason(undefined, "denied"), REJECTED, "remote deny action (including deny with note)")
  const timeout = ext.approvalBlockReason(undefined, "timeout")
  assert.match(timeout, /timed out/, "bridge timeout must be distinct from denial")
  assert.match(timeout, /nobody responded/)
  assert.notEqual(timeout, REJECTED)
  for (const reason of ["local", "aborted", "answered", ""]) {
    const text = ext.approvalBlockReason(undefined, reason)
    assert.match(text, /not completed/, `reason=${reason || "(empty)"} is not explicit denial`)
    assert.doesNotMatch(text, /\p{Script=Han}/u)
    assert.notEqual(text, REJECTED)
  }
})

/* ---------------- local path (no remote hold) ---------------- */

test("approval gate local path: picking Deny = user denied; Esc cancel = not completed (not reported as denial)", async () => {
  const b = gateBridge()
  const denyUi = { select: async (title, options) => options[2], confirm: async () => true, input: async () => "x" }
  const blocked = await b.checkToolCallApproval(EVENT, { hasUI: true, mode: "rpc", ui: denyUi })
  assert.equal(blocked.block, true)
  assert.equal(blocked.reason, REJECTED)

  const cancelUi = { select: async () => undefined, confirm: async () => true, input: async () => "x" }
  const cancelled = await b.checkToolCallApproval(EVENT, { hasUI: true, mode: "rpc", ui: cancelUi })
  assert.equal(cancelled.block, true)
  assert.match(cancelled.reason, /not completed/)
  assert.notEqual(cancelled.reason, REJECTED)
  b.clearTimers()
})

test("approval gate local path: Allow once proceeds; Allow for this session skips prompting again for same tool", async () => {
  const b = gateBridge()
  let asks = 0
  const sessionUi = { select: async (title, options) => {
    asks += 1
    assert.match(title, /^Allow bash\?/)
    assert.deepEqual(options, ["Allow once", "Allow for this session", "Deny"])
    return options[1]
  }, confirm: async () => true, input: async () => "x" }
  assert.equal(await b.checkToolCallApproval(EVENT, { hasUI: true, mode: "rpc", ui: sessionUi }), undefined)
  assert.equal(await b.checkToolCallApproval(EVENT, { hasUI: true, mode: "rpc", ui: sessionUi }), undefined)
  assert.equal(asks, 1, "Allow for this session prompts only once")
  b.clearTimers()
})

/* ---------------- terminal safe selector (TUI custom component) ---------------- */

// A ui whose custom() mounts the component and hands the test its handle.
// Key chunks fed before the component mounts are queued and flushed on
// mount (the approval call reaches custom() a microtask after it starts).
function manualUi() {
  const calls = []
  const pending = []
  let comp = null
  const ui = {
    select: async () => { calls.push("select"); return undefined },
    confirm: async () => true,
    input: async () => "x",
    custom: (factory) => {
      calls.push("custom")
      return new Promise((resolve) => {
        comp = factory({ requestRender() {} }, {}, null, (v) => resolve(v))
        for (const chunk of pending.splice(0)) comp.handleInput(chunk)
      })
    },
  }
  return { ui, calls, render: () => comp ? comp.render(300) : [], feed: (chunk) => { if (comp) comp.handleInput(chunk); else pending.push(chunk) } }
}

test("terminal approval renders English prompts, choices and keyboard help", async () => {
  const b = gateBridge()
  const m = manualUi()
  const pending = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui: m.ui })
  await new Promise(resolve => setImmediate(resolve))
  const text = m.render().join("\n")
  assert.match(text, /Allow bash\?/)
  assert.match(text, /Allow once/)
  assert.match(text, /Allow for this session/)
  assert.match(text, /Deny/)
  assert.match(text, /Enter to confirm/)
  assert.doesNotMatch(text, /\p{Script=Han}/u)
  m.feed("\x1b")
  assert.equal((await pending).block, true)
  b.clearTimers()
})

test("approval gate terminal path: typing + Enter never approves accidentally (A-1); Esc blocks as not completed", async () => {
  const b = gateBridge()
  const m = manualUi()
  const p = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui: m.ui })
  let done = false
  void p.then(() => { done = true })
  m.feed("this is a new message, not an approval")
  m.feed("\r")
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(done, false, "typing then Enter must not settle approval or approve 'Allow once'")
  m.feed("\x1b") // Esc cancels
  const out = await p
  assert.equal(out.block, true)
  assert.match(out.reason, /not completed/)
  assert.deepEqual(m.calls, ["custom"], "terminal uses only the safe selector, never host select")
  b.clearTimers()
})

test("approval gate terminal path: arrow keys picking Deny = user denied; empty buffer Enter picks Allow once", async () => {
  const b = gateBridge()
  const m1 = manualUi()
  const p1 = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui: m1.ui })
  m1.feed("\x1b[B")
  m1.feed("\x1b[B")
  m1.feed("\r")
  const denied = await p1
  assert.equal(denied.block, true)
  assert.equal(denied.reason, REJECTED)

  const m2 = manualUi()
  const p2 = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui: m2.ui })
  m2.feed("\r")
  assert.equal(await p2, undefined, "Enter on highlighted 'Allow once' with empty buffer explicitly approves")
  b.clearTimers()
})

/* ---------------- held path (remote answer) ---------------- */

function heldBridge() {
  const b = gateBridge()
  const frames = []
  b.emitEvent = (ev) => frames.push(ev)
  const calls = []
  const ui = {
    select: async (title, options) => { calls.push(["select", title, options]); return options[0] },
    confirm: async () => { calls.push(["confirm"]); return true },
    input: async () => { calls.push(["input"]); return "x" },
    editor: async () => "",
    notify: () => {},
    setStatus: () => {},
    setWidget: () => {},
    setTitle: () => {},
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
  }
  b.ctx = { hasUI: true, ui }
  b.roomId = "r"
  return { b, ui, frames, calls }
}

async function armHeld(b) {
  b.installDialogTap()
  await b.handle({ type: "dialog_answer_switch", enabled: true })
  await b.handle({ type: "dialog_gate", hasViewers: true })
}

test("approval gate held path: remote deny = user denied; submitting Deny matches; zero local popups", async () => {
  const { b, ui, calls } = heldBridge()
  await armHeld(b)
  const ctx = { hasUI: true, mode: "tui", ui }

  const p1 = b.checkToolCallApproval(EVENT, ctx)
  assert.ok(b.dialogActiveId, "approval held awaiting remote verdict")
  assert.equal(calls.length, 0, "no local popup while held")
  b.noteDialogAnswer({ aid: "a1", dialogId: b.dialogActiveId, action: "deny", note: "do not delete yet" })
  const denied = await p1
  assert.equal(denied.block, true)
  assert.equal(denied.reason, REJECTED)

  const p2 = b.checkToolCallApproval(EVENT, ctx)
  b.noteDialogAnswer({ aid: "a2", dialogId: b.dialogActiveId, action: "submit", value: "Deny" })
  const denied2 = await p2
  assert.equal(denied2.block, true)
  assert.equal(denied2.reason, REJECTED)

  const p3 = b.checkToolCallApproval(EVENT, ctx)
  b.noteDialogAnswer({ aid: "a3", dialogId: b.dialogActiveId, action: "submit", value: "Allow once" })
  assert.equal(await p3, undefined)
  b.uninstallDialogTap()
  b.clearTimers()
})

test("approval gate held path: bridge timeout settles as timed out without response, not user denial", async () => {
  const { b, ui } = heldBridge()
  await armHeld(b)
  const p = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui })
  const entry = [...b.dialogHeld.values()][0]
  assert.ok(entry, "held entry registered")
  // Same call used by the verdict timer in activateHeldDialog (avoid waiting 120s in tests)
  b.settleHeldDialog(entry, undefined, "timeout")
  const out = await p
  assert.equal(out.block, true)
  assert.match(out.reason, /timed out/)
  assert.notEqual(out.reason, REJECTED)
  b.uninstallDialogTap()
  b.clearTimers()
})

test("approval gate held path: session teardown (cancel) settles as not completed", async () => {
  const { b, ui } = heldBridge()
  await armHeld(b)
  const p = b.checkToolCallApproval(EVENT, { hasUI: true, mode: "tui", ui })
  b.releaseAllHeldDialogs("cancel")
  const out = await p
  assert.equal(out.block, true)
  assert.match(out.reason, /not completed/)
  b.uninstallDialogTap()
  b.clearTimers()
})

/* ---------------- ext_status switch state ---------------- */

test("ext_status carries device-side switch state and re-emits when switches change", async () => {
  const b = new ext.Bridge()
  const frames = []
  b.emitEvent = (ev) => frames.push(ev)
  b.roomId = "r"
  b.emitExtStatus()
  const first = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.deepEqual(first.switches, { dialogRemoteAnswer: true, approvalGate: { enabled: false, tier: "high-risk" }, askUserEnabled: true })

  b.authed = true
  await b.handle({ type: "approval_gate_switch", room: b.roomId, enabled: true, tier: "list" })
  const afterGate = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.deepEqual(afterGate.switches.approvalGate, { enabled: true, tier: "list" }, "re-emits truth after approval gate switch")

  await b.handle({ type: "dialog_answer_switch", enabled: false })
  const afterAnswer = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.equal(afterAnswer.switches.dialogRemoteAnswer, false, "re-emits truth after remote answer disabled")

  await b.handle({ type: "ask_user_switch", enabled: false })
  const afterAsk = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.equal(afterAsk.switches.askUserEnabled, false, "re-emits truth after ask_user switch")
  b.clearTimers()
})

/* ---------------- dispatch -> hold -> card frame (round 2) ---------------- */

test("approval gate dispatch chain (round 2): approval_gate_switch enables hold + dialog_open; viewer approval proceeds", async () => {
  const { b, ui, frames, calls } = heldBridge()
  // heldBridge arms the gate via gateBridge(); disarm it explicitly so
  // the test starts from the device-side OFF state the live check saw.
  b.setApprovalGate({ enabled: false, tier: "high-risk" })
  await armHeld(b)
  const ctx = { hasUI: true, mode: "tui", ui }

  // Gate OFF at the device: the same high-risk call runs free -- no
  // hold, no card (this is what the live bash call did while the
  // settings page showed a local ON).
  assert.equal(await b.checkToolCallApproval(EVENT, ctx), undefined, "device gate OFF: not held")
  assert.equal(frames.filter((f) => f.type === "dialog_open").length, 0, "device gate OFF: no approval card frame")

  // The viewer's explicit toggle arrives as the switch frame; the
  // bridge flips and re-reports, which is what viewers adopt.
  b.authed = true
  await b.handle({ type: "approval_gate_switch", room: b.roomId, enabled: true, tier: "high-risk" })
  const status = frames.filter((f) => f.type === "ext_status").at(-1)
  assert.equal(status.switches.approvalGate.enabled, true, "ext_status reports gate ON after switch")

  const p = b.checkToolCallApproval(EVENT, ctx)
  assert.ok(b.dialogActiveId, "device gate ON: high-risk call is held")
  const open = frames.filter((f) => f.type === "dialog_open").at(-1)
  assert.ok(open, "dialog_open emitted while held (card delivery path to viewers)")
  assert.equal(open.dialogId, b.dialogActiveId, "card frame matches held dialog id")
  assert.equal(calls.length, 0, "no local terminal popup while held")

  b.noteDialogAnswer({ aid: "g1", dialogId: b.dialogActiveId, action: "submit", value: "Allow once" })
  assert.equal(await p, undefined, "viewer approval allows execution")
  b.uninstallDialogTap()
  b.clearTimers()
})

/* ---------------- ext_status delivery re-arm (round 3) ---------------- */

test("ext_status delivery re-arm: registration sends full snapshot; request replies current truth; ignores other rooms", async () => {
  const b = new ext.Bridge()
  const frames = []
  b.emitEvent = (ev) => frames.push(ev)
  b.roomId = "r"
  // Registration completing is the one moment that must end with a
  // fresh snapshot on the wire: emits fired earlier race the relay's
  // room-ownership check and are dropped, and an idle session may
  // never emit again (the live failure behind VERIFY2 item 3).
  await b.handle({ type: "room_registered", room: "r", msgCount: 0, rev: null, seq: 0 })
  const onRegister = frames.filter((f) => f.type === "ext_status")
  assert.equal(onRegister.length, 1, "emits one ext_status right after room_registered")
  assert.deepEqual(onRegister[0].switches, { dialogRemoteAnswer: true, approvalGate: { enabled: false, tier: "high-risk" }, askUserEnabled: true })

  // The relay asks when its per-room cache is empty: answer with the
  // full snapshot carrying the CURRENT truth (the gate was flipped
  // after registration; setApprovalGate's own change emit is counted
  // separately via `before`).
  b.setApprovalGate({ enabled: true, tier: "list" })
  const before = frames.filter((f) => f.type === "ext_status").length
  await b.handle({ type: "ext_status_request", room: "r" })
  const after = frames.filter((f) => f.type === "ext_status")
  assert.equal(after.length, before + 1, "ext_status_request emits exactly one reply")
  assert.deepEqual(after.at(-1).switches.approvalGate, { enabled: true, tier: "list" }, "reply carries current state, not registration snapshot")

  // A request naming another room is not ours to answer.
  await b.handle({ type: "ext_status_request", room: "other-room" })
  assert.equal(frames.filter((f) => f.type === "ext_status").length, before + 1, "other-room request is ignored")
  b.clearTimers()
})

function sessionGateState(t, enabled, tier, tools) {
  const startup = {
    PI_REMOTE_APPROVAL_GATE: enabled ? "1" : "0",
    PI_REMOTE_APPROVAL_GATE_TIER: tier,
    PI_REMOTE_APPROVAL_GATE_TOOLS: tools,
  }
  for (const [key, value] of Object.entries(startup)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const b = new ext.Bridge()
  const frames = []
  for (const name of ["requestSync", "pushUsage", "noteSessionBound", "syncAskUserActivation"]) b[name] = () => {}
  b.emitEvent = event => frames.push(event)
  b.authed = true
  const state = () => [b.approvalGateEnabled, b.approvalGateTier, [...b.approvalGateList]]
  const bind = room => {
    const cwd = os.tmpdir()
    b.bindSession({ cwd, hasUI: false, sessionManager: { getSessionId: () => room, getCwd: () => cwd } })
    assert.equal(b.roomId, room)
  }
  return { b, frames, state, bind }
}

test("approval gate keeps a same-room selection and restores the computer settings on session changes", async t => {
  const { b, frames, state, bind } = sessionGateState(t, true, "list", "sample-one, sample-two")
  const defaults = [true, "list", ["sample-one", "sample-two"]]
  bind("room-a")
  assert.deepEqual(state(), defaults)
  const change = { type: "approval_gate_switch", room: "room-a", enabled: false, tier: "high-risk", tools: ["temporary"] }
  await b.handle(change)
  assert.deepEqual(state(), [false, "high-risk", ["temporary"]])
  bind("room-a")
  assert.deepEqual(state(), [false, "high-risk", ["temporary"]])
  bind("room-b")
  assert.deepEqual(state(), defaults)
  const count = frames.length
  await b.handle(change)
  assert.deepEqual(state(), defaults)
  assert.equal(frames.length, count)
  bind("room-a")
  assert.deepEqual(state(), defaults)
})

test("approval gate retains an explicitly enabled stricter tier without moving room-specific names", async t => {
  const { b, state, bind } = sessionGateState(t, false, "high-risk", "")
  bind("sample-one")
  await b.handle({ type: "approval_gate_switch", room: b.roomId, enabled: true, tier: "all-non-readonly" })
  bind("sample-two")
  assert.deepEqual(state(), [true, "all-non-readonly", []])
  await b.handle({ type: "approval_gate_switch", room: b.roomId, enabled: true, tier: "list", tools: ["temporary"] })
  bind("sample-three")
  assert.deepEqual(state(), [true, "high-risk", []])
})
