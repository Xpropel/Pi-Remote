// Crypto Phase 3 (tier b) -- extension side: body envelopes, canonical
// normalization + h parity against the relay, encrypted deltas, remote echo
// h replacement, image budget before encryption, and the migration client.
// The reference implementations below are written from raw node:crypto and
// the design's pinned constructions only; they deliberately do NOT reuse
// the extension's helpers on the reference side, so a shared bug cannot
// hide. Relay implementations are imported for the parity corpus.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { createJiti } from "jiti"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const relayStore = require("../relay/store.js")
const relayRooms = require("../relay/rooms.js")

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-crypto-content-"))
const LOG_PATH = path.join(TMP, "ext.log")
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json")
process.env.PI_REMOTE_TOKEN = "content-token-placeholder"
delete process.env.PI_REMOTE_ACCOUNT
delete process.env.PI_REMOTE_DEVICE_KEY_FILE
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {} })

const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

/* ---------- independent reference implementation (raw node:crypto) ---------- */

function refCanonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null"
  if (Array.isArray(v)) return "[" + v.map((x) => refCanonical(x)).join(",") + "]"
  const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort()
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + refCanonical(v[k])).join(",") + "}"
}
function refGcmSeal(key, plainBuf) {
  const nonce = crypto.randomBytes(12)
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce)
  const ct = Buffer.concat([c.update(plainBuf), c.final()])
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64")
}
function refGcmOpen(key, b64) {
  try {
    const raw = Buffer.from(String(b64 || ""), "base64")
    if (raw.length < 29) return null
    const d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12))
    d.setAuthTag(raw.subarray(raw.length - 16))
    return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()])
  } catch { return null }
}
const refH = (rck, m) => crypto.createHmac("sha256", rck).update(Buffer.from(refCanonical(m), "utf8")).digest("hex")
const refRemoteH = (rck, text) => crypto.createHmac("sha256", rck).update(Buffer.from(String(text), "utf8")).digest("hex")
function refSeal(rck, m) {
  return { enc: 1, role: m && m.role, h: refH(rck, m), ct: refGcmSeal(rck, Buffer.from(refCanonical(m), "utf8")) }
}
function refOpen(rck, env) {
  const plain = refGcmOpen(rck, env && env.ct)
  if (!plain) return null
  let body
  try { body = JSON.parse(plain.toString("utf8")) } catch { return null }
  if (!body || refH(rck, body) !== env.h) return null
  return body
}
const refOpenText = (rck, ct) => { const p = refGcmOpen(rck, ct); return p ? p.toString("utf8") : null }

/* ---------- device key material (same shape as the Phase 1/2 tests) ---------- */

function makeKeyData(deviceId = "dev-content-1") {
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
function loadKeyWithAck(ack) {
  const data = makeKeyData()
  if (ack) data.contentKeys = { admin: ack.toString("base64") }
  const file = path.join(TMP, `content-${++keyFileSeq}.key.json`)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  const r = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(r.status, "ok", r.warning || "")
  return { file, key: r.key }
}

/** A Bridge wired for content encryption: key-authed, relay advertises
 *  crypto.content, an ACK is held, and one room is bound + confirmed. All
 *  outgoing frames are captured through a ws stub (objects, parsed). */
function readyBridge(roomId = "room-enc-1") {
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
const eventsOf = (sent, type) => sent.filter((f) => f.type === "event" && f.event && f.event.type === type)

/* ---------- 1) envelope roundtrip against the reference implementation ---------- */

const CORPUS = [
  { role: "user", timestamp: 1700000000001, content: "Hello, world 🌍" },
  { role: "user", timestamp: 1700000000002, content: [{ type: "text", text: "See image" }, { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 123 }] },
  { role: "assistant", timestamp: 1700000000003, content: [{ type: "text", text: "answer" }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "ls -la", nested: { b: [1, 2, { z: null, a: true }] } } }] },
  { role: "toolResult", timestamp: 1700000000004, toolCallId: "tc1", toolName: "bash", isError: false, content: [{ type: "text", text: "total 0\n" }] },
  { role: "bashExecution", timestamp: 1700000000005, command: "echo hi", output: "hi\n", exitCode: 0, cancelled: false, truncated: false },
  { role: "summary", timestamp: 1700000000006, summary: "Compacted summary with \"quotes\" and \\slashes\\" },
  { role: "assistant", timestamp: 1700000000007, content: [{ type: "thinking", thinking: "internal reasoning", thinkingSignature: "sig" }, { type: "text", text: "x".repeat(5000) }] },
  { role: "branchSummary", timestamp: 1700000000008, summary: "branch", details: { deep: { deeper: [3.14, 0, 1e21, "ünïcødé"] } } },
]

test("envelope: extension seal opens under the reference opener and vice versa; h matches the reference HMAC", () => {
  const rck = crypto.randomBytes(32)
  for (const m of CORPUS) {
    const env = ext.sealBody(rck, m)
    assert.equal(env.enc, 1)
    assert.equal(env.role, m.role)
    assert.equal(env.h, refH(rck, m), "h must be HMAC-SHA256(RCK, canonicalJson(m))")
    assert.deepEqual(refOpen(rck, env), m, "reference opener must recover the body")
    assert.deepEqual(ext.openBody(rck, refSeal(rck, m)), m, "extension opener must recover a reference-sealed body")
    // Resealing re-rolls the nonce: ct changes, h does not.
    const env2 = ext.sealBody(rck, m)
    assert.notEqual(env2.ct, env.ct)
    assert.equal(env2.h, env.h)
  }
})

test("envelope: tampered ct, wrong key and forged h are all rejected", () => {
  const rck = crypto.randomBytes(32)
  const m = CORPUS[2]
  const env = ext.sealBody(rck, m)
  const raw = Buffer.from(env.ct, "base64")
  raw[20] ^= 1
  assert.equal(ext.openBody(rck, { ...env, ct: raw.toString("base64") }), null)
  assert.equal(ext.openBody(crypto.randomBytes(32), env), null)
  assert.equal(ext.openBody(rck, { ...env, h: "0".repeat(64) }), null)
  assert.equal(ext.openBody(rck, null), null)
  assert.equal(ext.openBody(rck, { enc: 1, ct: "%%%" }), null)
})

test("parity corpus: extension hashOf equals relay hashOf over the whole corpus (plaintext anchoring parity)", () => {
  for (const m of CORPUS) {
    assert.equal(ext.hashOf(m), relayStore.hashOf(m), `hashOf drift on role ${m.role}`)
  }
  // Role sensitivity and timestamp inclusion mirror the relay exactly.
  const a = { role: "user", timestamp: 42, content: "same" }
  assert.notEqual(ext.hashOf(a), ext.hashOf({ ...a, role: "assistant" }))
  assert.notEqual(ext.hashOf(a), ext.hashOf({ ...a, timestamp: 43 }))
  assert.equal(ext.hashOf(a), relayStore.hashOf(a))
})

test("room key wrap: wrap/unwrap roundtrip under the ACK; wrong ACK fails; key-file persistence recovers the same RCK", () => {
  const ack = crypto.randomBytes(32)
  const rck = crypto.randomBytes(32)
  const wrap = ext.wrapRoomKey(ack, rck)
  assert.deepEqual(ext.unwrapRoomKey(ack, wrap), rck)
  assert.equal(ext.unwrapRoomKey(crypto.randomBytes(32), wrap), null)
  assert.equal(ext.wrapRoomKey(ack, crypto.randomBytes(16)), null)

  const { bridge, file, ack: heldAck } = readyBridge()
  const entry = bridge.ensureRoomKey(bridge.roomId)
  assert.ok(entry, "ensureRoomKey must produce an entry once content is ready")
  assert.equal(entry.ackFp, ext.contentKeyFingerprint(heldAck))
  // The wrap persisted into the key file; a fresh load recovers the same RCK.
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(onDisk.roomKeys[bridge.roomId], entry.rckWrap)
  const reloaded = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(reloaded.status, "ok")
  const bridge2 = new ext.Bridge()
  bridge2.deviceKey = reloaded.key
  bridge2.relayAuth = "key"
  bridge2.relayCaps = new Set(["crypto.content"])
  bridge2.roomId = bridge.roomId
  bridge2.confirmedRoom = bridge.roomId
  const entry2 = bridge2.ensureRoomKey(bridge.roomId)
  assert.deepEqual(entry2.rck, entry.rck, "the RCK survives a restart via the key-file wrap")
})

test("ACK-level envelope (firstMessage / sessionArchive): roundtrip under the bare ACK", () => {
  const ack = crypto.randomBytes(32)
  const env = ext.encryptAckText(ack, "First message preview")
  assert.equal(env.enc, 1)
  assert.equal(refOpenText(ack, env.ct), "First message preview")
  assert.equal(ext.decryptAckText(ack, env), "First message preview")
  assert.equal(ext.decryptAckText(crypto.randomBytes(32), env), null)
})

/* ---------- 2) send path: live events, deltas, tool results ---------- */

test("send path: message_end leaves as an envelope; no body text crosses the wire; input object untouched", () => {
  const { bridge, sent } = readyBridge()
  const msg = { role: "assistant", timestamp: 99, content: [{ type: "text", text: "top secret body" }] }
  bridge.sendEvent({ type: "message_end", message: msg }, true)
  const frames = eventsOf(sent, "message_end")
  assert.equal(frames.length, 1)
  assert.ok(!JSON.stringify(frames[0]).includes("top secret body"), "plaintext body must not appear in the frame")
  const env = frames[0].event.message
  const rck = bridge.roomKeyCache.get(bridge.roomId).rck
  assert.equal(env.enc, 1)
  assert.equal(env.h, refH(rck, msg))
  assert.deepEqual(refOpen(rck, env), msg)
  assert.deepEqual(msg, { role: "assistant", timestamp: 99, content: [{ type: "text", text: "top secret body" }] }, "the caller's message object must not be mutated")
})

test("deltas: encrypted text_delta chunks reassemble to exactly the message_end body text", () => {
  const { bridge, sent } = readyBridge()
  const rck = () => bridge.roomKeyCache.get(bridge.roomId).rck
  const chunks = ["Hel", "lo ", "cipher", " world"]
  for (const delta of chunks) {
    bridge.sendEvent({ type: "message_update", message: { role: "assistant", content: [] }, assistantMessageEvent: { type: "text_delta", delta } }, false)
  }
  const updates = eventsOf(sent, "message_update")
  assert.equal(updates.length, chunks.length)
  let joined = ""
  for (const f of updates) {
    const ame = f.event.assistantMessageEvent
    assert.equal(ame.enc, 1)
    // Design section 7: the delta text field itself becomes the ct string.
    assert.ok(!chunks.includes(ame.delta), "the delta field must hold ciphertext, not the plaintext chunk")
    joined += refOpenText(rck(), ame.delta)
  }
  const full = { role: "assistant", timestamp: 7, content: [{ type: "text", text: "Hello cipher world" }] }
  bridge.sendEvent({ type: "message_end", message: full }, true)
  const endEnv = eventsOf(sent, "message_end")[0].event.message
  const body = refOpen(rck(), endEnv)
  assert.equal(joined, "Hello cipher world")
  assert.equal(joined, body.content[0].text, "reassembled deltas must equal the sealed body text")
})

test("send path: seal whole tool results and bash deltas, suppress unsupported private dialogs", () => {
  const { bridge, sent } = readyBridge()
  const rck = () => bridge.roomKeyCache.get(bridge.roomId).rck
  bridge.sendEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: { content: [{ type: "text", text: "secret file contents" }, { type: "image", mimeType: "image/png", data: "AAAA" }] }, isError: false }, true)
  const toolFrame = eventsOf(sent, "tool_execution_end")[0]
  assert.ok(!JSON.stringify(toolFrame).includes("secret file contents"))
  assert.equal(toolFrame.event.result.enc, 1)
  assert.equal(toolFrame.event.result.content, undefined)
  const blocks = JSON.parse(refOpenText(rck(), toolFrame.event.result.ct)).content
  assert.equal(blocks[0].text, "secret file contents")
  assert.deepEqual(blocks[1], { type: "image", mimeType: "image/png", data: "AAAA" })

  bridge.sendEvent({ type: "bash_execution_update", id: "b1", delta: "secret command output" }, false)
  const bashFrame = eventsOf(sent, "bash_execution_update")[0]
  assert.equal(bashFrame.event.enc, 1)
  assert.equal(refOpenText(rck(), bashFrame.event.delta), "secret command output", "the delta field itself becomes the ct string")

  bridge.sendEvent({ type: "dialog_open", id: "d1", kind: "select", title: "Pick one", options: ["A", "B"] }, true)
  const dialog = eventsOf(sent, "dialog_open")[0]
  assert.equal(dialog, undefined, "a key room without dialog protection keeps interaction text local")
})

/* ---------- 3) remote echo: h replaces text comparison ---------- */

function userEnd(text, ts) {
  return { type: "message_end", message: { role: "user", timestamp: ts, content: [{ type: "text", text }] } }
}

test("remote echo: enc frame carries ct+h (no text); the superseding user message is stamped with echoH", () => {
  const { bridge, sent } = readyBridge()
  bridge.echoRemote("remote line", "cid-9")
  const echo = eventsOf(sent, "remote_message")[0]
  assert.ok(echo, "echo frame sent")
  assert.equal(echo.event.text, undefined)
  assert.equal(echo.event.enc, 1)
  assert.equal(echo.event.cid, "cid-9")
  const rck = bridge.roomKeyCache.get(bridge.roomId).rck
  assert.equal(refOpenText(rck, echo.event.ct), "remote line")
  assert.equal(echo.event.h, refRemoteH(rck, "remote line"))

  bridge.sendEvent(userEnd("remote line", 1000), true)
  const end = eventsOf(sent, "message_end")[0]
  assert.equal(end.event.message.echoH, echo.event.h, "the user envelope must carry the echo's h so the relay can retire the remote record by equality")
  assert.equal(end.event.message.h, refH(rck, userEnd("remote line", 1000).message), "the envelope h stays the canonical body hash")
})

test("remote echo: duplicate texts retire FIFO; an unmatched user message gets no echoH", () => {
  const { bridge, sent } = readyBridge()
  bridge.echoRemote("ok", "c1")
  bridge.echoRemote("ok", "c2")
  const echos = eventsOf(sent, "remote_message")
  assert.equal(echos.length, 2)
  assert.equal(echos[0].event.h, echos[1].event.h, "identical texts share one h value (that is why retirement is FIFO)")
  bridge.sendEvent(userEnd("ok", 1), true)
  bridge.sendEvent(userEnd("ok", 2), true)
  bridge.sendEvent(userEnd("ok", 3), true)
  const ends = eventsOf(sent, "message_end")
  assert.equal(ends[0].event.message.echoH, echos[0].event.h)
  assert.equal(ends[1].event.message.echoH, echos[0].event.h)
  assert.equal(ends[2].event.message.echoH, undefined, "queue drained: the third identical message must not inherit an echo h")
  bridge.sendEvent(userEnd("never echoed", 4), true)
  assert.equal(eventsOf(sent, "message_end")[3].event.message.echoH, undefined)
})

test("remote echo: the [Image ...] suffix rule still matches (user text = remote text + image hint lines)", () => {
  const { bridge, sent } = readyBridge()
  bridge.echoRemote("how about this", "c7")
  const echo = eventsOf(sent, "remote_message")[0]
  bridge.sendEvent(userEnd("how about this\n\n[Image: /tmp/shot.png]", 5), true)
  const end = eventsOf(sent, "message_end")[0]
  assert.equal(end.event.message.echoH, echo.event.h)
  // A non-image suffix must NOT match.
  bridge.echoRemote("another line", "c8")
  bridge.sendEvent(userEnd("another line\n\nplain suffix", 6), true)
  assert.equal(eventsOf(sent, "message_end")[1].event.message.echoH, undefined)
})

test("remote failure: the failure frame carries h (no text) and consumes the echo, so a later identical message is not stamped", () => {
  const { bridge, sent } = readyBridge()
  bridge.echoRemote("doomed message", "c5")
  const echo = eventsOf(sent, "remote_message")[0]
  bridge.failRemote("doomed message", "inject timeout", null, "c5", "timeout")
  const failed = eventsOf(sent, "remote_message_failed")[0]
  assert.ok(failed)
  assert.equal(failed.event.text, undefined)
  assert.equal(failed.event.enc, 1)
  assert.equal(failed.event.h, echo.event.h)
  assert.equal(failed.event.code, "timeout")
  bridge.sendEvent(userEnd("doomed message", 8), true)
  assert.equal(eventsOf(sent, "message_end")[0].event.message.echoH, undefined, "a consumed echo must not stamp a later message")
})

/* ---------- 4) image budget before encryption ---------- */

test("image budget: oversized and over-total images are placeholdered inside the sealed body, matching the relay's plaintext trimming", () => {
  const { bridge, sent } = readyBridge()
  const big = "A".repeat(200_000)   // over the 128K per-image cap
  const mid1 = "B".repeat(100_000)  // under per-image cap
  const mid2 = "C".repeat(100_000)  // pushes the batch over the 192K total cap
  const msg = {
    role: "user", timestamp: 11,
    content: [
      { type: "image", mimeType: "image/png", data: big },
      { type: "image", mimeType: "image/jpeg", data: mid1 },
      { type: "image", mimeType: "image/png", data: mid2 },
      { type: "text", text: "three images" },
    ],
  }
  bridge.sendEvent({ type: "message_end", message: msg }, true)
  const env = eventsOf(sent, "message_end")[0].event.message
  const rck = bridge.roomKeyCache.get(bridge.roomId).rck
  const opened = refOpen(rck, env)
  const relayTrimmed = structuredClone(msg)
  relayRooms.shrinkImagesDeep(relayTrimmed) // mutates in place, returns the omission count
  assert.deepEqual(opened, relayTrimmed, "pre-encryption trimming must equal the relay's plaintext trimming, byte for byte in structure")
  assert.deepEqual(opened.content[0], { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 150000 })
  assert.equal(opened.content[1].data.length, 100_000, "the first in-budget image survives")
  assert.equal(opened.content[2].omitted, true, "the image that overflows the total budget is omitted")
  assert.equal(msg.content[0].data.length, 200_000, "the caller's message keeps its full data")
})

/* ---------- 5) crypto_required: never fall back to plaintext ---------- */

test("a known private room without a key suppresses status text as well as messages", () => {
  const { bridge, sent, roomId } = readyBridge()
  bridge.relayEncRooms.add(roomId)
  bridge.deviceKey = null
  for (const event of [
    { type: "ext_status", statuses: { secret: "private" }, widgets: [] },
    { type: "auto_retry_start", errorMessage: "private" },
    { type: "agent_state", agents: [{ name: "private" }] },
    { type: "ext_notify", message: "private" },
    { type: "session_before_compact", customInstructions: "private" },
  ]) bridge.sendEvent(event, true)
  assert.equal(sent.length, 0)
})

test("crypto_required: withhold bodies, private dialogs and snapshots", () => {
  const { bridge, sent } = readyBridge()
  bridge.handle({ type: "error", code: "crypto_required", message: "room requires crypto.content" })
  assert.equal(bridge.encWriteRejected, true)
  const before = sent.length
  bridge.sendEvent({ type: "message_end", message: { role: "user", timestamp: 1, content: "x" } }, true)
  assert.equal(sent.length, before, "a body event must not be sent after crypto_required")
  bridge.sendEvent({ type: "dialog_open", id: "d", kind: "input", title: "t" }, true)
  assert.equal(sent.length, before, "private dialogs cannot fall back to plaintext")
  bridge.mirror = () => [{ role: "user", timestamp: 2, content: "y" }]
  bridge.pushSnapshot("test")
  assert.equal(sent.filter((f) => f.type === "snapshot").length, 0, "no plaintext snapshot fallback either")
})

/* ---------- 6) migration client ---------- */

const MIG_MSGS = [
  { role: "user", timestamp: 1001, content: "Migration prompt one" },
  { role: "assistant", timestamp: 1002, content: [{ type: "text", text: "Migration reply one" }] },
  { role: "user", timestamp: 1003, content: "Migration prompt two" },
]
function migrationBridge() {
  const ctx = readyBridge("room-mig-1")
  ctx.bridge.mirror = () => MIG_MSGS.map((m) => structuredClone(m))
  return ctx
}

test("migration: send the full declaration and trailer together without resetting the branch", () => {
  const { bridge, sent, ack, roomId } = migrationBridge()
  const gen = bridge.gen
  bridge.handle({ type: "room_registered", room: roomId, msgCount: MIG_MSGS.length })
  assert.equal(bridge.gen, gen)
  assert.equal(sent.some((f) => f.type === "room_register"), false)
  assert.ok(bridge.migrationPending, "migration must be pending after a plaintext-history registration")
  assert.equal(bridge.migrationPending.msgCount, MIG_MSGS.length)
  const rck = bridge.roomKeyCache.get(roomId).rck
  assert.equal(bridge.migrationPending.lastHash, refH(rck, MIG_MSGS[MIG_MSGS.length - 1]), "lastHash is the last record's envelope h")
  const snap = sent.find((f) => f.type === "snapshot")
  assert.ok(snap)
  assert.equal(snap.enc, 1)
  assert.equal(snap.ackFp, ext.contentKeyFingerprint(ack))
  assert.deepEqual(ext.unwrapRoomKey(ack, snap.rckWrap), rck)
  assert.deepEqual(snap.migration, { msgCount: MIG_MSGS.length, lastHash: bridge.migrationPending.lastHash })
  assert.ok(!JSON.stringify(snap).includes("Migration prompt one"), "the migrated history must not cross as plaintext")
  assert.equal(snap.messages.length, MIG_MSGS.length)
  snap.messages.forEach((env, i) => assert.deepEqual(refOpen(rck, env), MIG_MSGS[i]))

  bridge.handle({ type: "migration_result", room: roomId, ok: true })
  assert.equal(bridge.migrationPending, null)
  assert.equal(bridge.plainHistoryRooms.has(roomId), false)
})

test("migration: a failed verification keeps the pending state (re-entrant) and re-offers the trailer; a busy room defers", async () => {
  const { bridge, sent, roomId } = migrationBridge()
  bridge.handle({ type: "room_registered", room: roomId, msgCount: MIG_MSGS.length })
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(bridge.migrationPending)
  bridge.handle({ type: "room_registered", room: roomId, msgCount: MIG_MSGS.length })
  assert.equal(sent.filter((f) => f.type === "snapshot" && f.migration).length, 1, "trailer offered once")
  bridge.handle({ type: "migration_result", room: roomId, ok: false, reason: "count_mismatch" })
  assert.ok(bridge.migrationPending, "verify failure must keep the migration pending for re-entry")
  assert.equal(bridge.plainHistoryRooms.has(roomId), true, "plaintext history is still the room's state until a verified migration lands")

  assert.equal(bridge.roomPayload().enc, undefined, "no proposed metadata on reconnect before verification")
  bridge.sendEvent({ type: "message_end", message: MIG_MSGS[0] }, true)
  assert.equal(sent.some((f) => f.event?.type === "message_end"), false, "no live bodies mixed into the old generation")
  bridge.handle({ type: "room_registered", room: roomId, msgCount: MIG_MSGS.length })
  const snaps = sent.filter((f) => f.type === "snapshot")
  assert.equal(snaps.length, 2, "the next idle probe re-offers the migration after rejection")
  assert.ok(snaps[1].migration && snaps[1].rckWrap)
  // If the successful acknowledgment went missing, the committed generation
  // is authoritative on reconnect and must not be migrated twice.
  bridge.migrationTrailerSent = false
  const hashes = snaps[1].messages.map(m => m.h)
  bridge.handle({ type: "room_registered", room: roomId, enc: 1, msgCount: hashes.length, firstHash: hashes[0], lastHash: hashes.at(-1) })
  assert.equal(bridge.migrationPending, null)
  assert.equal(sent.filter((f) => f.type === "snapshot").length, 2)

  // Busy room: migration refuses to start while live traffic is in flight.
  const busy = migrationBridge()
  busy.bridge.busy = true
  busy.bridge.handle({ type: "room_registered", room: busy.roomId, msgCount: MIG_MSGS.length })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(busy.bridge.migrationPending, null, "no migration while the room is busy")
  assert.equal(busy.bridge.plainHistoryRooms.has(busy.roomId), true)
})

test("migration: empty or oversized mirrors cannot replace history and a later complete offer can retry", () => {
  const { bridge, sent, roomId } = migrationBridge()
  const anchor = { type: "room_registered", room: roomId, msgCount: MIG_MSGS.length }
  const mirror = bridge.mirror
  bridge.mirror = () => []
  bridge.handle(anchor)
  assert.equal(sent.some(f => f.type === "snapshot"), false)
  bridge.mirror = mirror
  const serialize = bridge.serializeSnapshot.bind(bridge)
  let allowDrop
  bridge.serializeSnapshot = (_messages, _extra, drop) => { allowDrop = drop; return null }
  bridge.handle(anchor)
  assert.equal(allowDrop, false)
  assert.equal(bridge.migrationTrailerSent, false)
  assert.equal(sent.some(f => f.type === "snapshot"), false)
  bridge.serializeSnapshot = serialize
  bridge.handle(anchor)
  assert.ok(sent.some(f => f.type === "snapshot" && f.migration))
})

test("migration: without a held ACK nothing starts (room stays plaintext, clearly skipped)", async () => {
  const { key } = loadKeyWithAck(null)
  const bridge = new ext.Bridge()
  const sent = []
  bridge.ws = { bufferedAmount: 0, readyState: 1, send(s) { sent.push(JSON.parse(s)) }, close() {} }
  bridge.connected = true
  bridge.authed = true
  bridge.deviceKey = key
  bridge.relayAuth = "key"
  bridge.relayCaps = new Set(["crypto.auth", "crypto.content"])
  bridge.roomId = "room-mig-2"
  bridge.mirror = () => MIG_MSGS.map((m) => structuredClone(m))
  bridge.handle({ type: "room_registered", room: "room-mig-2", msgCount: MIG_MSGS.length })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(bridge.contentReady(), false)
  assert.equal(bridge.migrationPending, null)
  assert.equal(sent.some((f) => f.type === "room_register" && f.room && f.room.enc === 1), false, "no enc meta is offered without an ACK")
})

// Drive the shipped Bridge's frames through the real relay. No UI, model, or
// external account is required. Only the device's paired state is simulated.
async function keyRoomWire(t, init) {
  const { openDataRelay } = await import("./helpers/data-relay.mjs")
  const WebSocket = require("ws")
  const { once } = require("node:events")
  const fixture = migrationBridge()
  const { bridge, sent, roomId } = fixture
  const key = bridge.deviceKey
  const oldDevice = process.env.PI_REMOTE_DEVICE_ID
  const oldMode = process.env.PI_REMOTE_SESSION_ACCESS
  const { relay, close } = await openDataRelay({ persistTranscripts: true })
  const ws = new WebSocket("ws://127.0.0.1:" + relay.localPort)
  t.after(async () => {
    bridge.clearTimers()
    ws.terminate()
    await close()
    if (oldDevice === undefined) delete process.env.PI_REMOTE_DEVICE_ID
    else process.env.PI_REMOTE_DEVICE_ID = oldDevice
    if (oldMode === undefined) delete process.env.PI_REMOTE_SESSION_ACCESS
    else process.env.PI_REMOTE_SESSION_ACCESS = oldMode
  })
  process.env.PI_REMOTE_DEVICE_ID = key.deviceId
  process.env.PI_REMOTE_SESSION_ACCESS = "all"
  bridge.cwd = TMP
  bridge.authed = false
  bridge.confirmedRoom = null
  relay.index.touchAccount("admin")
  relay.index.upsertDevice("admin", {
    id: key.deviceId, platform: "linux", name: "Fixture", sessionAccess: "all", pairedAt: Date.now(),
    keys: { sign: { alg: "ed25519", pub: key.signPubB64, addedAt: Date.now() }, box: { alg: "p256", pub: key.boxPubB64 } },
  })
  const { bindWriter } = require("../relay/transcriptTarget.js")
  const policy = relay.index.sessionPolicy("admin", key.deviceId)
  assert.ok(bindWriter(relay, "admin", key.deviceId, { id: roomId, cwd: TMP }, null, policy))
  init?.({ relay, ...fixture })
  await once(ws, "open")
  const inbound = []
  ws.on("message", data => inbound.push(JSON.parse(data)))
  const send = frame => ws.send(JSON.stringify(frame))
  const next = async type => {
    const deadline = Date.now() + 5000
    for (;;) {
      const index = inbound.findIndex(f => f.type === type || f.type === "error")
      if (index >= 0) {
        const frame = inbound.splice(index, 1)[0]
        assert.equal(frame.type, type, "waiting for " + type + ", got " + frame.type + " " + (frame.code || ""))
        return frame
      }
      if (Date.now() > deadline) throw new Error("Missing " + type)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
  }
  bridge.pendingClientNonce = crypto.randomBytes(ext.CLIENT_NONCE_BYTES).toString("base64")
  send(ext.authFrame(process.env, process.platform, {
    deviceId: key.deviceId, keyFp: key.keyFp, clientNonce: bridge.pendingClientNonce,
  }))
  bridge.handle(await next("auth_challenge"))
  const signed = sent.shift()
  assert.equal(signed?.type, "auth_response")
  send(signed)
  const auth = await next("auth_result")
  assert.equal(auth.ok, true, auth.code)
  bridge.handle(auth)
  assert.deepEqual(sent.map(f => f.type), ["ack_report", "room_register"])
  send(sent[0])
  assert.equal(sent[1].room.enc, undefined, "the first probe cannot overwrite existing room key material")
  send(sent[1])
  const probe = await next("room_registered")
  assert.equal(probe.keyPending, true)
  assert.equal(!!relay.rooms.peek(roomId).online, false)
  return { ...fixture, send, next, probe, relay }
}

test("migration wire: a key-authenticated Bridge preserves readable history until a verified replacement", async t => {
  const { relay, bridge, sent, roomId, probe, send, next } = await keyRoomWire(t, ({ relay, roomId }) => {
    relay.store.seedOrMerge(roomId, MIG_MSGS)
  })
  const checkOriginal = () => {
    const state = relay.store.snapshot(roomId)
    assert.equal(state.rev, probe.rev)
    assert.equal(relay.store.info(roomId).enc, 0)
    assert.deepEqual(state.items.map(line => JSON.parse(line)), MIG_MSGS)
    assert.equal(!!relay.rooms.peek(roomId).online, false)
  }
  assert.equal(probe.msgCount, MIG_MSGS.length)
  assert.equal(probe.enc, 0)
  checkOriginal()
  bridge.handle(probe)
  const candidate = sent.find(f => f.type === "snapshot" && f.migration)
  assert.ok(candidate)
  assert.equal(bridge.keyState.stage, "migrate")
  assert.equal(JSON.stringify(sent).includes(MIG_MSGS[0].content), false)
  send({ ...candidate, migration: undefined })
  assert.equal((await next("error")).code, "crypto_required", "an ordinary seed cannot replace history")
  checkOriginal()
  send({ ...candidate, migration: { ...candidate.migration, msgCount: 99 } })
  const refused = await next("migration_result")
  assert.equal(refused.ok, false)
  assert.equal(refused.reason, "trailer_mismatch")
  checkOriginal()
  bridge.handle(refused)
  bridge.requestSync("retry")
  assert.equal(sent.at(-1).type, "sync")
  send(sent.at(-1))
  bridge.handle(await next("room_registered"))
  const retry = sent.filter(f => f.migration).at(-1)
  assert.ok(retry && retry !== candidate)
  send(retry)
  const verified = await next("migration_result")
  assert.equal(verified.ok, true)
  bridge.handle(verified)
  assert.equal(bridge.migrationPending, null)
  assert.equal(bridge.keyState.stage, "migrate", "no business traffic before final activation")
  bridge.handle(await next("room_registered"))
  assert.equal(bridge.keyState.stage, "ready")
  assert.equal(relay.rooms.peek(roomId).online, true)
  const migrated = relay.store.snapshot(roomId)
  assert.equal(migrated.enc, 1)
  assert.notEqual(migrated.rev, probe.rev)
  const entry = bridge.roomKeyCache.get(roomId)
  assert.ok(migrated.keyInfo.rckWrap === entry.rckWrap)
  assert.deepEqual(migrated.items.map(line => ext.openBody(entry.rck, JSON.parse(line))), MIG_MSGS)
})

test("room wire: restore the existing wrap before activating, including across an account key rotation", async t => {
  const prior = crypto.randomBytes(32)
  const secret = crypto.randomBytes(32)
  const { relay, bridge, sent, roomId, probe, send, next } = await keyRoomWire(t, ({ relay, bridge, roomId, file }) => {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"))
    doc.contentKeysPrev = { admin: prior.toString("base64") }
    fs.writeFileSync(file, JSON.stringify(doc))
    bridge.deviceKey = ext.parseDeviceKeyData(doc, file).key
    const ackFp = ext.contentKeyFingerprint(prior)
    const rckWrap = ext.wrapRoomKey(prior, secret)
    assert.equal(!!relay.store.setEncMeta(roomId, { enc: 1, ackFp, rckWrap }), true)
  })
  assert.equal(probe.enc, 1)
  assert.equal(bridge.roomKeyCache.size, 0)
  bridge.handle(probe)
  assert.equal(bridge.keyState.stage, "declare")
  assert.equal(!!relay.rooms.peek(roomId).online, false)
  assert.ok(bridge.roomKeyCache.get(roomId).rck.equals(secret))
  const confirm = sent.at(-1)
  assert.equal(confirm.type, "room_register")
  assert.equal(confirm.room.enc, 1)
  assert.ok(confirm.room.rckWrap === probe.keyInfo.rckWrap)
  send(confirm)
  bridge.handle(await next("room_registered"))
  assert.equal(bridge.keyState.stage, "ready")
  assert.equal(relay.rooms.peek(roomId).online, true)
  assert.ok(sent.some(f => f.type === "snapshot" && f.messages.every(m => m.enc === 1)))
})

test("private task labels and external IDs stay in Pi. A protected session can still report checklist counts", () => {
  const { bridge, sent } = readyBridge()
  const event = { type: "task_list_state", source: "plan", tasks: [
    { id: "project label", content: "private topic", activeForm: "private operation", status: "in_progress" },
    { id: "internal name", content: "next step", status: "pending" },
  ] }
  bridge.sendEvent(event, true)
  const [out] = eventsOf(sent, event.type)
  assert.ok(out)
  assert.equal(out.event.redacted, true)
  assert.deepEqual(out.event.tasks, [
    { id: "1", content: "Task 1", status: "in_progress" },
    { id: "2", content: "Task 2", status: "pending" },
  ])
  assert.equal(event.tasks[0].content, "private topic", "Pi keeps the original")
  bridge.encWriteRejected = true
  bridge.sendEvent(event, true)
  assert.equal(eventsOf(sent, event.type).length, 1)
})
