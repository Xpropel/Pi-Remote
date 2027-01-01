// Profile settings have one writer on the computer. Pi rooms expose
// runtime preferences and continue to serve their own session commands.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createJiti } from "jiti"
import config from "../deploy/lib/config-bridge.cjs"
import { approvalPolicy, approvalQuery, approvalReceipt, approvalUpdate } from "../deploy/lib/contract.generated.mjs"
import { editProfileFiles } from "../deploy/lib/config-io.cjs"

const { AttachCommandError, validateProfilePatch, applyProfilePatch } = config

function writeProfile(file, patch, { fs: io = fs } = {}) {
  const flat = validateProfilePatch(patch)
  return editProfileFiles([file], io, AttachCommandError, tx => {
    tx.write(file, applyProfilePatch(tx.read(file, "settings.json").data, flat))
    return { applied: { ...flat } }
  })
}


const LOG_PATH = path.join(os.tmpdir(), `pi-remote-settings-write-${process.pid}.log`)
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_TOKEN = ""
const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

const isPosix = process.platform !== "win32"
const isRoot = typeof process.getuid === "function" && process.getuid() === 0
const tempDirs = []
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true })
  for (const file of [LOG_PATH, LOG_PATH + ".old"]) fs.rmSync(file, { force: true })
})

function tempDir(prefix = "pi-remote-settings-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeJson(file, value, mode) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2)
  fs.writeFileSync(file, text, { mode: mode ?? 0o600 })
  if (mode !== undefined && isPosix) fs.chmodSync(file, mode)
  return text
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"))
}

function badArgs(fn) {
  return assert.throws(fn, (e) => {
    assert.equal(e.code, "bad_args", e.message)
    return true
  })
}

/** Override agentDir and restore on cleanup (tests in this file run sequentially). */
function useAgentDir(dir) {
  const previous = process.env.PI_CODING_AGENT_DIR
  process.env.PI_CODING_AGENT_DIR = dir
  return () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
    else process.env.PI_CODING_AGENT_DIR = previous
  }
}

test("settingsFilePath: prefers PI_CODING_AGENT_DIR, expands ~, defaults to ~/.pi/agent; targets settings.json only", () => {
  const home = path.join(os.tmpdir(), "settings-home")
  assert.equal(ext.settingsFilePath({}, home), path.join(home, ".pi", "agent", "settings.json"))
  assert.equal(ext.settingsFilePath({ PI_CODING_AGENT_DIR: "  " }, home), path.join(home, ".pi", "agent", "settings.json"))
  assert.equal(ext.settingsFilePath({ PI_CODING_AGENT_DIR: path.join(os.tmpdir(), "agent-x") }, home), path.join(os.tmpdir(), "agent-x", "settings.json"))
  assert.equal(ext.settingsFilePath({ PI_CODING_AGENT_DIR: "~/agent-y" }, home), path.join(home, "agent-y", "settings.json"))
  assert.equal(ext.settingsFilePath({ PI_CODING_AGENT_DIR: "~" }, home), path.join(home, "settings.json"))
  const fileUrl = pathToFileURL(path.join(os.tmpdir(), "agent-z")).href
  assert.equal(ext.settingsFilePath({ PI_CODING_AGENT_DIR: fileUrl }, home), path.join(os.tmpdir(), "agent-z", "settings.json"))
})

test("nested profile settings produce explicit leaf receipts and support all seven Pi thinking levels", () => {
  const patch = {
    steeringMode: "all",
    followUpMode: "one-at-a-time",
    compaction: { enabled: true, reserveTokens: 0, keepRecentTokens: 16000 },
    hideThinkingBlock: false,
    defaultProjectTrust: "never",
    enableInstallTelemetry: false,
    enableSkillCommands: true,
    images: { blockImages: true, autoResize: false },
    defaultThinkingLevel: "xhigh",
    defaultModel: "step-5-preview",
    defaultProvider: "stepfun",
  }
  const normalized = validateProfilePatch(patch)
  assert.deepEqual({ ...normalized }, {
    steeringMode: "all",
    followUpMode: "one-at-a-time",
    "compaction.enabled": true,
    "compaction.reserveTokens": 0,
    "compaction.keepRecentTokens": 16000,
    hideThinkingBlock: false,
    defaultProjectTrust: "never",
    enableInstallTelemetry: false,
    enableSkillCommands: true,
    "images.blockImages": true,
    "images.autoResize": false,
    defaultThinkingLevel: "xhigh",
    defaultModel: "step-5-preview",
    defaultProvider: "stepfun",
  })
  assert.equal(Object.getPrototypeOf(normalized), null, "normalized result uses null prototype to avoid prototype pollution")

  badArgs(() => validateProfilePatch({ "compaction.enabled": false, "images.blockImages": true }))
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual({ ...validateProfilePatch({ defaultThinkingLevel: level }) }, { defaultThinkingLevel: level })
  }
  for (const mode of ["one-at-a-time", "all"]) {
    assert.deepEqual({ ...validateProfilePatch({ steeringMode: mode, followUpMode: mode }) }, { steeringMode: mode, followUpMode: mode })
  }
  for (const trust of ["ask", "always", "never"]) {
    assert.deepEqual({ ...validateProfilePatch({ defaultProjectTrust: trust }) }, { defaultProjectTrust: trust })
  }
  for (const n of [0, 1, 16384, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual({ ...validateProfilePatch({ compaction: { reserveTokens: n, keepRecentTokens: n } }) },
      { "compaction.reserveTokens": n, "compaction.keepRecentTokens": n })
  }
})

test("profile rejects wrappers, dotted keys, unsupported fields, unsound shapes and partial model pairs", () => {
  for (const patch of [
    null, [], "x", 1, {}, { settings: { steeringMode: "all" } }, { patch: { steeringMode: "all" } },
    { theme: "light" }, { terminal: { showImages: true } }, { compaction: { modelOverrides: {} } },
    { "compaction.enabled.extra": true }, { "compaction.modelOverrides": {} }, { "": true },
    { compaction: {} }, { compaction: true }, { images: null },
    { compaction: { enabled: true }, "compaction.enabled": false },
    { defaultModel: "m" }, { defaultProvider: "p" },
  ]) badArgs(() => validateProfilePatch(patch))
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const blocked = { [key]: { polluted: true } }
    badArgs(() => validateProfilePatch(blocked))
    badArgs(() => validateProfilePatch({ packages: [{ source: "npm:pkg", ...blocked }] }))
    badArgs(() => validateProfilePatch({ modelThinkingLevels: { [key]: "high" } }))
  }
  assert.equal({}.polluted, undefined)
  assert.doesNotThrow(() => validateProfilePatch({ defaultModel: "m", defaultProvider: "p" }))
})

function patchOf(field, value) {
  const [top, child] = field.split(".")
  return { [top]: child ? { [child]: value } : value }
}

test("profile checks enum, boolean, number and label boundaries", () => {
  for (const field of ["steeringMode", "followUpMode"]) {
    for (const value of ["one", "all ", "", 1, null]) badArgs(() => validateProfilePatch(patchOf(field, value)))
  }
  for (const field of ["compaction.enabled", "hideThinkingBlock", "enableInstallTelemetry", "enableSkillCommands"]) {
    for (const value of [1, 0, "true", null, {}]) badArgs(() => validateProfilePatch(patchOf(field, value)))
  }
  for (const field of ["images.blockImages", "images.autoResize"]) {
    for (const value of [1, "false", null]) badArgs(() => validateProfilePatch(patchOf(field, value)))
  }
  for (const field of ["compaction.reserveTokens", "compaction.keepRecentTokens"]) {
    for (const value of [-1, 1.5, "10", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      badArgs(() => validateProfilePatch(patchOf(field, value)))
    }
  }
  for (const value of ["sometimes", "ALWAYS", "", 1, null]) {
    badArgs(() => validateProfilePatch({ defaultProjectTrust: value }))
  }
  for (const value of ["none", "HIGH", "", 1]) {
    badArgs(() => validateProfilePatch({ defaultThinkingLevel: value }))
  }
  assert.deepEqual({ ...validateProfilePatch({ defaultThinkingLevel: null }) }, { defaultThinkingLevel: null })
  for (const field of ["defaultModel", "defaultProvider"]) {
    for (const value of ["", "   ", "a".repeat(201), "a\nb", 5, null, {}]) {
      badArgs(() => validateProfilePatch({ defaultModel: "m", defaultProvider: "p", [field]: value }))
    }
  }
})

test("rooms cannot bypass profile writes or expose arbitrary settings", async () => {
  const dir = tempDir()
  const previous = useAgentDir(dir)
  try {
    const bridge = new ext.Bridge()
    bridge.pi = { getSettings: () => ({ localOnly: "private", steeringMode: "all" }) }
    assert.equal("settingsWritePatch" in ext, false)
    for (const command of ["get_settings", "settings_set", "profile.read", "profile.update"]) {
      await assert.rejects(bridge.executeCommand(command, { patch: { steeringMode: "all" } }), { code: "unknown_command" })
    }
    assert.equal(fs.existsSync(path.join(dir, "settings.json")), false)
    const state = await bridge.executeCommand("get_state")
    assert.equal(state.steeringMode, "all")
    assert.equal(JSON.stringify(state).includes("private"), false)
  } finally {
    previous()
  }
})

test("atomicity: fsync / rename / partial tmp write failures leave original intact and clean up tmp", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const before = writeJson(file, { steeringMode: "one-at-a-time", keep: true }, 0o600)

  const failAt = (method, impl) => new Proxy(fs, {
    get(target, prop) {
      if (prop === method) return impl
      const value = target[prop]
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  const cases = [
    ["renameSync", () => { const e = new Error("rename boom"); e.code = "EIO"; throw e; }],
    ["fsyncSync", () => { throw new Error("fsync boom"); }],
    ["chmodSync", () => { throw new Error("chmod boom"); }],
    ["writeFileSync", (fd, data) => { fs.writeSync(fd, String(data).slice(0, 8)); throw new Error("disk full"); }],
  ]
  for (const [method, impl] of cases) {
    assert.throws(() => writeProfile(file, { steeringMode: "all" }, { fs: failAt(method, impl) }),
      (e) => {
        assert.equal(e.code, "internal")
        assert.match(e.message, /original file was not modified/)
        assert.equal(e.message.includes(agentDir), false, "IO errors must not leak absolute paths")
        return true
      }, method)
    assert.equal(fs.readFileSync(file, "utf8"), before, method + " failure keeps original file intact")
    assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-")), [], method + " failure leaves no tmp")
  }
})

test("IO errors return only the error code without leaking file paths or directories", () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  writeJson(file, { steeringMode: "one-at-a-time" }, 0o600)
  const failingFs = new Proxy(fs, {
    get(target, prop) {
      if (prop === "readSync") {
        return () => {
          const e = new Error(`EACCES: permission denied, open '${file}'`)
          e.code = "EACCES"
          throw e
        }
      }
      const value = target[prop]
      return typeof value === "function" ? value.bind(target) : value
    },
  })
  assert.throws(() => writeProfile(file, { steeringMode: "all" }, { fs: failingFs }),
    (e) => {
      assert.equal(e.code, "internal")
      assert.match(e.message, /EACCES/)
      assert.equal(e.message.includes(agentDir), false)
      assert.equal(e.message.includes("settings.json"), false)
      return true
    })
  assert.equal(readJson(file).steeringMode, "one-at-a-time")
})

test("atomic write order: open(wx,0600) -> write -> fsync -> close -> chmod -> rename", () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  writeJson(file, { keep: 1 }, 0o600)
  const calls = []
  const spy = new Proxy(fs, {
    get(target, prop) {
      const value = target[prop]
      if (typeof value !== "function") return value
      const wrapped = (...args) => {
        if (["openSync", "writeFileSync", "fsyncSync", "closeSync", "chmodSync", "renameSync"].includes(prop)) {
          calls.push({ op: prop, args })
        }
        return value.apply(target, args)
      }
      return wrapped
    },
  })
  const result = writeProfile(file, { steeringMode: "all" }, { fs: spy })
  assert.deepEqual(result.applied, { steeringMode: "all" })
  const ops = calls.filter((c) => c.op !== "openSync" || !String(c.args[0]).startsWith(agentDir + path.sep + "."))
  const main = calls.filter((c) => c.op !== "openSync" || String(c.args[0]).includes("settings.json.tmp-") || c.args[0] === agentDir)
  const seq = main.map((c) => c.op)
  assert.ok(seq.indexOf("writeFileSync") < seq.indexOf("fsyncSync"), "write before fsync")
  assert.ok(seq.indexOf("fsyncSync") < seq.indexOf("renameSync"), "fsync before rename")
  assert.ok(seq.indexOf("chmodSync") < seq.indexOf("renameSync"), "chmod before rename")
  const tmpOpen = calls.find((c) => c.op === "openSync" && String(c.args[0]).includes(".settings.json.tmp-"))
  assert.ok(tmpOpen, "writes to same-directory .tmp")
  assert.equal(tmpOpen.args[1], "wx", "tmp uses wx to prevent collisions")
  assert.equal(tmpOpen.args[2], 0o600, "tmp is created with mode 0600")
  assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-")), [])
  void ops
})

test("write failure keeps old file intact (real read-only directory)", { skip: !isPosix || isRoot }, async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const before = writeJson(file, { steeringMode: "one-at-a-time" }, 0o600)
  fs.chmodSync(agentDir, 0o500)
  try {
    assert.throws(() => writeProfile(file, { steeringMode: "all" }), { code: "internal" })
    assert.equal(fs.readFileSync(file, "utf8"), before)
    assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-")), [])
  } finally {
    fs.chmodSync(agentDir, 0o700)
  }
})

test("RPC_UNSUPPORTED messages point to profile.update and keep retry unexposed", async () => {
  const bridge = new ext.Bridge()
  await assert.rejects(bridge.executeCommand("set_steering_mode", { mode: "all" }),
    (e) => e.code === "unsupported" && /profile\.update/.test(e.message) && /steeringMode/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_follow_up_mode", { mode: "all" }),
    (e) => e.code === "unsupported" && /profile\.update/.test(e.message) && /followUpMode/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_auto_compaction", { enabled: true }),
    (e) => e.code === "unsupported" && /profile\.update/.test(e.message) && /compaction\.enabled/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_auto_retry", { enabled: true }),
    (e) => e.code === "unsupported" && /retry\.enabled/.test(e.message))
})

test("a room cannot read stored provider credentials, discover or mutate the device model catalog", async () => {
  const dir = tempDir()
  const file = path.join(dir, "models.json")
  const before = writeJson(file, { providers: { example: { models: [{ id: "one" }] } } })
  const restore = useAgentDir(dir)
  try {
    const room = new ext.Bridge()
    const commands = [
      "get_models_config", "get_provider_auth", "fetch_provider_models", "upsert_model_provider",
      "delete_model_provider", "upsert_provider_model", "upsert_provider_models", "delete_provider_model",
      "models.list", "models.providers", "models.update", "models.discover",
    ]
    for (const command of commands) {
      await assert.rejects(room.executeCommand(command, { provider: "example", model: { id: "one" } }), { code: "unknown_command" })
    }
    assert.equal(fs.readFileSync(file, "utf8"), before)
    assert.equal(fs.existsSync(path.join(dir, "auth.json")), false)
  } finally {
    restore()
  }
})

test("room model preferences follow the current profile and trusted project independently of mtime", async () => {
  const dir = tempDir()
  const cwd = tempDir()
  const global = path.join(dir, "settings.json")
  const local = path.join(cwd, ".pi", "settings.json")
  fs.mkdirSync(path.dirname(local))
  const restore = useAgentDir(dir)
  try {
    const pi = { getSettings: () => ({ defaultProvider: "runtime", defaultModel: "old" }) }
    const room = trusted => {
      const bridge = new ext.Bridge()
      bridge.ctx = { cwd, isProjectTrusted: () => trusted }
      bridge.pi = pi
      return bridge
    }
    const a = room(true)
    const b = room(false)
    writeJson(global, { defaultProvider: "saved", defaultModel: "one", defaultThinkingLevel: "low",
      modelThinkingLevels: { "saved/one": "low", "project/p": "medium" } })
    writeJson(local, { defaultProvider: "project", defaultModel: "p", modelThinkingLevels: { "project/p": "high" } })
    assert.deepEqual(a.cmdGetModels().defaultModel, { provider: "project", id: "p" })
    assert.deepEqual(a.cmdGetModels().modelThinkingLevels, { "saved/one": "low", "project/p": "high" })
    assert.deepEqual(b.cmdGetModels().defaultModel, { provider: "saved", id: "one" })
    assert.equal(a.cmdGetModels().defaultThinkingLevel, "low")
    writeJson(global, { defaultProvider: "new", defaultModel: "two" })
    fs.utimesSync(global, new Date(1000), new Date(1000))
    assert.deepEqual(a.cmdGetModels().defaultModel, { provider: "project", id: "p" })
    assert.deepEqual(b.cmdGetModels().defaultModel, { provider: "new", id: "two" })
    assert.equal(a.cmdGetModels().defaultThinkingLevel, undefined)
    fs.unlinkSync(local)
    assert.deepEqual(a.cmdGetModels().defaultModel, b.cmdGetModels().defaultModel)
    assert.equal(pi.getSettings().defaultModel, "old")
  } finally {
    restore()
  }
})

test("Bridge approval policy commands (get/set_approval_policy) and checkToolCallApproval runtime enforcement", async () => {
  const ws = tempDir()
  const outside = tempDir()
  const bridge = new ext.Bridge()
  bridge.approvalGateEnabled = false
  bridge.pi = {
    getAllTools: () => [
      { name: "read", annotations: { readOnlyHint: true } },
      { name: "write", annotations: { readOnlyHint: false, destructiveHint: true } },
      { name: "bash", annotations: { readOnlyHint: false, destructiveHint: true } },
    ],
  }
  const ctxNoUi = { cwd: ws, hasUI: false }

  // 1. Default policy
  const initial = await bridge.executeCommand("get_approval_policy", {})
  assert.ok(approvalPolicy.is(initial))
  assert.deepEqual(initial, { revision: initial.revision, scope: "workspace", allowlist: [] })

  // 2. read-only allows read-only tools and blocks write/exec even when the approval gate master switch is off
  const roRes = await bridge.executeCommand("set_approval_policy", {
    expectedRevision: initial.revision,
    scope: "read-only",
    allowlist: ["git status", "npm test *"],
  })
  assert.ok(approvalReceipt.is(roRes))
  assert.notEqual(roRes.revision, initial.revision)
  assert.deepEqual(roRes, {
    ok: true, revision: roRes.revision,
    scope: "read-only",
    allowlist: ["git status", "npm test *"],
  })
  assert.equal(await bridge.checkToolCallApproval({ toolName: "read", input: { path: "README.md" } }, ctxNoUi), undefined)
  const roBlockWrite = await bridge.checkToolCallApproval({ toolName: "write", input: { path: "a.txt" } }, ctxNoUi)
  assert.equal(roBlockWrite?.block, true)
  const roBlockBash = await bridge.checkToolCallApproval({ toolName: "bash", input: { command: "git status" } }, ctxNoUi)
  assert.equal(roBlockBash?.block, true, "bash stays blocked under read-only")

  // 3. workspace allows writes inside cwd and fails closed on escapes
  const workspace = await bridge.executeCommand("set_approval_policy", {
    expectedRevision: roRes.revision, scope: "workspace", allowlist: roRes.allowlist,
  })
  assert.equal(
    await bridge.checkToolCallApproval({ toolName: "write", input: { path: path.join(ws, "ok.txt") } }, ctxNoUi),
    undefined,
  )
  const wsBlockRel = await bridge.checkToolCallApproval({ toolName: "write", input: { path: "../escape.txt" } }, ctxNoUi)
  assert.equal(wsBlockRel?.block, true, "relative path escaping cwd must be blocked")
  const wsBlockAbs = await bridge.checkToolCallApproval(
    { toolName: "edit", input: { path: path.join(outside, "evil.txt") } },
    ctxNoUi,
  )
  assert.equal(wsBlockAbs?.block, true, "absolute path outside workspace must fail closed")

  // 4. With approval gate enabled: allowlist permits matching single commands only; shell chaining bypasses remain blocked
  bridge.approvalGateEnabled = true
  bridge.approvalGateTier = "high-risk"
  assert.equal(
    await bridge.checkToolCallApproval({ toolName: "bash", input: { command: "git status" } }, ctxNoUi),
    undefined,
  )
  assert.equal(
    await bridge.checkToolCallApproval({ toolName: "bash", input: { command: "npm test -- --grep foo" } }, ctxNoUi),
    undefined,
  )
  for (const bypass of [
    "git status && rm -rf /",
    "git status; whoami",
    "git status | cat",
    "git status\nwhoami",
    "ls -la",
  ]) {
    const blocked = await bridge.checkToolCallApproval({ toolName: "bash", input: { command: bypass } }, ctxNoUi)
    assert.equal(blocked?.block, true, `must block bypass or unauthorized command: ${bypass}`)
  }

  // 5. full allows writes outside workspace (when gate is off) and rejects invalid scopes
  bridge.approvalGateEnabled = false
  const full = await bridge.executeCommand("set_approval_policy", {
    expectedRevision: workspace.revision, scope: "full", allowlist: workspace.allowlist,
  })
  assert.equal(
    await bridge.checkToolCallApproval({ toolName: "write", input: { path: path.join(outside, "ok.txt") } }, ctxNoUi),
    undefined,
  )
  await assert.rejects(
    () => bridge.executeCommand("set_approval_policy", {
      expectedRevision: full.revision, scope: "invalid-scope", allowlist: full.allowlist,
    }),
    (e) => e.code === "bad_args",
  )
})

function readApprovals(bridge) {
  return bridge.executeCommand("get_approval_policy", {})
}

function saveApprovals(bridge, current, scope, allowlist) {
  const args = { expectedRevision: current.revision, scope, allowlist }
  assert.ok(approvalUpdate.is(args))
  return bridge.executeCommand("set_approval_policy", args)
}

test("approval policy validates the whole reviewed change before publishing either field", async () => {
  const bridge = new ext.Bridge()
  const first = await readApprovals(bridge)
  const state = await saveApprovals(bridge, first, "read-only", ["Sample rule"])
  assert.ok(approvalReceipt.is(state))
  const expected = { revision: state.revision, scope: "read-only", allowlist: ["Sample rule"] }
  const valid = { expectedRevision: state.revision, scope: "workspace", allowlist: [] }
  for (const args of [null, [], { unknown: true }, { scope: state.scope }]) {
    assert.equal(approvalQuery.is(args), false)
    await assert.rejects(() => bridge.executeCommand("get_approval_policy", args), err => err.code === "bad_args")
  }
  const badLists = [
    {}, [123], [""], ["bad\nentry"], ["a".repeat(161)], Array.from({ length: 65 }, (_, i) => "rule " + i),
    ["same", "same"], [" leading"], ["trailing "], ["line\u2028break"], ["a\u0085b"], ["a\u009fb"],
  ]
  for (const args of [
    { scope: "workspace", allowlist: [] }, { ...valid, extra: false }, { ...valid, expectedRevision: "A".repeat(32) },
    { expectedRevision: state.revision, scope: "workspace" }, { expectedRevision: state.revision, allowlist: [] },
    { ...valid, scope: "other" }, ...badLists.map(allowlist => ({ ...valid, allowlist })),
  ]) {
    assert.equal(approvalUpdate.is(args), false)
    await assert.rejects(() => bridge.executeCommand("set_approval_policy", args), err => err.code === "bad_args")
    assert.deepEqual(await readApprovals(bridge), expected)
  }
})

test("approval policy changes only on explicit save and concurrent reviewers cannot overwrite a newer policy", async () => {
  const bridge = new ext.Bridge()
  const a = await readApprovals(bridge)
  const b = await readApprovals(bridge)
  assert.ok(approvalPolicy.is(a))
  assert.deepEqual(a, b)
  assert.notEqual((await readApprovals(new ext.Bridge())).revision, a.revision)
  const rules = ["Sample one", "示例二"]
  const [success, conflict] = await Promise.allSettled([
    saveApprovals(bridge, a, "read-only", rules),
    saveApprovals(bridge, b, "workspace", []),
  ])
  assert.equal(success.status, "fulfilled")
  assert.equal(conflict.status, "rejected")
  assert.equal(conflict.reason.code, "revision_conflict")
  const saved = success.value
  assert.ok(approvalReceipt.is(saved))
  assert.notEqual(saved.revision, a.revision)
  rules.pop()
  saved.allowlist.push("Changed copy")
  const expected = { revision: saved.revision, scope: "read-only", allowlist: ["Sample one", "示例二"] }
  const fresh = await readApprovals(bridge)
  assert.deepEqual(fresh, expected)
  fresh.allowlist.length = 0
  assert.deepEqual(await readApprovals(bridge), expected)
  const same = await saveApprovals(bridge, expected, expected.scope, expected.allowlist)
  assert.deepEqual(same, { ok: true, ...expected })
  const changed = await saveApprovals(bridge, same, expected.scope, [])
  assert.notEqual(changed.revision, expected.revision)
  assert.ok(approvalReceipt.is(changed))
})

test("approval policy keeps same-room decisions and starts each other session without temporary exemptions", async () => {
  const bridge = new ext.Bridge()
  const cwd = tempDir()
  // Only local state transitions are exercised. No connection or tools.
  for (const method of ["requestSync", "pushUsage", "noteSessionBound", "syncAskUserActivation"]) bridge[method] = () => {}
  const bind = id => {
    bridge.bindSession({ cwd, hasUI: false, sessionManager: { getSessionId: () => id, getCwd: () => cwd } })
    assert.equal(bridge.roomId, id)
  }
  bind("session-one")
  const first = await readApprovals(bridge)
  const elevated = await saveApprovals(bridge, first, "full", ["Sample decision"])
  bridge.approvalSessionAllow.add("sample")
  bind("session-one")
  assert.deepEqual(await readApprovals(bridge), {
    revision: elevated.revision, scope: "full", allowlist: ["Sample decision"],
  })
  assert.equal(bridge.approvalSessionAllow.size, 1)
  bind("session-two")
  const second = await readApprovals(bridge)
  assert.deepEqual(second, { revision: second.revision, scope: "workspace", allowlist: [] })
  assert.notEqual(second.revision, elevated.revision)
  assert.equal(bridge.approvalSessionAllow.size, 0)
  bind("session-one")
  const back = await readApprovals(bridge)
  assert.notEqual(back.revision, second.revision)
  assert.notEqual(back.revision, elevated.revision)
  await assert.rejects(() => saveApprovals(bridge, elevated, "workspace", []), err => err.code === "revision_conflict")
  const limited = await saveApprovals(bridge, back, "read-only", ["Sample rule"])
  bind("session-three")
  const third = await readApprovals(bridge)
  assert.deepEqual(third, { revision: third.revision, scope: "read-only", allowlist: [] })
  assert.notEqual(third.revision, limited.revision)
})
