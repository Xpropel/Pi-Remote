// Web Crypto and node:crypto interoperability for normal content key
// deliveries, authenticated rotations, and durable local key selection.
import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import {
  base64ToBytes,
  bytesToBase64,
  createViewerIdentityCore,
  memoryIdentityStore,
  planAckInstall,
} from "../ui/src/relay/viewerIdentity.ts"
import { contentKeyGrantFrame, contentKeyRequestFrame } from "../ui/src/relay/protocol.ts"
import { handleContentKeyGrantFrame, handleContentKeyRequestFrame } from "../ui/src/relay/relaySocketHelpers.ts"
import { parseContentKeyGrantMsg } from "../ui/src/relay/relayFrameParsers.ts"
import { decryptCtText, sealRoomKey, unwrapRoomKey } from "../ui/src/relay/contentDecrypt.ts"

const subtle = globalThis.crypto.subtle
const ACCOUNT = "admin"

function testPlatform(store) {
  return {
    subtle,
    randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    store: store ?? memoryIdentityStore(),
  }
}

const adminTransport = {
  registerViewer: async (frame) => ({ viewerId: frame.viewerId, keyFp: crypto.createHash("sha256").update(base64ToBytes(frame.signPub)).digest("hex").slice(0, 16), accountId: "admin", admin: true }),
}

async function registeredCore(store) {
  const core = await createViewerIdentityCore(testPlatform(store))
  await core.enable(adminTransport)
  return core
}

function shaFp(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16)
}

/* Node-side counterpart of the Phase 1 wrap contract (device side). */
function nodeBoxKeyPair() {
  const pair = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
  return {
    priv: pair.privateKey,
    pubSpki: pair.publicKey.export({ format: "der", type: "spki" }),
  }
}

function nodeWrapAck({ granterPriv, recipientPubSpki, accountId, granterFp, recipientFp, ack, supersedes }) {
  const pub = crypto.createPublicKey({ key: Buffer.from(recipientPubSpki), format: "der", type: "spki" })
  const shared = crypto.diffieHellman({ privateKey: granterPriv, publicKey: pub })
  const salt = Buffer.from(`${accountId}:${granterFp}:${recipientFp}`, "utf8")
  const wrapKey = Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from("pi-remote-ack-wrap-v1", "utf8"), 32))
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", wrapKey, nonce)
  if (supersedes) cipher.setAAD(Buffer.from("pi-remote-ack-rotation-v1:" + supersedes))
  const ct = Buffer.concat([cipher.update(ack), cipher.final(), cipher.getAuthTag()])
  return { nonce: nonce.toString("base64"), ct: ct.toString("base64") }
}

/** Deliver ack to core through a real Node-side grant frame. */
async function deliverGrant(core, device, ack, extra = {}) {
  const blob = nodeWrapAck({
    granterPriv: device.priv,
    recipientPubSpki: base64ToBytes(core.registrationInfo().boxPub),
    accountId: ACCOUNT,
    granterFp: shaFp(device.pubSpki),
    recipientFp: core.snapshot().keyFp,
    ack, supersedes: extra.supersedes,
  })
  return core.acceptAckGrant({
    to: core.snapshot().keyFp,
    from: shaFp(device.pubSpki),
    fromBoxPub: bytesToBase64(new Uint8Array(device.pubSpki)),
    accountId: ACCOUNT,
    blob,
    ...extra,
  })
}

const webAckKey = (raw) => subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, ["encrypt", "decrypt"])

/* ---------- 1) the install plan (shared rules with the device side) ---------- */

test("planAckInstall mirrors the device-side deterministic rules", () => {
  const A = "aaaaaaaaaaaaaaaa"
  const B = "bbbbbbbbbbbbbbbb"
  const C = "cccccccccccccccc"
  assert.equal(planAckInstall(A, A, undefined), "noop")
  assert.equal(planAckInstall(A, B, undefined), "conflict")
  assert.equal(planAckInstall(A, B, { purpose: "rotation", supersedes: A }), "current")
  assert.equal(planAckInstall(A, B, { purpose: "rotation", supersedes: C }), "conflict")
  assert.equal(planAckInstall(A, B, { purpose: "rotation" }), "conflict")
  assert.equal(planAckInstall(null, B, { purpose: "rotation", supersedes: A }), "conflict")
})

/* ---------- 2) a normal grant only fills an empty slot ---------- */

test("a normal grant cannot replace the current key or displace the previous one", async () => {
  const store = memoryIdentityStore()
  const core = await registeredCore(store)
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  const previous = crypto.randomBytes(32)
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, previous), true)
  assert.equal(await deliverGrant(core, device, ackOld, { purpose: "rotation", supersedes: shaFp(previous) }), true)
  assert.equal(await deliverGrant(core, device, ackNew), false)
  assert.equal(core.ackFpFor(ACCOUNT), shaFp(ackOld))
  assert.equal(core.prevAckFpFor(ACCOUNT), shaFp(previous))
  const reloaded = await registeredCore(store)
  assert.equal(reloaded.ackFpFor(ACCOUNT), shaFp(ackOld))
  assert.equal(reloaded.prevAckFpFor(ACCOUNT), shaFp(previous))
})

test("a normal grant of the already-held key is a noop: no prev slot appears", async () => {
  const core = await registeredCore()
  const ack = crypto.randomBytes(32)
  await core.storeAck(ACCOUNT, new Uint8Array(ack))
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ack), true)
  assert.equal(core.ackFpFor(ACCOUNT), shaFp(ack))
  assert.equal(core.prevAckFpFor(ACCOUNT), null)
})

/* ---------- 3) rotation grants ---------- */

test("rotation grant with matching supersedes switches and demotes", async () => {
  const core = await registeredCore()
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  await core.storeAck(ACCOUNT, new Uint8Array(ackOld))
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ackNew, { purpose: "rotation", supersedes: shaFp(ackOld) }), true)
  assert.equal(core.ackFpFor(ACCOUNT), shaFp(ackNew))
  assert.equal(core.prevAckFpFor(ACCOUNT), shaFp(ackOld))
  assert.equal(core.snapshot().keyMismatch, null)
})

test("a rotation naming another predecessor keeps both slots and surfaces the conflict", async () => {
  const core = await registeredCore()
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  await core.storeAck(ACCOUNT, new Uint8Array(ackOld))
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ackNew, { purpose: "rotation", supersedes: shaFp(crypto.randomBytes(32)) }), false)
  assert.equal(core.ackFpFor(ACCOUNT), shaFp(ackOld), "current slot untouched")
  assert.equal(core.prevAckFpFor(ACCOUNT), null, "there is no third or untrusted slot")
  assert.deepEqual(core.snapshot().keyMismatch, [shaFp(ackOld), shaFp(ackNew)], "divergence is presented, not hidden")
})

test("rotation cannot initialize an empty slot", async () => {
  const core = await registeredCore()
  const ackNew = crypto.randomBytes(32)
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ackNew, { purpose: "rotation", supersedes: shaFp(crypto.randomBytes(32)) }), false)
  assert.equal(core.ackFpFor(ACCOUNT), null)
  assert.equal(core.prevAckFpFor(ACCOUNT), null)
})

/* ---------- 4) by-fingerprint selection opens prev-sealed wraps ---------- */

test("by-fingerprint selection: a room wrap sealed under the previous ACK opens via the prev slot", async () => {
  const core = await registeredCore()
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  const rck = crypto.randomBytes(32)
  await core.storeAck(ACCOUNT, new Uint8Array(ackOld))
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ackNew, { purpose: "rotation", supersedes: shaFp(ackOld) }), true)

  const wrap = await sealRoomKey(await webAckKey(ackOld), new Uint8Array(rck))
  assert.ok(wrap)
  // The current key alone cannot open it...
  assert.equal(await unwrapRoomKey(core.ackCryptoKey(ACCOUNT), wrap), null)
  // ...the by-fingerprint key for the old fp can...
  const prevKey = await core.ackCryptoKeyForFp(ACCOUNT, shaFp(ackOld))
  assert.ok(prevKey)
  const roomKey = await unwrapRoomKey(prevKey, wrap)
  assert.ok(roomKey)
  // ...and the recovered room key really is the RCK: it decrypts a text
  // envelope sealed under the raw RCK bytes (Node-side seal).
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", rck, nonce)
  const sealedBody = Buffer.concat([nonce, cipher.update(Buffer.from("prev-opens", "utf8")), cipher.final(), cipher.getAuthTag()])
  assert.equal(await decryptCtText(roomKey, sealedBody.toString("base64")), "prev-opens")
})

test("ackKeyCandidates ordering: hint match first, else current then previous", async () => {
  const core = await registeredCore()
  const ackOld = crypto.randomBytes(32)
  const ackNew = crypto.randomBytes(32)
  const rck = crypto.randomBytes(32)
  await core.storeAck(ACCOUNT, new Uint8Array(ackOld))
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, ackNew, { purpose: "rotation", supersedes: shaFp(ackOld) }), true)
  const wrap = await sealRoomKey(await webAckKey(ackOld), new Uint8Array(rck))

  const hinted = await core.ackKeyCandidates(ACCOUNT, shaFp(ackOld))
  assert.equal(hinted.length, 2)
  assert.ok(await unwrapRoomKey(hinted[0], wrap), "hint puts the prev key first and it opens")

  const unhinted = await core.ackKeyCandidates(ACCOUNT)
  assert.equal(unhinted.length, 2)
  assert.equal(await unwrapRoomKey(unhinted[0], wrap), null, "current leads without a hint and cannot open the old wrap")
  assert.ok(await unwrapRoomKey(unhinted[1], wrap), "previous follows and opens it")

  assert.equal(await core.ackCryptoKeyForFp(ACCOUNT, shaFp(crypto.randomBytes(32))), null, "unknown fp holds no key")
})

/* ---------- 5) grant generation carries the rotation fields ---------- */

test("wrapAckGrant attaches purpose/supersedes only when asked; plain answers stay byte-identical in shape", async () => {
  const core = await registeredCore()
  const ack = crypto.randomBytes(32)
  await core.importAck(ACCOUNT, new Uint8Array(ack))
  const device = nodeBoxKeyPair()
  const deviceFp = shaFp(device.pubSpki)
  const plain = await core.wrapAckGrant(ACCOUNT, deviceFp, bytesToBase64(new Uint8Array(device.pubSpki)))
  assert.deepEqual(Object.keys(plain).sort(), ["ct", "nonce", "to"])
  const rotation = await core.wrapAckGrant(ACCOUNT, deviceFp, bytesToBase64(new Uint8Array(device.pubSpki)), {
    purpose: "rotation",
    supersedes: shaFp(ack),
  })
  assert.equal(rotation.purpose, "rotation")
  assert.equal(rotation.supersedes, shaFp(ack))
})

test("the grant envelope authenticates an explicit rotation and rejects incomplete intent", async () => {
  const source = await registeredCore()
  const sink = await registeredCore()
  const previous = crypto.randomBytes(32)
  const next = crypto.randomBytes(32)
  await source.storeAck(ACCOUNT, next)
  await sink.storeAck(ACCOUNT, previous)
  const recipient = sink.registrationInfo()
  const deliver = blob => ({
    ...contentKeyGrantFrame({ to: recipient.keyFp, blob }),
    from: source.snapshot().keyFp, fromBoxPub: source.registrationInfo().boxPub, accountId: ACCOUNT,
  })
  const options = { purpose: "rotation", supersedes: shaFp(previous) }
  const plain = deliver(await source.wrapAckGrant(ACCOUNT, recipient.keyFp, recipient.boxPub))
  const rotation = deliver(await source.wrapAckGrant(ACCOUNT, recipient.keyFp, recipient.boxPub, options))
  assert.equal(rotation.purpose, "rotation")
  assert.equal(rotation.supersedes, options.supersedes)
  for (const invalid of [
    { ...rotation, purpose: "replace" }, { ...rotation, supersedes: undefined }, { ...plain, supersedes: options.supersedes },
    { ...rotation, accountId: "" }, { ...rotation, to: "" }, { ...rotation, from: undefined },
  ]) assert.equal(parseContentKeyGrantMsg(invalid), null)
  for (const invalid of [
    { ...rotation, purpose: undefined, supersedes: undefined },
    { ...plain, ...options }, { ...rotation, accountId: "guest" }, { ...rotation, to: "b".repeat(16) },
  ]) assert.equal(await sink.acceptAckGrant(parseContentKeyGrantMsg(invalid)), false)
  assert.equal(sink.ackFpFor(ACCOUNT), shaFp(previous))
  assert.equal(sink.prevAckFpFor(ACCOUNT), null)
  assert.equal(await sink.acceptAckGrant(parseContentKeyGrantMsg(rotation)), true)
  assert.equal(await sink.acceptAckGrant(parseContentKeyGrantMsg(rotation)), true)
  assert.equal(sink.ackFpFor(ACCOUNT), shaFp(next))
  assert.equal(sink.prevAckFpFor(ACCOUNT), shaFp(previous))
})

test("grants on different tabs compare the current key on disk, with no overwrite after forget or stale backup", async () => {
  const store = memoryIdentityStore()
  const first = await registeredCore(store)
  const second = await registeredCore(store)
  const before = nodeBoxKeyPair()
  const values = [crypto.randomBytes(32), crypto.randomBytes(32)]
  const accepted = await Promise.all([
    deliverGrant(first, before, values[0]), deliverGrant(second, before, values[1]),
  ])
  assert.equal(accepted.filter(Boolean).length, 1)
  const chosen = values[accepted.indexOf(true)]
  const stale = accepted[0] ? second : first
  const replacement = crypto.randomBytes(32)
  const options = { purpose: "rotation", supersedes: shaFp(chosen) }
  const fresh = await registeredCore(store)
  assert.equal(await deliverGrant(fresh, before, replacement, options), true)
  await assert.rejects(stale.markBackedUp(ACCOUNT, 1234, shaFp(chosen)), /content key changed/i)
  await assert.rejects(stale.importAck(ACCOUNT, values[0], shaFp(chosen)), /content key changed/i)
  const current = await registeredCore(store)
  assert.equal(current.ackFpFor(ACCOUNT), shaFp(replacement))
  assert.equal(current.prevAckFpFor(ACCOUNT), shaFp(chosen))
  assert.equal(current.snapshot().backedUp, false)
  await fresh.forget()
  assert.equal(await deliverGrant(current, before, values[1], { purpose: "rotation", supersedes: shaFp(replacement) }), false)
  assert.equal(await store.get("ack.v1"), undefined)
  assert.equal(await store.get("identity.v1"), undefined)
})

test("failed transactions and disconnects do not mark a delivery as ready", async () => {
  const real = memoryIdentityStore()
  const core = await registeredCore({ ...real, update: async () => { throw new Error("Storage unavailable") } })
  const device = nodeBoxKeyPair()
  assert.equal(await deliverGrant(core, device, crypto.randomBytes(32)), false)
  assert.equal(core.snapshot().hasAck, false)
  assert.equal(await real.get("ack.v1"), undefined)
  const source = await registeredCore()
  const receiver = await registeredCore()
  await source.importAck(ACCOUNT, crypto.randomBytes(32))
  const keys = receiver.registrationInfo()
  const frame = {
    to: keys.keyFp, from: source.snapshot().keyFp, fromBoxPub: source.registrationInfo().boxPub,
    accountId: ACCOUNT, ...await source.wrapAckGrant(ACCOUNT, keys.keyFp, keys.boxPub),
  }
  let current = true
  const delivery = receiver.acceptAckGrant(parseContentKeyGrantMsg(frame), () => current)
  current = false
  assert.equal(await delivery, false)
  assert.equal(receiver.snapshot().hasAck, false)
})

test("only the current authorized socket can send, install and report a key; duplicate grants are quiet", async () => {
  const source = await registeredCore()
  const target = await registeredCore()
  const ack = crypto.randomBytes(32)
  await source.importAck(ACCOUNT, ack)
  const keys = target.registrationInfo()
  const seen = []
  const ws = { send: raw => seen.push(JSON.parse(raw)) }
  const msg = { ...contentKeyRequestFrame(), from: keys.keyFp, fromBoxPub: keys.boxPub, accountId: ACCOUNT }
  const request = { ws, active: () => true, accountId: ACCOUNT, core: source, msg }
  await handleContentKeyRequestFrame({ ...request, active: () => false })
  await handleContentKeyRequestFrame({ ...request, msg: { ...msg, accountId: "other" } })
  await handleContentKeyRequestFrame({ ...request, msg: { ...msg, from: source.snapshot().keyFp } })
  await handleContentKeyRequestFrame({ ...request, msg: { ...msg, fromBoxPub: "invalid" } })
  assert.equal(seen.length, 0)
  await handleContentKeyRequestFrame(request)
  assert.equal(seen.length, 1)
  assert.deepEqual(Object.keys(seen[0]).sort(), ["ct", "nonce", "to", "type"])
  const calls = []
  const incoming = {
    ...request, core: target,
    msg: { ...seen[0], accountId: ACCOUNT, from: source.snapshot().keyFp, fromBoxPub: source.registrationInfo().boxPub },
    setNotice: () => calls.push("notice"), drainAllDeferred: () => calls.push("drain"), syncIdentityState: () => {},
    sendAckReport: fp => { assert.equal(fp, shaFp(ack)); calls.push("report") },
  }
  await handleContentKeyGrantFrame({ ...incoming, active: () => false })
  assert.equal(target.snapshot().hasAck, false)
  await handleContentKeyGrantFrame(incoming)
  await handleContentKeyGrantFrame(incoming)
  assert.deepEqual(calls, ["report", "drain", "notice"])
  assert.equal(target.snapshot().hasAck, true)
})
