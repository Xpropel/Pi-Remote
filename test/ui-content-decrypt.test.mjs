// Content decryption (crypto Phase 3, web side): the pinned envelope
// construction against a Node-crypto counterpart in both directions,
// rckWrap unwrap under the held ACK, streaming delta decryption and
// reassembly vs the authoritative message_end, decrypt-failure
// placeholders with position preserved, ACK-level preview decryption,
// roster enc markers, and the encrypted-room search labels.
import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { readFileSync } from "node:fs"
import {
  KEY_MISSING_LABEL,
  KEY_MISSING_TEXT,
  RoomKeyCache,
  UNDECRYPTABLE_LABEL,
  UNDECRYPTABLE_TEXT,
  decryptCtText,
  decryptEnvelopeJson,
  decryptRoomEvent,
  decryptSnapshotMessages,
  isContentEnvelope,
  isKeylessDeliveryReceipt,
  snapshotKeyInfoOf,
  undecryptableMessage,
} from "../ui/src/relay/contentDecrypt.ts"
import { branchItems } from "../ui/src/relay/branchPages.ts"
import { emptyTranscript, reduceTranscript } from "../ui/src/relay/transcript.ts"
import { toolExecutionEndPatch } from "../ui/src/relay/relayFrameParsers.ts"
import { turnTextOf } from "../ui/src/pi/model/transcriptView.ts"
import {
  mergeDeviceSessions,
  parseRooms,
  parseSessionList,
} from "../ui/src/relay/devices.ts"
import { bodySearchErrorText } from "../ui/src/shell/searchModel.ts"
import { authFrame, viewerAuthFrame } from "../ui/src/relay/protocol.ts"

const subtle = globalThis.crypto.subtle

/* ---- Node-crypto counterpart of the pinned constructions (design 7) ---- */

function nodeSeal(keyRaw, plaintext) {
  const nonce = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv("aes-256-gcm", keyRaw, nonce)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64")
}

function nodeOpen(keyRaw, b64) {
  const raw = Buffer.from(b64, "base64")
  const decipher = crypto.createDecipheriv("aes-256-gcm", keyRaw, raw.subarray(0, 12))
  decipher.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()])
}

function nodeEnvelope(keyRaw, message) {
  return { enc: 1, role: message.role, h: "", ct: nodeSeal(keyRaw, Buffer.from(JSON.stringify(message), "utf8")) }
}

async function webKey(raw) {
  return subtle.importKey("raw", new Uint8Array(raw), { name: "AES-GCM" }, false, ["decrypt"])
}

const ACK = crypto.randomBytes(32)
const WRONG_ACK = crypto.randomBytes(32)
const RCK = crypto.randomBytes(32)

const asstMsg = (text) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  api: "anthropic-messages",
  provider: "anthropic",
  model: "m",
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  stopReason: "stop",
  timestamp: 1,
})

test("envelope: Node-sealed snapshot envelope decrypts in the module (extension -> viewer direction)", async () => {
  const key = await webKey(RCK)
  const message = asstMsg("Hello, world")
  const envelope = nodeEnvelope(RCK, message)
  assert.equal(isContentEnvelope(envelope), true)
  const opened = await decryptEnvelopeJson(key, envelope.ct)
  assert.deepEqual(opened, message)
})

test("envelope: WebCrypto-sealed ct opens under Node crypto (viewer construction == counterpart)", async () => {
  // Seal exactly the way contentDecrypt's open path expects, but with a
  // raw subtle encryption here: nonce12 || ct || tag16, base64.
  const key = await subtle.importKey("raw", new Uint8Array(RCK), { name: "AES-GCM" }, false, ["encrypt"])
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const message = { role: "user", content: "question", timestamp: 2 }
  const sealed = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, new TextEncoder().encode(JSON.stringify(message))))
  const ct = Buffer.concat([Buffer.from(nonce), Buffer.from(sealed)]).toString("base64")
  const opened = JSON.parse(nodeOpen(RCK, ct).toString("utf8"))
  assert.deepEqual(opened, message)
  // And the module reads the same frame back.
  const viaModule = await decryptEnvelopeJson(await webKey(RCK), ct)
  assert.deepEqual(viaModule, message)
})

test("rckWrap: unwrap under the held ACK yields a working RCK; wrong ACK and garbage yield null", async () => {
  const rckWrap = nodeSeal(ACK, RCK)
  const cache = new RoomKeyCache()
  const key = await cache.roomKey("room-1", "fp-ack", rckWrap, await webKey(ACK))
  assert.ok(key, "unwrap must succeed under the right ACK")
  const opened = await decryptEnvelopeJson(key, nodeEnvelope(RCK, asstMsg("ok")).ct)
  assert.equal(opened.content[0].text, "ok")
  // Wrong ACK: null, and the failure is cached per room+fp+wrap.
  assert.equal(await cache.roomKey("room-2", "fp-ack", rckWrap, await webKey(WRONG_ACK)), null)
  assert.equal(await cache.roomKey("room-2", "fp-ack", rckWrap, await webKey(WRONG_ACK)), null)
  // Garbage wrap: null, never a throw.
  assert.equal(await cache.roomKey("room-3", "fp-ack", "!!!not-base64!!!", await webKey(ACK)), null)
  // A different room with the same wrap unwraps independently.
  assert.ok(await cache.roomKey("room-4", "fp-ack", rckWrap, await webKey(ACK)))
})

/** Mirror of useRelay's handleEvent mapping for the three message event types. */
function dispatchEvent(state, event) {
  if (event.type === "message_start") return reduceTranscript(state, { type: "message-start", message: event.message })
  if (event.type === "message_update") return reduceTranscript(state, { type: "message-update", event: event.assistantMessageEvent })
  if (event.type === "message_end") return reduceTranscript(state, { type: "message-end", message: event.message, cid: event.cid })
  return state
}

function liveText(state) {
  const item = state.items[state.items.length - 1]
  if (!item || item.kind !== "assistant") return null
  return item.blocks.map((b) => b.text ?? "").join("")
}

test("sealed excerpts retain the same limits, tool identity and original image location after reload", async () => {
  const key = await webKey(RCK)
  const partial = "Beginning\n…\nEnd"
  const records = [
    { role: "user", truncated: true, content: [
      { type: "text", text: partial },
      { type: "image", omitted: true, mimeType: "image/png", entryId: "source", blockIndex: 13 },
    ] },
    { role: "assistant", truncated: true, content: [
      { type: "text", text: partial },
      { type: "toolCall", id: "slot", name: "read", arguments: {}, truncated: true },
    ] },
    { role: "toolResult", toolCallId: "slot", toolName: "read", content: partial, truncated: true },
    { role: "assistant", content: "Follow-up" },
    { role: "bashExecution", output: partial, command: "preview", truncated: true },
    { role: "compactionSummary", summary: partial, truncated: true },
    { role: "branchSummary", summary: partial, truncated: true },
    { role: "custom", content: partial, truncated: true },
    { role: "user", content: "Later question" },
    { role: "assistant", content: "Later reply" },
  ]
  const envelopes = records.map(record => nodeEnvelope(RCK, record))
  const snapshot = await decryptSnapshotMessages(key, envelopes)
  assert.equal(snapshot.failures, 0)
  const reloaded = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: snapshot.messages })
  let live = emptyTranscript()
  for (const message of envelopes) {
    const opened = await decryptRoomEvent(key, { type: "message_end", message }, undefined, { room: "notes", encrypted: true })
    assert.equal(opened.drop, false)
    live = dispatchEvent(live, opened.event)
  }
  for (const { items } of [live, reloaded]) {
    assert.equal(items.length, 9)
    const [prompt, assistant, followUp, bash, compaction, branch, custom, later, reply] = items
    assert.equal(prompt.text, partial)
    assert.equal(prompt.images[0].omitted, true)
    assert.equal(prompt.images[0].entryId, "source")
    assert.equal(prompt.images[0].blockIndex, 13)
    assert.equal(assistant.blocks[0].text, partial)
    const tool = assistant.blocks[1]
    assert.equal(tool.id, "slot")
    assert.equal(tool.name, "read")
    assert.equal(tool.input, undefined)
    assert.equal(tool.outputText, partial)
    assert.equal(tool.state, "output-available")
    for (const record of [prompt, assistant, tool, bash, compaction, branch, custom]) assert.equal(record.truncated, true)
    for (const record of [followUp, later, reply]) assert.equal(record.truncated, undefined)
    assert.equal(turnTextOf(items, followUp.key), "", "no full-turn copy from an incomplete excerpt")
    assert.equal(turnTextOf(items, reply.key), "Later reply")
  }
})

test("a tool result arriving before the assistant settles remains marked as partial", () => {
  const patch = toolExecutionEndPatch({ toolName: "read", result: { content: "Result excerpt", truncated: true } })
  for (const event of [
    { type: "tool", id: "read-1", patch },
    { type: "message-end", message: { role: "toolResult", toolName: "read", toolCallId: "read-1", content: "Result excerpt", truncated: true } },
  ]) {
    let state = reduceTranscript(emptyTranscript(), event)
    assert.equal(state.items[0].blocks[0].truncated, true)
    state = reduceTranscript(state, { type: "message-end", message: {
      role: "assistant", content: [{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "notes.md" } }],
    } })
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].blocks[0].truncated, true)
    assert.equal(state.items[0].blocks[0].input.path, "notes.md")
    assert.equal(state.items[0].blocks[0].outputText, "Result excerpt")
  }
})

test("an excerpt never acknowledges a different local prompt by comparing their visible text", () => {
  const text = "First\n…\nLast"
  const waiting = reduceTranscript(emptyTranscript(), { type: "echo", text, cid: "local" })
  const fresh = reduceTranscript(waiting, { type: "message-end", message: { role: "user", content: text, truncated: true } })
  assert.equal(fresh.items.length, 2)
  assert.equal(fresh.items[0].cid, "local")
  assert.equal(fresh.items[1].truncated, true)
})

test("streaming: sealed deltas decrypt and reassemble; message_end envelope is authoritative", async () => {
  const key = await webKey(RCK)
  const empty = { ...asstMsg(""), content: [], stopReason: "pending" }
  const full = asstMsg("Hello, world")
  const wire = [
    { type: "message_start", message: nodeEnvelope(RCK, empty) },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, enc: 1, delta: nodeSeal(RCK, Buffer.from("Hello, ")) } },
    { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, enc: 1, delta: nodeSeal(RCK, Buffer.from("world")) } },
    { type: "message_end", message: nodeEnvelope(RCK, full) },
  ]
  let state = emptyTranscript()
  for (const frame of wire) {
    const { event, drop, failures } = await decryptRoomEvent(key, frame)
    assert.equal(drop, false)
    assert.equal(failures, 0)
    state = dispatchEvent(state, event)
    if (frame.type === "message_update") {
      assert.equal(liveText(state), frame === wire[1] ? "Hello, " : "Hello, world")
    }
  }
  assert.equal(liveText(state), "Hello, world")
})

test("streaming: a corrupted delta is dropped (counted), message_end still settles the text", async () => {
  const key = await webKey(RCK)
  const empty = { ...asstMsg(""), content: [], stopReason: "pending" }
  let state = emptyTranscript()
  const start = await decryptRoomEvent(key, { type: "message_start", message: nodeEnvelope(RCK, empty) })
  state = dispatchEvent(state, start.event)
  const bad = await decryptRoomEvent(key, {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", contentIndex: 0, enc: 1, delta: nodeSeal(WRONG_ACK, Buffer.from("garbage", "utf8")) },
  })
  assert.equal(bad.drop, true)
  assert.equal(bad.failures, 1, "a dropped delta is still counted, never silent")
  const end = await decryptRoomEvent(key, { type: "message_end", message: nodeEnvelope(RCK, asstMsg("final text")) })
  state = dispatchEvent(state, end.event)
  assert.equal(liveText(state), "final text")
})

test("snapshot: failures become in-place placeholders and are counted; plaintext passes through", async () => {
  const key = await webKey(RCK)
  const plainUser = { role: "user", content: "plaintext question", timestamp: 1 }
  const good = nodeEnvelope(RCK, asstMsg("answer"))
  const bad = nodeEnvelope(WRONG_ACK, asstMsg("undecryptable"))
  const sealedUser = nodeEnvelope(RCK, { role: "user", content: "secret question", timestamp: 2 })
  const { messages, failures } = await decryptSnapshotMessages(key, [plainUser, good, bad, sealedUser])
  assert.equal(failures, 1)
  assert.equal(messages[0], plainUser, "plaintext element passes through untouched")
  assert.equal(messages[1].content[0].text, "answer")
  // Position preserved, role preserved, honest placeholder body.
  assert.equal(messages[2].role, "assistant")
  assert.deepEqual(messages[2].content, [{ type: "text", text: UNDECRYPTABLE_TEXT }])
  assert.equal(messages[3].content, "secret question")
  // The decrypted list renders through the transcript with the placeholder in place.
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  assert.equal(state.items.length, 4)
  assert.equal(state.items[2].kind, "assistant")
  assert.equal(state.items[2].blocks[0].text, UNDECRYPTABLE_TEXT)
})

test("snapshot: with no room key every envelope becomes a LOCKED placeholder (never ciphertext, never blank, never 'corrupt')", async () => {
  const { messages, failures } = await decryptSnapshotMessages(null, [
    nodeEnvelope(RCK, asstMsg("a")),
    { role: "user", content: "plaintext", timestamp: 1 },
    nodeEnvelope(RCK, { role: "user", content: "b", timestamp: 2 }),
  ])
  assert.equal(failures, 2)
  assert.equal(messages.length, 3)
  // No key means the entries were never attempted: the placeholder must
  // say "locked, no key yet", not claim a key mismatch / corruption --
  // that wording is reserved for failures under a present key.
  assert.deepEqual(messages[0].content, [{ type: "text", text: KEY_MISSING_TEXT }])
  assert.equal(messages[1].content, "plaintext")
  assert.equal(messages[2].content, KEY_MISSING_TEXT)
})

test("room event: with no room key the placeholder is the locked copy; with a key the corrupt copy", async () => {
  const envelope = nodeEnvelope(RCK, asstMsg("secret"))
  const noKey = await decryptRoomEvent(null, { type: "message_end", message: envelope })
  assert.equal(noKey.failures, 1)
  assert.deepEqual(noKey.event.message.content, [{ type: "text", text: KEY_MISSING_TEXT }])
  const wrongKey = await decryptRoomEvent(await webKey(WRONG_ACK), { type: "message_end", message: envelope })
  assert.equal(wrongKey.failures, 1)
  assert.deepEqual(wrongKey.event.message.content, [{ type: "text", text: UNDECRYPTABLE_TEXT }])
  const noKeyText = await decryptRoomEvent(null, { type: "remote_message", text: envelope })
  assert.equal(noKeyText.event.text, KEY_MISSING_TEXT)
  assert.equal(KEY_MISSING_LABEL, "Encrypted")
})

test("snapshot: a remote-echo envelope (sealed bare prompt text) decrypts to the plaintext echo record, not a failure", async () => {
  const key = await webKey(RCK)
  // The live wire shape (relay/store remoteEnvelopeJson): the bridge
  // seals the prompt text itself, never a JSON message object.
  const echo = {
    enc: 1,
    role: "user",
    remote: true,
    timestamp: 99,
    h: "ab".repeat(32),
    ct: nodeSeal(RCK, Buffer.from("Please repeat the passphrase I just asked you to remember verbatim.", "utf8")),
    cid: "cid-echo-1",
  }
  const stored = nodeEnvelope(RCK, { role: "user", content: "Please repeat the passphrase I just asked you to remember verbatim.", timestamp: 100 })
  const { messages, failures } = await decryptSnapshotMessages(key, [echo, stored])
  assert.equal(failures, 0, "an authentic echo is readable, never counted as a failure")
  // Same shape the plaintext snapshot carries for an echo (remoteJson).
  assert.deepEqual(messages[0], {
    role: "user",
    remote: true,
    content: [{ type: "text", text: "Please repeat the passphrase I just asked you to remember verbatim." }],
    timestamp: 99,
    cid: "cid-echo-1",
  })
  assert.equal(messages[1].content, "Please repeat the passphrase I just asked you to remember verbatim.", "the real stored message still decrypts as JSON")
  // Through the transcript the echo lands as a remote user bubble the
  // real message can supersede by cid, exactly like the plaintext path.
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  const echoItem = state.items.find((item) => item.kind === "user")
  assert.ok(echoItem)
  assert.equal(echoItem.text, "Please repeat the passphrase I just asked you to remember verbatim.")
  assert.equal(echoItem.remote, true)
})

test("snapshot: an echo whose prompt parses as a JSON scalar still yields the raw prompt text", async () => {
  const key = await webKey(RCK)
  const echo = { enc: 1, role: "user", remote: true, timestamp: 5, h: "cd".repeat(32), ct: nodeSeal(RCK, Buffer.from("123", "utf8")) }
  const { messages, failures } = await decryptSnapshotMessages(key, [echo])
  assert.equal(failures, 0)
  assert.deepEqual(messages[0].content, [{ type: "text", text: "123" }], "the verbatim prompt wins over the parsed scalar")
})

test("a JSON prompt remains a user message when an encrypted remote echo is restored", async () => {
  const key = await webKey(RCK)
  const prompt = JSON.stringify({ role: "assistant", content: "Please explain this object" })
  const echo = { enc: 1, role: "user", remote: true, cid: "raw-json", ct: nodeSeal(RCK, Buffer.from(prompt)) }
  const { messages, failures } = await decryptSnapshotMessages(key, [echo])
  assert.equal(failures, 0)
  assert.equal(messages[0].role, "user")
  assert.equal(messages[0].cid, "raw-json")
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  assert.equal(state.items[0].kind, "user")
  assert.equal(state.items[0].text, prompt)
})

test("leaving a session stops reading its long snapshot and publishes no partial transcript", async () => {
  const key = await webKey(RCK)
  const item = nodeEnvelope(RCK, asstMsg("Session A"))
  let calls = 0
  const current = () => ++calls <= 3
  const result = await decryptSnapshotMessages(key, Array(250).fill(item), undefined, current)
  assert.deepEqual(result, { messages: [], failures: 0, cancelled: true })
  assert.equal(calls, 4)
})

test("snapshot: a corrupt echo ct still counts as a failure; non-JSON text under a non-user role still counts", async () => {
  const key = await webKey(RCK)
  const corruptEcho = {
    enc: 1,
    role: "user",
    remote: true,
    timestamp: 7,
    h: "ef".repeat(32),
    ct: nodeSeal(WRONG_ACK, Buffer.from("unopenable echo", "utf8")),
    cid: "cid-echo-2",
  }
  const toolText = { enc: 1, role: "toolResult", h: "ef".repeat(32), ct: nodeSeal(RCK, Buffer.from("plain tool text, not JSON", "utf8")) }
  const { messages, failures } = await decryptSnapshotMessages(key, [corruptEcho, toolText])
  assert.equal(failures, 2, "an unopenable ct and a non-user text plaintext both stay failures")
  assert.equal(messages[0].role, "user")
  assert.equal(messages[0].content, UNDECRYPTABLE_TEXT)
  assert.equal(messages[1].role, "custom")
  assert.equal(messages[1].customType, UNDECRYPTABLE_LABEL)
})

test("placeholder shapes: user keeps a string body, toolResult degrades to a labelled custom entry", () => {
  const user = undecryptableMessage("user")
  assert.equal(user.role, "user")
  assert.equal(user.content, UNDECRYPTABLE_TEXT)
  const tool = undecryptableMessage("toolResult")
  assert.equal(tool.role, "custom")
  assert.equal(tool.customType, UNDECRYPTABLE_LABEL)
  const state = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [user, tool] })
  assert.equal(state.items[0].kind, "user")
  assert.equal(state.items[1].kind, "custom")
})

test("firstMessage: ACK-level text envelope decrypts; a per-ct preview cache serves repeats without re-decrypting", async () => {
  const ackKey = await webKey(ACK)
  const ctA = nodeSeal(ACK, Buffer.from("first message preview", "utf8"))
  const ctB = nodeSeal(ACK, Buffer.from("another session preview", "utf8"))
  assert.equal(await decryptCtText(ackKey, ctA), "first message preview")
  assert.equal(await decryptCtText(await webKey(WRONG_ACK), ctA), null, "wrong ACK opens nothing")
  // Mirror of the useRelay preview cache contract: keyed by ct, filled once.
  const cache = new Map()
  let decrypts = 0
  const previewOf = async (ct) => {
    if (!cache.has(ct)) {
      decrypts += 1
      cache.set(ct, (await decryptCtText(ackKey, ct)) ?? UNDECRYPTABLE_LABEL)
    }
    return cache.get(ct)
  }
  assert.equal(await previewOf(ctA), "first message preview")
  assert.equal(await previewOf(ctA), "first message preview")
  assert.equal(await previewOf(ctB), "another session preview")
  assert.equal(decrypts, 2, "each ct decrypts once; repeats hit the cache")
})

test("roster: parseRooms carries enc flags and envelope previews; listed rows inherit enc", () => {
  const preview = { enc: 1, role: "user", h: "", ct: nodeSeal(ACK, Buffer.from("preview", "utf8")) }
  const rooms = parseRooms([
    { id: "r-enc", deviceId: "d1", online: true, enc: 1, firstMessage: preview },
    { id: "r-plain", deviceId: "d1", online: true, enc: 0, firstMessage: "plaintext preview" },
    { id: "r-old", deviceId: "d1", online: true },
  ])
  assert.equal(rooms[0].enc, true)
  assert.equal(rooms[0].firstMessageEnc, preview.ct)
  assert.equal(rooms[0].firstMessage, null, "ciphertext never poses as the preview text")
  assert.equal(rooms[1].enc, false)
  assert.equal(rooms[1].firstMessage, "plaintext preview")
  assert.equal(rooms[1].firstMessageEnc, undefined)
  assert.equal(rooms[2].enc, undefined, "an old relay that says nothing leaves enc unknown")
  const device = { id: "d1", name: "D", online: true }
  const rows = mergeDeviceSessions(device, rooms, [], false)
  const byRoom = new Map(rows.map((row) => [row.id, row]))
  assert.equal(byRoom.get("r-enc").enc, true)
  assert.equal(byRoom.get("r-plain").enc, false)
  assert.equal(byRoom.get("r-old").enc, undefined)
  const sessions = parseSessionList([{ id: "s1", path: "/x/s1.jsonl", firstMessage: preview }])
  assert.equal(sessions[0].firstMessageEnc, preview.ct)
})

test("search announces missing or mismatched content keys without encouraging a plaintext downgrade", () => {
  for (const code of ["key_mismatch", "crypto_required"]) {
    assert.match(bodySearchErrorText(code, ""), /matching content key/i)
    assert.doesNotMatch(bodySearchErrorText(code, ""), /turn off|disable|plaintext/i)
  }
})

test("keyInfo extraction: snapshotKeyInfoOf returns the frame's keyInfo verbatim, null for anything unusable", () => {
  const wrap = nodeSeal(ACK, RCK)
  assert.deepEqual(snapshotKeyInfoOf({ type: "snapshot", keyInfo: { ackFp: "fp-1", rckWrap: wrap } }), { ackFp: "fp-1", rckWrap: wrap })
  // Parity with the gate's original inline validation: an empty ackFp is
  // still a string and passes; the wrap must be a non-empty string.
  assert.deepEqual(snapshotKeyInfoOf({ keyInfo: { ackFp: "", rckWrap: wrap } }), { ackFp: "", rckWrap: wrap })
  assert.equal(snapshotKeyInfoOf({ type: "snapshot" }), null, "no keyInfo field")
  assert.equal(snapshotKeyInfoOf({ keyInfo: null }), null)
  assert.equal(snapshotKeyInfoOf({ keyInfo: "nope" }), null, "keyInfo must be an object")
  assert.equal(snapshotKeyInfoOf({ keyInfo: [{ ackFp: "fp", rckWrap: wrap }] }), null, "arrays are not keyInfo")
  assert.equal(snapshotKeyInfoOf({ keyInfo: { ackFp: 7, rckWrap: wrap } }), null, "ackFp must be a string")
  assert.equal(snapshotKeyInfoOf({ keyInfo: { ackFp: "fp", rckWrap: "" } }), null, "an empty wrap is unusable")
  assert.equal(snapshotKeyInfoOf({ keyInfo: { ackFp: "fp", rckWrap: 9 } }), null, "rckWrap must be a string")
  assert.equal(snapshotKeyInfoOf(null), null)
  assert.equal(snapshotKeyInfoOf("snapshot"), null)
})

test("regression: a roster-pre-flagged enc room still notes its snapshot keyInfo, and the room key resolves end to end", async () => {
  // Production sequence, replayed with the module's own pieces exactly
  // the way useRelay wires them (the gate ordering itself is pinned by
  // the static test in ui-relay-connection.test.mjs):
  //   noteRoomsCrypto pre-flags the room from a roster (enc, no keyInfo)
  //   -> the snapshot gate notes the frame's keyInfo into the entry
  //   -> awaitRoomKey unwraps it via RoomKeyCache under the held ACK
  //   -> processEncSnapshot decrypts with that key.
  const ackFp = "84bdcc7be95038de"
  const rckWrap = nodeSeal(ACK, RCK)
  const sealed = nodeEnvelope(RCK, asstMsg("codeword ZEBRA216"))
  const snapshot = { type: "snapshot", room: "room-enc", enc: 1, keyInfo: { ackFp, rckWrap }, messages: [sealed] }

  // Roster state before the snapshot arrives: enc flagged, keyInfo absent.
  const entry = { enc: true, keyInfo: null }
  // The gate's noting step must run even though entry.enc is already
  // true; the pre-fix gate early-returned on entry.enc and skipped it.
  const noted = snapshotKeyInfoOf(snapshot)
  assert.deepEqual(noted, { ackFp, rckWrap }, "the snapshot's keyInfo is extracted regardless of the room's enc flag")
  if (noted) entry.keyInfo = noted
  assert.ok(entry.keyInfo, "keyInfo must land in the pre-flagged entry")

  const cache = new RoomKeyCache()
  const key = await cache.roomKey("room-enc", entry.keyInfo.ackFp, entry.keyInfo.rckWrap, await webKey(ACK))
  assert.ok(key, "awaitRoomKey's unwrap step must resolve a working room key")
  const { messages, failures } = await decryptSnapshotMessages(key, snapshot.messages)
  assert.equal(failures, 0)
  assert.equal(messages[0].content[0].text, "codeword ZEBRA216")

  // The pre-fix outcome for the same room, for contrast: keyInfo never
  // noted -> no key -> every envelope degrades to a placeholder.
  const stuck = { enc: true, keyInfo: null }
  const noKey = stuck.keyInfo ? await cache.roomKey("room-enc", stuck.keyInfo.ackFp, stuck.keyInfo.rckWrap, await webKey(ACK)) : null
  assert.equal(noKey, null)
  const degraded = await decryptSnapshotMessages(noKey, snapshot.messages)
  assert.equal(degraded.failures, 1)
  // No key: the locked copy, not the corruption copy (which needs a key).
  assert.equal(degraded.messages[0].content[0].text, KEY_MISSING_TEXT)
})

test("B-2: delivery receipts are keyless-safe; anything carrying a sealed field is not", () => {
  // The exact wire forms the bridge sends (extension failRemote /
  // trackDelivery): delivered is {cid, at}; the enc failure form drops
  // the text and carries the keyed hash instead.
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_delivered", cid: "c-1", at: 3 }), true)
  assert.equal(
    isKeylessDeliveryReceipt({ type: "remote_message_failed", enc: 1, h: "ab".repeat(32), code: "timeout", error: "pi did not accept this message", cid: "c-1", at: 3 }),
    true,
  )
  // The plaintext failure form (legacy bridge / plaintext room) carries
  // the text as a plain string -- still nothing for a key to open.
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_failed", text: "hello", error: "Send failed", cid: "c-2", at: 3 }), true)
  // The echo itself is content: it stays behind the grant.
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message", enc: 1, ct: "AAAA", h: "ab".repeat(32), cid: "c-1", at: 3 }), false)
  assert.equal(isKeylessDeliveryReceipt({ type: "message_end", message: { role: "user", content: "x" } }), false)
  assert.equal(isKeylessDeliveryReceipt({ type: "agent_settled" }), false)
  // A receipt shape smuggling a sealed field in any slot is refused.
  const envelope = { enc: 1, role: "user", h: "", ct: "AAAA" }
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_delivered", cid: "c-1", text: envelope }), false)
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_delivered", cid: "c-1", message: envelope }), false)
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_failed", cid: "c-1", noteEnc: "AAAA" }), false)
  assert.equal(isKeylessDeliveryReceipt({ type: "remote_message_delivered", cid: "c-1", enc: 1, ct: "AAAA", h: "ab".repeat(32) }), false)
})

test("B-2: a receipt passes the keyless decrypt pass untouched, and the reducer settles the bubble by cid", async () => {
  const delivered = { type: "remote_message_delivered", cid: "c-b2", at: 5 }
  const out = await decryptRoomEvent(null, delivered)
  assert.equal(out.failures, 0)
  assert.equal(out.drop, false)
  assert.equal(out.event, delivered, "no envelope fields: the event object is passed through by reference")
  // The settle chain the gate feeds: local echo bubble (sending) ->
  // delivered action -> status delivered (the "Sending..." label clears).
  let state = emptyTranscript()
  state = reduceTranscript(state, { type: "echo", text: "DEEPB2 hello", cid: "c-b2" })
  assert.equal(state.items[0].status, "sending")
  state = reduceTranscript(state, { type: "delivered", cid: "c-b2" })
  assert.equal(state.items[0].status, "delivered")
  // Same for a failure receipt: the bubble lands on the failure state,
  // never back on "sending".
  let failed = emptyTranscript()
  failed = reduceTranscript(failed, { type: "echo", text: "DEEPB2 second", cid: "c-b3" })
  failed = reduceTranscript(failed, { type: "remote-failed", text: "DEEPB2 second", error: "pi did not accept this message", cid: "c-b3" })
  assert.equal(failed.items[0].failed, "pi did not accept this message")
  // Wiring: the waiting-ack hold in processEncRoomEvent must consult the
  // predicate -- without that call the receipts still pile up behind a
  // grant that may never come.
  const src = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.ok(src.includes("!isKeylessDeliveryReceipt(rawEvent)"), "the waiting-ack hold must exempt keyless delivery receipts")
})

test("protocol + wiring: crypto.content rides the key-auth frame only; useRelay carries the honest states", () => {
  const keyed = viewerAuthFrame({ viewerId: "v1", keyFp: "fp", clientNonce: "n" })
  assert.ok(keyed.caps.includes("crypto.auth"))
  assert.ok(keyed.caps.includes("crypto.content"))
  assert.ok(!authFrame("tok").caps.includes("crypto.content"), "token viewers keep the byte-identical frame")
  const src = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  for (const needle of ["crypto-required", "waiting-ack", "mismatch", "processEncSnapshot", "processEncRoomEvent", "decryptedPreviews", "RoomKeyCache", "noteKeyMismatch"]) {
    assert.ok(src.includes(needle), `useRelay wiring missing: ${needle}`)
  }
})

test("live remote echoes, bash output and tool envelopes use plaintext only after a verified open", async () => {
  const key = await webKey(RCK)
  const owner = { room: "notes", encrypted: true }
  const text = "Private remote answer"
  const ct = nodeSeal(RCK, Buffer.from(text))
  const echo = { type: "remote_message", enc: 1, h: "hash", ct, at: 22, cid: "mine" }
  const bash = { type: "bash_execution_update", enc: 1, id: "run", delta: ct }
  const open = msg => decryptRoomEvent(key, msg, undefined, owner)
  assert.deepEqual((await open(echo)).event, { type: "remote_message", text, at: 22, cid: "mine" })
  assert.deepEqual((await open(bash)).event, { type: "bash_execution_update", id: "run", delta: text })
  for (const invalid of [{ ...echo, ct: "" }, { ...echo, enc: 0, text }, { ...bash, delta: "invalid" }, { ...bash, enc: 0 }]) {
    const failed = await open(invalid)
    assert.equal(failed.drop, true)
    assert.equal(failed.failures, 1)
    assert.deepEqual(Object.keys(failed.event), ["type"])
  }
  const fields = { args: { query: text }, partialResult: { data: text }, result: { output: text } }
  const encrypted = Object.fromEntries(Object.entries(fields).map(([field, value]) => [field, nodeEnvelope(RCK, value)]))
  const result = await open({ type: "tool_execution_end", ...encrypted })
  assert.equal(result.failures, 0)
  assert.deepEqual(result.event, { type: "tool_execution_end", ...fields })
})

test("a sealed queue update is inseparable from its room and revision", async () => {
  const key = await webKey(RCK)
  const items = [{ id: "q1", text: "Do this later", textHash: "version-one", status: "pending" }]
  const payload = { type: "remote_queue_state", room: "notes", rev: 11, items }
  const frame = { type: payload.type, rev: payload.rev, ...nodeEnvelope(RCK, payload) }
  const open = (msg = frame, room = payload.room) => decryptRoomEvent(key, msg, undefined, { room, encrypted: true })
  assert.deepEqual((await open()).event, { type: payload.type, rev: payload.rev, items })
  assert.equal((await open(frame, "other")).drop, true)
  assert.equal((await open({ ...frame, ct: "A".repeat(256 * 1024 + 1) })).drop, true)
  assert.equal((await open({ ...frame, rev: 12 })).drop, true)
  assert.equal((await open(payload)).drop, true, "never accept a cleartext replacement of the pending queue")
  assert.equal((await open({ ...payload, items: [] })).drop, false, "relay disconnect may clear an empty queue")
})

test("private extension status uses only protected text with separate public switch facts", async () => {
  const key = await webKey(RCK)
  const owner = { room: "notes", encrypted: true }
  const publicStatus = {
    type: "ext_status", at: 9, tap: { state: "ok" }, switches: { dialogRemote: true },
  }
  const privateStatus = {
    statuses: { workspace: "Private branch" }, widgets: [{ key: "tasks", lines: ["plan"] }], title: "Review", working: { count: 2 },
  }
  const packed = { ...privateStatus, room: owner.room, type: publicStatus.type }
  const open = value => decryptRoomEvent(key, {
    ...publicStatus, statuses: { workspace: "fake" }, title: "ignored", widgets: [], textEnc: nodeEnvelope(RCK, value),
  }, undefined, owner)
  assert.deepEqual((await open(packed)).event, { ...publicStatus, ...privateStatus })
  assert.deepEqual((await open({ ...packed, room: "other" })).event, { ...publicStatus, statuses: {}, widgets: [] })
  assert.deepEqual((await open({ ...packed, truncated: true })).event, { ...publicStatus, statuses: {}, widgets: [], truncated: true })
})

test("encrypted streaming uses the v5 delta field and keeps literal JSON in a plaintext answer", async () => {
  const key = await webKey(RCK)
  const owner = { room: "notes", encrypted: true }
  const received = value => decryptRoomEvent(key, { type: "message_update", assistantMessageEvent: value }, undefined, owner)
  const ct = nodeSeal(RCK, Buffer.from("Working…"))
  for (const type of ["thinking_delta", "text_delta"]) {
    const opened = await received({ type, contentIndex: 2, enc: 1, delta: ct })
    assert.deepEqual(opened.event.assistantMessageEvent, { type, contentIndex: 2, delta: "Working…" })
    assert.equal((await received({ type, contentIndex: 2, delta: ct })).drop, true)
    assert.equal((await received({ type, contentIndex: 2, enc: 1, delta: ct, ct })).drop, true)
  }
  for (const type of ["thinking_end", "text_end"]) {
    const opened = await received({ type, contentIndex: 2, enc: 1, ct })
    assert.deepEqual(opened.event.assistantMessageEvent, { type, contentIndex: 2, content: "Working…" })
  }
  const literal = { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: '{"enc":1,"ct":"example"}' } }
  assert.equal((await decryptRoomEvent(null, literal)).event, literal)
})

test("a mid-turn sealed preview opens one reply, preserves block indices and cannot revive an old turn", async () => {
  const key = await webKey(RCK)
  const owner = { room: "notes", encrypted: true }
  const content = [
    { type: "thinking", thinking: "Review requirements" },
    { type: "toolCall", id: "call", name: "read", arguments: {} },
    { type: "text", text: "Underway" },
  ]
  const message = { role: "assistant", stopReason: "pending", timestamp: 112, content }
  const frame = { type: "live_preview", resume: true, message: nodeEnvelope(RCK, message) }
  const opened = await decryptRoomEvent(key, frame, undefined, owner)
  assert.equal(opened.drop, false)
  assert.equal(opened.event.resume, true)
  const preview = { type: "message-preview", resume: true, message: opened.event.message }
  const empty = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [{ role: "user", content: "Please begin" }] })
  assert.equal(reduceTranscript(empty, { ...preview, resume: undefined }), empty)
  let current = reduceTranscript(empty, preview)
  const live = current.liveKey
  assert.ok(live)
  current = reduceTranscript(current, preview)
  assert.equal(current.items.length, 2)
  assert.equal(current.liveKey, live)
  assert.deepEqual(current.items.at(-1).blocks.map(block => block.kind), ["thinking", "tool", "text"])
  current = reduceTranscript(current, { type: "message-update", event: { type: "text_delta", contentIndex: 2, delta: " now" } })
  assert.equal(current.items.at(-1).blocks[2].text, "Underway now")
  const old = { ...preview, message: { ...message, timestamp: 98 } }
  assert.equal(reduceTranscript(current, old), current)
  const stopped = reduceTranscript(current, { type: "settle" })
  assert.equal(reduceTranscript(stopped, preview), stopped)
  current = reduceTranscript(current, { type: "message-end", message: { ...asstMsg("Result"), timestamp: 112 } })
  assert.equal(reduceTranscript(current, preview), current)
  assert.equal(reduceTranscript(current, old), current)
  assert.equal(current.liveKey, null)
  assert.equal(current.items.length, 2)
  assert.equal(liveText(current), "Result")
  for (const altered of [
    { role: "user" }, { timestamp: 0 }, { stopReason: "stop" },
    { content: [{ type: "image", data: "excluded" }] }, { content: [] },
  ]) assert.equal(reduceTranscript(empty, { ...preview, message: { ...message, ...altered } }), empty)
  for (const altered of [
    { ...frame, message }, { ...frame, message: nodeEnvelope(RCK, { ...message, timestamp: 0 }) },
    { ...frame, message: nodeEnvelope(RCK, { ...message, stopReason: "stop" }) },
    { ...frame, message: nodeEnvelope(RCK, { ...message, role: "user" }) },
    { ...frame, message: { ...frame.message, ct: "A".repeat(262145) } },
  ]) assert.equal((await decryptRoomEvent(key, altered, undefined, owner)).drop, true)
  assert.equal((await decryptRoomEvent(null, frame, undefined, owner)).drop, true)
})

test("a full migrated record projects exactly like a live excerpt in plaintext and encrypted history", async () => {
  const key = await webKey(RCK)
  const start = { role: "user", content: "Before", timestamp: 1 }
  const end = { role: "user", content: "After", timestamp: 9 }
  const text = "Start " + "💬".repeat(1_120_000) + " End"
  const original = { role: "assistant", timestamp: 2, stopReason: "stop", content: [
    { type: "text", text },
    { type: "toolCall", id: "tool-1", name: "read", arguments: { path: "do not execute a partial argument" } },
  ] }
  const output = { role: "toolResult", toolCallId: "tool-1", toolName: "read", timestamp: 3, content: [
    { type: "text", text },
    { type: "image", data: "AAAA", mimeType: "image/png", entryId: "source", blockIndex: 19 },
  ] }
  const plain = [start, original, output, end]
  const sealed = plain.map(message => nodeEnvelope(RCK, message))
  const restored = await decryptSnapshotMessages(key, sealed)
  assert.equal(restored.failures, 0)
  const snapshot = messages => reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  for (const records of [plain, restored.messages]) {
    const timeline = snapshot(records)
    assert.equal(timeline.items.length, 3)
    assert.equal(timeline.items[0].text, "Before")
    assert.equal(timeline.items.at(-1).text, "After")
    const shown = timeline.items[1]
    assert.equal(shown.truncated, true)
    assert.equal(turnTextOf(timeline.items, shown.key), "", "no full-turn copy or retry for an excerpt")
    const [body, tool] = shown.blocks
    for (const excerpt of [body.text, tool.outputText]) {
      assert(excerpt.startsWith("Start ") && excerpt.endsWith(" End"))
      assert(excerpt.length <= 256 * 1024 + 3)
      assert.equal(excerpt.isWellFormed(), true)
    }
    assert.equal(tool.truncated, true)
    assert.equal(tool.input, undefined)
    assert.equal(tool.images[0].entryId, "source")
    assert.equal(tool.images[0].blockIndex, 19)
    assert.equal(tool.images[0].omitted, true)
    assert.equal(tool.images[0].data, "")
    const appended = reduceTranscript(snapshot([start]), { type: "append", messages: records.slice(1) })
    assert.deepEqual(appended.items, timeline.items)
    const earlier = branchItems({ entries: [{ id: "before" }, { id: "answer" }], messages: records.slice(0, -1) })
    assert.equal(earlier.length, 2)
    assert.deepEqual(earlier[1].blocks, shown.blocks)
  }
  assert.equal(original.content[0].text.length, text.length, "no stored plaintext is edited")
  assert.equal(restored.messages[1].content[0].text.length, text.length)
  assert.equal(output.content[1].data, "AAAA")
})

test("only the encrypted receipt attached to this room, id and ciphertext can replace a pending card", async () => {
  const owner = { room: "qa", encrypted: true }
  const cid = "one"
  const message = nodeEnvelope(RCK, { role: "user", content: "Same text" })
  const proof = { type: "message.delivery", room: owner.room, cid,
    bodyHash: crypto.createHash("sha256").update(message.ct).digest("hex") }
  const bind = body => ({ enc: 1, ct: nodeSeal(RCK, Buffer.from(JSON.stringify(body))) })
  const event = { type: "message_end", message, cid, delivery: bind(proof) }
  const key = await webKey(RCK)
  const pending = reduceTranscript(emptyTranscript(), { type: "echo", text: "Same text", cid })
  const result = await decryptRoomEvent(key, event, subtle, owner)
  assert.equal(result.failures, 0)
  assert.equal(result.event.delivery, undefined)
  assert.equal(result.event.cid, cid)
  const complete = reduceTranscript(pending, { type: "message-end", message: result.event.message, cid: result.event.cid })
  assert.equal(complete.items.length, 1)
  assert.equal(complete.items[0].status, "delivered")
  assert.equal(complete.items[0].echo, undefined)
  for (const altered of [
    { cid: "two" }, { cid: undefined }, { delivery: undefined },
    { delivery: bind({ ...proof, room: "old" }) }, { delivery: bind({ ...proof, type: "other" }) },
    { delivery: bind({ ...proof, cid: "two" }) }, { delivery: bind({ ...proof, extra: true }) },
    { delivery: bind({ ...proof, bodyHash: message.h }) }, { delivery: { enc: 1, ct: "a".repeat(2049) } },
    { delivery: { ...event.delivery, other: true } },
    // Also covers a valid but unrelated ciphertext with the same text and outer h.
    { message: nodeEnvelope(RCK, { role: "user", content: "Same text", cid }) },
  ]) {
    const bad = await decryptRoomEvent(key, { ...event, ...altered }, subtle, owner)
    assert.equal(bad.failures, 1)
    assert.equal(bad.event.delivery, undefined)
    assert.equal(bad.event.cid, undefined)
    const separated = reduceTranscript(pending, { type: "message-end", message: bad.event.message, cid: bad.event.cid })
    assert.equal(separated.items.length, 2)
    assert.equal(separated.items[0], pending.items[0])
  }
})

test("an image-only sealed echo authenticates its empty text and still advances the event sequence", async () => {
  const owner = { room: "qa", encrypted: true }
  const cid = "only-image"
  const key = await webKey(RCK)
  const ct = nodeSeal(RCK, Buffer.alloc(0))
  assert.equal(Buffer.from(ct, "base64").length, 28)
  const echo = { type: "remote_message", enc: 1, ct, cid }
  const opened = await decryptRoomEvent(key, echo, subtle, owner)
  assert.equal(opened.failures, 0)
  assert.equal(opened.drop, false)
  assert.equal(opened.event.text, "")
  assert.equal(opened.event.cid, cid)
  const changed = Buffer.from(ct, "base64")
  changed[changed.length - 1] ^= 1
  const invalid = await decryptRoomEvent(key, { ...echo, ct: changed.toString("base64") }, subtle, owner)
  assert.equal(invalid.drop, true)
  assert.equal(invalid.failures, 1)
})

test("an ambiguous injection can be reported without the room key, only in the text-free wire format", () => {
  const receipt = { type: "remote_message_unknown", cid: "one", at: 20 }
  assert.equal(isKeylessDeliveryReceipt(receipt), true)
  for (const patch of [{ cid: "" }, { at: undefined }, { at: -1 }, { text: "private" }, { message: {} }, { delivery: {} }]) {
    assert.equal(isKeylessDeliveryReceipt({ ...receipt, ...patch }), false)
  }
})
