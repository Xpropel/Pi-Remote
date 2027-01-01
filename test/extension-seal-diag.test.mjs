// D-5: dialog seal-key validation + diagnostics. Before D-5, a content
// key that was not exactly 32 bytes surfaced only as one log line per
// failed message ("dialog text seal failed ... Invalid key length" --
// 438 lines over three days on one rig, unnoticed) while (b+) fail-closed
// kept sending textless frames, so the device's dialogs were cards
// without text indefinitely and nothing anywhere said why. D-5 moves the
// check to load/init time (parseDeviceKeyData records malformed entries
// as metadata), raises ONE loud persistent diagnostic (error-level log +
// diagnostics ring + a seal block in get_host_diag), and counts runtime
// seal/open failures instead of spamming per message. Fail-closed frame
// behavior is unchanged (pinned by crypto-bplus-s2).
import test from "node:test"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-seal-diag-"))
const LOG_PATH = path.join(TMP, "ext.log")
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json")
process.env.PI_REMOTE_TOKEN = "seal-diag-token"
delete process.env.PI_REMOTE_ACCOUNT
delete process.env.PI_REMOTE_DEVICE_KEY_FILE
delete process.env.PI_REMOTE_RELAY

const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

function makeKeyData(deviceId = "dev-seal-diag") {
  const sign = crypto.generateKeyPairSync("ed25519")
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const der = (k, type) => k.export({ format: "der", type }).toString("base64")
  return {
    v: 1, deviceId, createdAt: 1700000000000,
    sign: { alg: "ed25519", pub: der(sign.publicKey, "spki"), priv: der(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: der(box.publicKey, "spki"), priv: der(box.privateKey, "pkcs8") },
  }
}

let keyFileSeq = 0
function loadKey(data) {
  const file = path.join(TMP, `sd-${++keyFileSeq}.key.json`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  const r = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(r.status, "ok", r.warning || "")
  return { key: r.key, file }
}

const logText = () => { try { return fs.readFileSync(LOG_PATH, "utf8") } catch { return "" } }
const countLines = (needle) => logText().split("\n").filter((l) => l.includes(needle)).length

test("D-5: load-time validation records non-32-byte contentKeys entries as metadata (account/slot/bytes), non-fatal and without key values", () => {
  const data = makeKeyData()
  data.contentKeys = { admin: Buffer.alloc(16).toString("base64"), other: crypto.randomBytes(32).toString("base64") }
  data.contentKeysPrev = { admin: "!!!" }
  const { key } = loadKey(data)
  assert.equal(key.invalidContentKeys.length, 2)
  const cur = key.invalidContentKeys.find((b) => b.slot === "current")
  const prev = key.invalidContentKeys.find((b) => b.slot === "prev")
  assert.deepEqual(cur, { account: "admin", slot: "current", bytes: 16 })
  assert.equal(prev.account, "admin")
  assert.equal(prev.bytes, -1, "undecodable entries record bytes as -1")
  // Bad entries count as not held (unchanged contract); good entries stay usable.
  assert.equal(ext.heldContentKey(key, "admin"), null)
  assert.equal(ext.heldContentKey(key, "other").length, 32)
  // Diagnostic metadata must never include the key value itself.
  assert.ok(!JSON.stringify(key.invalidContentKeys).includes(data.contentKeys.admin))
})

test("D-5: valid key file has empty invalidContentKeys array", () => {
  const data = makeKeyData()
  data.contentKeys = { admin: crypto.randomBytes(32).toString("base64") }
  const { key } = loadKey(data)
  assert.deepEqual(key.invalidContentKeys, [])
})

test("D-5: start() logs one loud error for an invalid key, and get_host_diag seal block stays visible", () => {
  const data = makeKeyData()
  data.contentKeys = { admin: Buffer.alloc(16).toString("base64") }
  const { file } = loadKey(data)
  const before = countLines("Invalid content key in device key file")
  process.env.PI_REMOTE_DEVICE_KEY_FILE = file
  try {
    const bridge = new ext.Bridge()
    bridge.start()
    assert.match(bridge.sealKeyFault || "", /Invalid content key/, "fault state should be latched on Bridge")
    assert.match(bridge.sealKeyFault || "", /16 bytes/)
    assert.equal(countLines("Invalid content key in device key file"), before + 1, "exactly one error-level log line")
    const diag = bridge.cmdGetHostDiag()
    assert.equal(diag.seal.dialogKey, "invalid")
    assert.deepEqual(diag.seal.invalid, [{ account: "admin", slot: "current", bytes: 16 }])
    assert.match(diag.seal.fault, /Invalid content key/)
    assert.ok(!JSON.stringify(diag.seal).includes(data.contentKeys.admin), "diagnostics must not leak key values")
  } finally {
    delete process.env.PI_REMOTE_DEVICE_KEY_FILE
  }
})

test("D-5: healthy key reports ok in get_host_diag seal block", () => {
  const data = makeKeyData()
  data.contentKeys = { admin: crypto.randomBytes(32).toString("base64") }
  const { key } = loadKey(data)
  const bridge = new ext.Bridge()
  bridge.deviceKey = key
  bridge.noteSealKeyFileFault()
  assert.equal(bridge.sealKeyFault, null)
  const diag = bridge.cmdGetHostDiag()
  assert.equal(diag.seal.dialogKey, "ok")
  assert.deepEqual(diag.seal.invalid, [])
  assert.equal(diag.seal.failures, 0)
})

/* ---------- runtime latch (scaffold mirrors crypto-bplus-s2) ---------- */

function sealBridge(roomId = "room-seal-diag") {
  const ack = crypto.randomBytes(32)
  const data = makeKeyData()
  data.contentKeys = { admin: ack.toString("base64") }
  const { key } = loadKey(data)
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.deviceKey = key
  bridge.relayAuth = "key"
  bridge.relayCaps = new Set(["crypto.auth", "crypto.content", "crypto.dialog"])
  bridge.roomId = roomId
  bridge.confirmedRoom = roomId
  bridge.dialogAnswerEnabled = true
  bridge.dialogGateHasViewers = true
  bridge.tapState = "ok"
  return { bridge, sent, ack, roomId }
}
const eventsOf = (sent, type) => sent.filter((f) => f.type === "event" && f.event && f.event.type === type)

test("D-5: runtime seal failures log loudly once and count repeats; recovery clears fault with one log line", async () => {
  const { bridge, sent, roomId } = sealBridge()
  const entry = bridge.ensureRoomKey(roomId)
  const goodRck = entry.rck
  entry.rck = Buffer.alloc(3)
  bridge.accountAck = () => Buffer.alloc(3)
  const loudBefore = countLines("Error: Failed to seal dialog text")
  try {
    const p = bridge.beginDialog("select", ["Q1", ["a", "b"], {}], () => {})
    bridge.emitEvent({ type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "T1" })
    bridge.noteUiObserve("notify", ["N1", "warning"])
    const ev = eventsOf(sent, "dialog_open")[0].event
    bridge.noteDialogAnswer({ aid: "d5-0", dialogId: ev.dialogId, action: "deny" })
    await p
    assert.ok(bridge.sealFailures >= 3, `multiple failures should accumulate (got ${bridge.sealFailures})`)
    assert.equal(bridge.sealLastError, "Invalid key length")
    assert.match(bridge.sealKeyFault || "", /Failed to seal dialog text/)
    assert.equal(countLines("Error: Failed to seal dialog text"), loudBefore + 1, "log loudly once per fault episode without spamming")
    assert.equal(countLines("dialog text seal failed; sending a textless frame"), 0, "legacy per-message spam line is no longer emitted")
    const diag = bridge.cmdGetHostDiag()
    assert.equal(diag.seal.dialogKey, "ok", "key file itself is valid; this is a runtime fault")
    assert.ok(diag.seal.failures >= 3)
    assert.equal(diag.seal.lastError, "Invalid key length")
  } finally {
    entry.rck = goodRck
    delete bridge.accountAck
  }
  const recoveredBefore = countLines("Dialog text sealing recovered")
  const p2 = bridge.beginDialog("input", ["Q2", ""], () => {})
  const ev2 = eventsOf(sent, "dialog_open").at(-1).event
  assert.ok(ev2.textEnc, "sealing resumes normally after recovery")
  assert.equal(bridge.sealKeyFault, null, "runtime fault clears on recovery")
  assert.equal(countLines("Dialog text sealing recovered"), recoveredBefore + 1, "one recovery log line emitted")
  bridge.noteDialogAnswer({ aid: "d5-1", dialogId: ev2.dialogId, action: "submit", valueEnc: ext.encryptTextCt(entry.rck, "ok") })
  assert.equal(await p2, "ok")
})

test("D-5: undecryptable sealed answer increments seal failure count (reject contract unchanged: bad_args, dialog stays answerable)", async () => {
  const { bridge, sent, roomId } = sealBridge()
  const entry = bridge.ensureRoomKey(roomId)
  const p = bridge.beginDialog("input", ["Say", ""], () => {})
  const id = eventsOf(sent, "dialog_open")[0].event.dialogId
  const before = bridge.sealFailures
  // Answer sealed under a different RCK: room key cannot open it (simulates wrong/rotated key).
  const foreign = ext.encryptTextCt(crypto.randomBytes(32), "nope")
  bridge.noteDialogAnswer({ aid: "d5-2", dialogId: id, action: "submit", valueEnc: { enc: 1, ct: foreign } })
  assert.equal(bridge.sealFailures, before + 1, "undecryptable sealed answer should count as a seal failure")
  const results = sent.filter((f) => f.type === "dialog_answer_result")
  assert.equal(results.at(-1).ok, false)
  assert.equal(results.at(-1).code, "bad_args")
  // Dialog remains answerable: answering with the room key succeeds.
  bridge.noteDialogAnswer({ aid: "d5-3", dialogId: id, action: "submit", valueEnc: { enc: 1, ct: ext.encryptTextCt(entry.rck, "yes") } })
  assert.equal(await p, "yes")
})
