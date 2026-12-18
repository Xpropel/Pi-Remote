// Regression tests for verified extension & deploy audit fixes:
// C-3 (default-on bash + opt-out + shell env stripping), C-4 (remote relay --allow-remote),
// H-4/L-6 (session-library legacy flat rename + ISO timestamps), H-9 (enc room leaks + shell guard),
// H-10 (encrypted viewer message decryption + HMAC), H-11 (Dockerfile 2-stage + .dockerignore),
// H-12/M-12/M-19/L-5 (attach restart/reap/prevent-sleep/quoted --session/doctor priority),
// H-13/M-16 (IMMEDIATE_COMMANDS shell_* + non-blocking PTY paste + orphan kill + outputSeq),
// M-9 (alignTail image budget + ACK rotation Gate B guard), M-10 (approvalPathWithinRoot symlinks),
// M-11 (darwin device.sh PATH), M-13 (linux device.cjs `--`), M-14 (pre-upgrade-check JSON lock),
// M-15 (cloudflared tgz sidecar cache + startTunnel races/empty-URL guard).
import test, { after } from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { createJiti } from "jiti"

const require = createRequire(import.meta.url)
const attach = require("../deploy/attach.cjs")
const sessionLibrary = require("../deploy/session-library.cjs")
const cloudflared = require("../deploy/cloudflared.cjs")
const darwinDevice = require("../deploy/darwin/device.cjs")
const linuxDevice = require("../deploy/linux/device.cjs")

const REPO = path.join(import.meta.dirname, "..")
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-audit-ext-deploy-"))
process.env.PI_REMOTE_LOG = path.join(TMP, "ext.log")
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json")
process.env.PI_REMOTE_TOKEN = "audit-test-token"
// Tests drive the PTY shell directly; remote bash/shell are off unless opted in.
process.env.PI_REMOTE_ALLOW_SHELL = "1"
delete process.env.PI_REMOTE_ACCOUNT
delete process.env.PI_REMOTE_DEVICE_KEY_FILE
after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {}
})

const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

function tmpDir(prefix = "audit-") {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(TMP, prefix)))
}

function makeKeyData(deviceId = "dev-audit-1") {
  const sign = crypto.generateKeyPairSync("ed25519")
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const der = (k, type) => k.export({ format: "der", type }).toString("base64")
  return {
    v: 1,
    deviceId,
    createdAt: 1700000000000,
    sign: { alg: "ed25519", pub: der(sign.publicKey, "spki"), priv: der(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: der(box.publicKey, "spki"), priv: der(box.privateKey, "pkcs8") },
  }
}

let keySeq = 0
function loadKeyWithAck(ack) {
  const data = makeKeyData(`dev-audit-${++keySeq}`)
  if (ack) data.contentKeys = { admin: ack.toString("base64") }
  const file = path.join(TMP, `audit-${keySeq}.key.json`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  const r = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(r.status, "ok", r.warning || "")
  return { file, key: r.key, data }
}

function readyEncBridge(roomId = "room-audit-enc") {
  const ack = crypto.randomBytes(32)
  const { file, key } = loadKeyWithAck(ack)
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.deviceKey = key
  bridge.relayAuth = "key"
  bridge.relayCaps = new Set(["crypto.auth", "crypto.content"])
  bridge.roomId = roomId
  bridge.confirmedRoom = roomId
  return { bridge, sent, ack, file, roomId }
}

function refGcmOpen(key, b64) {
  const raw = Buffer.from(String(b64 || ""), "base64")
  const d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12))
  d.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8")
}

function refGcmSeal(key, text) {
  const nonce = crypto.randomBytes(12)
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce)
  const ct = Buffer.concat([c.update(Buffer.from(text, "utf8")), c.final()])
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64")
}

async function waitFor(pred, ms = 5000, what = "condition") {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const v = await pred()
    if (v) return v
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

/* ==================== 1. C-3: Default-OFF bash + explicit opt-in + shell env stripping ==================== */

test("C-3: cmdBash is disabled by default; opts in via PI_REMOTE_ALLOW_BASH=1/true/on/yes; PI_REMOTE_DISABLE_SHELL=1 wins", async () => {
  const prevAllow = process.env.PI_REMOTE_ALLOW_BASH
  const prevDisable = process.env.PI_REMOTE_DISABLE_SHELL
  const restore = () => {
    if (prevAllow === undefined) delete process.env.PI_REMOTE_ALLOW_BASH
    else process.env.PI_REMOTE_ALLOW_BASH = prevAllow
    if (prevDisable === undefined) delete process.env.PI_REMOTE_DISABLE_SHELL
    else process.env.PI_REMOTE_DISABLE_SHELL = prevDisable
  }
  const bridge = new ext.Bridge()
  const execCalls = []
  bridge.pi = {
    exec: async (file, argv, opts) => {
      execCalls.push({ file, argv, opts })
      return { stdout: "ok\n", stderr: "", code: 0, killed: false }
    },
    sendMessage: () => {},
  }
  try {
    delete process.env.PI_REMOTE_ALLOW_BASH
    delete process.env.PI_REMOTE_DISABLE_SHELL
    await assert.rejects(
      () => bridge.cmdBash({ command: "echo hi", excludeFromContext: true }),
      (e) => e.code === "unsupported",
      "remote bash must be disabled by default",
    )
    assert.equal(execCalls.length, 0)

    for (const off of ["0", "false", "FALSE", "off", "no", " 0 "]) {
      process.env.PI_REMOTE_ALLOW_BASH = off
      await assert.rejects(
        () => bridge.cmdBash({ command: "echo hi", excludeFromContext: true }),
        (e) => e.code === "unsupported",
        `PI_REMOTE_ALLOW_BASH=${off} must keep cmdBash disabled`,
      )
    }

    for (const on of ["1", "true", "TRUE", "on", "yes"]) {
      process.env.PI_REMOTE_ALLOW_BASH = on
      execCalls.length = 0
      const res = await bridge.cmdBash({ command: "echo hi", excludeFromContext: true })
      assert.equal(res.result.output, "ok\n")
      assert.equal(execCalls.length, 1, `PI_REMOTE_ALLOW_BASH=${on} must enable cmdBash`)
    }

    process.env.PI_REMOTE_ALLOW_BASH = "1"
    process.env.PI_REMOTE_DISABLE_SHELL = "1"
    await assert.rejects(
      () => bridge.cmdBash({ command: "echo hi", excludeFromContext: true }),
      (e) => e.code === "unsupported",
      "PI_REMOTE_DISABLE_SHELL=1 must override PI_REMOTE_ALLOW_BASH=1",
    )
  } finally {
    restore()
    bridge.clearTimers()
  }
})

test("C-3: cmdShellOpen is disabled by default; PI_REMOTE_ALLOW_SHELL=1 enables it; PI_REMOTE_DISABLE_SHELL=1 wins", () => {
  const prevAllow = process.env.PI_REMOTE_ALLOW_SHELL
  const prevDisable = process.env.PI_REMOTE_DISABLE_SHELL
  const restore = () => {
    if (prevAllow === undefined) delete process.env.PI_REMOTE_ALLOW_SHELL
    else process.env.PI_REMOTE_ALLOW_SHELL = prevAllow
    if (prevDisable === undefined) delete process.env.PI_REMOTE_DISABLE_SHELL
    else process.env.PI_REMOTE_DISABLE_SHELL = prevDisable
  }
  const bridge = new ext.Bridge()
  bridge.roomId = "room-shell-default-off"
  try {
    delete process.env.PI_REMOTE_ALLOW_SHELL
    delete process.env.PI_REMOTE_DISABLE_SHELL
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24 }),
      (e) => e.code === "unsupported",
      "interactive shell must be disabled by default",
    )
    for (const off of ["0", "false", "off", "no"]) {
      process.env.PI_REMOTE_ALLOW_SHELL = off
      assert.throws(() => bridge.cmdShellOpen({ cols: 80, rows: 24 }), (e) => e.code === "unsupported")
    }
    process.env.PI_REMOTE_ALLOW_SHELL = "1"
    process.env.PI_REMOTE_DISABLE_SHELL = "1"
    assert.throws(
      () => bridge.cmdShellOpen({ cols: 80, rows: 24 }),
      (e) => e.code === "unsupported",
      "PI_REMOTE_DISABLE_SHELL=1 must override PI_REMOTE_ALLOW_SHELL=1",
    )
  } finally {
    restore()
    bridge.clearTimers()
  }
})

test("C-3: buildShellEnv strips PI_REMOTE_DEVICE_KEY_FILE, PI_REMOTE_NOTIFY_WEBHOOK_URL, and all PI_REMOTE_*_TOKEN vars", () => {
  const keys = [
    "PI_REMOTE_TOKEN",
    "PI_REMOTE_DEVICE_TOKEN",
    "PI_REMOTE_VIEWER_TOKEN",
    "PI_REMOTE_ADMIN_TOKEN",
    "PI_REMOTE_LOCAL_TOKEN",
    "PI_REMOTE_PI_ENV_FILE",
    "PI_REMOTE_DEVICE_KEY_FILE",
    "PI_REMOTE_NOTIFY_WEBHOOK_URL",
  ]
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  try {
    for (const k of keys) process.env[k] = `secret-val-${k}`
    const bridge = new ext.Bridge()
    const env = bridge.buildShellEnv()
    for (const k of keys) {
      assert.equal(env[k], undefined, `${k} must be stripped from shell env`)
    }
    assert.equal(env.TERM, "xterm-256color")
    bridge.clearTimers()
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

/* ==================== 2. H-9: Encrypted room plaintext leaks & shell guard ==================== */

test("H-9: encryptEventForRoom strips/seals all body-bearing events on enc:1 rooms while preserving metadata", () => {
  const { bridge, sent } = readyEncBridge("room-h9")
  const SECRET = "TOP_SECRET_MARKER_H9"
  // Trigger key creation
  const entry = bridge.ensureRoomKey("room-h9")
  const rck = entry.rck

  const events = [
    { type: "before_agent_start", prompt: `prompt ${SECRET}`, images: [{ type: "image", data: SECRET }], systemPromptChars: 123 },
    { type: "turn_end", turnIndex: 1, message: { role: "assistant", content: SECRET }, toolResults: [{ content: SECRET }] },
    { type: "entry_appended", entry: { id: "e1", type: "message", message: { role: "user", content: SECRET } } },
    { type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: `cat ${SECRET}` } },
    { type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", args: { command: SECRET }, result: { content: [{ type: "text", text: SECRET }], details: { diff: SECRET } } },
    { type: "tool_call", toolCallId: "tc2", toolName: "write", input: { path: "a.txt", content: SECRET } },
    { type: "user_bash", command: `echo ${SECRET}`, output: SECRET },
    { type: "bash_execution_update", id: "b1", command: `echo ${SECRET}`, output: `out ${SECRET}` },
    { type: "queue_update", steering: [`steer ${SECRET}`], followUp: [`follow ${SECRET}`] },
    { type: "remote_queue_state", rev: 2, items: [{ id: "q1", segment: "steer", status: "pending", text: `queued ${SECRET}`, preview: SECRET }] },
    { type: "compaction_end", aborted: false, summary: SECRET, result: { summary: SECRET, tokensBefore: 5000, estimatedTokensAfter: 1200 } },
    { type: "session_compact", compactionEntry: { summary: SECRET }, reason: "manual" },
    { type: "message_update", assistantMessageEvent: { type: "text_end", content: `full ${SECRET}`, partial: SECRET } },
    { type: "message_update", assistantMessageEvent: { type: "thinking_end", content: `think ${SECRET}` } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: `{"cmd":"${SECRET}"}` } },
    { type: "message_update", assistantMessageEvent: { type: "toolcall_end", toolCall: { id: "tc3", name: "bash", arguments: { cmd: SECRET } } } },
    { type: "agent_start" },
    { type: "dialog_open", id: "d1", kind: "select", title: "Choose option", options: ["A", "B"] },
  ]
  for (const ev of events) bridge.sendEvent(ev, true)

  const wire = JSON.stringify(sent)
  assert.equal(wire.includes(SECRET), false, `Plaintext secret leaked on wire: ${wire}`)

  // Verify sealed payloads decrypt cleanly
  const toolStart = sent.find((f) => f.event?.type === "tool_execution_start")
  assert.equal(toolStart.event.args.enc, 1)
  assert.deepEqual(JSON.parse(refGcmOpen(rck, toolStart.event.args.ct)), { command: `cat ${SECRET}` })

  const textEnd = sent.find((f) => f.event?.assistantMessageEvent?.type === "text_end")
  assert.equal(textEnd.event.assistantMessageEvent.content, undefined)
  assert.equal(textEnd.event.assistantMessageEvent.partial, undefined)
  assert.equal(refGcmOpen(rck, textEnd.event.assistantMessageEvent.ct), `full ${SECRET}`)

  const tcEnd = sent.find((f) => f.event?.assistantMessageEvent?.type === "toolcall_end")
  assert.equal(tcEnd.event.assistantMessageEvent.toolCall, undefined)
  assert.deepEqual(JSON.parse(refGcmOpen(rck, tcEnd.event.assistantMessageEvent.ct)), { id: "tc3", name: "bash", arguments: { cmd: SECRET } })

  // Compaction quantitative metadata preserved without summary
  const compactEnd = sent.find((f) => f.event?.type === "compaction_end")
  assert.equal(compactEnd.event.summary, undefined)
  assert.deepEqual(compactEnd.event.result, { tokensBefore: 5000, estimatedTokensAfter: 1200 })

  // Metadata-only events still flow
  assert.ok(sent.some((f) => f.event?.type === "agent_start"))
  assert.ok(sent.some((f) => f.event?.type === "dialog_open" && f.event.title === "Choose option"))
  // Suppressed events omitted
  assert.equal(sent.some((f) => f.event?.type === "entry_appended"), false)
  assert.equal(sent.some((f) => f.event?.type === "queue_update"), false)

  bridge.clearTimers()
})

test("H-9: keyStale and pre-ACK relayEnc rooms block body events and refuse cmdShellOpen; migration closes active shell", () => {
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.roomId = "room-stale-shell"
  bridge.confirmedRoom = "room-stale-shell"
  bridge.relayEncRooms.add("room-stale-shell")

  // Pre-ACK relay-encrypted room (encEntry is null, relayEncRooms has it):
  bridge.sendEvent({ type: "before_agent_start", prompt: "SECRET" }, true)
  bridge.sendEvent({ type: "tool_execution_start", toolCallId: "t1", args: { cmd: "SECRET" } }, true)
  assert.equal(sent.length, 0, "body-bearing events must not leak for pre-ACK relayEnc room")
  bridge.sendEvent({ type: "dialog_open", id: "d1", kind: "confirm", title: "ok" }, true)
  assert.equal(sent.length, 1, "dialog_open still flows")

  assert.throws(
    () => bridge.cmdShellOpen({ cols: 80, rows: 24 }),
    (e) => e.code === "unsupported" && /Encrypted rooms/.test(e.message),
    "relayEncRooms must block cmdShellOpen even when encEntry is null",
  )

  bridge.relayEncRooms.delete("room-stale-shell")
  bridge.keyStaleRooms.add("room-stale-shell")
  assert.throws(
    () => bridge.cmdShellOpen({ cols: 80, rows: 24 }),
    (e) => e.code === "unsupported" && /Encrypted rooms/.test(e.message),
    "keyStaleRooms must block cmdShellOpen",
  )

  // If a shell was open on a plaintext room and the room turns encrypted, closeActiveShell closes it
  bridge.keyStaleRooms.clear()
  let killed = false
  bridge.activeShell = {
    id: "sh_fake",
    roomId: "room-stale-shell",
    shell: "/bin/sh",
    cwd: TMP,
    pty: false,
    detachedGroup: false,
    cols: 80,
    rows: 24,
    proc: { kill() { killed = true }, once() {} },
    buffer: "",
    outputSeq: 0,
    closed: false,
    coalesceText: "",
    coalesceTimer: null,
    flush() {},
  }
  bridge.noteRoomCrypto({ enc: 1, msgCount: 0 })
  assert.equal(bridge.activeShell, null)
  assert.equal(killed, true)
  bridge.clearTimers()
})

/* ==================== 3. H-10: Encrypted viewer `message` frame ==================== */

test("H-10: encrypted viewer message decrypts and verifies HMAC before inject; bad HMAC/ct/no-key fails cleanly", () => {
  const { bridge, sent, roomId } = readyEncBridge("room-h10")
  const entry = bridge.ensureRoomKey(roomId)
  const injected = []
  bridge.inject = async (text, cid) => { injected.push({ text, cid }) }

  const plain = "hello encrypted viewer"
  const ct = refGcmSeal(entry.rck, plain)
  const goodH = crypto.createHmac("sha256", entry.rck).update(plain, "utf8").digest("hex")

  // Valid encrypted message -> decrypted & injected
  bridge.handle({ type: "message", room: roomId, enc: 1, ct, h: goodH, cid: "cid-ok" })
  assert.deepEqual(injected, [{ text: plain, cid: "cid-ok" }])

  // Wrong HMAC -> rejected, not injected
  bridge.handle({ type: "message", room: roomId, enc: 1, ct, h: "0".repeat(64), cid: "cid-bad-h" })
  assert.equal(injected.length, 1)
  assert.ok(sent.some((f) => f.event?.type === "remote_message_failed" && f.event.cid === "cid-bad-h"))

  // Tampered ciphertext -> rejected, not injected
  bridge.handle({ type: "message", room: roomId, enc: 1, ct: "AAAA", h: goodH, cid: "cid-bad-ct" })
  assert.equal(injected.length, 1)
  assert.ok(sent.some((f) => f.event?.type === "remote_message_failed" && f.event.cid === "cid-bad-ct"))

  // Missing room key -> rejected with crypto_required, not injected
  bridge.relayCaps = new Set(["crypto.auth"]) // contentReady -> false
  bridge.handle({ type: "message", room: roomId, enc: 1, ct, h: goodH, cid: "cid-nokey" })
  assert.equal(injected.length, 1)
  assert.ok(sent.some((f) => f.event?.type === "remote_message_failed" && f.event.cid === "cid-nokey" && f.event.code === "crypto_required"))

  bridge.clearTimers()
})

/* ==================== 4. H-13 & M-16: PTY immediate queue, non-blocking paste, orphan cleanup, seq ==================== */

test("H-13: shell_* commands run immediately while serial command queue is blocked", async () => {
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.roomId = "room-imm"
  bridge.cwd = TMP

  let releaseSlow
  bridge.cmdBash = () => new Promise((resolve) => { releaseSlow = () => resolve({ result: { output: "", exitCode: 0 } }) })
  bridge.cmdShellClose = () => ({ ok: true })

  // Start a slow queued command (`bash`)
  bridge.runCommand({ id: "slow-1", room: "room-imm", command: "bash", args: { command: "sleep 30" } })
  // Now send `shell_close` while `bash` is still pending — must complete immediately!
  bridge.runCommand({ id: "imm-shell-1", room: "room-imm", command: "shell_close", args: {} })

  const reply = await waitFor(() => sent.find((f) => f.type === "command_result" && f.id === "imm-shell-1"), 1000, "immediate shell_close reply")
  assert.equal(reply.ok, true)
  assert.equal(sent.some((f) => f.id === "slow-1"), false, "slow bash is still blocked while shell_close finished")

  releaseSlow()
  await waitFor(() => sent.some((f) => f.id === "slow-1"), 1000, "slow bash finishes")
  bridge.clearTimers()
})

test("H-13 & M-16: live PTY handles >8KB paste without deadlock, tracks monotonic seq, and kills child process group on close", { skip: process.platform === "win32" }, async () => {
  const prevShell = process.env.SHELL
  process.env.SHELL = "/bin/sh"
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.roomId = "room-pty"
  bridge.cwd = TMP
  const allOut = () => sent.filter((f) => f.event?.type === "shell_output").map((f) => f.event.data).join("")

  try {
    const opened = bridge.cmdShellOpen({ cols: 80, rows: 24 })
    assert.equal(opened.pty, true, "macOS/Linux with python3 should use PTY")
    assert.equal(opened.seq, 0)
    assert.equal(opened.reused, false)

    // Write a marker and wait for output + monotonic seq
    bridge.cmdShellInput({ shellId: opened.shellId, data: "printf 'PTY_%s_OK\\n' SEQ\n" })
    await waitFor(() => allOut().includes("PTY_SEQ_OK"), 4000, "PTY echo output")
    const seqs = sent.filter((f) => f.event?.type === "shell_output").map((f) => f.event.seq)
    assert.ok(seqs.length >= 1)
    for (let i = 1; i < seqs.length; i++) assert.ok(seqs[i] > seqs[i - 1], "seq must be strictly monotonic")

    // Reuse shell_open returns flushed buffer + matching seq
    const reused = bridge.cmdShellOpen({ cols: 90, rows: 30 })
    assert.equal(reused.reused, true)
    assert.equal(reused.shellId, opened.shellId)
    assert.ok(reused.seq >= seqs[seqs.length - 1])
    assert.ok(reused.buffer.includes("PTY_SEQ_OK"))

    // Test >8KB paste (well over macOS 1024-byte PTY line buffer) without deadlocking!
    // Use %s format so the echoed command line never matches the runtime sentinel.
    const pastePayload = "A".repeat(8192)
    bridge.cmdShellInput({
      shellId: opened.shellId,
      data: "stty -icanon -echo; printf 'READY_%s_PASTE\\n' FOR; n=$(dd bs=1 count=8192 2>/dev/null | wc -c | tr -d ' '); stty icanon echo; printf 'PASTE_GOT=%s_DONE\\n' \"$n\"\n",
    })
    await waitFor(() => allOut().includes("READY_FOR_PASTE"), 4000, "shell ready for raw paste")
    bridge.cmdShellInput({ shellId: opened.shellId, data: pastePayload })
    await waitFor(() => allOut().includes("PASTE_GOT=8192_DONE"), 5000, "8192-byte PTY paste completes without deadlock")

    // Test orphan cleanup: spawn a background child (`sleep 60`), record its PID, closeActiveShell, verify child dies!
    const pidFile = path.join(TMP, "pty-child.pid")
    bridge.cmdShellInput({ shellId: opened.shellId, data: `sleep 60 & echo $! > "${pidFile}"; echo PID_WRITTEN\n` })
    await waitFor(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim(), 4000, "child pid file")
    const childPid = Number(fs.readFileSync(pidFile, "utf8").trim())
    assert.ok(Number.isInteger(childPid) && childPid > 0)

    bridge.closeActiveShell("test_cleanup")
    // Verify childPid exits (process group killed)
    await waitFor(() => {
      try {
        process.kill(childPid, 0)
        return false
      } catch (e) {
        return e.code === "ESRCH"
      }
    }, 4000, "background child process group terminated cleanly")
  } finally {
    bridge.closeActiveShell("finally")
    bridge.clearTimers()
    if (prevShell === undefined) delete process.env.SHELL
    else process.env.SHELL = prevShell
  }
})

/* ==================== 5. M-9: alignTail image budget + ACK rotation Gate B ==================== */

test("M-9: encrypted syncSnapshot aligns oversized-image messages via shrinkImagesWithBudget (append, not realign)", () => {
  const { bridge, sent, roomId } = readyEncBridge("room-m9")
  const entry = bridge.ensureRoomKey(roomId)
  const bigMsg = {
    role: "user",
    timestamp: 100,
    content: [
      { type: "image", mimeType: "image/png", data: "A".repeat(200_000) },
      { type: "text", text: "with huge image" },
    ],
  }
  const nextMsg = { role: "assistant", timestamp: 200, content: [{ type: "text", text: "reply" }] }
  // The relay holds bigMsg already sealed AFTER shrinkImagesWithBudget:
  const sealedBig = ext.sealBody(entry.rck, {
    ...bigMsg,
    content: [
      { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 150000 },
      { type: "text", text: "with huge image" },
    ],
  })
  bridge.mirror = () => [bigMsg, nextMsg]
  bridge.syncSnapshot({ msgCount: 1, firstH: sealedBig.h, lastH: sealedBig.h, tailHs: [sealedBig.h] })

  const snap = sent.find((f) => f.type === "snapshot")
  assert.ok(snap)
  assert.equal(snap.mode, "append", "must align and append only the new message instead of full realign")
  assert.equal(snap.messages.length, 1)
  bridge.clearTimers()
})

test("M-9: maybeContentBecameReady preserves existing ackFp/rckWrap for relay-registered enc rooms (Gate B)", () => {
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  const { key } = loadKeyWithAck(ackOld)
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.deviceKey = key
  bridge.relayAuth = "key"
  bridge.relayCaps = new Set(["crypto.auth", "crypto.content"])
  bridge.roomId = "room-m9-rot"
  bridge.confirmedRoom = "room-m9-rot"

  const orig = bridge.ensureRoomKey("room-m9-rot")
  const origWrap = orig.rckWrap
  const origFp = orig.ackFp
  bridge.relayEncRooms.add("room-m9-rot")

  // Simulate new ACK arriving via grant
  const granter = loadKeyWithAck(ackNew)
  const g = ext.wrapAckGrant(granter.key, "admin", ackNew, key.keyFp, key.boxPubB64)
  bridge.acceptContentKeyGrant({
    type: "content_key_grant",
    to: g.to,
    from: granter.key.keyFp,
    fromBoxPub: granter.key.boxPubB64,
    nonce: g.nonce,
    ct: g.ct,
    purpose: "rotation",
    supersedes: origFp,
  })

  const after = bridge.roomKeyCache.get("room-m9-rot")
  assert.equal(after.ackFp, origFp, "must not overwrite ackFp on an already relay-registered enc room")
  assert.equal(after.rckWrap, origWrap, "must not overwrite rckWrap on an already relay-registered enc room")
  assert.equal(bridge.roomPayload().ackFp, origFp)
  bridge.clearTimers()
})

/* ==================== 6. M-10: approvalPathWithinRoot symlink bypass ==================== */

test("M-10: approvalPathWithinRoot rejects symlinks pointing outside workspace (existing, non-existent, dangling, loop)", { skip: process.platform === "win32" }, () => {
  const ws = tmpDir("ws-")
  const outside = tmpDir("outside-")
  fs.writeFileSync(path.join(outside, "secret.txt"), "top secret")
  fs.mkdirSync(path.join(ws, "inner"))

  fs.symlinkSync(outside, path.join(ws, "escape-dir"))
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "escape-file"))
  fs.symlinkSync(path.join(outside, "does-not-exist.txt"), path.join(ws, "dangling-escape"))
  fs.symlinkSync(path.join(ws, "inner"), path.join(ws, "safe-link"))
  fs.symlinkSync(path.join(ws, "loop-b"), path.join(ws, "loop-a"))
  fs.symlinkSync(path.join(ws, "loop-a"), path.join(ws, "loop-b"))

  assert.equal(ext.approvalPathWithinRoot("safe-link/new.txt", ws), true)
  assert.equal(ext.approvalPathWithinRoot("inner/uncreated/file.txt", ws), true)
  assert.equal(ext.approvalPathWithinRoot("escape-file", ws), false)
  assert.equal(ext.approvalPathWithinRoot("escape-dir/secret.txt", ws), false)
  assert.equal(ext.approvalPathWithinRoot("escape-dir/brand-new.txt", ws), false)
  assert.equal(ext.approvalPathWithinRoot("dangling-escape", ws), false)
  assert.equal(ext.approvalPathWithinRoot("loop-a", ws), false)
})

/* ==================== 7. C-4, M-13, L-5: darwin & linux device.cjs ==================== */

test("C-4: darwin & linux device.cjs up pass --allow-remote for remote relays and omit it for loopback", async () => {
  for (const [label, dev, plat, supRel] of [
    ["darwin", darwinDevice, "darwin", "deploy/darwin/supervise-attach.sh"],
    ["linux", linuxDevice, "linux", "deploy/linux/supervise-attach.sh"],
  ]) {
    const root = tmpDir(`c4-${label}-`)
    const kit = path.join(root, "kit")
    const home = path.join(root, "home")
    const app = path.join(root, "app")
    fs.mkdirSync(app, { recursive: true })
    fs.mkdirSync(home, { recursive: true })
    fs.mkdirSync(path.join(kit, "deploy", plat === "darwin" ? "darwin" : "linux"), { recursive: true })
    fs.writeFileSync(path.join(kit, "deploy", "attach.cjs"), "// stub\n")
    fs.writeFileSync(path.join(kit, supRel), "#!/bin/sh\n")
    fs.writeFileSync(
      path.join(kit, ".env"),
      `PI_REMOTE_RELAY=wss://relay.example.com:7001\nPI_REMOTE_DEVICE_ID=dev-remote\nPI_REMOTE_DEVICE_TOKEN=tok-1\nPI_REMOTE_PROJECTS=${app}\n`,
      { mode: 0o600 },
    )
    const calls = []
    const runTmux = (args) => {
      calls.push(args.slice())
      if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4\n" }
      if (args[0] === "has-session") return { status: 1 }
      if (args[0] === "new-session") {
        const stateFile = path.join(home, ".pi", "agent", "remote-attach.json")
        fs.mkdirSync(path.dirname(stateFile), { recursive: true })
        fs.writeFileSync(stateFile, JSON.stringify({ pid: process.pid, deviceId: "dev-remote", relay: "wss://relay.example.com:7001", startedAt: Date.now(), expiresAt: Date.now() + 3600e3 }))
        return { status: 0 }
      }
      return { status: 0, stdout: "" }
    }
    const ctx = dev.makeContext({
      kit,
      home,
      cwd: root,
      platform: plat,
      uid: 501,
      user: "u",
      env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "en_US.UTF-8" },
      tmux: runTmux,
      out: () => {},
      err: () => {},
      sleep: () => Promise.resolve(),
      upWaitMs: 200,
    })
    assert.equal(await dev.main(["up"], ctx), 0, `${label} remote up must succeed`)
    const created = calls.find((c) => c[0] === "new-session")
    assert.ok(created.includes("--allow-remote"), `${label} remote up must pass --allow-remote to attach.cjs`)
  }
})

test("M-13: linux device.cjs parseOpts handles `--` without throwing ReferenceError", async () => {
  const root = tmpDir("m13-")
  const kit = path.join(root, "kit")
  const home = path.join(root, "home")
  fs.mkdirSync(kit, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const errs = []
  const ctx = linuxDevice.makeContext({
    kit,
    home,
    cwd: root,
    platform: "linux",
    uid: 1000,
    user: "u",
    env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" },
    tmux: () => ({ status: 0, stdout: "tmux 3.4\n" }),
    out: () => {},
    err: (s) => errs.push(String(s)),
  })
  const code = await linuxDevice.main(["start", "--", "nonexistent-dir"], ctx)
  assert.equal(code, 2, "must return usage error 2 instead of crashing with ReferenceError")
  assert.match(errs.join("\n"), /Directory does not exist/)
  assert.ok(!errs.join("\n").includes("ReferenceError"))
})

test("M-11: darwin/device.sh prepends nvm / homebrew / usr-local bin directories onto PATH", { skip: process.platform === "win32" }, () => {
  const root = tmpDir("m11-")
  const fakeHome = path.join(root, "home")
  const nvmBin = path.join(fakeHome, ".nvm", "versions", "node", "v22.99.0", "bin")
  fs.mkdirSync(nvmBin, { recursive: true })
  // Put a tiny fake node in nvmBin that prints PATH
  const fakeNode = path.join(nvmBin, "node")
  fs.writeFileSync(fakeNode, "#!/bin/sh\nprintf 'PATH=%s\\n' \"$PATH\"\n", { mode: 0o755 })
  const r = spawnSync("/bin/sh", [path.join(REPO, "deploy", "darwin", "device.sh"), "help"], {
    env: { HOME: fakeHome, NVM_DIR: path.join(fakeHome, ".nvm"), PATH: "/usr/bin:/bin" },
    encoding: "utf8",
  })
  assert.equal(r.status, 0, r.stderr)
  const line = r.stdout.trim()
  assert.ok(line.startsWith("PATH=" + nvmBin + ":"), `expected nvmBin prepended to PATH, got: ${line}`)
  if (fs.existsSync("/opt/homebrew/bin")) {
    assert.ok(line.includes(":/opt/homebrew/bin:"), `expected /opt/homebrew/bin in PATH, got: ${line}`)
  }
})

test("L-5: darwin & linux cmdDoctor classify pairKind as key before token when both exist (matching probeAuth)", async () => {
  for (const [label, dev, plat] of [
    ["darwin", darwinDevice, "darwin"],
    ["linux", linuxDevice, "linux"],
  ]) {
    const root = tmpDir(`l5-doc-${label}-`)
    const kit = path.join(root, "kit")
    const home = path.join(root, "home")
    fs.mkdirSync(kit, { recursive: true })
    fs.mkdirSync(home, { recursive: true })
    const keyFile = path.join(root, "dev.key.json")
    fs.writeFileSync(keyFile, JSON.stringify(makeKeyData("dev-dual-1")), { mode: 0o600 })
    fs.writeFileSync(
      path.join(kit, ".env"),
      [
        "PI_REMOTE_RELAY=ws://127.0.0.1:1",
        "PI_REMOTE_DEVICE_ID=dev-dual-1",
        "PI_REMOTE_DEVICE_TOKEN=stale-token",
        `PI_REMOTE_DEVICE_KEY_FILE=${keyFile}`,
        "",
      ].join("\n"),
      { mode: 0o600 },
    )
    const lines = []
    const ctx = dev.makeContext({
      kit,
      home,
      cwd: root,
      platform: plat,
      uid: 501,
      user: "u",
      env: { PATH: "/usr/bin:/bin", HOME: home, LANG: "en_US.UTF-8" },
      tmux: () => ({ status: 0, stdout: "tmux 3.4\n" }),
      out: (s) => lines.push(String(s)),
      err: () => {},
      httpGet: async () => ({ status: 0, error: "skip" }),
    })
    await dev.main(["doctor"], ctx)
    assert.match(lines.join("\n"), /Paired \(identity key\): device dev-dual-1/, `${label} doctor must prefer identity key over deviceToken`)
  }
})

/* ==================== 8. H-4 & L-6: session-library.cjs ==================== */

test("H-4 & L-6: renaming legacy flat session keeps all messages; ISO-8601 timestamps parse to epoch ms", () => {
  const dir = tmpDir("sesslib-")
  const file = path.join(dir, "legacy.jsonl")
  const headerIso = "2026-11-16T01:00:00.000Z"
  const msgIso = "2026-11-16T01:02:03.456Z"
  const lines = [
    JSON.stringify({ type: "session", id: "legacy-1", timestamp: headerIso, cwd: "/work/legacy" }),
    JSON.stringify({ type: "message", id: "u1", timestamp: msgIso, message: { role: "user", content: [{ type: "text", text: "first flat msg" }] } }),
    JSON.stringify({ type: "message", id: "a1", timestamp: 1700000002000, message: { role: "assistant", content: [{ type: "text", text: "first flat reply" }] } }),
  ]
  fs.writeFileSync(file, lines.join("\n") + "\n", "utf8")

  const renamed = sessionLibrary.renameSessionFileOnDisk(file, "Flat Renamed")
  assert.equal(renamed.name, "Flat Renamed")
  assert.equal(renamed.archive.messageCount, 2, "renaming flat session must NOT hide earlier messages")
  assert.deepEqual(renamed.archive.messages.map((m) => m.id), ["u1", "a1"])
  assert.equal(renamed.archive.createdAt, Date.parse(headerIso), "ISO-8601 header timestamp parsed")
  assert.equal(renamed.archive.messages[0].timestamp, Date.parse(msgIso), "ISO-8601 message timestamp parsed")
  assert.equal(renamed.archive.messages[1].timestamp, 1700000002000, "numeric message timestamp preserved")

  // Appended session_info must not carry parentId on flat session
  const lastLine = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n").pop())
  assert.equal(lastLine.type, "session_info")
  assert.equal("parentId" in lastLine, false)

  // Even if a pre-existing legacy file already had a session_info WITH parentId, buildActiveBranch still recovers all messages
  const polluted = path.join(dir, "polluted.jsonl")
  fs.writeFileSync(
    polluted,
    [
      ...lines,
      JSON.stringify({ type: "session_info", id: "si1", parentId: "a1", timestamp: headerIso, name: "Old Bug Name" }),
    ].join("\n") + "\n",
    "utf8",
  )
  const recovered = sessionLibrary.readArchive(polluted)
  assert.equal(recovered.messageCount, 2)
  assert.deepEqual(recovered.messages.map((m) => m.id), ["u1", "a1"])
})

/* ==================== 9. H-11: .dockerignore & Dockerfile ==================== */

test("H-11: .dockerignore excludes nested .env & config.json while allowing ui/; Dockerfile is 2-stage and never copies deploy/docker/.env", () => {
  const ignore = fs.readFileSync(path.join(REPO, ".dockerignore"), "utf8")
  const lines = ignore.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
  assert.ok(lines.includes("**/.env"))
  assert.ok(lines.includes("**/.env.*"))
  assert.ok(lines.includes("!**/.env.example"))
  assert.ok(lines.includes("relay/config.json"))
  assert.ok(lines.includes("ui/node_modules"))
  assert.ok(!lines.includes("ui"), "ui/ must not be excluded from Docker build context")

  const dockerfile = fs.readFileSync(path.join(REPO, "deploy", "docker", "Dockerfile"), "utf8")
  assert.match(dockerfile, /FROM node:22-bookworm-slim AS web-builder/)
  assert.match(dockerfile, /COPY --from=web-builder --chown=node:node \/build\/web \.\/web\//)
  assert.match(dockerfile, /COPY --chown=node:node deploy\/docker\/pre-upgrade-check\.cjs \.\/deploy\/docker\/pre-upgrade-check\.cjs/)
  assert.doesNotMatch(dockerfile, /COPY[^\n]*deploy\/docker\/\s/)
})

/* ==================== 10. H-12, M-12, M-19, L-5: attach.cjs ==================== */

test("H-12 & M-12: restartLaunchedPi clears stale onlineRooms, preserves CLI source, and stopLaunchedPi reaps dead remain-on-exit pane + .code file", { skip: process.platform === "win32" }, async () => {
  const dir = tmpDir("h12-")
  const cliDir = path.join(dir, "cli-only-proj")
  fs.mkdirSync(cliDir)
  const startPi = path.join(dir, "start-pi.sh")
  fs.writeFileSync(startPi, "exit 0\n")

  const sessions = new Map([["pi-cli-old123456789", { pids: [9876], dead: false }]])
  const killSessionCalls = []
  let spawnedCount = 0

  const spawnSyncImpl = (file, args) => {
    if (args[0] === "-V") return { status: 0, stdout: "tmux 3.4\n" }
    if (args[0] === "list-panes" && args.includes("-t")) {
      const name = String(args[args.indexOf("-t") + 1] || "").replace(/^=/, "").replace(/:$/, "")
      const s = sessions.get(name)
      if (!s) return { status: 1, stdout: "", stderr: "can't find session" }
      const fmt = String(args[args.indexOf("-F") + 1] || "")
      if (fmt.includes("pane_pid")) return { status: 0, stdout: s.pids.join("\n") + "\n" }
      return { status: 0, stdout: (s.dead ? "1" : "0") + "\n" }
    }
    if (args[0] === "kill-session") {
      const name = String(args[args.indexOf("-t") + 1] || "").replace(/^=/, "")
      killSessionCalls.push(name)
      sessions.delete(name)
      return { status: 0, stdout: "" }
    }
    return { status: 0, stdout: "" }
  }

  const spawnImpl = (file, args) => {
    const child = new EventEmitter()
    child.unref = () => {}
    if (args[0] === "new-session") {
      spawnedCount += 1
      const name = String(args[args.indexOf("-s") + 1])
      sessions.set(name, { pids: [9990 + spawnedCount], dead: false })
    }
    setImmediate(() => child.emit("exit", 0))
    return child
  }

  const ctl = new attach.AttachController({
    platform: "linux",
    launcher: "tmux",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-h12",
    projects: [], // cliDir is NOT in projects — only in dirs!
    dirs: [cliDir],
    browseRoots: [],
    attachFile: path.join(dir, "remote-attach.json"),
    startPi,
    status: false,
    exit: () => {},
    writeOut: () => {},
    spawnImpl,
    spawnSyncImpl,
    tmuxSettleMs: 5,
    exitHome: dir,
    opsKillProcess: (pid, sig) => {
      for (const s of sessions.values()) {
        if (s.pids.includes(Math.abs(pid))) s.dead = true // simulates remain-on-exit failed dead pane!
      }
    },
    opsStopGraceMs: 300,
    opsRoomWaitMs: 1500,
  })
  ctl.ws = { readyState: 1, send() {}, close() {} }

  // Write a leftover exit code file that should be reaped
  const codeFile = attach.exitCodePath("pi-cli-old123456789", dir)
  attach.writeExitCodePath(codeFile, 143)
  assert.equal(fs.existsSync(codeFile), true)

  // Stale onlineRooms entry still present when restart runs!
  ctl.onlineRooms = [{ id: "room-cli-1", cwd: cliDir, online: true }]
  ctl.spawnedByCwd.set(attach.normalizeDir(cliDir, "linux"), {
    at: Date.now(),
    tmuxSession: "pi-cli-old123456789",
    roomId: null,
    source: "cli",
  })

  const targets = ctl.launchedPiTargets()
  assert.equal(targets.length, 1)
  assert.equal(targets[0].source, "cli")

  const restartPromise = ctl.restartLaunchedPi(targets[0])
  await waitFor(() => spawnedCount === 1, 2000, "relaunched without hitting already_running or cwd_not_allowed")
  // M-12: dead pane was reaped via kill-session & .code file removed!
  assert.ok(killSessionCalls.includes("pi-cli-old123456789"))
  assert.equal(fs.existsSync(codeFile), false)

  // Simulate new room coming back online
  ctl.observeRooms([{ id: "room-cli-2", cwd: cliDir, online: true }])
  const res = await restartPromise
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.roomId, "room-cli-2")
})

test("H-12: component-update pi restart defers until room_list and serializes before bootDirs dir launches", async () => {
  const dir = tmpDir("h12-order-")
  const proj = path.join(dir, "proj")
  fs.mkdirSync(proj)
  const kit = path.join(dir, "kit")
  fs.mkdirSync(path.join(kit, "extension"), { recursive: true })
  fs.writeFileSync(path.join(kit, "extension", "pi-remote-sync.ts"), "NEW\n")
  const syncFile = path.join(dir, "installed.ts")
  fs.writeFileSync(syncFile, "NEW\n")
  fs.writeFileSync(path.join(dir, "operation-pending.json"), JSON.stringify({ kind: "update_components", startedAt: Date.now() }))

  const order = []
  const ctl = new attach.AttachController({
    platform: "linux",
    relay: "ws://127.0.0.1:7001",
    deviceId: "dev-order",
    projects: [proj],
    dirs: [proj],
    attachFile: path.join(dir, "remote-attach.json"),
    deployRoot: kit,
    extensionSyncFile: syncFile,
    status: false,
    exit: () => {},
    writeOut: () => {},
    spawnImpl: () => ({ unref() {}, on() {} }),
    spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
  })
  ctl.ws = { readyState: 1, send() {}, close() {} }
  ctl.restartAllLaunchedPi = async () => {
    order.push("restart-start")
    await new Promise((r) => setTimeout(r, 30))
    order.push("restart-end")
    return { restarted: 1, failed: [] }
  }
  ctl.launch = async () => {
    order.push("boot-launch")
    return { ok: true, status: "already_running" }
  }

  await ctl.handleMessage({ type: "auth_result", ok: true })
  // Immediately after auth_result (before room_list), restart must NOT have fired yet!
  assert.deepEqual(order, [])

  await ctl.handleMessage({ type: "room_list", rooms: [] })
  await waitFor(() => order.length === 3, 2000, "serialized restart then boot launch")
  assert.deepEqual(order, ["restart-start", "restart-end", "boot-launch"])
})

test("M-19: onSetPreventSleep reports active: false on immediate spawn error and active: true when spawned", async () => {
  const dir = tmpDir("m19-")
  const makeTestCtl = (spawnMode) => {
    const frames = []
    const ctl = new attach.AttachController({
      platform: "linux",
      relay: "ws://127.0.0.1:7001",
      deviceId: "dev-m19",
      attachFile: path.join(dir, "remote-attach.json"),
      status: false,
      exit: () => {},
      writeOut: () => {},
      spawnImpl: () => {
        const child = new EventEmitter()
        child.unref = () => {}
        child.kill = () => {}
        if (spawnMode === "enoent") setImmediate(() => child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" })))
        else if (spawnMode === "ok") setImmediate(() => child.emit("spawn"))
        return child
      },
      spawnSyncImpl: () => ({ status: 1, stdout: "", stderr: "" }),
    })
    ctl.ws = { readyState: 1, send(s) { frames.push(JSON.parse(s)) }, close() {} }
    return { ctl, frames }
  }

  const bad = makeTestCtl("enoent")
  await bad.ctl.onSetPreventSleep({ id: "ps-1", args: { enabled: true } })
  assert.equal(bad.frames[0].ok, true)
  assert.equal(bad.frames[0].data.active, false, "must not claim active: true when spawn fails with ENOENT")

  const good = makeTestCtl("ok")
  await good.ctl.onSetPreventSleep({ id: "ps-2", args: { enabled: true } })
  assert.equal(good.frames[0].ok, true)
  assert.equal(good.frames[0].data.active, true)
  good.ctl.releaseKeepAwake()
})

test("L-5: parseLivePiPanes preserves quoted --session paths containing spaces", () => {
  const stdout = [
    `pi-app-mr2k4x8zab12\t/srv/my app\t0\t"/usr/bin/env" "PI_REMOTE_X=1" "/bin/bash" "/kit/deploy/start-pi.sh" "--session" "/srv/my sessions/2026-01-01_sess-space.jsonl"`,
    `pi-app-mr2k4x8zab34\t/srv/app\t0\t/bin/bash /kit/deploy/start-pi.sh --session='/srv/other dir/sess-single.jsonl'`,
    `pi-app-mr2k4x8zab56\t/srv/app\t0\t/bin/bash /kit/deploy/start-pi.sh --session /srv/plain/sess-plain.jsonl`,
  ].join("\n")
  const panes = attach.parseLivePiPanes(stdout)
  assert.deepEqual(
    panes.map((p) => p.sessionPath),
    [
      "/srv/my sessions/2026-01-01_sess-space.jsonl",
      "/srv/other dir/sess-single.jsonl",
      "/srv/plain/sess-plain.jsonl",
    ],
  )
})

/* ==================== 11. M-14: pre-upgrade-check.cjs JSON lock ==================== */

test("M-14: pre-upgrade-check.cjs detects live relay PID inside JSON .relay.lock", () => {
  const dir = tmpDir("m14-")
  const dataDir = path.join(dir, "rooms")
  const accountsDir = path.join(dir, "accounts")
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(accountsDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, ".relay.lock"), JSON.stringify({ pid: process.pid, at: Date.now(), v: 1 }) + "\n")

  const r = spawnSync(
    process.execPath,
    [path.join(REPO, "deploy", "docker", "pre-upgrade-check.cjs"), "--data-dir", dataDir, "--accounts-dir", accountsDir],
    { encoding: "utf8" },
  )
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout + r.stderr, new RegExp(`pid ${process.pid}.*still holds`))
})

/* ==================== 12. M-15: cloudflared.cjs tgz sidecar + startTunnel guards ==================== */

test("M-15: cloudflared tgz archive writes .sha256 sidecar and hits cache on subsequent calls; tampering invalidates cache", async () => {
  const dir = tmpDir("m15-tgz-")
  const cacheDir = path.join(dir, "cache")
  const fakeTgz = Buffer.from("fake-tgz-archive-bytes")
  const extractedBin = Buffer.from("#!/bin/sh\necho cloudflared\n")
  const archiveSha = crypto.createHash("sha256").update(fakeTgz).digest("hex")
  const table = {
    "darwin-arm64": { file: "cloudflared-darwin-arm64.tgz", archive: "tgz", sha256: archiveSha },
  }

  let downloads = 0
  const r1 = await cloudflared.resolveCloudflared({
    platform: "darwin",
    arch: "arm64",
    environ: { PATH: "" },
    cacheDir,
    releaseTable: table,
    downloadImpl: async (_url, dest) => {
      downloads += 1
      fs.writeFileSync(dest, fakeTgz)
    },
    extractImpl: (_tgzPath, extractDir) => {
      fs.mkdirSync(extractDir, { recursive: true })
      const bin = path.join(extractDir, "cloudflared")
      fs.writeFileSync(bin, extractedBin, { mode: 0o755 })
      return bin
    },
  })
  assert.equal(r1.source, "download")
  assert.equal(downloads, 1)
  assert.equal(fs.existsSync(`${r1.bin}.sha256`), true)

  // Second call with allowDownload: false must hit cache!
  const r2 = await cloudflared.resolveCloudflared({
    platform: "darwin",
    arch: "arm64",
    environ: { PATH: "" },
    cacheDir,
    releaseTable: table,
    allowDownload: false,
  })
  assert.equal(r2.source, "cache")
  assert.equal(r2.bin, r1.bin)

  // Tampering extracted binary must invalidate cache
  fs.writeFileSync(r1.bin, "tampered")
  await assert.rejects(
    () =>
      cloudflared.resolveCloudflared({
        platform: "darwin",
        arch: "arm64",
        environ: { PATH: "" },
        cacheDir,
        releaseTable: table,
        allowDownload: false,
      }),
    /not installed/,
  )
})

test("M-15: startTunnel waits for both /ready AND non-empty URL, and stop() before spawn prevents spawning", async () => {
  // 1) /ready returns true immediately, URL arrives later — ready must NOT resolve with empty url
  const child = new EventEmitter()
  child.pid = 5151
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.unref = () => {}
  child.kill = () => true

  let resolved = null
  const handle = cloudflared.startTunnel({
    bin: "/fake/cloudflared",
    viewerPort: 7002,
    localPort: 7001,
    metricsPort: 20299,
    home: tmpDir("m15-home-"),
    spawnImpl: () => child,
    killImpl: () => {},
    probeReady: async () => true,
    pollMs: 10,
  })
  handle.ready.then((r) => { resolved = r })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(resolved, null, "ready must not resolve before tunnel URL has been received")
  child.stderr.emit("data", "INF | https://nice-owl-999.trycloudflare.com |\n")
  const out = await handle.ready
  assert.equal(out.url, "https://nice-owl-999.trycloudflare.com")
  const stopP = handle.stop()
  child.emit("exit", 0, null)
  await stopP

  // 2) stop() called immediately while pickFreePort() is still in flight -> never spawns child!
  let spawned = false
  const handle2 = cloudflared.startTunnel({
    bin: "/fake/cloudflared",
    viewerPort: 7002,
    localPort: 7001,
    // no metricsPort -> calls async pickFreePort()
    home: tmpDir("m15-home2-"),
    spawnImpl: () => {
      spawned = true
      return child
    },
    probeReady: async () => true,
    pollMs: 10,
  })
  await handle2.stop()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(spawned, false, "stop() during startup must prevent spawning cloudflared")
})
