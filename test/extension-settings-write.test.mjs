// settings_set write bridge: allowlist validation, atomic writes to global agentDir, 0600 mode,
// non-destructive failures, honest restartRequired; also regresses read-only redaction in get_settings.
// Never touches real ~/.pi at runtime: all write tests use a temporary PI_CODING_AGENT_DIR.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { createJiti } from "jiti"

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

function badArgs(fn, pattern) {
  return assert.throws(fn, (e) => {
    assert.equal(e.code, "bad_args", e.message)
    if (pattern) assert.match(e.message, pattern)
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

test("allowlist: normalizes all allowed fields (nested + dotted) to flat dotted keys; accepts all seven thinking levels", () => {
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
    defaultModel: "  step-5-preview  ",
    defaultProvider: " stepfun ",
  }
  const normalized = ext.validateSettingsPatch(patch)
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

  assert.deepEqual({ ...ext.validateSettingsPatch({ "compaction.enabled": false, "images.blockImages": true }) },
    { "compaction.enabled": false, "images.blockImages": true })
  for (const level of ext.SETTINGS_THINKING_LEVELS) {
    assert.deepEqual({ ...ext.validateSettingsPatch({ defaultThinkingLevel: level }) }, { defaultThinkingLevel: level })
  }
  for (const mode of ["one-at-a-time", "all"]) {
    assert.deepEqual({ ...ext.validateSettingsPatch({ steeringMode: mode, followUpMode: mode }) }, { steeringMode: mode, followUpMode: mode })
  }
  for (const trust of ["ask", "always", "never"]) {
    assert.deepEqual({ ...ext.validateSettingsPatch({ defaultProjectTrust: trust }) }, { defaultProjectTrust: trust })
  }
  for (const n of [0, 1, 16384, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual({ ...ext.validateSettingsPatch({ compaction: { reserveTokens: n, keepRecentTokens: n } }) },
      { "compaction.reserveTokens": n, "compaction.keepRecentTokens": n })
  }
})

test("allowlist rejections: unknown fields (nested/dotted), prototype keys, empty patches, duplicates, unpaired model/provider", () => {
  for (const [patch, pattern] of [
    [{ theme: "light" }, /theme/],
    [{ terminal: { showImages: true } }, /terminal/],
    [{ compaction: { modelOverrides: {} } }, /compaction\.modelOverrides/],
    [{ "compaction.enabled.extra": true }, /compaction\.enabled\.extra/],
    [{ "compaction.modelOverrides": {} }, /compaction\.modelOverrides/],
    [{ "": true }, /is not in the write bridge allowlist/],
  ]) {
    badArgs(() => ext.validateSettingsPatch(patch), pattern)
  }
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const patch = JSON.parse(`{"${key}":{"polluted":true}}`)
    badArgs(() => ext.validateSettingsPatch(patch), new RegExp(key))
  }
  assert.equal({}.polluted, undefined, "prototype must not be polluted by patch")

  badArgs(() => ext.validateSettingsPatch(null), /settings object/)
  badArgs(() => ext.validateSettingsPatch([]), /settings object/)
  badArgs(() => ext.validateSettingsPatch("x"), /settings object/)
  badArgs(() => ext.validateSettingsPatch(1), /settings object/)
  badArgs(() => ext.validateSettingsPatch({}), /at least one/)
  badArgs(() => ext.validateSettingsPatch({ compaction: {} }), /cannot be an empty object/)
  badArgs(() => ext.validateSettingsPatch({ compaction: true }), /must be an object/)
  badArgs(() => ext.validateSettingsPatch({ images: null }), /must be an object/)
  badArgs(() => ext.validateSettingsPatch({ compaction: { enabled: true }, "compaction.enabled": false }), /duplicated/)
  badArgs(() => ext.validateSettingsPatch({ defaultModel: "m" }), /provided together/)
  badArgs(() => ext.validateSettingsPatch({ defaultProvider: "p" }), /provided together/)
  assert.doesNotThrow(() => ext.validateSettingsPatch({ defaultModel: "m", defaultProvider: "p" }))
})

test("type/range validation matches pi 1.3 schema: enums, booleans, non-negative safe integers, strings", () => {
  for (const field of ["steeringMode", "followUpMode"]) {
    for (const value of ["one", "all ", "", 1, null]) badArgs(() => ext.validateSettingsPatch({ [field]: value }), new RegExp(field))
  }
  for (const field of ["compaction.enabled", "hideThinkingBlock", "enableInstallTelemetry", "enableSkillCommands"]) {
    for (const value of [1, 0, "true", null, {}]) badArgs(() => ext.validateSettingsPatch({ [field]: value }), new RegExp(field.replace(".", "\\.")))
  }
  for (const field of ["images.blockImages", "images.autoResize"]) {
    for (const value of [1, "false", null]) badArgs(() => ext.validateSettingsPatch({ [field]: value }), new RegExp(field.replace(".", "\\.")))
  }
  for (const field of ["compaction.reserveTokens", "compaction.keepRecentTokens"]) {
    for (const value of [-1, 1.5, "10", null, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      badArgs(() => ext.validateSettingsPatch({ [field]: value }), new RegExp(field.replace(".", "\\.")))
    }
  }
  for (const value of ["sometimes", "ALWAYS", "", 1, null]) {
    badArgs(() => ext.validateSettingsPatch({ defaultProjectTrust: value }), /defaultProjectTrust/)
  }
  for (const value of ["none", "HIGH", "", 1]) {
    badArgs(() => ext.validateSettingsPatch({ defaultThinkingLevel: value }), /defaultThinkingLevel/)
  }
  assert.deepEqual({ ...ext.validateSettingsPatch({ defaultThinkingLevel: null }) }, { defaultThinkingLevel: null })
  for (const field of ["defaultModel", "defaultProvider"]) {
    for (const value of ["", "   ", "a".repeat(201), "a\nb", 5, null, {}]) {
      badArgs(() => ext.validateSettingsPatch({ defaultModel: "m", defaultProvider: "p", [field]: value }), new RegExp(field))
    }
  }
})

test("settings_set valid write: preserves unknown keys, enforces 0600, returns only applied/restartRequired without leaking path or secret", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const existing = {
    defaultProvider: "old-provider",
    defaultModel: "old-model",
    apiKey: "sk-should-never-appear",
    compaction: { reserveTokens: 1000, modelOverrides: { "p/m": { reserveTokens: 5 } } },
    packages: ["npm:pi-subagents"],
  }
  writeJson(file, existing, 0o644)
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    bridge.pi = { getSettings: () => ({ steeringMode: "one-at-a-time", defaultProvider: "old-provider", defaultModel: "old-model" }) }
    const result = await bridge.executeCommand("settings_set", {
      settings: {
        steeringMode: "all",
        compaction: { enabled: false, keepRecentTokens: 123 },
        defaultProvider: "new-provider",
        defaultModel: "new-model",
      },
    })
    assert.equal(result.ok, true)
    assert.equal(result.restartRequired, true)
    assert.match(result.restartReason, /memory/)
    assert.match(result.reloadHint, /restarting/)
    assert.deepEqual(result.applied, {
      steeringMode: "all",
      "compaction.enabled": false,
      "compaction.keepRecentTokens": 123,
      defaultProvider: "new-provider",
      defaultModel: "new-model",
    })

    const wire = JSON.stringify(result)
    assert.equal(wire.includes(agentDir), false, "must not return path")
    assert.equal(wire.includes("sk-should-never-appear"), false, "must not return secret")
    assert.equal("settings" in result, false, "must not return full settings")
    assert.equal("path" in result, false)

    const saved = readJson(file)
    assert.equal(saved.apiKey, "sk-should-never-appear", "unrelated keys in file remain intact")
    assert.equal(saved.compaction.reserveTokens, 1000, "untouched nested fields remain intact")
    assert.deepEqual(saved.compaction.modelOverrides, existing.compaction.modelOverrides)
    assert.equal(saved.compaction.enabled, false)
    assert.equal(saved.compaction.keepRecentTokens, 123)
    assert.equal(saved.steeringMode, "all")
    assert.equal(saved.defaultProvider, "new-provider")
    assert.equal(saved.defaultModel, "new-model")
    assert.deepEqual(saved.packages, ["npm:pi-subagents"])

    if (isPosix) assert.equal(fs.statSync(file).mode & 0o777, 0o600, "tightens existing 0644 file to 0600 after write")
    assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-")), [], "leaves no temp files")

    // Writing to disk does not pretend to hot-reload: live getSettings keeps old values and asks for restart
    assert.equal(bridge.cmdGetSettings().settings.steeringMode, "one-at-a-time")
    assert.equal(bridge.cmdGetSettings().settings.defaultProvider, "old-provider")
  } finally {
    restore()
  }
})

test("settings_set command frame: command_result returns applied/restartRequired; bad_args frame skips writing", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    bridge.connected = true
    bridge.roomId = "r1"
    const sent = []
    bridge.ws = { bufferedAmount: 0, send: (s) => sent.push(JSON.parse(s)), close() {} }
    bridge.runCommand({ id: "s1", room: "r1", command: "settings_set", args: { settings: { steeringMode: "all" } }, timeoutMs: 5000 })
    const waitFor = async (id) => {
      const deadline = Date.now() + 2000
      while (!sent.some((f) => f.type === "command_result" && f.id === id) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      return sent.find((f) => f.type === "command_result" && f.id === id)
    }
    const ok = await waitFor("s1")
    assert.equal(ok.ok, true)
    assert.deepEqual(ok.data.applied, { steeringMode: "all" })
    assert.equal(ok.data.restartRequired, true)
    assert.equal(JSON.stringify(ok).includes(agentDir), false, "command frame must not return path")
    assert.equal(readJson(file).steeringMode, "all")

    const before = fs.readFileSync(file, "utf8")
    bridge.runCommand({ id: "s2", room: "r1", command: "settings_set", args: { settings: { theme: "light" } }, timeoutMs: 5000 })
    const bad = await waitFor("s2")
    assert.equal(bad.ok, false)
    assert.equal(bad.code, "bad_args")
    assert.equal(fs.readFileSync(file, "utf8"), before)
  } finally {
    restore()
  }
})

test("settings_set new file: dir/file permissions 0700/0600; empty and BOM files treated as empty settings", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    const result = await bridge.executeCommand("settings_set", { settings: { hideThinkingBlock: true } })
    assert.deepEqual(result.applied, { hideThinkingBlock: true })
    assert.equal(readJson(file).hideThinkingBlock, true)
    if (isPosix) {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600)
      assert.equal(fs.statSync(agentDir).mode & 0o777, 0o700)
    }
    fs.writeFileSync(file, "")
    await bridge.executeCommand("settings_set", { settings: { "images.autoResize": false } })
    assert.equal(readJson(file)["images"].autoResize, false)
    fs.writeFileSync(file, "\uFEFF" + JSON.stringify({ images: { blockImages: true } }))
    await bridge.executeCommand("settings_set", { settings: { enableSkillCommands: true } })
    const saved = readJson(file)
    assert.equal(saved.enableSkillCommands, true)
    assert.equal(saved.images.blockImages, true)
  } finally {
    restore()
  }
})

test("settings_set arg wrappers: accepts settings, patch, or flat args; rejects both wrappers, non-objects, and empty args", async () => {
  const agentDir = tempDir()
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    assert.deepEqual((await bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } })).applied, { steeringMode: "all" })
    assert.deepEqual((await bridge.executeCommand("settings_set", { patch: { followUpMode: "all" } })).applied, { followUpMode: "all" })
    assert.deepEqual((await bridge.executeCommand("settings_set", { hideThinkingBlock: true })).applied, { hideThinkingBlock: true })
    await assert.rejects(bridge.executeCommand("settings_set"), (e) => e.code === "bad_args")
    await assert.rejects(bridge.executeCommand("settings_set", null), (e) => e.code === "bad_args")
    await assert.rejects(bridge.executeCommand("settings_set", { settings: [] }), (e) => e.code === "bad_args")
    await assert.rejects(bridge.executeCommand("settings_set", { settings: { steeringMode: "all" }, patch: { steeringMode: "all" } }),
      (e) => e.code === "bad_args" && /cannot include both/.test(e.message))
  } finally {
    restore()
  }
})

test("unknown/invalid fields, bad JSON, non-object root, non-object nested: rejects and leaves original file byte-identical", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    const cases = [
      [{ settings: { theme: "light" } }, "bad_args"],
      [{ settings: { compaction: { modelOverrides: {} } } }, "bad_args"],
      [{ settings: { steeringMode: "steer" } }, "bad_args"],
      [{ settings: { defaultModel: "m" } }, "bad_args"],
    ]
    for (const [args, code] of cases) {
      const before = writeJson(file, { keep: "me", compaction: { reserveTokens: 7 } }, 0o644)
      const beforeMode = fs.statSync(file).mode & 0o777
      await assert.rejects(bridge.executeCommand("settings_set", args), (e) => e.code === code)
      assert.equal(fs.readFileSync(file, "utf8"), before, "file contents unchanged on rejection")
      assert.equal(fs.statSync(file).mode & 0o777, beforeMode, "file permissions unchanged on rejection")
    }

    for (const bad of ["{\"theme\":", "[]", "null", "\"x\"", "42"]) {
      const before = writeJson(file, bad, 0o644)
      await assert.rejects(bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } }),
        (e) => e.code === "internal" && /skipped writing/.test(e.message))
      assert.equal(fs.readFileSync(file, "utf8"), before)
    }

    const nonObjectNested = writeJson(file, { compaction: "not-an-object", images: [] }, 0o644)
    await assert.rejects(bridge.executeCommand("settings_set", { settings: { compaction: { enabled: true } } }),
      (e) => e.code === "internal" && /compaction is not an object/.test(e.message))
    assert.equal(fs.readFileSync(file, "utf8"), nonObjectNested)

    const tooBig = "{\"x\":\"" + "a".repeat(1024 * 1024 + 10) + "\"}"
    writeJson(file, tooBig, 0o644)
    await assert.rejects(bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } }),
      (e) => e.code === "internal" && /too large/.test(e.message))
    assert.equal(fs.readFileSync(file, "utf8"), tooBig)
  } finally {
    restore()
  }
})

test("symlink settings.json refuses write and leaves link and target intact", { skip: !isPosix }, async () => {
  const agentDir = tempDir()
  const targetDir = tempDir()
  const target = path.join(targetDir, "real-settings.json")
  const link = path.join(agentDir, "settings.json")
  const before = writeJson(target, { steeringMode: "one-at-a-time" }, 0o600)
  fs.symlinkSync(target, link)
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    await assert.rejects(bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } }),
      (e) => e.code === "internal" && /symlink/.test(e.message))
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true)
    assert.equal(fs.readFileSync(target, "utf8"), before)
  } finally {
    restore()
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
    assert.throws(() => ext.settingsWritePatch(file, { steeringMode: "all" }, { fs: failAt(method, impl) }),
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
      if (prop === "readFileSync") {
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
  assert.throws(() => ext.settingsWritePatch(file, { steeringMode: "all" }, { fs: failingFs }),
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
  const result = ext.settingsWritePatch(file, { steeringMode: "all" }, { fs: spy })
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
  const restore = useAgentDir(agentDir)
  fs.chmodSync(agentDir, 0o500)
  try {
    const bridge = new ext.Bridge()
    await assert.rejects(bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } }),
      (e) => e.code === "internal")
    assert.equal(fs.readFileSync(file, "utf8"), before)
    assert.deepEqual(fs.readdirSync(agentDir).filter((name) => name.includes(".tmp-")), [])
  } finally {
    fs.chmodSync(agentDir, 0o700)
    restore()
  }
})

test("writes only to global agentDir and never creates project-local .pi/settings.json", async () => {
  const agentDir = tempDir()
  const projectDir = tempDir("pi-remote-project-")
  const previousCwd = process.cwd()
  const restore = useAgentDir(agentDir)
  process.chdir(projectDir)
  try {
    const bridge = new ext.Bridge()
    await bridge.executeCommand("settings_set", { settings: { enableInstallTelemetry: false } })
    assert.equal(fs.existsSync(path.join(projectDir, ".pi", "settings.json")), false, "does not write project-local settings")
    assert.equal(readJson(path.join(agentDir, "settings.json")).enableInstallTelemetry, false)
  } finally {
    process.chdir(previousCwd)
    restore()
  }
})

test("get_settings behavior preserved: read-only + redacts secrets; settings_set does not pretend to hot-reload", async () => {
  const bridge = new ext.Bridge()
  bridge.pi = {
    getSettings: () => ({
      apiKey: "sk-live-secret",
      refresh_token: "rt-live",
      maxTokens: 42,
      compaction: { reserveTokens: 1234 },
    }),
  }
  const got = await bridge.executeCommand("get_settings")
  assert.equal(got.settings.apiKey, "***")
  assert.equal(got.settings.refresh_token, "***")
  assert.equal(got.settings.maxTokens, 42, "maxTokens is not masked by token$ rule")
  assert.equal(got.settings.compaction.reserveTokens, 1234)

  const agentDir = tempDir()
  const restore = useAgentDir(agentDir)
  try {
    const written = await bridge.executeCommand("settings_set", { settings: { steeringMode: "all" } })
    assert.equal(written.restartRequired, true)
    assert.equal("sk-live-secret" in written, false)
    assert.equal(bridge.cmdGetSettings().settings.steeringMode, undefined, "in-memory settings of running pi are unchanged")
  } finally {
    restore()
  }
})

test("RPC_UNSUPPORTED messages point to settings_set and keep retry unexposed", async () => {
  const bridge = new ext.Bridge()
  await assert.rejects(bridge.executeCommand("set_steering_mode", { mode: "all" }),
    (e) => e.code === "unsupported" && /settings_set/.test(e.message) && /steeringMode/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_follow_up_mode", { mode: "all" }),
    (e) => e.code === "unsupported" && /settings_set/.test(e.message) && /followUpMode/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_auto_compaction", { enabled: true }),
    (e) => e.code === "unsupported" && /settings_set/.test(e.message) && /compaction\.enabled/.test(e.message))
  await assert.rejects(bridge.executeCommand("set_auto_retry", { enabled: true }),
    (e) => e.code === "unsupported" && /retry\.enabled/.test(e.message))
})

test("upsert_provider_model: edit preserves omitted baseUrl/input and clears only on explicit empty string", async () => {
  const agentDir = tempDir()
  const modelsPath = path.join(agentDir, "models.json")
  writeJson(modelsPath, {
    providers: {
      deepseek: {
        models: [
          {
            id: "deepseek-v4.1-flash-1017",
            name: "DeepSeek V4.1 Flash 1017",
            baseUrl: "https://39api.cn",
            api: "openai-completions",
            reasoning: true,
            input: ["text", "image"],
          },
        ],
      },
    },
  })
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    // 1. Omitting baseUrl and input must preserve existing values
    await bridge.executeCommand("upsert_provider_model", {
      provider: "deepseek",
      originalId: "deepseek-v4.1-flash-1017",
      model: { id: "deepseek-v4.1-flash-1017", reasoning: false },
    })
    let saved = readJson(modelsPath).providers.deepseek.models[0]
    assert.equal(saved.baseUrl, "https://39api.cn")
    assert.equal(saved.api, "openai-completions")
    assert.deepEqual(saved.input, ["text", "image"])
    assert.equal(saved.reasoning, false)

    // 2. Update input and explicitly clear baseUrl/name
    await bridge.executeCommand("upsert_provider_model", {
      provider: "deepseek",
      originalId: "deepseek-v4.1-flash-1017",
      model: {
        id: "deepseek-v4.1-flash-1017",
        baseUrl: "",
        name: "",
        input: ["text"],
        reasoning: true,
      },
    })
    saved = readJson(modelsPath).providers.deepseek.models[0]
    assert.equal("baseUrl" in saved, false)
    assert.equal("name" in saved, false)
    assert.deepEqual(saved.input, ["text"])
    assert.equal(saved.reasoning, true)
  } finally {
    restore()
  }
})

test("Bridge settings_set updating defaultProvider/defaultModel makes cmdGetModels return new default while cmdGetSettings keeps memory snapshot", async () => {
  const agentDir = tempDir()
  writeJson(path.join(agentDir, "models.json"), {
    providers: {
      deepseek: {
        models: [{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", baseUrl: "https://39api.cn" }],
      },
    },
  })
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    bridge.pi = { getSettings: () => ({ steeringMode: "one-at-a-time" }) }
    bridge.ctx = {
      modelRegistry: {
        getAll: () => [{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", provider: "deepseek", reasoning: true }],
        getAvailable: () => [{ id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017", provider: "deepseek", reasoning: true }],
      },
    }
    assert.equal("defaultModel" in bridge.cmdGetModels(), false)

    await bridge.executeCommand("settings_set", {
      settings: { defaultProvider: "deepseek", defaultModel: "deepseek-v4.1-flash-1017" },
    })
    assert.deepEqual(bridge.cmdGetModels().defaultModel, {
      provider: "deepseek",
      id: "deepseek-v4.1-flash-1017",
    })
    assert.equal(bridge.cmdGetSettings().settings.defaultModel, undefined)
  } finally {
    restore()
  }
})

const { createRequire: createNodeRequire } = await import("node:module")
const { attachWriteSettingsPatch } = createNodeRequire(import.meta.url)("../deploy/attach.cjs")

test("settings_set and attachWriteSettingsPatch match on skills/prompts/extensions/packages read/write, deletion, and validation", async () => {
  const agentDir = tempDir()
  const file = path.join(agentDir, "settings.json")
  writeJson(file, { keepUnknown: true }, 0o644)
  const restore = useAgentDir(agentDir)
  try {
    const bridge = new ext.Bridge()
    bridge.pi = { getSettings: () => ({ skills: ["running-only"] }) }

    const resBridge = await bridge.executeCommand("settings_set", {
      settings: {
        skills: ["  ~/my-skill  ", "skills/a", "skills/a"],
        prompts: [" prompts/review.md "],
        extensions: ["./ext/local.ts"],
        packages: [
          " npm:pi-foo ",
          "npm:pi-foo",
          { source: " npm:pi-bar ", skills: [" s1 ", "s1"], extensions: [] },
        ],
      },
    })
    assert.equal(resBridge.ok, true)
    assert.deepEqual(resBridge.applied.skills, ["~/my-skill", "skills/a"])
    assert.deepEqual(resBridge.applied.prompts, ["prompts/review.md"])
    assert.deepEqual(resBridge.applied.extensions, ["./ext/local.ts"])
    assert.deepEqual(resBridge.applied.packages, [
      "npm:pi-foo",
      { source: "npm:pi-bar", skills: ["s1"], extensions: [] },
    ])
    assert.deepEqual(bridge.cmdGetSettings().settings.skills, ["running-only"])

    let saved = readJson(file)
    assert.equal(saved.keepUnknown, true)
    assert.deepEqual(saved.skills, ["~/my-skill", "skills/a"])
    assert.deepEqual(saved.packages, [
      "npm:pi-foo",
      { source: "npm:pi-bar", skills: ["s1"], extensions: [] },
    ])

    // attachWriteSettingsPatch matches Bridge behavior (write first, then pass null to delete)
    const attachWrite = attachWriteSettingsPatch(agentDir, {
      patch: {
        skills: ["  attach/skill  "],
        prompts: null,
      },
    })
    assert.deepEqual(attachWrite.applied, {
      skills: ["attach/skill"],
      prompts: null,
    })
    saved = readJson(file)
    assert.deepEqual(saved.skills, ["attach/skill"])
    assert.equal("prompts" in saved, false, "passing null deletes the field")

    const delBridge = await bridge.executeCommand("settings_set", {
      settings: { skills: null, extensions: null, packages: null },
    })
    assert.equal(delBridge.ok, true)
    saved = readJson(file)
    assert.equal("skills" in saved, false)
    assert.equal("extensions" in saved, false)
    assert.equal("packages" in saved, false)

    // Invalid inputs and prototype pollution keys are rejected on both Bridge and attach sides
    const pollutedPkg = JSON.parse('{"source":"npm:x","__proto__":{"polluted":true}}')
    await assert.rejects(
      () => bridge.executeCommand("settings_set", { settings: { skills: ["   "] } }),
      (e) => e.code === "bad_args",
    )
    await assert.rejects(
      () => bridge.executeCommand("settings_set", { settings: { packages: [pollutedPkg] } }),
      (e) => e.code === "bad_args",
    )
    await assert.rejects(
      () => bridge.executeCommand("settings_set", { settings: { packages: [{ source: "npm:x", constructor: "bad" }] } }),
      (e) => e.code === "bad_args",
    )
    badArgs(() => attachWriteSettingsPatch(agentDir, { patch: { prompts: ["   "] } }))
    badArgs(() => attachWriteSettingsPatch(agentDir, { patch: { packages: [pollutedPkg] } }))
    badArgs(() => attachWriteSettingsPatch(agentDir, { patch: { packages: [{ source: "npm:x", constructor: "bad" }] } }))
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
  assert.deepEqual(await bridge.executeCommand("get_approval_policy", {}), {
    scope: "workspace",
    allowlist: [],
  })

  // 2. read-only allows read-only tools and blocks write/exec even when the approval gate master switch is off
  const roRes = await bridge.executeCommand("set_approval_policy", {
    scope: "read-only",
    allowlist: ["git status", "npm test *"],
  })
  assert.deepEqual(roRes, {
    ok: true,
    scope: "read-only",
    allowlist: ["git status", "npm test *"],
  })
  assert.equal(await bridge.checkToolCallApproval({ toolName: "read", input: { path: "README.md" } }, ctxNoUi), undefined)
  const roBlockWrite = await bridge.checkToolCallApproval({ toolName: "write", input: { path: "a.txt" } }, ctxNoUi)
  assert.equal(roBlockWrite?.block, true)
  const roBlockBash = await bridge.checkToolCallApproval({ toolName: "bash", input: { command: "git status" } }, ctxNoUi)
  assert.equal(roBlockBash?.block, true, "bash stays blocked under read-only")

  // 3. workspace allows writes inside cwd and fails closed on escapes
  await bridge.executeCommand("set_approval_policy", { scope: "workspace" })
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
  await bridge.executeCommand("set_approval_policy", { scope: "full" })
  assert.equal(
    await bridge.checkToolCallApproval({ toolName: "write", input: { path: path.join(outside, "ok.txt") } }, ctxNoUi),
    undefined,
  )
  await assert.rejects(
    () => bridge.executeCommand("set_approval_policy", { scope: "invalid-scope" }),
    (e) => e.code === "bad_args",
  )
})

test("approval policy rejects a malformed combined update without changing the existing scope", async () => {
  const bridge = new ext.Bridge()
  const expected = { scope: "read-only", allowlist: ["git status"] }
  await bridge.executeCommand("set_approval_policy", expected)
  for (const allowlist of [{}, [123], [""], ["bad\nentry"], ["x".repeat(161)], Array(65).fill("git status")]) {
    await assert.rejects(
      () => bridge.executeCommand("set_approval_policy", { scope: "workspace", allowlist }),
      err => err.code === "bad_args",
    )
    assert.deepEqual(await bridge.executeCommand("get_approval_policy", {}), expected)
  }
})
