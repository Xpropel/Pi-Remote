// Crypto phase 1 · extension bridge (design A §3.1/§3.2/§3.3): profile key loading,
// challenge-signature auth, and ACK request/unwrap/persistence. Verification and wrapping are
// re-implemented here using raw node:crypto to cross-check the extension implementation.
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { createJiti } from "jiti"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const require = createRequire(import.meta.url)
const { keyFingerprint } = require("../relay/util.js")

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "pi-remote-crypto-auth-"))
const LOG_PATH = path.join(TMP, "ext.log")
process.env.PI_REMOTE_LOG = LOG_PATH
process.env.PI_REMOTE_ATTACH_FILE = path.join(TMP, "missing-attach.json")
process.env.PI_REMOTE_TOKEN = "test-token"
delete process.env.PI_REMOTE_ACCOUNT
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }) } catch {} })

const jiti = createJiti(import.meta.url, { interopDefault: false })
const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

/* ---------- Test material: a single device key file (§3.1 shape) ---------- */
function makeKeyData(deviceId = "dev-crypto-1") {
  const sign = crypto.generateKeyPairSync("ed25519")
  const box = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const der = (k, type) => k.export({ format: "der", type }).toString("base64")
  const data = {
    v: 1,
    deviceId,
    createdAt: 1700000000000,
    sign: { alg: "ed25519", pub: der(sign.publicKey, "spki"), priv: der(sign.privateKey, "pkcs8") },
    box: { alg: "p256", pub: der(box.publicKey, "spki"), priv: der(box.privateKey, "pkcs8") },
  }
  return { data, sign, box }
}

function writeKeyFile(data, name = "device.key.json") {
  const file = path.join(TMP, name)
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 })
  return file
}

function loadOk(data, name) {
  const file = writeKeyFile(data, name)
  const r = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(r.status, "ok", r.warning || "")
  return { file, key: r.key }
}

/* ---------- 1) Profile key loading ---------- */

test("key load: unset env var -> none (normal keyless environment)", () => {
  assert.deepEqual(ext.loadDeviceKey({}), { status: "none" })
  assert.deepEqual(ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: "  " }), { status: "none" })
})

test("key load: valid key file -> ok, fingerprint matches relay/util", () => {
  const { data, sign } = makeKeyData()
  const { key } = loadOk(data)
  assert.equal(key.deviceId, "dev-crypto-1")
  const signPubDer = sign.publicKey.export({ format: "der", type: "spki" })
  assert.equal(key.keyFp, keyFingerprint(signPubDer), "keyFp must match relay keyFingerprint exactly")
  assert.equal(key.keyFp, ext.keyFingerprintHex(signPubDer))
  assert.equal(key.keyFp.length, 16)
})

test("key load: missing file is distinguishable from a damaged key", () => {
  const r = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: path.join(TMP, "no-such.key.json") })
  assert.equal(r.status, "missing")
  assert.match(r.warning, /missing/)
  assert.equal(r.key, undefined)
})

test("key load: corrupted (bad JSON / wrong alg / mismatched pair / mismatched deviceId) -> refuse connection", () => {
  const badJson = path.join(TMP, "bad.key.json")
  fs.writeFileSync(badJson, "{not json")
  assert.equal(ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: badJson }).status, "blocked")

  const { data } = makeKeyData()
  const wrongAlg = { ...data, sign: { ...data.sign, alg: "rsa" } }
  assert.equal(loadStatus(wrongAlg), "blocked")

  const other = makeKeyData("dev-other")
  const mismatched = { ...data, sign: { ...data.sign, pub: other.data.sign.pub } }
  const r1 = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: writeKeyFile(mismatched, "mismatch.key.json") })
  assert.equal(r1.status, "blocked")
  assert.match(r1.warning, /does not match/)

  const r2 = ext.loadDeviceKey({
    PI_REMOTE_DEVICE_KEY_FILE: writeKeyFile(data, "idmismatch.key.json"),
    PI_REMOTE_DEVICE_ID: "dev-someone-else",
  })
  assert.equal(r2.status, "blocked")
  assert.match(r2.warning, /does not match/)
})

test("an unfinished unbound identity is distinct from a damaged or swapped identity", () => {
  const { data } = makeKeyData("")
  assert.equal(loadStatus(data), "unregistered")
  assert.equal(loadStatus({ ...data, contentKeys: { admin: "not-a-reusable-key" } }), "blocked")
  assert.equal(loadStatus({ ...data, deviceId: ".." }), "blocked")
  const bom = writeKeyFile({ ...data, deviceId: "bound" }, "bom.key.json")
  fs.writeFileSync(bom, "\ufeff" + fs.readFileSync(bom, "utf8"))
  assert.equal(ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: bom }).status, "ok")
})

test("a failed credential selection cannot initialize any remote handlers", () => {
  const selected = process.env.PI_REMOTE_DEVICE_KEY_FILE
  const previousId = process.env.PI_REMOTE_DEVICE_ID
  const file = writeKeyFile(makeKeyData("other").data, "selected.key.json")
  const before = fs.readFileSync(file)
  process.env.PI_REMOTE_DEVICE_KEY_FILE = file
  process.env.PI_REMOTE_DEVICE_ID = "this-computer"
  try {
    const handlers = []
    ext.default({ on: name => handlers.push(name), registerCommand: name => handlers.push(name) })
    assert.deepEqual(handlers, [])
    assert.equal(fs.readFileSync(file).equals(before), true)
  } finally {
    if (selected === undefined) delete process.env.PI_REMOTE_DEVICE_KEY_FILE
    else process.env.PI_REMOTE_DEVICE_KEY_FILE = selected
    if (previousId === undefined) delete process.env.PI_REMOTE_DEVICE_ID
    else process.env.PI_REMOTE_DEVICE_ID = previousId
  }
})

function loadStatus(data) {
  return ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: writeKeyFile(data, "probe-" + Math.random().toString(36).slice(2) + ".key.json") }).status
}

/* ---------- 2) auth frame for identity and token modes ---------- */

test("authFrame: a device credential excludes the shared token", () => {
  const env = { PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "tok-1", PI_REMOTE_TOKEN: "shared-1" }
  const f = ext.authFrame(env, "linux")
  assert.deepEqual(f.caps, ext.CLIENT_CAPS)
  assert.equal(f.deviceId, "dev-1")
  assert.equal(f.deviceToken, "tok-1")
  assert.ok(!("token" in f))
  assert.ok(!("keyFp" in f) && !("clientNonce" in f))
})

test("authFrame: key mode declares crypto.auth, carries keyFp/clientNonce, omits deviceToken (§7)", () => {
  const env = { PI_REMOTE_DEVICE_ID: "dev-1", PI_REMOTE_DEVICE_TOKEN: "tok-1", PI_REMOTE_TOKEN: "shared-1" }
  const clientNonce = crypto.randomBytes(16).toString("base64")
  const f = ext.authFrame(env, "linux", { deviceId: "dev-1", keyFp: "0123456789abcdef", clientNonce })
  assert.deepEqual(f.caps, [...ext.CLIENT_CAPS, "crypto.auth"])
  assert.equal(f.keyFp, "0123456789abcdef")
  assert.equal(f.clientNonce, clientNonce)
  assert.equal(f.deviceId, "dev-1")
  assert.ok(!("deviceToken" in f), "auth with keyFp must omit deviceToken")
  assert.ok(!("token" in f), "signed authentication must omit the shared token")
})

/* ---------- 3) challenge signature: independent verification ---------- */

/** Build signing input independently per §3.3 (do not reuse extension helper). */
function authMessage(deviceId, relayNonceB64, clientNonceB64) {
  return Buffer.concat([
    Buffer.from("pi-remote-auth-v1", "utf8"),
    Buffer.from(deviceId, "utf8"),
    Buffer.from(relayNonceB64, "base64"),
    Buffer.from(clientNonceB64, "base64"),
  ])
}

test("challenge signature: independently verifiable; tampering any input fails", () => {
  const { data, sign } = makeKeyData()
  const { key } = loadOk(data, "sign.key.json")
  const relayNonce = crypto.randomBytes(32).toString("base64")
  const clientNonce = crypto.randomBytes(16).toString("base64")
  const sig = ext.signAuthChallenge(key, relayNonce, clientNonce)
  assert.ok(sig, "signature should be produced")
  const pub = crypto.createPublicKey({ key: Buffer.from(data.sign.pub, "base64"), format: "der", type: "spki" })
  const msg = authMessage("dev-crypto-1", relayNonce, clientNonce)
  assert.equal(crypto.verify(null, msg, pub, Buffer.from(sig, "base64")), true)
  // Extension's own verifier also passes
  assert.equal(ext.verifyAuthSignature(data.sign.pub, "dev-crypto-1", relayNonce, clientNonce, sig), true)
  // Tampering: change deviceId, relayNonce, or signature
  assert.equal(crypto.verify(null, authMessage("dev-other", relayNonce, clientNonce), pub, Buffer.from(sig, "base64")), false)
  assert.equal(ext.verifyAuthSignature(data.sign.pub, "dev-crypto-1", crypto.randomBytes(32).toString("base64"), clientNonce, sig), false)
  assert.equal(ext.verifyAuthSignature(data.sign.pub, "dev-crypto-1", relayNonce, clientNonce, crypto.randomBytes(64).toString("base64")), false)
  // Invalid nonce lengths (relay 32B, client 16B) -> refuse to sign
  assert.equal(ext.signAuthChallenge(key, crypto.randomBytes(16).toString("base64"), clientNonce), null)
  assert.equal(ext.signAuthChallenge(key, relayNonce, crypto.randomBytes(32).toString("base64")), null)
})

test("Bridge full chain: auth_challenge -> auth_response; auth_result(key) without ACK requests once", () => {
  const { data } = makeKeyData()
  const { key } = loadOk(data, "bridge.key.json")
  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  const clientNonce = crypto.randomBytes(16).toString("base64")
  bridge.pendingClientNonce = clientNonce
  const relayNonce = crypto.randomBytes(32).toString("base64")
  bridge.handle({ type: "auth_challenge", nonce: relayNonce, expiresAt: Date.now() + 9000 })
  const resp = sent.find((f) => f.type === "auth_response")
  assert.ok(resp, "should respond with auth_response")
  const pub = crypto.createPublicKey({ key: Buffer.from(data.sign.pub, "base64"), format: "der", type: "spki" })
  assert.equal(crypto.verify(null, authMessage("dev-crypto-1", relayNonce, clientNonce), pub, Buffer.from(resp.sig, "base64")), true)

  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  const reqs = sent.filter((f) => f.type === "content_key_request")
  assert.equal(reqs.length, 1, "at most one content_key_request per connection")
  assert.equal(reqs[0].want, "admin")
})

test("Bridge: ignores auth_challenge when not in key mode", () => {
  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.handle({ type: "auth_challenge", nonce: crypto.randomBytes(32).toString("base64") })
  assert.equal(sent.length, 0)
})

test("Bridge: device_revoked / device_mismatch rejection sets authFailed without retrying", () => {
  for (const code of ["device_revoked", "device_mismatch"]) {
    const bridge = new ext.Bridge()
    bridge.handle({ type: "auth_result", ok: false, code, retryable: false, error: "x" })
    assert.equal(bridge.authFailed, true, code)
    assert.equal(bridge.authed, false)
  }
})

/* ---------- 4) ACK delivery: test-side wrap -> bridge unwrap -> disk round-trip ---------- */

/** Independent granter-side ACK wrap per §3.2 using raw node:crypto. */
function wrapAckFor({ granterBoxPriv, recipientBoxPubB64, accountId, granterFp, recipientFp, ack, supersedes }) {
  const pub = crypto.createPublicKey({ key: Buffer.from(recipientBoxPubB64, "base64"), format: "der", type: "spki" })
  const shared = crypto.diffieHellman({ privateKey: granterBoxPriv, publicKey: pub })
  const salt = Buffer.from(`${accountId}:${granterFp}:${recipientFp}`, "utf8")
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from("pi-remote-ack-wrap-v1", "utf8"), 32))
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce)
  if (supersedes) cipher.setAAD(Buffer.from("pi-remote-ack-rotation-v1:" + supersedes, "utf8"))
  const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()])
  return { nonce: nonce.toString("base64"), ct: ct.toString("base64") }
}

test("grant unwrap round-trip + ACK persistence: saved to key file, visible on reload, skips further requests", () => {
  const mine = makeKeyData()
  const { file, key } = loadOk(mine.data, "grant.key.json")
  const granter = makeKeyData("dev-granter")
  const granterFp = keyFingerprint(Buffer.from(granter.data.sign.pub, "base64"))
  const ack = crypto.randomBytes(32)
  const blob = wrapAckFor({
    granterBoxPriv: granter.box.privateKey,
    recipientBoxPubB64: mine.data.box.pub,
    accountId: "admin",
    granterFp,
    recipientFp: key.keyFp,
    ack,
  })

  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  bridge.authed = true
  bridge.relayAuth = "key"
  bridge.handle({ type: "content_key_grant", accountId: "admin", to: key.keyFp, from: granterFp, fromBoxPub: granter.data.box.pub, ...blob })

  // Both memory and disk hold the ACK
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack)
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(onDisk.contentKeys.admin, ack.toString("base64"))
  assert.equal(onDisk.deviceId, "dev-crypto-1", "write-back must preserve other key file fields")
  const reloaded = ext.loadDeviceKey({ PI_REMOTE_DEVICE_KEY_FILE: file })
  assert.equal(reloaded.status, "ok")
  assert.deepEqual(ext.heldContentKey(reloaded.key, "admin"), ack)
  assert.equal(ext.contentKeyFingerprint(ack), crypto.createHash("sha256").update(ack).digest("hex").slice(0, 16))

  // Subsequent auth_result(key) with ACK held sends no content_key_request
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.equal(sent.filter((f) => f.type === "content_key_request").length, 0)
})

test("grant unwrap: wrong recipient, tampered ciphertext, or missing sender pubkey are dropped without persisting", () => {
  const mine = makeKeyData()
  const { file, key } = loadOk(mine.data, "grant-bad.key.json")
  const granter = makeKeyData("dev-granter")
  const granterFp = keyFingerprint(Buffer.from(granter.data.sign.pub, "base64"))
  const ack = crypto.randomBytes(32)
  const blob = wrapAckFor({
    granterBoxPriv: granter.box.privateKey,
    recipientBoxPubB64: mine.data.box.pub,
    accountId: "admin",
    granterFp,
    recipientFp: key.keyFp,
    ack,
  })
  const bridge = new ext.Bridge()
  bridge.send = () => true
  bridge.deviceKey = key
  bridge.authed = true
  bridge.relayAuth = "key"

  bridge.handle({ type: "content_key_grant", accountId: "admin", to: "ffffffffffffffff", from: granterFp, fromBoxPub: granter.data.box.pub, ...blob })
  assert.equal(ext.heldContentKey(key, "admin"), null, "grant addressed to another fingerprint must be ignored")

  const tampered = { ...blob, ct: Buffer.from(blob.ct, "base64").map((b, i) => (i === 3 ? b ^ 1 : b)).toString("base64") }
  bridge.handle({ type: "content_key_grant", accountId: "admin", to: key.keyFp, from: granterFp, fromBoxPub: granter.data.box.pub, ...tampered })
  assert.equal(ext.heldContentKey(key, "admin"), null, "tampered ciphertext must not leave partial key")

  bridge.handle({ type: "content_key_grant", accountId: "admin", to: key.keyFp, from: granterFp, ...blob })
  assert.equal(ext.heldContentKey(key, "admin"), null, "missing sender box pubkey cannot unwrap")

  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.ok(!onDisk.contentKeys || !onDisk.contentKeys.admin, "failure paths must not persist to disk")
})

test("storeAckInKeyFile: read-modify-write preserves concurrent fields and other account entries", () => {
  const mine = makeKeyData()
  const { file, key } = loadOk(mine.data, "merge.key.json")
  key.contentKeys.other = Buffer.alloc(32, 7).toString("base64")
  // Simulate attach updating the file after the bridge loaded it
  const cur = JSON.parse(fs.readFileSync(file, "utf8"))
  cur.createdAt = 1700000099999
  cur.contentKeys = { other: Buffer.alloc(32, 7).toString("base64") }
  fs.writeFileSync(file, JSON.stringify(cur, null, 2) + "\n")
  const ack = crypto.randomBytes(32)
  assert.equal(ext.storeAckInKeyFile(key, "admin", ack), true)
  const afterDisk = JSON.parse(fs.readFileSync(file, "utf8"))
  assert.equal(afterDisk.createdAt, 1700000099999, "must not overwrite fields changed after load")
  assert.equal(afterDisk.contentKeys.other, Buffer.alloc(32, 7).toString("base64"))
  assert.equal(afterDisk.contentKeys.admin, ack.toString("base64"))
  if (process.platform !== "win32") {
    const mode = fs.statSync(file).mode & 0o777
    assert.equal(mode, 0o600, "key file must persist with mode 0600")
  }
})

test("key file with preloaded ACK skips content_key_request on auth_result(key)", () => {
  const mine = makeKeyData()
  const ack = crypto.randomBytes(32)
  const data = { ...mine.data, contentKeys: { admin: ack.toString("base64") } }
  const { key } = loadOk(data, "preloaded.key.json")
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack)
  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId, ackFp: ext.contentKeyFingerprint(ack) })
  assert.equal(sent.filter((f) => f.type === "content_key_request").length, 0)
})

/* ---------- 5) Phase 2: this bridge as grant deliverer + ackFp reconciliation ----------
 * The bridge now ANSWERS content_key_request when it holds the ACK (deliverer
 * side of the section 3.2 wrap contract) and reacts to key_mismatch warnings.
 * The recipient-side unwrap below is written from raw node:crypto only, so the
 * deliverer implementation is checked against an independent implementation. */

/** Test-side independent unwrap (raw node:crypto): recipient side of the wrap contract. */
function unwrapAckRaw({ recipientBoxPriv, granterBoxPubB64, accountId, granterFp, recipientFp, blob }) {
  const pub = crypto.createPublicKey({ key: Buffer.from(granterBoxPubB64, "base64"), format: "der", type: "spki" })
  const shared = crypto.diffieHellman({ privateKey: recipientBoxPriv, publicKey: pub })
  const salt = Buffer.from(`${accountId}:${granterFp}:${recipientFp}`, "utf8")
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from("pi-remote-ack-wrap-v1", "utf8"), 32))
  const ct = Buffer.from(blob.ct, "base64")
  const decipher = crypto.createDecipheriv("aes-256-gcm", wrapKey, Buffer.from(blob.nonce, "base64"))
  decipher.setAuthTag(ct.subarray(ct.length - 16))
  return Buffer.concat([decipher.update(ct.subarray(0, ct.length - 16)), decipher.final()])
}

function logText() {
  try { return fs.readFileSync(LOG_PATH, "utf8") } catch { return "" }
}

test("Phase 2 wrapAckGrant: deliverer wrap unwraps on the recipient side (raw crypto); bad inputs -> null", () => {
  const holder = makeKeyData("dev-holder")
  const { key } = loadOk(holder.data, "wrap.key.json")
  const requester = makeKeyData("dev-requester")
  const requesterFp = keyFingerprint(Buffer.from(requester.data.sign.pub, "base64"))
  const ack = crypto.randomBytes(32)

  const grant = ext.wrapAckGrant(key, "admin", ack, requesterFp, requester.data.box.pub)
  assert.ok(grant, "wrap should produce a grant")
  assert.equal(grant.to, requesterFp)
  assert.equal(Buffer.from(grant.nonce, "base64").length, 12)
  assert.equal(Buffer.from(grant.ct, "base64").length, 48, "ct = 32B ACK + 16B GCM tag")
  const recovered = unwrapAckRaw({
    recipientBoxPriv: requester.box.privateKey,
    granterBoxPubB64: holder.data.box.pub,
    accountId: "admin",
    granterFp: key.keyFp,
    recipientFp: requesterFp,
    blob: grant,
  })
  assert.deepEqual(recovered, ack)

  // Bad inputs are refused, never wrapped into a broken grant.
  assert.equal(ext.wrapAckGrant(key, "admin", ack, "not-a-fingerprint", requester.data.box.pub), null)
  assert.equal(ext.wrapAckGrant(key, "admin", ack, requesterFp, holder.data.sign.pub), null, "an Ed25519 SPKI is not a box public key")
  assert.equal(ext.wrapAckGrant(key, "admin", crypto.randomBytes(16), requesterFp, requester.data.box.pub), null, "ACK must be 32 bytes")
  assert.equal(ext.wrapAckGrant(key, "admin", ack, requesterFp, "%%%not-base64%%%"), null)
})

test("Phase 2 Bridge: serves authenticated requests even when a recipient reconnects", () => {
  const holder = makeKeyData("dev-holder")
  const ack1 = crypto.randomBytes(32)
  const data = { ...holder.data, contentKeys: { admin: ack1.toString("base64") } }
  const { key } = loadOk(data, "answer.key.json")
  const requester = makeKeyData("dev-requester")
  const requesterFp = keyFingerprint(Buffer.from(requester.data.sign.pub, "base64"))
  // The relayed request shape (relay stamps from/fromBoxPub from the roster).
  const request = { type: "content_key_request", from: requesterFp, fromBoxPub: requester.data.box.pub, accountId: "admin" }

  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  const grants = () => sent.filter((f) => f.type === "content_key_grant")

  bridge.handle(request)
  assert.equal(grants().length, 0, "pre-auth requests have no authority")
  bridge.authed = true
  bridge.relayAuth = "key"
  bridge.reportAckFp()
  bridge.handle(request)
  assert.equal(grants().length, 1, "a held ACK must be delivered on request")
  assert.equal(grants()[0].to, requesterFp)
  const recovered1 = unwrapAckRaw({
    recipientBoxPriv: requester.box.privateKey,
    granterBoxPubB64: holder.data.box.pub,
    accountId: "admin",
    granterFp: key.keyFp,
    recipientFp: requesterFp,
    blob: grants()[0],
  })
  assert.deepEqual(recovered1, ack1, "the requester can independently unwrap the bridge's grant")

  bridge.handle(request)
  assert.equal(grants().length, 2, "the relay can send another request after a recipient reconnects")

  // The ACK changed (e.g. rotation delivered a new one): the same requester is answered again.
  const ack2 = crypto.randomBytes(32)
  assert.equal(ext.storeAckInKeyFile(key, "admin", ack2), true)
  bridge.reportAckFp()
  bridge.handle(request)
  assert.equal(grants().length, 3, "the current key is delivered after rotation")
  const recovered2 = unwrapAckRaw({
    recipientBoxPriv: requester.box.privateKey,
    granterBoxPubB64: holder.data.box.pub,
    accountId: "admin",
    granterFp: key.keyFp,
    recipientFp: requesterFp,
    blob: grants()[2],
  })
  assert.deepEqual(recovered2, ack2)

  bridge.socketGone()
  bridge.handle(request)
  assert.equal(grants().length, 3, "a disconnected holder cannot distribute keys")
})

test("Phase 2 Bridge: no ACK held -> request unanswered; other account / malformed / self requests ignored", () => {
  const requester = makeKeyData("dev-requester")
  const requesterFp = keyFingerprint(Buffer.from(requester.data.sign.pub, "base64"))
  const request = { type: "content_key_request", from: requesterFp, fromBoxPub: requester.data.box.pub, accountId: "admin" }

  // No ACK in the key file: silence on the wire, not even an error frame.
  const empty = makeKeyData("dev-empty")
  const { key: emptyKey } = loadOk(empty.data, "answer-empty.key.json")
  const b1 = new ext.Bridge()
  const sent1 = []
  b1.send = (obj) => { sent1.push(obj); return true }
  b1.deviceKey = emptyKey
  b1.authed = true
  b1.relayAuth = "key"
  b1.handle(request)
  assert.equal(sent1.length, 0, "without the ACK the request must stay unanswered")

  // Holding the ACK does not license answering foreign or malformed requests.
  const holder = makeKeyData("dev-holder")
  const ack = crypto.randomBytes(32)
  const { key } = loadOk({ ...holder.data, contentKeys: { admin: ack.toString("base64") } }, "answer-guard.key.json")
  const b2 = new ext.Bridge()
  const sent2 = []
  b2.send = (obj) => { sent2.push(obj); return true }
  b2.deviceKey = key
  b2.authed = true
  b2.relayAuth = "key"
  b2.ackReportedFp = ext.contentKeyFingerprint(ack)
  b2.handle({ ...request, accountId: "someone-else" })
  b2.handle({ type: "content_key_request", from: requesterFp, accountId: "admin" }) // no fromBoxPub
  b2.handle({ type: "content_key_request", from: "zzzzzzzzzzzzzzzz", fromBoxPub: requester.data.box.pub, accountId: "admin" }) // bad fingerprint shape
  b2.handle({ type: "content_key_request", from: key.keyFp, fromBoxPub: holder.data.box.pub, accountId: "admin" }) // self-request
  assert.equal(sent2.filter((f) => f.type === "content_key_grant").length, 0)
  assert.equal(sent2.length, 0, "ignored requests produce no frames at all")
})

test("Phase 2: a viewer-shaped grant is accepted (browser P-256 SPKI output is byte-identical in shape)", () => {
  const mine = makeKeyData()
  const { key } = loadOk(mine.data, "viewer-grant.key.json")
  // The "viewer": VIK/VBK are P-256 key pairs generated by WebCrypto in the
  // browser; its SPKI export is the same 91-byte DER the roster carries.
  const viewerSign = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const viewerBox = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  const der = (k, type) => k.export({ format: "der", type }).toString("base64")
  const viewerSignPubB64 = der(viewerSign.publicKey, "spki")
  const viewerBoxPubB64 = der(viewerBox.publicKey, "spki")
  assert.equal(Buffer.from(viewerBoxPubB64, "base64").length, 91, "P-256 SPKI is 91 bytes in browser and Node output alike")
  const viewerFp = keyFingerprint(Buffer.from(viewerSignPubB64, "base64"))

  const ack = crypto.randomBytes(32)
  const blob = wrapAckFor({
    granterBoxPriv: viewerBox.privateKey,
    recipientBoxPubB64: mine.data.box.pub,
    accountId: "admin",
    granterFp: viewerFp,
    recipientFp: key.keyFp,
    ack,
  })
  // The pure unwrap path accepts it...
  assert.deepEqual(ext.unwrapAckGrant(key, "admin", blob, viewerFp, viewerBoxPubB64), ack)
  // ...and so does the full Bridge accept path, persisting the ACK.
  const bridge = new ext.Bridge()
  bridge.send = () => true
  bridge.deviceKey = key
  bridge.authed = true
  bridge.relayAuth = "key"
  bridge.handle({ type: "content_key_grant", accountId: "admin", to: key.keyFp, from: viewerFp, fromBoxPub: viewerBoxPubB64, ...blob })
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack)
})

test("Phase 2: ackFp reconciliation in auth_result + key_mismatch warning reaction (log-only, keys untouched)", () => {
  const mine = makeKeyData()
  const ack = crypto.randomBytes(32)
  const { key } = loadOk({ ...mine.data, contentKeys: { admin: ack.toString("base64") } }, "ackfp.key.json")
  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key

  // Relay reports a different account ackFp than ours: the divergence is logged.
  let mark = logText().length
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId, ackFp: "0000000000000000" })
  assert.match(logText().slice(mark), /key_mismatch/, "a diverging auth_result.ackFp must surface as a warning")

  // Matching ackFp: no divergence warning, no key request.
  mark = logText().length
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId, ackFp: ext.contentKeyFingerprint(ack) })
  assert.ok(!/key_mismatch/.test(logText().slice(mark)), "a matching ackFp stays quiet")
  assert.equal(sent.filter((f) => f.type === "content_key_request").length, 0)

  // The relay's key_mismatch warning (error-code form): logged loudly, and the
  // bridge neither drops/replaces its ACK nor emits any key-changing frame.
  mark = logText().length
  bridge.handle({ type: "error", code: "key_mismatch", message: "Content key fingerprints do not match across clients on this account" })
  assert.match(logText().slice(mark), /key_mismatch/)
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack, "the held ACK must survive a key_mismatch warning untouched")
  assert.equal(sent.filter((f) => f.type === "content_key_grant" || f.type === "key_update").length, 0, "no automatic rotation or re-delivery")

  // Bare-frame form (defensive): same reaction.
  mark = logText().length
  bridge.handle({ type: "key_mismatch", message: "diverged" })
  assert.match(logText().slice(mark), /key_mismatch/)
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack)
})

/* ---------- 6) Phase 2 follow-up: ack_report emission ----------
 * Relay-side ackFp reconciliation (relay/acktrack.js + the ack_report case in
 * relay/local.js) is driven by ack_report{ackFp} frames from key-authed ends.
 * The bridge must report its held ACK fingerprint after key auth, report a
 * grant that arrives mid-connection, re-report when the ACK changes, and stay
 * silent on token connections and while no ACK is held. */

/** Build a relayed grant frame delivering `ack` to the bridge owning `key`. */
function grantFrameFor(key, recipientData, ack, supersedes) {
  const granter = makeKeyData("dev-granter")
  const granterFp = keyFingerprint(Buffer.from(granter.data.sign.pub, "base64"))
  const blob = wrapAckFor({
    granterBoxPriv: granter.box.privateKey,
    recipientBoxPubB64: recipientData.box.pub,
    accountId: "admin",
    granterFp,
    recipientFp: key.keyFp,
    ack, supersedes,
  })
  return { type: "content_key_grant", accountId: "admin", to: key.keyFp, from: granterFp, fromBoxPub: granter.data.box.pub, ...blob,
    ...(supersedes && { purpose: "rotation", supersedes }) }
}

test("Phase 2 ack_report: key auth with ACK held reports exactly once per connection; reconnect re-reports", () => {
  const mine = makeKeyData()
  const ack = crypto.randomBytes(32)
  const { key } = loadOk({ ...mine.data, contentKeys: { admin: ack.toString("base64") } }, "report-auth.key.json")
  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  const reports = () => sent.filter((f) => f.type === "ack_report")

  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.equal(reports().length, 1, "key auth with a held ACK must report its fingerprint")
  assert.equal(reports()[0].ackFp, ext.contentKeyFingerprint(ack))
  assert.match(reports()[0].ackFp, /^[0-9a-f]{16}$/, "ackFp must match the relay-side isAckFp shape")

  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.equal(reports().length, 1, "the same fingerprint on the same connection is reported only once")

  // The relay forgets an end's report when its connection drops, so after a
  // reconnect the same fingerprint goes out again.
  bridge.socketGone()
  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.equal(reports().length, 2, "a new connection reports again")
  assert.equal(reports()[1].ackFp, ext.contentKeyFingerprint(ack))
})

test("Phase 2 ack_report: a grant delivered mid-connection (auth happened ACK-less) is reported", () => {
  const mine = makeKeyData()
  const { key } = loadOk(mine.data, "report-grant.key.json")
  const ack = crypto.randomBytes(32)

  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  const reports = () => sent.filter((f) => f.type === "ack_report")

  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.equal(reports().length, 0, "no ACK held at auth time -> nothing to report")
  assert.equal(sent.filter((f) => f.type === "content_key_request").length, 1, "the ACK request still goes out as before")

  bridge.handle(grantFrameFor(key, mine.data, ack))
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack)
  assert.equal(reports().length, 1, "the freshly granted ACK must be reported on this connection")
  assert.equal(reports()[0].ackFp, ext.contentKeyFingerprint(ack))
})

test("Phase 2 ack_report: an ACK change mid-connection re-reports with the new fingerprint", () => {
  const mine = makeKeyData()
  const ack1 = crypto.randomBytes(32)
  const { key } = loadOk({ ...mine.data, contentKeys: { admin: ack1.toString("base64") } }, "report-rotate.key.json")
  const ack2 = crypto.randomBytes(32)

  const bridge = new ext.Bridge()
  const sent = []
  bridge.send = (obj) => { sent.push(obj); return true }
  bridge.deviceKey = key
  const reports = () => sent.filter((f) => f.type === "ack_report")

  bridge.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: ["crypto.auth"], auth: "key", deviceId: bridge.deviceKey.deviceId })
  assert.deepEqual(reports().map((f) => f.ackFp), [ext.contentKeyFingerprint(ack1)])

  // Rotation: a grant replaces the held ACK -> the new fingerprint is reported.
  bridge.handle(grantFrameFor(key, mine.data, ack2, ext.contentKeyFingerprint(ack1)))
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack2)
  assert.deepEqual(reports().map((f) => f.ackFp), [ext.contentKeyFingerprint(ack1), ext.contentKeyFingerprint(ack2)])

  // The same ACK delivered again changes nothing -> no third report.
  bridge.handle(grantFrameFor(key, mine.data, ack2, ext.contentKeyFingerprint(ack1)))
  assert.equal(reports().length, 2, "an unchanged fingerprint is not re-reported")
})

test("Phase 2 ack_report: never emitted on token-authed connections or without a device key", () => {
  const mine = makeKeyData()
  const ack = crypto.randomBytes(32)
  const { key } = loadOk({ ...mine.data, contentKeys: { admin: ack.toString("base64") } }, "report-token.key.json")

  // Device key present and ACK held, but the relay took this connection by
  // token: the ACK logic stays off and no report may go out -- neither from
  // the auth path, nor from a grant landing on this connection, nor from a
  // direct reportAckFp call.
  const b1 = new ext.Bridge()
  const sent1 = []
  b1.send = (obj) => { sent1.push(obj); return true }
  b1.deviceKey = key
  b1.handle({ type: "auth_result", proto: 5, boot: "1f5cd779b41a", accountId: "admin", ok: true, caps: [], auth: "token" })
  const ack2 = crypto.randomBytes(32)
  b1.handle(grantFrameFor(key, mine.data, ack2))
  assert.equal(b1.authFailed, true, "a key handshake cannot accept a token response")
  assert.deepEqual(ext.heldContentKey(key, "admin"), ack, "a failed connection cannot replace the current ACK")
  b1.reportAckFp()
  assert.equal(sent1.filter((f) => f.type === "ack_report").length, 0, "token connections never report")

  // No device key at all: a direct call is a no-op.
  const b2 = new ext.Bridge()
  const sent2 = []
  b2.send = (obj) => { sent2.push(obj); return true }
  b2.reportAckFp()
  assert.equal(sent2.length, 0)
})

test("a reconnect re-reads account custody and never reports or serves an ACK removed while offline", t => {
  const accountId = "admin"
  const mine = makeKeyData("held-locally")
  const ack = () => crypto.randomBytes(32).toString("base64")
  const before = ack()
  const after = ack()
  const { file, key } = loadOk({ ...mine.data, contentKeys: { admin: before } }, "offline-change.key.json")
  const bridge = new ext.Bridge()
  t.after(() => bridge.clearTimers())
  const sent = []
  bridge.send = frame => { sent.push(frame); return true }
  bridge.deviceKey = key
  const login = () => bridge.handle({
    type: "auth_result", proto: 5, boot: "a1b2c3d4e5f6", accountId, ok: true,
    caps: ["crypto.auth", "crypto.content"], auth: "key", deviceId: key.deviceId,
  })
  login()
  assert.equal(sent.at(-1).type, "ack_report")
  bridge.ensureRoomKey("prior-room")
  bridge.socketGone()
  fs.writeFileSync(file, JSON.stringify(mine.data))
  sent.length = 0
  login()
  assert.deepEqual(sent.map(x => x.type), ["content_key_request"])
  assert.ok(!bridge.accountAck() && !bridge.roomKeyCache.size)
  bridge.socketGone()
  fs.writeFileSync(file, JSON.stringify({ ...mine.data, contentKeys: { admin: after } }))
  sent.length = 0
  login()
  assert.deepEqual(sent.map(x => x.type), ["ack_report"])
  assert.ok(bridge.accountAck()?.equals(Buffer.from(after, "base64")))
  bridge.socketGone()
  fs.writeFileSync(file, JSON.stringify(makeKeyData(key.deviceId).data))
  sent.length = 0
  login()
  assert.equal(bridge.authFailed, true)
  assert.equal(bridge.authed, false)
  assert.equal(sent.length, 0)
})
