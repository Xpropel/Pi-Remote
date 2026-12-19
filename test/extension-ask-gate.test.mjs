// Factory-level tests for G1 ask_user / G2 approval gate (design-ask-cards.md §3/§4).
// This file sets a non-empty TOKEN separately: extension.test.mjs uses an empty TOKEN, where the
// factory returns early as "unconfigured", so the registration surface cannot be tested there.
import test from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const LOG_PATH = path.join(os.tmpdir(), `pi-remote-ask-gate-test-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-attach-ask-gate-${process.pid}-missing.json`)
process.env.PI_REMOTE_TOKEN = "ask-gate-test-token"
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)
test.after(() => { try { fs.rmSync(LOG_PATH, { force: true }) } catch {} })

function fakePi(toolInfos = []) {
  const registered = []
  const handlers = new Map()
  const pi = {
    registerCommand: () => {},
    registerTool: (def) => registered.push(def),
    on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    getAllTools: () => toolInfos,
    getActiveTools: () => [],
    setActiveTools: () => {},
  }
  return { pi, registered, handlers }
}

test("Factory registration: ask_user is model-only and inactive by default; execute reaches Bridge directly", async () => {
  const { pi, registered } = fakePi()
  ext.default(pi)
  const def = registered.find((d) => d.name === "ask_user")
  assert.ok(def, "ask_user registered")
  assert.equal(def.exposure, "model-only")
  assert.equal(def.defaultActive, false)
  assert.deepEqual(def.parameters.required, ["question"])
  const ui = {
    select: async (title, options) => options[0],
    confirm: async () => true,
    input: async () => "x",
  }
  const r = await def.execute("tc-1", { question: "q", options: ["A", "B"], allowFreeText: false }, undefined, undefined, { hasUI: true, ui })
  assert.equal(r.details.answer, "A")
})

test("Factory registration: tool_call approval handler registers before FORWARD handler and is a no-op when disabled", async () => {
  const { pi, handlers } = fakePi([{ name: "bash", annotations: { destructiveHint: true } }])
  ext.default(pi)
  const list = handlers.get("tool_call") || []
  assert.ok(list.length >= 1, "tool_call handler registered")
  const gateHandler = list[0] // Factory order: approval handler precedes FORWARD_EVENTS forwarding handler
  const ui = { select: async () => { throw new Error("must not open a dialog when disabled by default") }, confirm: async () => true, input: async () => "x" }
  const out = await gateHandler({ type: "tool_call", toolName: "bash", input: { command: "rm -rf /" } }, { hasUI: true, ui })
  assert.equal(out, undefined, "disabled by default: high-risk call passes through")
})

test("Factory registration: when env enables approval gate, handler prompts via ctx.ui and decides by reply", async () => {
  process.env.PI_REMOTE_APPROVAL_GATE = "1"
  try {
    const { pi, handlers } = fakePi([{ name: "bash", annotations: { destructiveHint: true } }])
    ext.default(pi)
    const gateHandler = (handlers.get("tool_call") || [])[0]
    const denyUi = { select: async (title, options) => options[2], confirm: async () => true, input: async () => "x" }
    const blocked = await gateHandler({ type: "tool_call", toolName: "bash", input: { command: "rm -rf build" } }, { hasUI: true, ui: denyUi })
    assert.equal(blocked.block, true)
    const allowUi = { select: async (title, options) => options[0], confirm: async () => true, input: async () => "x" }
    const allowed = await gateHandler({ type: "tool_call", toolName: "bash", input: { command: "ls" } }, { hasUI: true, ui: allowUi })
    assert.equal(allowed, undefined)
  } finally {
    delete process.env.PI_REMOTE_APPROVAL_GATE
  }
})

test("Bridge initial switch values read from env: ask/gate/tier/tools list", () => {
  process.env.PI_REMOTE_ASK_USER = "1"
  process.env.PI_REMOTE_APPROVAL_GATE = "1"
  process.env.PI_REMOTE_APPROVAL_GATE_TIER = "list"
  process.env.PI_REMOTE_APPROVAL_GATE_TOOLS = "bash, write"
  try {
    const b = new ext.Bridge()
    assert.equal(b.askUserEnabled, true)
    assert.equal(b.approvalGateEnabled, true)
    assert.equal(b.approvalGateTier, "list")
    assert.deepEqual(b.approvalGateList, ["bash", "write"])
    b.clearTimers()
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
    delete process.env.PI_REMOTE_APPROVAL_GATE
    delete process.env.PI_REMOTE_APPROVAL_GATE_TIER
    delete process.env.PI_REMOTE_APPROVAL_GATE_TOOLS
  }
  const plain = new ext.Bridge()
  // ask_user and dialogAnswerEnabled both default ON; the approval gate
  // stays opt-in and its fail-closed behavior is untouched.
  assert.equal(plain.askUserEnabled, true)
  assert.equal(plain.dialogAnswerEnabled, true)
  assert.equal(plain.approvalGateEnabled, false)
  assert.equal(plain.approvalGateTier, "high-risk")
  plain.clearTimers()
})

test("Bridge initial values: PI_REMOTE_ASK_USER=0 / PI_REMOTE_DIALOG_REMOTE_ANSWER=0 explicitly opt out of default on", () => {
  process.env.PI_REMOTE_ASK_USER = "0"
  process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER = "0"
  try {
    const b = new ext.Bridge()
    assert.equal(b.askUserEnabled, false)
    assert.equal(b.dialogAnswerEnabled, false)
    b.clearTimers()
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
    delete process.env.PI_REMOTE_DIALOG_REMOTE_ANSWER
  }
})

test("By default ask_user enters active set on session bind and is removed when toggled off", () => {
  let active = ["read", "bash", "edit", "write"]
  const b = new ext.Bridge()
  b.pi = {
    getAllTools: () => [{ name: "ask_user", sourceInfo: { path: "/x/pi-remote-sync.ts" } }],
    getActiveTools: () => active.slice(),
    setActiveTools: (next) => { active = next.slice() },
  }
  try {
    b.syncAskUserActivation()
    assert.deepEqual(active, ["read", "bash", "edit", "write", "ask_user"], "default on: ask_user should be added to active set")
    b.setAskUserEnabled(false)
    assert.deepEqual(active, ["read", "bash", "edit", "write"], "switched off: ask_user should be removed from active set")
    b.setAskUserEnabled(true)
    assert.deepEqual(active, ["read", "bash", "edit", "write", "ask_user"], "switched back on: ask_user should return to active set")
  } finally {
    b.pi = null
    b.clearTimers()
  }
})

/* ---------------- PI_REMOTE_ASK_USER=0 compatibility (host pi-ask-user) ---------------- */

test("PI_REMOTE_ASK_USER=0：跳过注册 ask_user，命令与其他 handler 照常注册", () => {
  process.env.PI_REMOTE_ASK_USER = "0"
  try {
    const registered = []
    const commands = []
    const handlers = new Map()
    const pi = {
      registerCommand: (name) => commands.push(name),
      registerTool: (def) => registered.push(def),
      on: (name, fn) => { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
      getAllTools: () => [{ name: "ask_user", sourceInfo: { path: "/x/pi-ask-user/index.ts" } }],
      getActiveTools: () => ["ask_user"],
      setActiveTools: () => {},
    }
    ext.default(pi)
    assert.equal(registered.some((d) => d.name === "ask_user"), false, "不得注册第二个 ask_user")
    assert.ok(commands.includes("pi-remote"), "其他命令仍注册")
    assert.ok((handlers.get("tool_call") || []).length >= 1, "审批 handler 仍注册")
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
  }
})

test("PI_REMOTE_ASK_USER=0：不改动宿主 ask_user 的 active-set 成员", () => {
  process.env.PI_REMOTE_ASK_USER = "0"
  try {
    let active = ["read", "ask_user"]
    const b = new ext.Bridge()
    b.pi = {
      getAllTools: () => [{ name: "ask_user", sourceInfo: { path: "/x/pi-ask-user/index.ts" } }],
      getActiveTools: () => active.slice(),
      setActiveTools: (next) => { active = next.slice() },
    }
    try {
      b.syncAskUserActivation()
      assert.deepEqual(active, ["read", "ask_user"], "同步不得移除宿主的 ask_user")
      b.setAskUserEnabled(true)
      assert.deepEqual(active, ["read", "ask_user"], "开关打开也不得改动宿主工具")
      b.setAskUserEnabled(false)
      assert.deepEqual(active, ["read", "ask_user"], "开关关闭也不得改动宿主工具")
      assert.equal(b.askUserEnabled, false)
    } finally {
      b.pi = null
      b.clearTimers()
    }
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
  }
})

test("PI_REMOTE_ASK_USER=0 兼容模式：远程可答时 custom 回退，无 viewer 保留原组件", async () => {
  process.env.PI_REMOTE_ASK_USER = "0"
  try {
    const calls = []
    const ui = {
      select: async () => "x",
      confirm: async () => true,
      input: async () => "x",
      editor: async () => "",
      custom: async () => { calls.push("custom"); return "custom-value" },
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      setTitle: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
    }
    const b = new ext.Bridge()
    b.ctx = { hasUI: true, mode: "tui", ui }
    b.roomId = "r"
    b.installDialogTap()
    try {
      const local = await ui.custom(() => ({}), {})
      assert.equal(local, "custom-value", "无 viewer 时原 custom 组件照常运行")
      assert.deepEqual(calls, ["custom"])
      b.dialogGateHasViewers = true
      const remote = await ui.custom(() => ({}), {})
      assert.equal(remote, undefined, "远程可答时回退到 pi-ask-user 的 dialog fallback")
      assert.deepEqual(calls, ["custom"], "原 custom 不再被调用")
    } finally {
      b.uninstallDialogTap()
      b.clearTimers()
    }
    assert.equal(typeof ui.custom, "function", "卸载后恢复原方法")
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
  }
})

test("PI_REMOTE_ASK_USER=0 兼容模式：custom 回退后的 select 可被远程持留作答", async () => {
  process.env.PI_REMOTE_ASK_USER = "0"
  try {
    const frames = []
    const picked = []
    const ui = {
      select: async (title, options) => { picked.push(["select", title, options]); return options[0] },
      confirm: async () => true,
      input: async () => "x",
      editor: async () => "",
      custom: async () => "custom-value",
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      setTitle: () => {},
      setWorkingMessage: () => {},
      setWorkingVisible: () => {},
      setWorkingIndicator: () => {},
      setHiddenThinkingLabel: () => {},
    }
    const b = new ext.Bridge()
    b.emitEvent = (ev) => frames.push(ev)
    b.ctx = { hasUI: true, mode: "tui", ui }
    b.roomId = "r"
    b.dialogGateHasViewers = true
    b.installDialogTap()
    try {
      assert.equal(await ui.custom(() => ({}), {}), undefined)
      const p = ui.select("Pick one", ["A", "B"], {})
      assert.ok(b.dialogActiveId, "select 被持留等远程作答")
      assert.ok(frames.some((f) => f.type === "dialog_open" && f.kind === "select"), "viewer 收到 dialog_open")
      assert.equal(picked.length, 0, "持留时本机不弹窗")
      b.noteDialogAnswer({ aid: "a1", dialogId: b.dialogActiveId, action: "submit", value: "A" })
      assert.equal(await p, "A")
    } finally {
      b.uninstallDialogTap()
      b.clearTimers()
    }
  } finally {
    delete process.env.PI_REMOTE_ASK_USER
  }
})
