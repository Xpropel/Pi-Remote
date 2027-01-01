// Pure frontend logic modules (no React): transcript reducer, {rev, seq} sync state machine, command channel.
// P7 B2g (decision 17): removed assertions reading deleted legacy .tsx/.css files; retained useRelay and pure model checks.
// Task list and dialog-wait helpers import from chat/composer/taskList.ts and promptModel.ts.
// P7-R1-1: split 3 useRelay checks into standalone tests and restored app-favicon checks.
// Node >= 22.18 strips TS types natively and imports .ts source files directly.
import test from "node:test"
import { createRequire } from "node:module"
import { readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import assert from "node:assert/strict"
import { createJiti } from "jiti"
import { emptySync, eventStep, snapshotStep } from "../ui/src/relay/sync.ts"
import { PROTO, SIGNED_OUT_SERVER, VIEWER_CAPS, authFrame, hasCap, isCid, newCid, viewerHandshake } from "../ui/src/relay/protocol.ts"
import { optionsKey } from "../ui/src/chat/optionsKey.ts"
import { shouldShowUsage } from "../ui/src/chat/usageLine.ts"
import { currentThinkingLevel, parseThinkingLevels, thinkingLevelLabel } from "../ui/src/chat/thinkingLevels.ts"

const _prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
Object.defineProperty(globalThis, "navigator", { value: { languages: ["en-US"], language: "en-US" }, configurable: true })
let emptyTranscript, imageAddressOf, imagesOf, reduceTranscript, CommandChannel
let lazyRoomFromRow, lazySendPhaseText, lazySendTargets, stepLazySend, withLazyRoom
let OFFLINE_SEND_COPY, decideEnter, deriveComposer
let PROGRESS_NOTICE_CODES, noticeChannel, noticeLevelForTone
let getNoticeSnapshot, noticeStore, resetNoticeStoreForTest, NOTICE_MAX_VISIBLE, NOTICE_QUEUE_LIMIT
let FORK_APPEND_HINT, FORK_BACKFILL_COPY, matchResourceCommand, mergeForkDraft, parseResourceCommands, parseSlash, parseSlashDetailed, resourceCommandText, resourceExecArgs, withoutSlash
let DEFAULT_TREE_JUMP_MODE, TREE_JUMP_MODES, flattenTree, treeJumpArgs
let COMPOSER_MAX_CHARS, MAX_PENDING_IMAGES, MIN_IMAGE_BUDGET_CHARS, SEND_IMAGE_MAX_CHARS, SEND_IMAGE_TOTAL_MAX_CHARS, decodeTextFile, deliveryPlan, imageBudgetFor, imageCharsTotal, insertFileBlock, mergeModelMeta, modelLabel, modelMetaFrom, modelTitle, parseSendMode, planSendImages, remainingImageSlots, sendModeLabel
let ADMIN_TOKEN_COPY, ADMIN_TOKEN_STORAGE_KEY, DEVICE_COMMAND_TIMEOUT_MS, HARNESS_START_TIMEOUT_MS, RelayError, adminTokenErrorText, adminTokenReady, attachCommand, canRevoke, composerGate, cwdInProjects, deviceAuthState, deviceErrorText, devicesFromRoomList, reportedStartState, findStartedRoom, formatPairCode, mergeDeviceSessions, registrationTarget, pairCommands, idleDeviceHint, pairRemainText, parseRooms, parseSessionList, pickDefaultDevice, pickEntryRoom, tmuxCommand, pickLoginRoom, platformLabel, preferredDeviceId, relativeTime, rosterActive, sessionEmptyHint
let contextReadout, DEVICE_STRIP_LIMIT, deviceActivityAt, deviceGlyph, deviceTooltipData, sessionShowsSpinner, stripDeviceSelection
let firstConnecting, headerMeta, linkBannerText, linkView, nextUnseen, pageTitle, roomStatusText
let canMutateRemoteQueueItem, parseRemoteQueueItem, parseRemoteQueueState, queueFullTextCacheStale, remoteQueueImagesLabel, remoteQueuePendingCount, remoteQueueSegmentLabel, remoteQueueStatusLabel, remoteQueueTextSummary
let compactionNumbersOf, compactionResultText, formatTokenCount
try {
  ;({ emptyTranscript, imageAddressOf, imagesOf, reduceTranscript } = await import("../ui/src/relay/transcript.ts"))
  ;({ CommandChannel } = await import("../ui/src/relay/commands.ts"))
  ;({ lazyRoomFromRow, lazySendPhaseText, lazySendTargets, stepLazySend, withLazyRoom } = await import("../ui/src/relay/lazySession.ts"))
  ;({ OFFLINE_SEND_COPY } = await import("../ui/src/chat/composer/composerPlan.ts"))
  ;({ decideEnter, deriveComposer } = await import("../ui/src/chat/composerMachine.ts"))
  ;({ PROGRESS_NOTICE_CODES, noticeChannel, noticeLevelForTone } = await import("../ui/src/chat/composer/noticeBridge.ts"))
  ;({ getNoticeSnapshot, noticeStore, resetNoticeStoreForTest } = await import("../ui/src/chat/composer/noticeStore.ts"))
  ;({ NOTICE_MAX_VISIBLE, NOTICE_QUEUE_LIMIT } = await import("../ui/src/chat/noticeCore.ts"))
  ;({ FORK_APPEND_HINT, FORK_BACKFILL_COPY, matchResourceCommand, mergeForkDraft, parseResourceCommands, parseSlash, parseSlashDetailed, resourceCommandText, resourceExecArgs, withoutSlash } = await import("../ui/src/chat/slashParse.ts"))
  ;({ DEFAULT_TREE_JUMP_MODE, TREE_JUMP_MODES, flattenTree, treeJumpArgs } = await import("../ui/src/chat/treeFlatten.ts"))
  ;({ COMPOSER_MAX_CHARS, MAX_PENDING_IMAGES, MIN_IMAGE_BUDGET_CHARS, SEND_IMAGE_MAX_CHARS, SEND_IMAGE_TOTAL_MAX_CHARS, decodeTextFile, deliveryPlan, imageBudgetFor, imageCharsTotal, insertFileBlock, mergeModelMeta, modelLabel, modelMetaFrom, modelTitle, parseSendMode, planSendImages, remainingImageSlots, sendModeLabel } = await import("../ui/src/chat/composerTools.ts"))
  ;({ ADMIN_TOKEN_COPY, ADMIN_TOKEN_STORAGE_KEY, DEVICE_COMMAND_TIMEOUT_MS, HARNESS_START_TIMEOUT_MS, RelayError, adminTokenErrorText, adminTokenReady, attachCommand, canRevoke, composerGate, cwdInProjects, deviceAuthState, deviceErrorText, devicesFromRoomList, reportedStartState, findStartedRoom, formatPairCode, mergeDeviceSessions, registrationTarget, pairCommands, idleDeviceHint, pairRemainText, parseRooms, parseSessionList, pickDefaultDevice, pickEntryRoom, tmuxCommand, pickLoginRoom, platformLabel, preferredDeviceId, relativeTime, rosterActive, sessionEmptyHint } = await import("../ui/src/relay/devices.ts"))
  ;({ contextReadout } = await import("../ui/src/relay/contextUsage.ts"))
  ;({ DEVICE_STRIP_LIMIT, deviceActivityAt, deviceGlyph, deviceTooltipData, sessionShowsSpinner, stripDeviceSelection } = await import("../ui/src/chat/deviceStripModel.ts"))
  ;({ firstConnecting, headerMeta, linkBannerText, linkView, nextUnseen, pageTitle, roomStatusText } = await import("../ui/src/relay/presence.ts"))
  ;({ canMutateRemoteQueueItem, parseRemoteQueueItem, parseRemoteQueueState, queueFullTextCacheStale, remoteQueueImagesLabel, remoteQueuePendingCount, remoteQueueSegmentLabel, remoteQueueStatusLabel, remoteQueueTextSummary } = await import("../ui/src/relay/remoteQueue.ts"))
  ;({ compactionNumbersOf, compactionResultText, formatTokenCount } = await import("../ui/src/relay/compactionResult.ts"))
} finally {
  if (_prevNav) Object.defineProperty(globalThis, "navigator", _prevNav)
  else delete globalThis.navigator
}

const require = createRequire(import.meta.url)
const user = (text) => ({ role: "user", content: [{ type: "text", text }] })
const asst = (text, extra = {}) => ({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra })
const reduce = (state, ...actions) => actions.reduce(reduceTranscript, state)
const kinds = (s) => s.items.map((i) => `${i.kind}:${i.kind === "assistant" ? i.blocks.map((b) => b.text ?? b.name).join("|") : i.text ?? i.command}`)

test("transcript: linear snapshot rebuild handles 10,000 messages quickly", () => {
  const messages = []
  for (let k = 0; k < 5000; k += 1) messages.push(user(`q${k}`), asst(`a${k}`))
  const t0 = performance.now()
  const s = reduceTranscript(emptyTranscript(), { type: "snapshot", messages })
  const ms = performance.now() - t0
  assert.equal(s.items.length, 10000)
  assert.ok(ms < 500, `snapshot rebuild took ${ms.toFixed(0)}ms`)
  assert.equal(new Set(s.items.map((i) => i.key)).size, 10000, "keys must be unique")
})

test("transcript: trailing pending assistant message becomes live and receives streaming deltas", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [user("hi"), asst("par", { stopReason: "pending" })] })
  assert.ok(s.liveKey)
  s = reduce(s, { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: "tial" } })
  s = reduce(s, { type: "message-end", message: asst("partial done") })
  assert.deepEqual(kinds(s), ["user:hi", "assistant:partial done"])
  assert.equal(s.liveKey, null)
})

test("transcript: assistant message in append replaces pre-disconnect live bubble; rest append in order", () => {
  let s = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [user("q1")] })
  s = reduce(s, { type: "message-start", message: { role: "assistant", content: [] } })
  s = reduce(s, { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: "partial" } })
  s = reduce(s, { type: "append", messages: [asst("full answer"), user("q2"), asst("a2")] })
  assert.deepEqual(kinds(s), ["user:q1", "assistant:full answer", "user:q2", "assistant:a2"])
  assert.equal(s.liveKey, null)
})

test("transcript: optimistic echo replaced by real user message; remote echo deduplicates", () => {
  let s = reduce(emptyTranscript(), { type: "echo", text: "hello", cid: "hello" }, { type: "echo", text: "hello", cid: "hello" })
  assert.equal(s.items.length, 1)
  s = reduce(s, { type: "delivered", cid: "hello" }, { type: "message-end", cid: "hello", message: user("hello") })
  assert.deepEqual(kinds(s), ["user:hello"])
  assert.equal(s.items[0].echo, undefined)

  let r = reduce(emptyTranscript(), { type: "remote", text: "yo", cid: "yo" }, { type: "echo", text: "yo", cid: "yo" })
  assert.equal(r.items.length, 1, "arriving remote echo suppresses sender's own echo")
  r = reduce(r, { type: "delivered", cid: "yo" }, { type: "message-end", cid: "yo", message: user("yo") })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].remote, true)
})

test("transcript: tool events update matching card; omitted result image preserves size metadata", () => {
  let s = reduce(emptyTranscript(), {
    type: "message-end",
    message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.png" } }] },
  })
  s = reduce(s, { type: "tool", id: "t1", patch: { outputText: "partial", state: "input-available" } })
  s = reduce(s, {
    type: "message-end",
    message: { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 307680 }] },
  })
  assert.equal(s.items.length, 1)
  const block = s.items[0].blocks[0]
  assert.equal(block.state, "output-available")
  assert.deepEqual(block.images, [{ data: "", mimeType: "image/png", omitted: true, bytes: 307680 }])
})

test("transcript image projection: preserves entryId+blockIndex only when complete; omitted keeps mime/bytes", () => {
  assert.deepEqual(imageAddressOf({ entryId: "e1", blockIndex: 2 }), { entryId: "e1", blockIndex: 2 })
  assert.deepEqual(imageAddressOf({ entryId: " e1 ", blockIndex: "2" }), { entryId: "e1", blockIndex: 2 }, "numeric strings normalized")
  for (const bad of [
    {},
    { entryId: "", blockIndex: 0 },
    { entryId: "e1" },
    { blockIndex: 0 },
    { entryId: "e1", blockIndex: -1 },
    { entryId: "e1", blockIndex: 1.5 },
    { entryId: "e1", blockIndex: "x" },
    { entryId: "e1", blockIndex: "" },
  ]) {
    assert.equal(imageAddressOf(bad), null, JSON.stringify(bad))
  }

  const parts = imagesOf([
    { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 2048, entryId: "e1", blockIndex: 2 },
    { type: "image", mimeType: "image/jpeg", data: "QUJD", entryId: "e2", blockIndex: 0 },
    { type: "image", mimeType: "image/webp", data: "", omitted: true, omittedBytes: 99, entryId: "e3" },
    { type: "image", mimeType: "image/gif", data: "", omitted: true, omittedBytes: 77, blockIndex: 1 },
    { type: "image", mimeType: "image/png", data: "QUJD", entryId: "e4", blockIndex: -1 },
    { type: "text", text: "noise" },
  ])
  assert.deepEqual(parts[0], {
    data: "",
    mimeType: "image/png",
    omitted: true,
    bytes: 2048,
    entryId: "e1",
    blockIndex: 2,
  }, "omitted block keeps address and raw mime/bytes")
  assert.deepEqual(parts[1], { data: "QUJD", mimeType: "image/jpeg", entryId: "e2", blockIndex: 0 })
  assert.deepEqual(parts[2], { data: "", mimeType: "image/webp", omitted: true, bytes: 99 }, "missing blockIndex drops address")
  assert.deepEqual(parts[3], { data: "", mimeType: "image/gif", omitted: true, bytes: 77 }, "missing entryId drops address")
  assert.deepEqual(parts[4], { data: "QUJD", mimeType: "image/png" }, "invalid blockIndex drops address")

  // Tool result image keeps address fields in transcript.
  const state = reduceTranscript(emptyTranscript(), {
    type: "message-end",
    message: {
      role: "toolResult",
      toolCallId: "t1",
      toolName: "read",
      content: [
        { type: "image", mimeType: "image/png", data: "", omitted: true, omittedBytes: 4096, entryId: "e9", blockIndex: 3 },
      ],
    },
  })
  assert.deepEqual(state.items[0].blocks[0].images, [
    { data: "", mimeType: "image/png", omitted: true, bytes: 4096, entryId: "e9", blockIndex: 3 },
  ])
})

test("extension projection/history: image blocks carry entryId+blockIndex; omitted keeps mime/bytes; context_edit omits stale address", async () => {
  process.env.PI_REMOTE_LOG = path.join(os.tmpdir(), `pi-remote-ui-sync-${process.pid}.log`)
  process.env.PI_REMOTE_ATTACH_FILE = path.join(os.tmpdir(), `pi-remote-ui-sync-attach-${process.pid}-missing.json`)
  const jiti = createJiti(import.meta.url, { interopDefault: false })
  const ext = await jiti.import(new URL("../extension/pi-remote-sync.ts", import.meta.url).pathname)

  const big = "A".repeat(300 * 1024)
  const userEntry = {
    id: "e1",
    type: "message",
    message: { role: "user", content: [{ type: "text", text: "see image" }, { type: "image", mimeType: "image/png", data: big }] },
  }
  const toolEntry = {
    id: "e2",
    type: "message",
    message: { role: "toolResult", toolCallId: "t1", content: [{ type: "image", mimeType: "image/jpeg", data: big }] },
  }

  // Snapshot / get_messages use mirrorMessages: address survives shrinkDeep.
  const mirrored = ext.mirrorMessages([userEntry, toolEntry])
  assert.equal(mirrored[0].content[1].entryId, "e1")
  assert.equal(mirrored[0].content[1].blockIndex, 1)
  assert.equal(mirrored[1].content[0].entryId, "e2")
  assert.equal(mirrored[1].content[0].blockIndex, 0)
  const shrunk = ext.shrinkDeep(mirrored[1])
  assert.equal(shrunk.content[0].omitted, true)
  assert.equal(shrunk.content[0].data, "")
  assert.equal(shrunk.content[0].mimeType, "image/jpeg")
  assert.equal(shrunk.content[0].omittedBytes, Math.floor((big.length * 3) / 4))
  assert.equal(shrunk.content[0].entryId, "e2")
  assert.equal(shrunk.content[0].blockIndex, 0)

  const editedMessage = { role: "user", content: [{ type: "text", text: "edited" }] }
  const editedEntry = { id: "e3", type: "message", message: { role: "user", content: [{ type: "image", mimeType: "image/webp", data: big }] } }
  const projection = {
    entries: [
      { sourceEntry: userEntry, messages: [userEntry.message] },
      // context_edit: projected message has new content, so blockIndex no longer matches source entry.
      { sourceEntry: editedEntry, messages: [editedMessage] },
    ],
    messages: [userEntry.message, editedMessage],
  }
  const b = new ext.Bridge()
  b.ctx = {
    sessionManager: {
      getEntries: () => [userEntry, toolEntry, editedEntry],
      getEntry: (id) => [userEntry, toolEntry, editedEntry].find((entry) => entry.id === id) || null,
      buildSessionProjection: () => projection,
    },
  }

  const history = await b.executeCommand("get_entries", {})
  assert.equal(history.entries[0].message.content[1].entryId, "e1")
  assert.equal(history.entries[0].message.content[1].blockIndex, 1)
  assert.equal(history.entries[0].message.content[1].omitted, true)
  assert.equal(history.entries[1].message.content[0].entryId, "e2")
  assert.equal(history.entries[1].message.content[0].blockIndex, 0)
  assert.equal(userEntry.message.content[1].entryId, undefined, "original live pi entry must not be mutated")
  assert.equal(userEntry.message.content[1].blockIndex, undefined)

  const one = await b.executeCommand("get_entry", { entryId: "e1" })
  assert.equal(one.entry.message.content[1].entryId, "e1")
  assert.equal(one.entry.message.content[1].blockIndex, 1)

  const projected = await b.executeCommand("get_projection", {})
  assert.equal(projected.entries[0].messages[0].content[1].entryId, "e1")
  assert.equal(projected.entries[0].messages[0].content[1].blockIndex, 1)
  assert.equal(projected.messages[0].content[1].entryId, "e1", "flat messages also carry address")
  assert.equal(projected.messages[0].content[1].blockIndex, 1)
  assert.equal(projected.entries[1].messages[0].content[0].type, "text")
  assert.equal(projected.entries[1].messages[0].content[0].entryId, undefined, "rewritten projected message omits original image address")
  assert.equal(projected.entries[1].sourceEntry.message.content[0].entryId, "e3", "sourceEntry still keeps exact address")
  assert.equal(projected.entries[1].sourceEntry.message.content[0].blockIndex, 0)

  // Missing id or non-array content omits address.
  const anonymous = { type: "message", message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "QUJD" }] } }
  const anonymousMirror = ext.mirrorMessages([anonymous])[0]
  assert.equal(anonymousMirror.content[0].entryId, undefined)
  assert.equal(anonymousMirror.content[0].blockIndex, undefined)
})

test("sync: full snapshot sets baseline; delta appends on matching baseSeq; resyncs on gap or rev change", () => {
  let sync = emptySync("r")
  let step = snapshotStep(sync, { rev: "A", seq: 10 })
  assert.equal(step.action, "full")
  sync = step.next
  assert.deepEqual(sync, { room: "r", rev: "A", seq: 10 })

  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 10, seq: 12 }).action, "append")
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 10, seq: 12 }).next.seq, 12)
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 5, seq: 9 }).action, "ignore", "already applied")
  assert.equal(snapshotStep(sync, { delta: true, rev: "A", baseSeq: 11, seq: 13 }).action, "resync-since", "gap detected")
  assert.equal(snapshotStep(sync, { delta: true, rev: "B", baseSeq: 10, seq: 12 }).action, "resync-full")
})

test("sync: room_event deduplicates by seq, detects gaps, resyncs on rev change, and adopts first event", () => {
  const sync = { room: "r", rev: "A", seq: 10 }
  assert.equal(eventStep(sync, undefined, undefined).action, "apply", "streaming events omit seq")
  assert.equal(eventStep(sync, 10, "A").action, "ignore")
  assert.equal(eventStep(sync, 11, "A").action, "apply")
  assert.equal(eventStep(sync, 11, "A").next.seq, 11)
  assert.equal(eventStep(sync, 13, "A").action, "resync-since")
  assert.equal(eventStep(sync, 1, "B").action, "resync-full")
  const fresh = eventStep({ room: "r", rev: null, seq: 0 }, 1, "C")
  assert.equal(fresh.action, "apply")
  assert.equal(fresh.next.rev, "C")
})

const plainRoom = () => ({ deviceId: "pc", accountId: "admin", accessRevision: "a".repeat(32), enc: false })
function fakeSocket() {
  return { readyState: 1, sent: [], send(data) { this.sent.push(JSON.parse(data)) } }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

test("CommandChannel: switches to relay timeoutMs after accept and settles on ack", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 30, slackMs: 10 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const p = ch.command("r", "compact", {})
  const frame = ws.sent[0]
  assert.equal(frame.type, "command")
  assert.equal(frame.dedupeKey, frame.id)
  ch.accepted(frame.id, 100)
  await sleep(60) // past accept timeout, but already accepted: must not fail or resend
  assert.equal(ws.sent.length, 1)
  ch.ack({ id: frame.id, ok: true, data: { done: 1 } })
  assert.deepEqual(await p, { done: 1 })
  assert.equal(ch.size, 0)
})

test("CommandChannel: attaches adminToken only to ADMIN_ONLY_COMMANDS for room and device commands", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 1000 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  ch.connected("example", true, undefined, async frame => ({ ...frame, adminToken: "secret-admin-token" }))
  const settings = ch.command("r", "set_active_tools", { tools: ["read"] })
  await new Promise(resolve => setImmediate(resolve))
  const frame = ws.sent[0]
  assert.equal(frame.command, "set_active_tools")
  assert.equal(frame.room, "r")
  assert.deepEqual(frame.args, { tools: ["read"] })
  assert.equal(frame.adminToken, "secret-admin-token")
  ch.ack({ id: frame.id, ok: true })
  await settings
  const read = ch.command("r", "get_state", {})
  const readFrame = ws.sent[1]
  assert.equal("adminToken" in readFrame, false)
  ch.ack({ id: readFrame.id, ok: true })
  await read
  const device = ch.deviceCommand("device-1", "update_components", undefined, 1000, "lost")
  await new Promise(resolve => setImmediate(resolve))
  const devFrame = ws.sent[2]
  assert.equal(devFrame.adminToken, "secret-admin-token")
  ch.ack({ id: devFrame.id, ok: true })
  await device
  const plain = ch.deviceCommand("device-1", "get_host_diag", undefined, 1000, "lost")
  const plainFrame = ws.sent[3]
  assert.equal("adminToken" in plainFrame, false)
  ch.ack({ id: plainFrame.id, ok: true })
  await plain
})

test("CommandChannel: preserves structured data.reason on failed ack; omits data field when absent", async () => {
  // A command refusal can include an optional typed reason.
  const ch = new CommandChannel({ acceptTimeoutMs: 1000 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const p = ch.command("r", "export_session", {})
  ch.ack({ id: ws.sent[0].id, ok: false, code: "unsupported", error: "This session is encrypted; this operation is unavailable", data: { unsupported: true, reason: "room_encrypted" } })
  await assert.rejects(p, (err) => {
    assert.equal(err.code, "unsupported")
    assert.deepEqual(err.data, { unsupported: true, reason: "room_encrypted" })
    return true
  })
  const p2 = ch.command("r", "export_session", {})
  ch.ack({ id: ws.sent[1].id, ok: false, code: "unsupported", error: "unknown command" })
  await assert.rejects(p2, (err) => {
    assert.equal(err.code, "unsupported")
    assert.equal("data" in err, false)
    return true
  })
})

test("CommandChannel: retries once with same dedupeKey if unaccepted, then reports lost", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 20 })
  ch.connected("boot1", true)
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const p = ch.command("r", "prompt", { cid: "test-361", message: "x" }, "LOST")
  await sleep(30)
  assert.equal(ws.sent.length, 2)
  assert.equal(ws.sent[1].id, ws.sent[0].id)
  assert.equal(ws.sent[1].dedupeKey, ws.sent[0].dedupeKey)
  assert.equal(ws.sent[0].lookupOnly, undefined)
  assert.equal(ws.sent[1].lookupOnly, true)
  await assert.rejects(p, /LOST/)
})

test("CommandChannel: parks on disconnect and replays on reconnect to same relay boot", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 1000, graceMs: 500 })
  ch.connected("boot1", true)
  const a = fakeSocket()
  ch.attach(a, plainRoom)
  const p = ch.command("r", "steer", { cid: "test-376", message: "x" })
  ch.accepted(a.sent[0].id, 1000)
  ch.disconnected()
  const b = fakeSocket()
  ch.attach(b, plainRoom)
  ch.connected("boot1", true)
  assert.equal(b.sent.length, 1)
  assert.equal(b.sent[0].dedupeKey, a.sent[0].dedupeKey)
  assert.equal(b.sent[0].lookupOnly, true)
  ch.ack({ id: b.sent[0].id, ok: true, data: { disposition: "queued" }, dedup: true })
  assert.deepEqual(await p, { disposition: "queued" })
})

test("CommandChannel: only a reconnect lookup of an unaccepted message can verify it never went to the host", async () => {
  for (const command of ["prompt", "steer", "follow_up"]) {
    const ch = new CommandChannel()
    const first = fakeSocket()
    ch.attach(first, plainRoom)
    ch.connected("boot", true)
    const p = ch.command("r", command, { cid: "queued-1", message: "first" }, "lost", "once")
    const frame = first.sent[0]
    assert.equal(frame.checkUnsent, undefined)
    ch.disconnected()
    const next = fakeSocket()
    ch.attach(next, plainRoom)
    ch.connected("boot", true)
    assert.deepEqual(next.sent, [{ ...frame, lookupOnly: true, checkUnsent: true }])
    ch.ack({ id: frame.id, ok: false, code: "offline", dedup: true, notForwarded: true })
    await assert.rejects(p, e => e.code === "offline" && e.notForwarded === true)
    assert.equal(next.sent.length, 1, "the channel never starts a second write")
  }
})

test("CommandChannel: an incomplete or contradictory not-forwarded hint leaves the outcome unknown", async () => {
  for (const kind of ["normal", "accepted", "accepted after reconnect", "other command", "not cached", "unknown"]) {
    const ch = new CommandChannel()
    const first = fakeSocket()
    ch.attach(first, plainRoom)
    ch.connected("boot", true)
    const p = ch.command("r", kind === "other command" ? "compact" : "prompt", { message: "sample", cid: "id" }, "lost", "once")
    const { id } = first.sent[0]
    if (kind === "accepted") ch.accepted(id, 500)
    if (kind !== "normal") {
      ch.disconnected()
      const next = fakeSocket()
      ch.attach(next, plainRoom)
      ch.connected("boot", true)
      assert.equal(next.sent.length, 1)
      if (kind === "accepted" || kind === "other command") assert.equal(next.sent[0].checkUnsent, undefined)
    }
    if (kind === "accepted after reconnect") ch.accepted(id, 500)
    ch.ack({ id, ok: false, code: kind === "unknown" ? "result_unknown" : "offline", dedup: kind !== "not cached", notForwarded: true })
    await assert.rejects(p, e => e.code === "result_unknown" && !e.notForwarded)
  }
})

test("CommandChannel: on relay restart (boot changed) replays read-only commands and fails writes as result_unknown", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 1000, graceMs: 500 })
  ch.connected("boot1")
  const a = fakeSocket()
  ch.attach(a, plainRoom)
  const write = ch.command("r", "compact", {})
  const read = ch.command("r", "get_state", {})
  ch.disconnected()
  const b = fakeSocket()
  ch.attach(b, plainRoom)
  ch.connected("boot2")
  await assert.rejects(write, /Relay restarted/)
  assert.equal(b.sent.length, 1)
  assert.equal(b.sent[0].command, "get_state")
  ch.ack({ id: b.sent[0].id, ok: true, data: {} })
  await read
})

test("CommandChannel: device writes fail immediately on disconnect and disposal rejects reads", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 1000 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const write = ch.deviceCommand("pc", "harness_start", {}, 1000, "Not confirmed")
  const cmd = ch.command("r", "get_state", {})
  ch.disconnected()
  await assert.rejects(write, { code: "result_unknown" })
  ch.dispose("bye")
  await assert.rejects(cmd, /bye/)
  assert.equal(ws.sent.length, 2)
})

const dev = (online, projects = ["D:\\work"]) => ({
  id: "d1",
  accountId: "admin",
  name: "PC",
  platform: "windows",
  online,
  projects,
  lastAttachAt: 1,
})
const room = (extra = {}) => ({ id: "s1", label: "In progress", cwd: "D:\\work", online: true, busy: false, viewers: 1, deviceId: "d1", ...extra })
const sess = (extra = {}) => ({ id: "s1", name: "In progress", cwd: "D:\\work", messageCount: 4, sizeBytes: 10, updatedAt: 9, active: true, online: true, ...extra })

test("session merge: active room wins over matching list entry; offline device stays read-only", () => {
  const online = mergeDeviceSessions(dev(true), [room()], [sess(), sess({ updatedAt: 1 })])
  assert.deepEqual(online.map((row) => row.id), ["s1"])
  assert.equal(online[0].openable, true)

  const idle = mergeDeviceSessions(dev(false), [room()], [sess(), { ...sess(), id: "s2", name: "Old", online: false, active: false, updatedAt: 3 }])
  assert.deepEqual(idle.map((row) => `${row.id}:${row.openable}`), ["s1:false", "s2:false"])
})

test("session merge (embedded-id link): merges entry whose filename embeds the room id", () => {
  // Entry id spelled as the session file path; the room carries the bare id.
  const filePath = "D:\\sessions\\2026-11-04T04-08-41-487Z_s1.jsonl"
  const asPath = mergeDeviceSessions(dev(true), [room()], [sess({ id: filePath, path: filePath })])
  assert.deepEqual(asPath.map((row) => row.id), ["s1"])
  assert.equal(asPath[0].openable, true)
  assert.equal(asPath[0].messageCount, 4, "room row adopts entry messageCount")

  // Entry id is an unrelated manifest spelling; its path still names the
  // room's session file ("<timestamp>_s1.jsonl"), so it is the same session.
  const asManifest = mergeDeviceSessions(dev(true), [room()], [sess({ id: "manifest-row-9", path: filePath })])
  assert.deepEqual(asManifest.map((row) => row.id), ["s1"])

  // Room offline: the entry alone carries the row (one row, not openable).
  const offline = mergeDeviceSessions(dev(true), [room({ online: false })], [sess({ id: "manifest-row-9", path: filePath, online: false, active: false })])
  assert.deepEqual(offline.map((row) => `${row.id}:${row.openable}`), ["manifest-row-9:false"])
})

test("session merge (embedded-id link): leaves rows separate when two entries contend for one embedded id", () => {
  const filePath = "D:\\sessions\\2026-11-04T04-08-41-487Z_s1.jsonl"
  const rows = mergeDeviceSessions(dev(true), [room()], [sess({ id: "m1", path: filePath }), sess({ id: "m2", path: filePath })])
  // No proof which entry is the room's own: the room row and both entries stay.
  assert.deepEqual(rows.map((row) => row.id), ["s1", "m1", "m2"])
})

test("session title: prefers session name, then firstMessage, never directory label", () => {
  const folderRoom = room({ label: "work" })
  const fromFirst = mergeDeviceSessions(dev(true), [folderRoom], [sess({ name: "", firstMessage: "Refactor relay reconnect", path: "C:/sessions/a.jsonl" })])
  assert.equal(fromFirst[0].title, "Refactor relay reconnect")
  assert.equal(fromFirst[0].path, "C:/sessions/a.jsonl")

  const fromName = mergeDeviceSessions(dev(true), [folderRoom], [sess({ name: "Reconnect backoff", firstMessage: "Refactor relay reconnect" })])
  assert.equal(fromName[0].title, "Reconnect backoff")
})

test("fork lineage (R3-3): labels 'From <parent>' when present, honest deleted state when absent, empty for non-forks", () => {
  const parent = sess({ id: "p1", name: "Parent session", path: "C:/s/parent.jsonl", active: false, online: false, updatedAt: 5 })
  const child = sess({ id: "c1", name: "Child session", path: "C:/s/child.jsonl", active: false, online: false, updatedAt: 9, parentSession: "C:/s/parent.jsonl" })
  const rows = mergeDeviceSessions(dev(false), [], [child, parent])
  const childRow = rows.find((row) => row.id === "c1")
  assert.equal(childRow.parentLabel, "From Parent session")
  assert.equal(rows.find((row) => row.id === "p1").parentLabel, undefined, "non-fork omits parentLabel")
  // Parent renamed -> label reflects current name
  const renamed = mergeDeviceSessions(dev(false), [], [child, { ...parent, name: "Renamed parent" }])
  assert.equal(renamed.find((row) => row.id === "c1").parentLabel, "From Renamed parent")
  // Parent missing -> honest deleted state
  const orphaned = mergeDeviceSessions(dev(false), [], [child])
  assert.equal(orphaned.find((row) => row.id === "c1").parentLabel, "Source session has been deleted")
  // Empty parent name falls back to firstMessage
  const fromFirst = mergeDeviceSessions(dev(false), [], [
    child,
    { ...parent, name: "", firstMessage: "Parent first prompt" },
  ])
  assert.equal(fromFirst.find((row) => row.id === "c1").parentLabel, "From Parent first prompt")
  // parseSessionList passes parentSession through (null when absent)
  assert.equal(parseSessionList([{ id: "k", path: "C:/s/k.jsonl", parentSession: "C:/s/p.jsonl" }])[0].parentSession, "C:/s/p.jsonl")
  assert.equal(parseSessionList([{ id: "k", path: "C:/s/k.jsonl" }])[0].parentSession, null)
})

test("fork lineage (C-3): truncated list uses neutral missing copy; tombstoned parent still shows deleted", () => {
  const parent = sess({ id: "p1", name: "Parent session", path: "C:/s/parent.jsonl", active: false, online: false, updatedAt: 5 })
  const child = sess({ id: "c1", name: "Child session", path: "C:/s/child.jsonl", active: false, online: false, updatedAt: 9, parentSession: "C:/s/parent.jsonl" })
  // Truncated list + absent parent -> neutral copy
  const cut = mergeDeviceSessions(dev(false), [], [child], true)
  assert.equal(cut.find((row) => row.id === "c1").parentLabel, "Source session isn't in the current list")
  // Complete list + absent parent -> deleted
  const complete = mergeDeviceSessions(dev(false), [], [child], false)
  assert.equal(complete.find((row) => row.id === "c1").parentLabel, "Source session has been deleted")
  // Tombstoned parent in truncated list -> deleted
  const tombstoned = mergeDeviceSessions(dev(false), [], [child, { ...parent, deleted: true }], true)
  assert.equal(tombstoned.find((row) => row.id === "c1").parentLabel, "Source session has been deleted")
  // Parent present in truncated list -> normal lineage
  const found = mergeDeviceSessions(dev(false), [], [child, parent], true)
  assert.equal(found.find((row) => row.id === "c1").parentLabel, "From Parent session")
})

test("offline device blocks sending; new cwd must belong to projects allowlist", () => {
  const blocked = composerGate({ deviceMode: true, devices: [dev(false)], selectedDeviceId: "d1", online: true, roomId: "s1" })
  assert.equal(blocked.canSend, false)
  assert.match(blocked.placeholder, /deploy\\attach\.cmd/, "Windows device hints runnable .cmd")

  const legacy = composerGate({ deviceMode: false, devices: [], rooms: [room()], online: true, roomId: "s1" })
  assert.equal(legacy.canSend, true)
  assert.equal(rosterActive({ deviceMode: true, devices: [], rooms: [room()] }), false)
  assert.equal(rosterActive({ deviceMode: true, devices: [dev(true)], rooms: [] }), true)

  assert.equal(cwdInProjects(["D:\\work"], "D:/work"), true)
  assert.equal(cwdInProjects(["D:\\work"], "C:\\temp"), false)
})

test("attach command matches platform (.sh vs .cmd), with relative activity time", () => {
  assert.equal(attachCommand("macos"), "deploy/attach.sh")
  assert.equal(attachCommand("linux"), "deploy/attach.sh")
  assert.equal(attachCommand("windows"), "deploy\\attach.cmd")
  assert.equal(attachCommand(null), "deploy/attach.sh")
  const mac = { ...dev(false), platform: "macos" }
  const gate = composerGate({ deviceMode: true, devices: [mac], selectedDeviceId: "d1", online: true, roomId: "s1" })
  assert.match(gate.placeholder, /deploy\/attach\.sh/)
  assert.equal(dev(true).windowExpiresAt ?? null, null)
  const now = Date.parse("2026-10-21T12:00:00Z")
  assert.equal(relativeTime(now - 30_000, now), "Just now")
  assert.equal(relativeTime(now - 5 * 60_000, now), "5 minutes ago")
  assert.equal(relativeTime(now - 3 * 3600_000, now), "3 hours ago")
  assert.equal(relativeTime(now - 2 * 86_400_000, now), "2 days ago")
  assert.equal(relativeTime(0, now), "")
})

const stripDev = (id, options = {}) => ({
  id,
  accountId: "admin",
  name: id,
  platform: "windows",
  online: false,
  projects: [],
  lastAttachAt: null,
  windowExpiresAt: null,
  auth: "token",
  paired: true,
  ...options,
})

test("device strip: online first, oldest firstSeenAt first, cap 5 with overflow count", () => {
  const devices = [
    // lastAttachAt intentionally reversed against firstSeenAt: sort must not use last activity.
    stripDev("offline-new", { firstSeenAt: 900, lastAttachAt: 50 }),
    stripDev("online-old", { online: true, firstSeenAt: 100, lastAttachAt: 900 }),
    stripDev("offline-old", { firstSeenAt: 100, lastAttachAt: 900 }),
    stripDev("online-new", { online: true, firstSeenAt: 900, lastAttachAt: 100 }),
    stripDev("offline-mid", { firstSeenAt: 500, lastAttachAt: 500 }),
    stripDev("online-mid", { online: true, firstSeenAt: 500, lastAttachAt: 500 }),
    stripDev("offline-tail", { firstSeenAt: 50, lastAttachAt: 50 }),
  ]
  const { visible, overflow } = stripDeviceSelection(devices)
  assert.equal(DEVICE_STRIP_LIMIT, 5)
  assert.deepEqual(visible.map((device) => device.id), ["online-old", "online-mid", "online-new", "offline-tail", "offline-old"])
  assert.equal(overflow, 2)
  assert.deepEqual(stripDeviceSelection(devices.slice(0, 3)).overflow, 0)
  assert.equal(deviceActivityAt(stripDev("future-compatible", { lastAttachAt: 100, lastSeen: 700 })), 700, "helper still returns latest activity though unused for sorting")
  assert.equal(deviceActivityAt(stripDev("empty")), 0)
})

test("device glyph: macOS laptop, Windows monitor, Linux terminal, unknown falls back to monitor", () => {
  assert.equal(deviceGlyph("macos"), "laptop")
  assert.equal(deviceGlyph("darwin"), "laptop")
  assert.equal(deviceGlyph("win32"), "monitor")
  assert.equal(deviceGlyph("linux"), "terminal")
  assert.equal(deviceGlyph("freebsd"), "monitor")
})

test("device tooltip: displays real relay fields only without fabricating RTT or throughput", () => {
  const now = Date.parse("2026-10-21T12:00:00Z")
  const online = deviceTooltipData(
    stripDev("Studio Mac", {
      name: "Studio Mac",
      platform: "macos",
      online: true,
      lastAttachAt: now - 2 * 60_000,
      windowExpiresAt: now + 65_000,
    }),
    now,
  )
  assert.deepEqual(online, {
    name: "Studio Mac",
    platform: "macOS",
    online: true,
    status: "Connected",
    details: ["Connected at 2 minutes ago"],
  })
  const offline = deviceTooltipData(
    stripDev("Windows PC", {
      name: "Windows PC",
      platform: "windows",
      online: false,
      lastAttachAt: now - 3 * 3600_000,
    }),
    now,
  )
  assert.deepEqual(offline.details, ["Last online 3 hours ago"])
  assert.equal(offline.status, "Not connected")
  assert.deepEqual(
    deviceTooltipData(stripDev("bare", { online: true, platform: "linux", lastAttachAt: null }), now).details,
    [],
    "omits details when timestamps/window are missing",
  )
  const expired = deviceTooltipData(stripDev("expired", { online: true, windowExpiresAt: now - 1 }), now)
  assert.deepEqual(expired.details, [], "legacy window durations do not change the displayed connection state")
  assert.doesNotMatch(JSON.stringify([online, offline, expired]), /RTT|Mbps|KB\/s/i)
})

test("session row spinner: active row follows relay.busy; other rows spin only when online and busy", () => {
  const row = (extra = {}) => ({ id: "s1", openable: true, busy: true, ...extra })
  assert.equal(sessionShowsSpinner(row(), "s1", true), true, "active row with relay.busy")
  assert.equal(sessionShowsSpinner(row(), "s1", false), false, "active row idle")
  assert.equal(sessionShowsSpinner(row(), "s2", false), true, "other online room uses row.busy")
  assert.equal(sessionShowsSpinner(row({ busy: false }), "s2", true), false, "other idle room does not spin")
  assert.equal(sessionShowsSpinner(row({ openable: false }), "s2", true), false, "offline room never spins")
})


test("reconnecting blocks sending while keeping typing enabled; otherwise non-sendable disables typing too", () => {
  const linkDown = composerGate({ authed: false, deviceMode: false, devices: [], rooms: [room()], online: true, roomId: "s1" })
  assert.deepEqual([linkDown.canSend, linkDown.canType], [false, true])
  assert.match(linkDown.placeholder, /Connect before sending/)
  const idle = composerGate({ authed: false, deviceMode: false, devices: [], rooms: [room()], online: false, roomId: "s1" })
  assert.deepEqual([idle.canSend, idle.canType], [false, false])
  const up = composerGate({ authed: true, deviceMode: true, devices: [dev(true)], selectedDeviceId: "d1", online: true, roomId: "s1" })
  assert.deepEqual([up.canSend, up.canType], [true, true])
})

test("legacy relay without device fields creates no empty roster; unknown room device stays visible", () => {
  const bare = [{ id: "r1", label: "Legacy session", cwd: "D:/work", online: true }]
  assert.equal(rosterActive({ deviceMode: false, devices: devicesFromRoomList(undefined, bare), rooms: bare }), false)
  const filled = devicesFromRoomList([], bare)
  assert.equal(filled.some((item) => item.id === "Unregistered device"), true)
  assert.equal(filled.length > 0, true)
})

test("already running replies wait for the right host instead of opening another session", () => {
  const watch = { kind: "session", key: "s1" }
  const dev = { id: "d1", platform: "linux" }
  assert.equal(reportedStartState(watch, dev, "s2", [room({ id: "s2" })]), "mismatch")
  assert.equal(reportedStartState(watch, dev, "s1", [room({ deviceId: "d2" })]), "mismatch")
  assert.equal(reportedStartState(watch, dev, "s1", []), "wait")
  assert.equal(reportedStartState(watch, dev, "s1", [room({ online: false })]), "wait")
  assert.equal(reportedStartState(watch, dev, "s1", [room()]), "ready")
  const cwd = { kind: "cwd", key: "/work/first" }
  assert.equal(reportedStartState(cwd, dev, "s1", [room({ cwd: "/work/first" })]), "ready")
  assert.equal(reportedStartState(cwd, dev, "s1", [room({ cwd: "/work/second" })]), "mismatch")
})

test("findStartedRoom: session kind matches id, online, and same device only", () => {
  const seen = new Set()
  assert.equal(findStartedRoom({ kind: "session", key: "s1", seen }, "d1", [room()])?.id, "s1")
  assert.equal(findStartedRoom({ kind: "session", key: "s1", seen }, "d1", [room({ online: false })]), null)
  assert.equal(findStartedRoom({ kind: "session", key: "s1", seen }, "d2", [room()]), null)
  assert.equal(findStartedRoom({ kind: "session", key: "s1", seen }, "d1", [room({ deviceId: undefined })]), null)
  assert.equal(findStartedRoom({ kind: "session", key: "s1", seen }, "Unregistered device", [room({ deviceId: undefined })])?.id, "s1")
  assert.equal(findStartedRoom({ kind: "session", key: "nope", seen }, "d1", [room()]), null)
})

test("findStartedRoom: cwd kind skips seen rooms and picks latest lastActivity", () => {
  const list = [
    room({ id: "old", lastActivity: 500 }),
    room({ id: "a", lastActivity: 100 }),
    room({ id: "b", lastActivity: 900 }),
  ]
  assert.equal(findStartedRoom({ kind: "cwd", key: "D:\\work", seen: new Set(["old"]) }, "d1", list)?.id, "b")
  assert.equal(findStartedRoom({ kind: "cwd", key: "D:\\work", seen: new Set(["a", "b", "old"]) }, "d1", list), null)
  assert.equal(findStartedRoom({ kind: "cwd", key: "D:\\other", seen: new Set() }, "d1", list), null)
  // Legacy relay without lastActivity (all 0): falls back to last room in list
  const legacy = [room({ id: "x" }), room({ id: "y" })]
  assert.equal(findStartedRoom({ kind: "cwd", key: "D:\\work", seen: new Set() }, "d1", legacy)?.id, "y")
})

test("lazy session: synthetic room is display-only and real online room wins", () => {
  const row = {
    id: "s1",
    title: "Old session",
    firstMessage: "First message",
    cwd: "D:/work",
    online: false,
    busy: false,
    viewers: 0,
    messageCount: 4,
    updatedAt: 9,
    openable: false,
    deviceId: "d1",
  }
  const lazy = lazyRoomFromRow(row)
  assert.equal(lazy.id, "s1")
  assert.equal(lazy.online, true, "synthetic room is selectable/sendable while device is online")
  assert.equal(lazy.deviceId, "d1")
  assert.equal(lazy.cwd, "D:/work")
  assert.deepEqual(withLazyRoom([], lazy), [lazy])

  // Real offline room replaced by synthetic; real online room kept without duplicating
  const offline = room({ id: "s1", online: false, cwd: "D:/work" })
  const replaced = withLazyRoom([offline], lazy)
  assert.equal(replaced.length, 1)
  assert.equal(replaced[0], lazy)
  const online = room({ id: "s1", online: true })
  assert.deepEqual(withLazyRoom([online], lazy), [online])
  const foreign = { ...online, deviceId: "other" }
  assert.deepEqual(withLazyRoom([foreign], lazy), [lazy, foreign])
  assert.equal(lazy.previewOnly, true)
  assert.equal(mergeDeviceSessions(dev(true), [lazy, foreign], [sess()])[0].openable, false)
})

test("lazy session title: falls back to directory name instead of raw session id when title/firstMessage are absent", () => {
  // A raw stored-session entry shape: no resolved title, sealed first
  // message (empty string), but a real workspace cwd.
  const row = {
    id: "s9",
    title: "",
    firstMessage: "",
    cwd: "D:/work",
    online: false,
    busy: false,
    viewers: 0,
    messageCount: 0,
    updatedAt: 9,
    openable: false,
    deviceId: "d1",
  }
  const lazy = lazyRoomFromRow(row)
  assert.equal(lazy.label, "work")
  assert.equal(lazy.name, null, "derived folder name must not pose as session name")
  assert.equal(mergeDeviceSessions(dev(true), [lazy], [])[0].title, "work")
})

test("lazy send state machine: selecting does not send, submits once when online, clears on cancel/fail", () => {
  const base = { token: 7, sessionId: "s1", deviceId: "d1", phase: "starting", text: "hi", image: null, cid: "c1" }
  assert.deepEqual(stepLazySend(null, { type: "harness-accepted" }), { send: null, action: "none" })
  assert.equal(lazySendTargets(base, "s1", "d1"), true)
  assert.equal(lazySendTargets(base, "s2", "d1"), false)

  const accepted = stepLazySend(base, { type: "harness-accepted" })
  assert.equal(accepted.send?.phase, "waiting")
  assert.equal(accepted.action, "none")

  // Other room or device coming online does not satisfy readiness
  const wrongRoom = stepLazySend(accepted.send, { type: "room-ready", roomId: "s2", deviceId: "d1" })
  assert.equal(wrongRoom.action, "none")
  const wrongDevice = stepLazySend(accepted.send, { type: "room-ready", roomId: "s1", deviceId: "d2" })
  assert.equal(wrongDevice.action, "none")

  const ready = stepLazySend(accepted.send, { type: "room-ready", roomId: "s1", deviceId: "d1" })
  assert.equal(ready.action, "submit")
  assert.equal(ready.send?.phase, "sending")
  // Repeated notifications must never trigger a second submit
  assert.equal(stepLazySend(ready.send, { type: "room-ready", roomId: "s1", deviceId: "d1" }).action, "none")
  assert.equal(lazySendTargets(ready.send, "s1", "d1"), true)

  assert.deepEqual(stepLazySend(ready.send, { type: "submitted" }), { send: null, action: "none" })
  assert.deepEqual(stepLazySend(accepted.send, { type: "cancelled" }), { send: null, action: "cancel" })
  assert.deepEqual(stepLazySend(accepted.send, { type: "failed" }), { send: null, action: "fail" })
  assert.match(lazySendPhaseText("starting"), /Starting/)
  assert.match(lazySendPhaseText("waiting"), /Loading/)
  assert.equal(lazySendPhaseText("sending"), "Sending…")
})

test("lazy send failure: keeps failure on bubble without restoring text or image into composer", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")
  const failed = relay.slice(relay.indexOf("const failLazySend = useCallback"), relay.indexOf("failLazySendRef.current = failLazySend"))
  assert.equal(failed.includes("restoreLazyDraft"), false, "delivery failure stays on the bubble")
  assert.match(relay, /if \(restore\) setDraft\(restoreLazyDraft/, "cancelling an unsent start can recover text before access is withdrawn")
  assert.equal(relay.includes("restoreLazyImage"), false, "no longer imports lazy image rollback")
  assert.equal(relay.includes("restoreLazyComposer"), false, "no longer defines restoreLazyComposer")
  assert.match(relay, /send-failed[^\n]*drop: false/, "lazy send failure keeps failed bubble")
  const enqueue = relay.slice(relay.indexOf("const queueLazySend = useCallback"), relay.indexOf("queueLazySendRef.current = queueLazySend"))
  assert.match(enqueue, /channel\.acceptsMessage\([\s\S]*?return false[\s\S]*?setLazySend\(send\)[\s\S]*?type: "echo"/, "check bytes before enqueueing and adding the optimistic bubble")
})

test("parseRooms: defaults lastActivity to 0 and preserves offline rooms", () => {
  const rooms = parseRooms([
    { id: "s1", online: true },
    { id: "s2", online: false, lastActivity: 5 },
  ])
  assert.deepEqual(
    rooms.map((r) => [r.id, r.online, r.lastActivity]),
    [["s1", true, 0], ["s2", false, 5]],
  )
})

test("deviceErrorText: maps six codes to unified copy, appends spawn_failed reason, passes manifest_stale verbatim", () => {
  for (const [code, text] of [
    ["no_device", "This device has never connected"],
    ["device_offline", "Device not connected: open the attach window on your computer first"],
    ["device_no_active_session", "No running sessions on this device: select a session on the left to load it when you send the first message, or create a new session"],
    ["cwd_not_allowed", "This directory isn't on this device's allowlist"],
    ["session_not_found", "This session isn't on this device (it may have been deleted)"],
    ["timeout", "No response from local device; please try again"],
  ]) {
    assert.equal(deviceErrorText(new RelayError(code, "raw")), text)
  }
  assert.equal(deviceErrorText(new RelayError("spawn_failed", "port in use")), "Failed to start local device: port in use")
  assert.equal(deviceErrorText(new RelayError("manifest_stale", "manifest stale")), "manifest stale")
  assert.equal(deviceErrorText(new Error("raw message")), "raw message")
  assert.doesNotMatch(deviceErrorText(new RelayError("device_no_active_session", "raw")), /Enable/)
})

test("deviceCommand: uses frontend deadline pre-accept, relay timeoutMs + slack post-accept, never resends", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 50, slackMs: 40 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  // 1) Never accepted: fails at frontend deadline
  const lost = ch.deviceCommand("d1", "switch_session", { sessionPath: "x" }, 60, "LOST")
  assert.equal(ws.sent[0].deviceId, "d1")
  await assert.rejects(lost, /LOST/)
  assert.equal(ws.sent.length, 1, "device commands do not resend on timeout")

  // 2) Accepted with 120ms timeout (longer than 60ms frontend deadline): waits for relay timeout + slack
  const p = ch.deviceCommand("d1", "harness_start", { cwd: "D:\\w" }, 60, "LOST2")
  const frame = ws.sent[1]
  ch.accepted(frame.id, 120)
  let settled = false
  p.then(() => (settled = true), () => (settled = true))
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(settled, false, "must not time out early using pre-accept deadline")
  ch.ack({ id: frame.id, ok: true, data: { status: "started" } })
  assert.deepEqual(await p, { status: "started" })

  // 3) Past relay timeout + slack: fails
  const q = ch.deviceCommand("d1", "harness_start", {}, 60, "LOST3")
  ch.accepted(ws.sent[2].id, 20)
  await assert.rejects(q, /LOST3/)
  assert.equal(ws.sent.length, 3, "device commands never auto-resend")
  assert.equal(ch.size, 0)
})

test("harness_start / device command deadlines exceed relay timeouts with headroom", () => {
  const { DEFAULT_CONFIG, commandTimeoutMs } = require("../relay/server.js")
  const relayHarness = commandTimeoutMs("harness_start", {}, DEFAULT_CONFIG.harnessStartTimeoutMs)
  assert.equal(relayHarness, DEFAULT_CONFIG.harnessStartTimeoutMs, "relay uses cfg as single source of truth")
  assert.ok(HARNESS_START_TIMEOUT_MS > relayHarness, `frontend cap ${HARNESS_START_TIMEOUT_MS} must exceed relay ${relayHarness}`)
  const relaySession = commandTimeoutMs("switch_session", {}, DEFAULT_CONFIG.harnessStartTimeoutMs)
  assert.ok(DEVICE_COMMAND_TIMEOUT_MS > relaySession, `device cap ${DEVICE_COMMAND_TIMEOUT_MS} must exceed relay ${relaySession}`)
})

test("CommandChannel: error frame carrying id (rate_limited) fails matching command immediately with code", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 5000 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const p = ch.command("r1", "get_state")
  const id = ws.sent[0].id
  assert.equal(ch.error({ id: "other", code: "rate_limited", message: "Too many requests" }), false, "ignores unknown ids")
  assert.equal(ch.error({ id, code: "rate_limited", message: "Too many requests" }), true)
  await assert.rejects(p, (e) => e.code === "rate_limited" && /Too many requests/.test(e.message))
  assert.equal(ch.size, 0)
})

test("slash commands match only at start of entire input, not trailing lines", () => {
  assert.deepEqual(parseSlash("/model"), { name: "model", arg: null })
  assert.deepEqual(parseSlash("/name New Name"), { name: "name", arg: "New Name" })
  assert.equal(parseSlash("See below\n/compact"), null, "leading text prevents command parsing")
  assert.equal(parseSlash("Explain /tools usage"), null)
  assert.equal(withoutSlash("/model gpt"), "")
  assert.equal(withoutSlash("body\n/model"), "body\n/model", "non-command draft left unchanged")
  // Resource commands may include colon, digits, underscores, and dots; raw preserves casing.
  assert.deepEqual(parseSlashDetailed("/skill:deploy $1 \"a b\""), { name: "skill:deploy", raw: "skill:deploy", arg: "$1 \"a b\"" })
  assert.deepEqual(parseSlash("/review_2026.v2 body"), { name: "review_2026.v2", arg: "body" })
})

test("fork backfill: fills empty draft directly; appends on new line with hint when non-empty", () => {
  assert.equal(FORK_BACKFILL_COPY, "This message has been moved back to the input box; edit and send it to continue from a new branch")
  assert.equal(FORK_APPEND_HINT, "Existing draft; added on a new line at the end")
  assert.deepEqual(mergeForkDraft("", "  forked message  "), { text: "  forked message  ", appended: false })
  assert.deepEqual(mergeForkDraft("   \n ", "forked message"), { text: "   \n \nforked message", appended: true })
  const source = "    selected line\n\n"
  assert.deepEqual(mergeForkDraft("", source), { text: source, appended: false })
  assert.deepEqual(mergeForkDraft("New draft", source), { text: "New draft\n" + source, appended: true })
  assert.deepEqual(mergeForkDraft("New draft\n" + source, source), { text: "New draft\n" + source, appended: false })
  assert.deepEqual(mergeForkDraft("draft in progress", "forked message"), { text: "draft in progress\nforked message", appended: true })
  assert.deepEqual(mergeForkDraft("ends with newline\n", "forked message"), { text: "ends with newline\nforked message", appended: true }, "avoids extra blank line")
  assert.deepEqual(mergeForkDraft("keep draft", "   "), { text: "keep draft", appended: false }, "empty backfill leaves draft intact")

  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /pendingBackfillRef/)
  assert.match(relay, /if \(roomRef\.current !== originRoom\)/)
  assert.match(relay, /const backfill = pendingBackfillRef\.current/)
  assert.match(relay, /setDraft\(backfill \? mergeForkDraft\(existing, backfill\.text\)\.text : existing\)/)
  assert.match(relay, /setDraft\(mergeForkDraft\(draftRef\.current, text\)\.text\)/)
  assert.match(relay, /if \(draftOwnerRef\.current === key\) setNotice\(\{ text: notice, tone: "warn" \}\)/)
  assert.deepEqual(mergeForkDraft("new work\nforked text", "forked text"), { text: "new work\nforked text", appended: false })
  assert.deepEqual(mergeForkDraft("forked text", "forked text"), { text: "forked text", appended: false })
})

test("resource commands: get_commands accepts extension/prompt/skill only; ignores builtin and malformed items", () => {
  const commands = parseResourceCommands({
    commands: [
      { name: "review", description: " Review changes ", source: "prompt" },
      { name: "/release", description: "Release", source: "extension" },
      { name: "skill:deploy", description: "Deploy", source: "skill" },
      { name: "builtin-x", source: "builtin" },
      { name: "kind-builtin", kind: "builtin", source: "prompt" },
      { name: "weird", source: "plugin" },
      { name: "REVIEW", source: "extension" },
      { name: "bad name", source: "prompt" },
      { name: 42, source: "prompt" },
      null,
    ],
  })
  assert.deepEqual(commands.map((c) => `${c.name}:${c.source}:${c.executable}`), [
    "review:prompt:true",
    "release:extension:true",
    "skill:deploy:skill:true",
    "weird:plugin:false",
  ])
  assert.equal(commands[0].description, "Review changes")
  assert.equal(matchResourceCommand(commands, "review").name, "review")
  assert.equal(matchResourceCommand(commands, "REVIEW").name, "review", "case-insensitive fallback returns canonical name")
  assert.equal(matchResourceCommand(commands, "skill:deploy").source, "skill")
  assert.equal(matchResourceCommand(commands, "nope"), null)
  assert.equal(matchResourceCommand(commands, "builtin-x"), null, "builtins excluded")
  assert.equal(matchResourceCommand(commands, "weird").executable, false, "non-executable keeps description")
  assert.equal(matchResourceCommand(commands, ""), null)
  assert.equal(matchResourceCommand(commands, "review extra args"), null, "matches full command name only")
})

test("resource command execution: injects via prompt with template expansion and preserves raw args", () => {
  const text = resourceCommandText("review", "$1 $@ ${1:-default} \"a b\" 'c d'")
  assert.equal(text, "/review $1 $@ ${1:-default} \"a b\" 'c d'", "web does not rewrite args; pi expands them")
  assert.deepEqual(resourceExecArgs(text, "test"), { message: text, cid: "test", expandPromptTemplates: true })
  assert.deepEqual(resourceExecArgs(text, "test", { busy: true, followUp: true }), { message: text, cid: "test", expandPromptTemplates: true, streamingBehavior: "followUp" })
  assert.deepEqual(resourceExecArgs(text, "test", { busy: true }), { message: text, cid: "test", expandPromptTemplates: true, streamingBehavior: "steer" })
  assert.deepEqual(resourceExecArgs(text, "test", { busy: false, followUp: true }), { message: text, cid: "test", expandPromptTemplates: true }, "does not queue when idle")
  assert.equal(resourceCommandText("release", null), "/release")

})

test("session merge: while device is online, unindexed offline rooms remain viewable at tail", () => {
  const rows = mergeDeviceSessions(dev(true), [room(), room({ id: "gone", label: "Just closed", online: false })], [sess()])
  assert.deepEqual(rows.map((row) => `${row.id}:${row.openable}`), ["s1:true", "gone:false"])
  // Indexed offline room uses index row without duplicating
  const dup = mergeDeviceSessions(dev(true), [room({ id: "s2", online: false })], [sess({ id: "s2", online: false, active: false })])
  assert.deepEqual(dup.map((row) => row.id), ["s2"])
})

test("session tree: linear chains stay flat, branches indent once; 20k chain avoids stack overflow", () => {
  const node = (id, children = []) => ({ entry: { id, type: "message" }, label: id, children })
  // a -> b -> c, c forks d / e, e -> f
  const tree = [node("a", [node("b", [node("c", [node("d"), node("e", [node("f")])])])])]
  const flat = flattenTree(tree, "f")
  assert.deepEqual(flat.map((n) => `${n.id}:${n.depth}`), ["a:0", "b:0", "c:0", "d:1", "e:1", "f:1"])
  assert.equal(flat.find((n) => n.id === "f").current, true)
  let deep = node("n0")
  for (let k = 1; k < 20000; k += 1) deep = node("n" + k, [deep])
  const long = flattenTree([deep], "")
  assert.equal(long.length, 20000)
  assert.equal(Math.max(...long.map((n) => n.depth)), 0, "depth stays 0 for 20k linear chain")
})

test("optionsKey: identical option arrays share key; changes produce distinct keys", () => {
  const a = [{ id: "m1" }, { id: "m2" }]
  const b = [{ id: "m1" }, { id: "m2" }]
  // Distinct references with identical content must match so ChoiceMenu keeps highlight
  assert.notEqual(a, b)
  assert.equal(optionsKey(a), optionsKey(b))
  // Real change must alter key
  assert.notEqual(optionsKey(a), optionsKey([{ id: "m1" }, { id: "m3" }]))
  assert.notEqual(optionsKey(a), optionsKey([{ id: "m1" }]))
  assert.notEqual(optionsKey(a), optionsKey([{ id: "m2" }, { id: "m1" }]), "order changes key")
  assert.equal(optionsKey([]), "[]")
  // Delimiters inside ids must not collide
  assert.notEqual(optionsKey([{ id: "a|b" }, { id: "c" }]), optionsKey([{ id: "a" }, { id: "b|c" }]))
})

test("platformLabel: maps windows/macos/linux including legacy darwin/win32", () => {
  assert.equal(platformLabel("windows"), "Windows")
  assert.equal(platformLabel("win32"), "Windows")
  assert.equal(platformLabel("macos"), "macOS")
  assert.equal(platformLabel("darwin"), "macOS")
  assert.equal(platformLabel("linux"), "Linux")
  assert.equal(platformLabel("freebsd"), "freebsd")
  assert.equal(platformLabel(""), "")
  assert.equal(platformLabel(undefined), "")
})

test("v5 handshake requires an explicit version, authenticated owner and roster", () => {
  const frame = authFrame("tok")
  assert.equal(frame.type, "auth")
  assert.equal(frame.role, "viewer")
  assert.equal(frame.token, "tok")
  assert.equal(frame.proto, PROTO)
  assert.deepEqual(frame.caps, [...VIEWER_CAPS])
  assert.equal(frame.client.kind, "viewer")
  assert.ok(frame.caps.includes("device.token"), "viewer supports device auth/paired/pairing/revoke")
  assert.ok(frame.caps.includes("room.attention"), "viewer consumes lastTurnEnd and room_attention frames")
  assert.ok(frame.caps.includes("prefs.sync"), "viewer syncs prefs_set, auth prefs snapshot, and prefs_changed")
  assert.ok(!frame.caps.includes("sync.v3") && !frame.caps.includes("room.label"), "local-only caps excluded")

  const hello = {
    type: "auth_result", ok: true, proto: 5, auth: "token", requireAdminForCommands: false, boot: "test", accountId: "account", caps: ["err.v5", "command.lookup", "command.lookup"],
    rooms: [], devices: [], inbox: [], cleanupPending: false, rosterRev: 1,
  }
  assert.equal(viewerHandshake({}), null)
  assert.equal(viewerHandshake({ ...hello, proto: 4 }), null)
  assert.equal(viewerHandshake({ ...hello, caps: ["command.lookup", 7] }), null)
  const { server } = viewerHandshake(hello)
  assert.deepEqual(server.caps, ["err.v5", "command.lookup"])
  assert.equal(hasCap(server, "command.lookup"), true)
  assert.equal(hasCap(server, "device.token"), false)
  assert.equal(hasCap(SIGNED_OUT_SERVER, "err.v5"), false)
})

test("cid: matches [A-Za-z0-9_-]{1,64} and stays unique in bursts", () => {
  const ids = new Set()
  for (let k = 0; k < 2000; k += 1) {
    const cid = newCid()
    assert.ok(isCid(cid), cid)
    ids.add(cid)
  }
  assert.equal(ids.size, 2000)
  assert.equal(isCid("a".repeat(64)), true)
  assert.equal(isCid("a".repeat(65)), false)
  assert.equal(isCid("has space"), false)
  assert.equal(isCid(""), false)
  assert.equal(isCid(12), false)
})

const userItems = (s) => s.items.filter((i) => i.kind === "user").map((i) => `${i.text}:${i.cid ?? "-"}:${i.failed ? "failed" : i.status ?? "settled"}`)

test("transcript cid: duplicate text with distinct cids settles echo/delivered/failed independently", () => {
  let s = reduce(
    emptyTranscript(),
    { type: "echo", text: "continue", cid: "c1" },
    { type: "echo", text: "continue", cid: "c2" },
    { type: "echo", text: "continue", cid: "c1" },
  )
  assert.deepEqual(userItems(s), ["continue:c1:sending", "continue:c2:sending"], "duplicate echo cid does not add bubble")
  s = reduce(s, { type: "remote", text: "continue", cid: "c1" }, { type: "remote-failed", text: "continue", error: "Session is busy", cid: "c2" })
  assert.deepEqual(userItems(s), ["continue:c1:echoed", "continue:c2:failed"])
  s = reduce(s, { type: "delivered", cid: "c1" })
  assert.deepEqual(userItems(s), ["continue:c1:delivered", "continue:c2:failed"])
  // Real user message replaces delivered bubble; failed bubble stays retryable
  s = reduce(s, { type: "message-end", cid: "c1", message: user("continue") })
  assert.deepEqual(userItems(s), ["continue:c2:failed", "continue:c1:delivered"])
  // Late delivery receipt after replacement is a no-op
  assert.equal(reduce(s, { type: "delivered", cid: "c1" }), s)
})

test("identical text belongs to the confirmed cid; anonymous history never settles a local send", () => {
  const pending = reduce(emptyTranscript(), { type: "echo", text: "ok", cid: "a" }, { type: "echo", text: "ok", cid: "b" })
  const confirmed = reduce(pending, { type: "remote", text: "ok", cid: "b" }, { type: "delivered", cid: "b" })
  const settled = reduce(confirmed, { type: "message-end", cid: "b", message: user("ok") })
  assert.deepEqual(userItems(settled), ["ok:a:sending", "ok:b:delivered"])
  for (const event of [
    { type: "remote", text: "ok" },
    { type: "remote-failed", text: "ok", error: "Other sender" },
    { type: "append", messages: [user("ok")] },
    { type: "message-end", message: { ...user("ok"), remote: true } },
  ]) {
    const next = reduce(pending, event)
    assert.deepEqual(userItems(next).slice(0, 2), userItems(pending))
    assert.equal(next.items.length, 3)
    assert.equal(next.items[2].cid, undefined)
  }
  assert.equal(reduce(pending, { type: "echo", text: "no id" }), pending)
})

test("transcript: send-failed drops or marks sending bubble; echoed bubble stays intact", () => {
  const sending = reduce(emptyTranscript(), { type: "echo", text: "hi", cid: "c1" })
  assert.deepEqual(userItems(reduce(sending, { type: "send-failed", cid: "c1", error: "Session is busy", drop: true })), [])
  assert.deepEqual(userItems(reduce(sending, { type: "send-failed", cid: "c1", error: "Session is busy", drop: false })), ["hi:c1:failed"])
  const echoed = reduce(sending, { type: "remote", text: "hi", cid: "c1" })
  assert.equal(reduce(echoed, { type: "send-failed", cid: "c1", error: "No response received", drop: true }), echoed, "already echoed message is never dropped")
  // Retry drops previous failed bubble then appends a new cid
  const failed = reduce(sending, { type: "send-failed", cid: "c1", error: "Session is busy", drop: false })
  const retried = reduce(failed, { type: "drop", key: failed.items[0].key }, { type: "echo", text: "hi", cid: "c2" })
  assert.deepEqual(userItems(retried), ["hi:c2:sending"])
})

test("transcript: snapshot remote echo merges into matching cid bubble then yields to user message", () => {
  let s = reduce(emptyTranscript(), { type: "echo", text: "check", cid: "c1" })
  const echoRecord = { role: "user", remote: true, cid: "c1", content: [{ type: "text", text: "check" }] }
  s = reduce(s, { type: "append", messages: [echoRecord] })
  assert.deepEqual(userItems(s), ["check:c1:echoed"])
  s = reduce(s, { type: "delivered", cid: "c1" }, { type: "message-end", cid: "c1", message: user("check") })
  assert.deepEqual(userItems(s), ["check:c1:delivered"])
  assert.equal(s.items[0].remote, true)
  // Full snapshot preserves remote echoes from other viewers for replacement
  const full = reduceTranscript(emptyTranscript(), { type: "snapshot", messages: [user("q"), { ...echoRecord, cid: "z9" }] })
  assert.deepEqual(userItems(full), ["q:-:settled", "check:z9:echoed"])
  assert.deepEqual(userItems(reduce(full, { type: "delivered", cid: "z9" }, { type: "message-end", cid: "z9", message: user("check") })), ["q:-:settled", "check:z9:delivered"])
})

test("CommandChannel: assigns codes for local failures (result_unknown/offline/closed) and forwards ack code/retryable", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 10, graceMs: 20 })
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  ch.connected("boot1")
  const lost = ch.command("r", "prompt", { cid: "test-1148", message: "x" }, "LOST")
  await assert.rejects(lost, (e) => e.code === "result_unknown" && e.message === "LOST")

  const busy = ch.command("r", "prompt", { cid: "test-1151", message: "y" })
  ch.ack({ id: ws.sent.at(-1).id, ok: false, error: "Session is busy", code: "busy", retryable: true })
  await assert.rejects(busy, (e) => e.code === "busy" && e.retryable === true && e.message === "Session is busy")

  const device = ch.deviceCommand("d1", "harness_start", {}, 1000, "LOST")
  const parked = ch.command("r", "compact", {})
  ch.disconnected()
  await assert.rejects(device, (e) => e.code === "result_unknown", "the transmitted startup could already be running")
  await assert.rejects(ch.deviceCommand("d1", "harness_start", {}, 1000, "LOST"), (e) => e.code === "offline",
    "a new request after disconnect has definitely not gone out")
  ch.attach(fakeSocket(), plainRoom)
  ch.connected("boot2")
  await assert.rejects(parked, (e) => e.code === "result_unknown" && /Relay restarted/.test(e.message))

  ch.attach(null)
  await assert.rejects(ch.command("r", "get_state"), (e) => e.code === "offline")
  const open = fakeSocket()
  ch.attach(open, plainRoom)
  const pending = ch.command("r", "get_state")
  ch.dispose("bye")
  await assert.rejects(pending, (e) => e.code === "closed" && e.message === "bye")
})

test("roster: parses auth/paired, normalizes invalid values to null/false, defaults unregistered placeholder", () => {
  const devices = devicesFromRoomList(
    [
      { id: "a", name: "Mac", platform: "macos", online: true, auth: "token", paired: true },
      { id: "b", name: "PC", platform: "windows", online: true, auth: "shared", paired: false },
      { id: "c", name: "Old", online: false, auth: "weird", paired: "yes" },
    ],
    [{ id: "r1", online: true }],
  )
  assert.deepEqual(
    devices.map((d) => [d.id, d.auth, d.paired]),
    [["a", "token", true], ["b", "shared", false], ["c", null, false], ["Unregistered device", null, false]],
  )
})

test("pair code displays as XXXX-XXXX with shared Windows/macOS/Linux commands and m:ss timer", () => {
  assert.equal(formatPairCode("abcd2345"), "ABCD-2345")
  assert.equal(formatPairCode("ABCD-2345"), "ABCD-2345")
  assert.equal(formatPairCode("ABC"), "ABC")
  assert.deepEqual(
    pairCommands("ABCD2345").map((c) => [c.label, c.command]),
    [["Windows", "node deploy\\attach.cjs --pair ABCD-2345"], ["macOS / Linux", "deploy/attach.sh --pair ABCD-2345"]],
  )
  assert.equal(pairRemainText(600_000), "10:00")
  assert.equal(pairRemainText(61_001), "1:02")
  assert.equal(pairRemainText(59_000), "0:59")
  assert.equal(pairRemainText(-5), "0:00")
})

test("device auth state copy and revoke eligibility; unregistered device cannot be revoked", () => {
  assert.deepEqual(deviceAuthState({ auth: "token", paired: true }), { text: "Paired", tone: "ok" })
  assert.equal(deviceAuthState({ auth: "shared", paired: true }).tone, "warn")
  assert.equal(deviceAuthState({ auth: "shared", paired: false }).text, "Using a shared token without device pairing")
  assert.deepEqual(deviceAuthState({ auth: null, paired: false }), { text: "Not paired", tone: "muted" })
  assert.equal(canRevoke({ id: "a", auth: null, paired: true }), true)
  assert.equal(canRevoke({ id: "a", auth: "token", paired: false }), true)
  assert.equal(canRevoke({ id: "a", auth: "shared", paired: false }), false)
  assert.equal(canRevoke({ id: "a", auth: "key", paired: false }), true)
  assert.equal(canRevoke({ id: "a", auth: null, paired: false, keyFp: "a1b2" }), true)
  assert.equal(canRevoke({ id: "Unregistered device", auth: null, paired: true }), false)
})

test("revoke confirmation belongs to one login and one computer registration", () => {
  const reviewed = { id: "mac", pairRef: "first" }
  const target = registrationTarget("alice", reviewed)
  assert.equal(registrationTarget("alice", { ...reviewed, name: "Mac" }), target)
  assert.notEqual(registrationTarget("alice", { ...reviewed, pairRef: "replacement" }), target)
  assert.notEqual(registrationTarget("bob", reviewed), target)
  assert.notEqual(registrationTarget("alice", { ...reviewed, id: "server" }), target)
})

test("device mutations require admin authority even when room commands are open to viewers", async () => {
  const { MutationClient } = await import("../ui/src/relay/data/mutationClient.ts")
  const { authorizeWrites } = await import("../ui/src/relay/adminAccess.ts")
  assert.equal(ADMIN_TOKEN_STORAGE_KEY, "pi_remote_admin_token")
  assert.equal("adminToken" in authFrame("viewer-token"), false)
  const ws = fakeSocket()
  const writes = new MutationClient()
  const server = { auth: "token", viewerAdmin: false, accountId: "admin", requireAdminForCommands: false }
  let token = ""
  const authorize = authorizeWrites(server, () => true, () => null, () => token)
  writes.connect({ socket: ws, channel: { acceptsFrame: () => true }, authorize })
  const scope = { ifAccountId: "admin", ifBoot: "current" }
  const pairRef = "1927cdc4-6841-46a0-9696-1b15ce42ed40"
  await assert.rejects(writes.mutate("pairings.create", scope), { code: "admin_required" })
  assert.equal(ws.sent.length, 0)
  token = "only-for-management"
  const actions = [
    ["pairings.create", {}, { code: "ABCD-2345", expiresAt: 2000, serverTime: 1000 }],
    ["pairings.cancel", { pairRef }, { cancelled: true }],
    ["devices.revoke", { deviceId: "dev-1", ifPairRef: pairRef }, { deviceId: "dev-1", revoked: 1, closed: 1 }],
  ]
  for (const [op, extra, receipt] of actions) {
    const result = writes.mutate(op, { ...scope, ...extra })
    await Promise.resolve()
    const frame = ws.sent.at(-1)
    assert.equal(frame.type, "mutation")
    assert.equal(frame.op, op)
    assert.equal(frame.adminToken, token)
    assert.equal("adminToken" in frame.params, false)
    assert.equal("adminSig" in frame, false)
    assert.deepEqual(frame.params, { ...scope, ...extra })
    const data = { accountId: "admin", boot: "current", pairRef, ...receipt }
    writes.receive(ws, { type: "result", id: frame.id, op, ok: true, data })
    assert.deepEqual(await result, data)
  }
  writes.disconnect()
})

test("admin token: empty disables admin actions; admin_required maps to readable copy", () => {
  assert.equal(adminTokenReady(""), false)
  assert.equal(adminTokenReady("   "), false)
  assert.equal(adminTokenReady("secret"), true)
  assert.match(ADMIN_TOKEN_COPY.hint, /only available in this tab/i)
  assert.match(ADMIN_TOKEN_COPY.required, /pairing codes|revoke devices/)
  assert.equal(adminTokenErrorText({ code: "admin_required" }), ADMIN_TOKEN_COPY.invalid)
  assert.match(ADMIN_TOKEN_COPY.invalid, /incorrect\/not configured/)
  assert.match(adminTokenErrorText({ code: "timeout" }), /No response from local device/)
})

test("device management uses the current tab only and rejects empty access tokens", async () => {

  const deviceAdmin = readFileSync(new URL("../ui/src/relay/useRelayDeviceAdmin.ts", import.meta.url), "utf8")
  const { LoginSession } = await import("../ui/src/relay/loginSession.ts")
  const map = new Map()
  const storage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) }
  const endpoint = "ws://127.0.0.1:7002/"
  const login = new LoginSession(storage, endpoint)
  login.begin("", endpoint)
  login.accept(endpoint, "viewer")
  login.setAdmin("local-only")
  assert.equal(login.admin, "local-only")
  assert.equal(new LoginSession(storage, endpoint).admin, "")
  assert.ok(!JSON.stringify([...map]).includes("local-only"))
  assert.equal(new LoginSession(storage, "ws://127.0.0.1:7003/").admin, "")
  assert.equal(map.has(ADMIN_TOKEN_STORAGE_KEY), false, "no standalone admin credential is written")
  login.setAdmin("")
  assert.equal(new LoginSession(storage, endpoint).admin, "")
  assert.match(deviceAdmin, /mutate\("pairings\.create"/)
  assert.match(deviceAdmin, /mutate\("pairings\.cancel"/)
  assert.match(deviceAdmin, /mutate\("devices\.revoke"/)
  assert.doesNotMatch(deviceAdmin, /localStorage|sessionStorage/)
})

test("link state: initial connect uses progress bar; disconnect counts down to reconnect or retry", () => {
  const base = { token: "t", authed: false, everConnected: false, retryAt: null }
  assert.deepEqual(linkView({ ...base, token: "" }, 0), { kind: "ok" }, "login page is not offline")
  assert.deepEqual(linkView({ ...base, authed: true }, 0), { kind: "ok" })
  assert.equal(firstConnecting(base), true)
  assert.equal(firstConnecting({ ...base, everConnected: true }), false, "reconnect hides initial progress bar")
  assert.equal(firstConnecting({ ...base, retryAt: 5000 }), false, "initial failure shows banner")

  const lost = linkView({ ...base, everConnected: true, retryAt: 10_000 }, 7_200)
  assert.deepEqual(lost, { kind: "waiting", seconds: 3, first: false })
  assert.equal(linkBannerText(lost), "Connection to server lost. Reconnecting in 3 seconds")
  assert.equal(linkBannerText(linkView({ ...base, retryAt: 10_000 }, 9_999)), "Unable to connect to server; retrying in 1 seconds")
  assert.equal(linkView({ ...base, retryAt: 10_000 }, 12_000).seconds, 0, "countdown never goes negative")
  assert.deepEqual(linkView({ ...base, everConnected: true }, 0), { kind: "reconnecting" })
  assert.equal(linkBannerText({ kind: "ok" }), "")
})

test("headerMeta: leads with status; distinguishes server disconnected, device offline, and ended room", () => {
  const input = {
    room: { cwd: "D:\\work\\pi-remote" },
    authed: true,
    everConnected: true,
    online: true,
    roomDown: false,
    busy: false,
    device: { name: "PC", online: true },
  }
  assert.deepEqual(headerMeta(input), ["Online", "pi-remote", "PC"])
  assert.equal(headerMeta({ ...input, busy: true })[0], "Running")
  assert.equal(headerMeta({ ...input, online: false })[0], "pi-remote", "transition period does not flash Ended")
  assert.equal(headerMeta({ ...input, online: false, roomDown: true })[0], "Ended")
  assert.deepEqual(headerMeta({ ...input, online: false, device: { name: "PC", online: false } }).slice(0, 3), ["Device not connected", "pi-remote", "PC"])
  assert.equal(headerMeta({ ...input, authed: false })[0], "Server disconnected")
  assert.equal(headerMeta({ ...input, authed: false, everConnected: false })[0], "Connecting")
  assert.deepEqual(headerMeta({ ...input, room: null, device: null }), [])
  assert.equal(roomStatusText({ online: false, busy: false }), "Ended")
})

test("pageTitle: prioritizes disconnect, then running, then unseen done; falls back to pi", () => {
  const base = { room: "Fix bug", busy: false, unseenDone: false, linkLost: false }
  assert.equal(pageTitle(base), "Fix bug · pi")
  assert.equal(pageTitle({ ...base, room: "" }), "pi")
  assert.equal(pageTitle({ ...base, busy: true }), "● Fix bug · pi")
  assert.equal(pageTitle({ ...base, unseenDone: true }), "✓ Fix bug · pi")
  assert.equal(pageTitle({ ...base, busy: true, unseenDone: true }), "● Fix bug · pi")
  assert.equal(pageTitle({ ...base, busy: true, linkLost: true }), "Disconnected · Fix bug · pi")
})

test("pickDefaultDevice: prefers online room, then most recent activity, then first online device", () => {
  const windows = { ...dev(true), id: "win", name: "Windows" }
  const cloud = { ...dev(true), id: "cloud", name: "Cloud", platform: "linux" }
  const offline = room({ id: "old", deviceId: "win", online: false, lastActivity: 9999 })
  const live = room({ id: "demo", deviceId: "cloud", online: true, lastActivity: 50 })
  assert.equal(pickDefaultDevice([windows, cloud], [offline, live]), "cloud", "active room wins over earlier roster device")
  assert.equal(
    pickDefaultDevice([windows, cloud], [live, room({ id: "newer", deviceId: "win", online: true, lastActivity: 80 })]),
    "win",
  )
  assert.equal(pickDefaultDevice([windows, cloud], [offline]), "win", "falls back to first online device")
  assert.equal(pickDefaultDevice([{ ...windows, online: false }, { ...cloud, online: false }], []), "win")
  assert.equal(pickDefaultDevice([], [live]), null)
  assert.equal(
    pickDefaultDevice([windows, cloud], [
      room({ id: "a", deviceId: "win", lastActivity: 5 }),
      room({ id: "b", deviceId: "cloud", lastActivity: 5 }),
    ]),
    "cloud",
    "tie picks later online room in list",
  )
  assert.equal(pickDefaultDevice([windows], [room({ id: "x", deviceId: "missing", lastActivity: 100 })]), "win")
})

test("pickLoginRoom: keeps current online room, else selects first online room on selected device", () => {
  const rooms = [
    room({ id: "old", deviceId: "win", online: false, lastActivity: 1 }),
    room({ id: "a", deviceId: "cloud", online: true, lastActivity: 10 }),
    room({ id: "b", deviceId: "cloud", online: true, lastActivity: 40 }),
    room({ id: "solo", deviceId: "win", online: true, lastActivity: 3 }),
  ]
  assert.equal(pickLoginRoom(rooms, "cloud", "", true), "a", "picks first online room in roster order")
  assert.equal(pickLoginRoom(rooms, "win", "", true), "solo", "opens sole online room")
  assert.equal(pickLoginRoom(rooms, "cloud", "a", true), "a", "keeps active online room")
  assert.equal(pickLoginRoom(rooms, "cloud", "old", true), "a")
  assert.equal(pickLoginRoom([rooms[0]], "win", "old", true), null, "stays on roster when none online")
  assert.equal(pickLoginRoom(rooms, "cloud", "b", false), null)
  assert.equal(preferredDeviceId(rooms, "a", [{ id: "cloud", online: true }, { id: "win", online: true }]), "cloud")
  assert.equal(preferredDeviceId(rooms, "old", [{ id: "win", online: true }]), null, "offline room does not pin device")
  assert.equal(preferredDeviceId(rooms, "solo", [{ id: "win", online: false }]), null)
})

test("A-2 regression: dialog activity in another room never changes login/reconnect landing room", () => {
  // A dialog opening in a room bumps that room's relay-side lastActivity
  // (rooms.get() stamps every forwarded event). The viewer's landing room
  // must be identical whether or not another room just popped a dialog.
  const mine = room({ id: "mine", deviceId: "cloud", online: true, lastActivity: 10 })
  const peer = room({ id: "peer", deviceId: "cloud", online: true, lastActivity: 20 })
  const calm = [mine, peer]
  const dialogPopped = [mine, room({ id: "peer", deviceId: "cloud", online: true, lastActivity: 999999 })]
  assert.equal(pickEntryRoom(calm, "cloud")?.id, "mine")
  assert.equal(pickEntryRoom(dialogPopped, "cloud")?.id, "mine", "peer dialog bump cannot steal entry room")
  assert.equal(pickEntryRoom(dialogPopped)?.id, "mine", "same without device filter")
  assert.equal(pickLoginRoom(dialogPopped, "cloud", "", true), "mine", "fresh load ignores dialog bump")
  assert.equal(pickLoginRoom(dialogPopped, "cloud", "mine", true), "mine", "reconnect stays in original room")
  assert.equal(pickLoginRoom(dialogPopped, "cloud", "peer", true), "peer", "viewer already in dialog room stays")
  // Invariance: only the dialog room's activity timestamp differs -> same pick.
  assert.equal(pickLoginRoom(calm, "cloud", "", true), pickLoginRoom(dialogPopped, "cloud", "", true))
  // Reconnect after the viewer's own room dropped out of the roster: the
  // fallback is the first online room in roster order, not the dialog room,
  // even though the dialog room has the freshest activity by far.
  const dropped = [
    room({ id: "mine", deviceId: "cloud", online: false, lastActivity: 10 }),
    room({ id: "peer", deviceId: "cloud", online: true, lastActivity: 20 }),
    room({ id: "dialog-room", deviceId: "cloud", online: true, lastActivity: 999999 }),
  ]
  assert.equal(pickLoginRoom(dropped, "cloud", "mine", true), "peer", "falls back to first online room, not dialog room")
})

test("idleDeviceHint / sessionEmptyHint: guides selecting saved session or starting in allowed dir", () => {
  const device = dev(true, ["D:\\work\\demo", "D:\\work\\demo"])
  assert.match(idleDeviceHint(device, false), /no running sessions/)
  assert.match(idleDeviceHint(device, false), /Select a session/)
  assert.match(idleDeviceHint(device, false), /when you send the first message/)
  assert.match(idleDeviceHint(device, false), /New session/)
  assert.match(idleDeviceHint(device, false), /demo/)
  assert.doesNotMatch(idleDeviceHint(device, false), /Enable/)
  assert.equal(idleDeviceHint(device, true), null)
  assert.equal(idleDeviceHint(dev(false, ["D:\\work"]), false), null)
  const noProjects = idleDeviceHint(dev(true, []), false)
  assert.match(noProjects, /no allowed directories/)
  assert.match(noProjects, /Select a saved session/)
  assert.doesNotMatch(noProjects, /Enable/)
  assert.match(sessionEmptyHint(null, false), /Select a device first/)
  assert.match(sessionEmptyHint(dev(true, ["C:\\src\\Pi-Remote"]), false), /no running sessions/)
  assert.match(sessionEmptyHint(dev(true, ["C:\\src\\Pi-Remote"]), true), /Open a running session/)
})

test("contextReadout: computes tokens/window without multiplying pi percent points by 100", () => {
  const live = contextReadout({ tokens: 1561, contextWindow: 1_000_000, percent: 0.1561 })
  assert.equal(live.state, "ok")
  assert.ok(Math.abs(live.percent - 1561 / 1_000_000) < 1e-12)
  assert.equal(live.label, "Context 0.16%")
  assert.ok(live.percent < 0.9, "two messages must not turn ring red")

  const ok = contextReadout({ tokens: 1000, contextWindow: 128000, percent: 0.78125 })
  assert.equal(ok.state, "ok")
  assert.equal(ok.label, "Context 0.78%")

  const overflow = contextReadout({ tokens: 200000, contextWindow: 128000, percent: 156.25 })
  assert.ok(overflow.percent > 1)
  assert.equal(overflow.label, "Context 156.3%")

  const tiny = contextReadout({ tokens: 1561, contextWindow: 1280, percent: 122 })
  assert.equal(tiny.percent, null)
  assert.equal(tiny.state, "untrusted")
  assert.equal(tiny.label, `Context ${(1561).toLocaleString("en-US")} · window unknown`)
  assert.equal(tiny.label.includes("%"), false)
  assert.equal(tiny.title.includes("%"), false)
  assert.equal(tiny.title.includes("1280"), false)

  const missing = contextReadout({ tokens: 1561, percent: 1.22 })
  assert.equal(missing.percent, null)
  assert.match(missing.label, /window unknown/)
  assert.equal(missing.label.includes("%"), false)

  assert.equal(contextReadout({ tokens: 4096, contextWindow: 8192, percent: 50 }).label, "Context 50%")
  const below = contextReadout({ tokens: 10, contextWindow: 8191, percent: 0.5 })
  assert.equal(below.percent, null)
  assert.match(below.label, /window unknown/)

  const fromPoints = contextReadout({ contextWindow: 1_000_000, percent: 0.1561 })
  assert.equal(fromPoints.label, "Context 0.16%")

  assert.equal(contextReadout(null).label, "")
  assert.equal(contextReadout({ percent: 1.22, contextWindow: 100 }).label, "Window unknown")
  assert.equal(contextReadout({ percent: 1.22, contextWindow: 100 }).percent, null)
})

test("nextUnseen: sets unseen mark only on busy->idle in same room while hidden", () => {
  const running = { busy: true, roomId: "r1", unseen: false }
  assert.equal(nextUnseen(running, { busy: false, roomId: "r1", hidden: true }), true)
  assert.equal(nextUnseen(running, { busy: false, roomId: "r1", hidden: false }), false, "visible completion needs no badge")
  assert.equal(nextUnseen(running, { busy: false, roomId: "r2", hidden: true }), false, "switching room does not count")
  const marked = { busy: false, roomId: "r1", unseen: true }
  assert.equal(nextUnseen(marked, { busy: true, roomId: "r1", hidden: true }), false, "cleared on next run")
  assert.equal(nextUnseen({ ...marked, busy: false }, { busy: false, roomId: "r1", hidden: true }), true, "unrelated changes keep badge")
})


test("thinking levels: parses reported values only and normalizes display labels", () => {
  assert.deepEqual(parseThinkingLevels({ levels: ["off", "minimal", "low", "medium", "high"] }), ["off", "minimal", "low", "medium", "high"])
  assert.deepEqual(parseThinkingLevels({ levels: [{ id: "low" }, { name: "medium" }, { level: "high" }] }), ["low", "medium", "high"])
  assert.deepEqual(parseThinkingLevels({ levels: ["high", "high"] }), ["high"])
  assert.deepEqual(parseThinkingLevels({ levels: "high" }), [])
  assert.equal(thinkingLevelLabel("xhigh"), "XHigh")
  assert.equal(thinkingLevelLabel("high"), "High")
  assert.equal(thinkingLevelLabel("custom"), "custom")
  assert.equal(currentThinkingLevel(["off", "high"], "HIGH"), "high")
  assert.equal(currentThinkingLevel(["off"], "max"), null)
  assert.equal(currentThinkingLevel([], "high"), null)
})
// P7-R1-1: standalone useRelay assertions extracted from chapter-5 wiring test.
test("useRelay wiring: notices route through useNotices / noticeChannel with explicit offline send copy", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /useNotices\(/, "useRelay integrates noticeCore stack")
  assert.match(relay, /noticeChannel\(/, "legacy setNotice routes by stable code")
  assert.match(relay, /OFFLINE_SEND_COPY/, "offline send displays explicit copy")
})
test("chapter-5 delivery/lock: S4 routes by sendMode (default auto), locks before clearing draft, releases by token", () => {
  assert.match(OFFLINE_SEND_COPY, /input/)

  // S4 options all flow through deliveryPlan shared by UI and sender:
  const base = { draft: "say later", online: true, deviceOnline: true, generating: true }
  assert.deepEqual(deriveComposer({ ...base, sendMode: "auto" }).delivery, deliveryPlan("auto", true))
  assert.equal(deriveComposer({ ...base, sendMode: "auto" }).delivery.command, "steer", "default auto steers when busy")
  assert.equal(deriveComposer({ ...base, sendMode: "steer" }).delivery.command, "steer")
  assert.equal(deriveComposer({ ...base, sendMode: "follow_up" }).delivery.command, "follow_up")
  assert.equal(deriveComposer({ ...base, sendMode: "follow_up" }).sendKind, "queue")
  assert.equal(deriveComposer({ ...base, sendMode: "auto" }).sendKind, "send")
  assert.equal(decideEnter({ ui: deriveComposer({ ...base, sendMode: "steer" }) }).action, "queue")
  // Omitted sendMode kept for legacy compatibility.
  assert.equal(deriveComposer(base).delivery.command, "follow_up", "omitted sendMode defaults to follow_up")

  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(relay, /const mode = follow \? "follow_up" : sendModeRef\.current/)
  assert.match(relay, /deliveryPlan\(mode, busyRef\.current\)/)
  assert.match(relay, /deliveryPlan\(send\.mode, busyRef\.current\)/, "lazy send honors the mode chosen when submitted")
  assert.equal(relay.includes("planForSend("), false, "no longer hardcodes busy->follow_up")
  assert.match(relay, /parseSendMode\(safeStore\.get\(SEND_MODE_KEY\)\)/, "restores sendMode from localStorage, default auto")
  assert.match(relay, /sendModeRef\.current = next/)
  assert.equal(relay.includes('deliveryPlan("auto", busyRef.current)'), false, "must not revert to hardcoded auto+busy")
  assert.match(relay, /sendLock\.current\.acquire\(cid\)/)
  assert.ok(
    relay.indexOf("sendLock.current.acquire(cid)") < relay.indexOf('if (fromDraft) setDraft("")'),
    "must acquire lock before clearing draft/echoing",
  )
  assert.match(relay, /ACK_TIMEOUT_MS/)
  assert.match(relay, /sendLock\.current\.release\(cid\)/)
  assert.match(relay, /send-failed[^\n]*drop: false/, "failure stays on bubble without reverting draft")
  assert.equal(relay.includes("draftAfterSendFailure"), false, "no longer calls draftAfterSendFailure")
  assert.match(relay, /failurePulse/)
})

test("multi-image input: 5-image cap / 128K per image / 192K total budget, paste/drop/multi-select rejects only oversized single images", () => {
  assert.equal(MAX_PENDING_IMAGES, 5)
  assert.equal(SEND_IMAGE_MAX_CHARS, 131072)
  assert.equal(SEND_IMAGE_TOTAL_MAX_CHARS, 192 * 1024)
  assert.equal(remainingImageSlots(0), 5)
  assert.equal(remainingImageSlots(4), 1)
  assert.equal(remainingImageSlots(5), 0)
  assert.equal(remainingImageSlots(9), 0)
  assert.equal(imageCharsTotal([{ data: "aa" }, { data: "bbb" }]), 5)
  assert.equal(imageCharsTotal([]), 0)
  assert.equal(imageCharsTotal(null), 0)

  // Selecting 5 images at once splits the total budget evenly so the whole batch fits in one frame; single image never exceeds 128K.
  const perFive = imageBudgetFor(0, 5)
  assert.equal(perFive, Math.floor(SEND_IMAGE_TOTAL_MAX_CHARS / 5))
  assert.ok(perFive > MIN_IMAGE_BUDGET_CHARS)
  assert.ok(perFive < SEND_IMAGE_MAX_CHARS)
  assert.equal(imageBudgetFor(0, 1), SEND_IMAGE_MAX_CHARS)
  assert.equal(imageBudgetFor(SEND_IMAGE_TOTAL_MAX_CHARS, 1), 0)
  assert.equal(imageBudgetFor(0, 0), 0)

  // One bad image doesn't drop the rest: only remove it from images while keeping the others; body text is sent separately by caller.
  const small = { data: "A".repeat(64), mimeType: "image/png" }
  const big = { data: "A".repeat(SEND_IMAGE_MAX_CHARS + 1), mimeType: "image/png" }
  const oneBad = planSendImages([big, small])
  assert.equal(oneBad.images.length, 1)
  assert.match(oneBad.notice, /exceeding the limit of 131072/)
  const overTotal = planSendImages([
    { data: "A".repeat(100_000), mimeType: "image/png" },
    { data: "A".repeat(100_000), mimeType: "image/png" },
  ])
  assert.equal(overTotal.images.length, 1, "still keeps images that fit when total exceeds budget")
  assert.match(overTotal.notice, /exceed 192K/)
  assert.equal(planSendImages([]).images, undefined)
  assert.equal(planSendImages([]).notice, "")

  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")



  const attachments = source("../ui/src/relay/useRelayAttachments.ts")
  assert.match(relay, /useRelayPendingImages\(\)/)
  assert.match(attachments, /const \[pendingImages, setPendingImagesState\] = useState<SendImage\[\]>\(\[\]\)/)
  assert.match(attachments, /const addPendingImages = useCallback/)
  assert.match(attachments, /const removePendingImage = useCallback/)
  assert.match(attachments, /const clearPendingImages = useCallback/)
  assert.match(relay, /planSendImages\(attached\)/)
  assert.match(relay, /attachedPlan\.notice/, "image errors only notify without returning the whole message")
  assert.match(relay, /if \(attached\.length\)[\s\S]{0,180}clearPendingImages\(\)/, "clear attachments only after send succeeds")
  assert.match(relay, /dropSentPendingImages\(attached\)/, "images added while sending must not be cleared by the old request")
  assert.equal(/\bpendingImageRef\b/.test(relay), false, "single-image ref removed")
  assert.equal(/\bsetPendingImage\b/.test(relay), false, "single-image setter removed")

})

test("notice channels: progress/connectivity stay in status row, others stack; 1 visible + queue of 5", () => {
  assert.equal(noticeChannel(["connectivity", "progress"]), "connectivity")
  assert.equal(noticeChannel(["connectivity"]), "connectivity")
  for (const code of PROGRESS_NOTICE_CODES) {
    assert.equal(noticeChannel([code]), "progress", code)
  }
  assert.equal(noticeChannel(["summarization"]), "progress")
  assert.equal(noticeChannel(["truncated"]), "progress")
  assert.equal(noticeChannel(), "stack")
  assert.equal(noticeChannel(["lazy-send"]), "progress")
  assert.equal(noticeChannel(["whatever"]), "stack")
  assert.equal(noticeLevelForTone("bad"), "error")
  assert.equal(noticeLevelForTone("warn"), "warning")

  resetNoticeStoreForTest()
  try {
    noticeStore.setMaxVisible(NOTICE_MAX_VISIBLE)
    noticeStore.push({ id: "a", level: "warning", title: "First" })
    noticeStore.push({ id: "b", level: "info", title: "Second" })
    noticeStore.push({ id: "c", level: "error", title: "Third" })
    let snapshot = getNoticeSnapshot()
    assert.deepEqual(snapshot.visible.map((item) => item.id), ["c"], "only 1 shown after error preemption")
    assert.deepEqual(snapshot.queue.map((item) => item.id), ["a", "b"], "remaining items queue by level")
    assert.equal(snapshot.queue.length <= NOTICE_QUEUE_LIMIT, true)

    noticeStore.dismiss("c")
    snapshot = getNoticeSnapshot()
    assert.deepEqual(snapshot.visible.map((item) => item.id), ["a"], "queue advances after dismiss")
    assert.deepEqual(snapshot.queue.map((item) => item.id), ["b"])

    noticeStore.push({ id: "c2", level: "warning", title: "Fourth", dedupeKey: "same" })
    noticeStore.push({ id: "c3", level: "warning", title: "Fifth", dedupeKey: "same" })
    snapshot = getNoticeSnapshot()
    const merged = [...snapshot.visible, ...snapshot.queue].find((item) => item.dedupeKey === "same")
    assert.equal(merged?.count, 2, "same dedupeKey merges count instead of adding another card")
  } finally {
    resetNoticeStoreForTest()
  }
})


test("token usage row: shown only at end of finalized reply whose last valid block is text", () => {
  const text = (value) => ({ kind: "text", text: value })
  const thinking = (value) => ({ kind: "thinking", text: value })
  const tool = { kind: "tool", id: "t1", name: "bash", argsText: "", outputText: "", state: "output-available" }
  const item = (blocks, live = false) => ({ kind: "assistant", key: "a1", blocks, live })

  assert.equal(shouldShowUsage(item([thinking("thinking"), tool])), false, "only thinking + tool: hidden on intermediate tool segment")
  assert.equal(shouldShowUsage(item([thinking("thinking"), tool, text("final answer")])), true, "text at end: shown on final reply")
  assert.equal(shouldShowUsage(item([text("say something first"), tool])), false, "tool at end: still part of tool call segment")
  assert.equal(shouldShowUsage(item([text("text only")])), true)
  assert.equal(shouldShowUsage(item([thinking("thinking only")])), false)
  assert.equal(shouldShowUsage(item([])), false, "empty blocks hidden")
  assert.equal(shouldShowUsage(item([text("still streaming")], true)), false, "hidden while live streaming")
  assert.equal(shouldShowUsage(item([text("   ")])), false, "whitespace-only text is not a valid block")

})

test("delivery mode: auto/steer/follow_up only apply while busy, explicitly falling back to prompt when idle", () => {
  assert.deepEqual(deliveryPlan("auto", true), { command: "steer", idleFallback: false })
  assert.deepEqual(deliveryPlan("auto", false), { command: "prompt", idleFallback: false })
  assert.deepEqual(deliveryPlan("steer", true), { command: "steer", idleFallback: false })
  assert.deepEqual(deliveryPlan("steer", false), { command: "prompt", idleFallback: true })
  assert.deepEqual(deliveryPlan("follow_up", true), { command: "follow_up", idleFallback: false })
  assert.deepEqual(deliveryPlan("follow_up", false), { command: "prompt", idleFallback: true })
  assert.equal(sendModeLabel("auto"), "Automatic")
  assert.equal(sendModeLabel("steer"), "Insert into current turn")
  assert.equal(sendModeLabel("follow_up"), "Queue")
  assert.equal(parseSendMode("follow_up"), "follow_up")
  assert.equal(parseSendMode("steer"), "steer")
  assert.equal(parseSendMode("queue"), "auto")
  assert.equal(parseSendMode(null), "auto")
})

test("model display: prefer modelId, full provider/modelId in tooltip, don't carry over old name when switching", () => {
  const meta = modelMetaFrom({ provider: "stepfun", modelId: "step-5-preview", name: "Step 5 Preview" })
  assert.deepEqual(meta, { provider: "stepfun", modelId: "step-5-preview", name: "Step 5 Preview" })
  assert.equal(modelLabel(meta, "Step 5 Preview"), "step-5-preview")
  assert.equal(modelTitle(meta, "Step 5 Preview"), "stepfun/step-5-preview")
  assert.equal(modelLabel(modelMetaFrom({ name: "Only Name" }), "fallback"), "Only Name")
  assert.equal(modelTitle(modelMetaFrom({ name: "Only Name" }), "fallback"), "Only Name")
  assert.equal(modelLabel({}, "fallback-name"), "fallback-name")
  assert.equal(modelTitle({}, "fallback-name"), "fallback-name")
  assert.equal(modelLabel(null, ""), "Model")
  const merged = mergeModelMeta({ provider: "a", modelId: "m1", name: "Old" }, { provider: "b", modelId: "m2" })
  assert.deepEqual(merged, { provider: "b", modelId: "m2" }, "old display name must not override after switching model")
  const another = mergeModelMeta({ provider: "a", modelId: "m1", name: "Nice" }, { provider: "b", modelId: "m1" })
  assert.deepEqual(another, { provider: "b", modelId: "m1" })
  const same = mergeModelMeta({ provider: "a", modelId: "m1", name: "Nice" }, { provider: "a", modelId: "m1" })
  assert.equal(same.name, "Nice")
})

test("text files: only accept UTF-8 text; reject NUL/invalid bytes/empty files", () => {
  const ok = decodeTextFile(new TextEncoder().encode("hello\r\nworld\r"))
  assert.deepEqual(ok, { ok: true, text: "hello\nworld\n" })
  const bom = decodeTextFile(new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]))
  assert.deepEqual(bom, { ok: true, text: "hi" })
  assert.match(decodeTextFile(new Uint8Array([0x61, 0x00, 0x62])).reason, /binary/)
  assert.match(decodeTextFile(new Uint8Array([0xff, 0xfe, 0xfd])).reason, /UTF-8/)
  assert.match(decodeTextFile(new Uint8Array()).reason, /empty/)
  assert.match(decodeTextFile(new TextEncoder().encode(" \n\t ")).reason, /whitespace/)
})

test("text file insert: fenced block with filename, truncated at 8000-char cap without overflowing textarea", () => {
  const small = insertFileBlock("", "notes.txt", "line 1\nline 2")
  assert.equal(small.ok, true)
  assert.match(small.text, /^```notes\.txt\nline 1\nline 2\n```$/)
  assert.ok(small.text.length <= COMPOSER_MAX_CHARS)

  const appended = insertFileBlock("look:", "a.md", "body")
  assert.equal(appended.ok, true)
  assert.match(appended.text, /^look:\n\n```a\.md\nbody\n```$/)

  const long = insertFileBlock("hello", "big.txt", "x".repeat(9000))
  assert.equal(long.ok, true)
  assert.equal(long.truncated, true)
  assert.ok(long.omittedChars > 0)
  assert.ok(long.text.length <= COMPOSER_MAX_CHARS, "must not exceed 8000 chars after truncation")
  assert.match(long.text, /^hello\n\n```big\.txt\nx+…\n```$/)
  assert.equal(long.text.includes("x".repeat(9000)), false)

  const full = insertFileBlock("a".repeat(COMPOSER_MAX_CHARS - 4), "f.txt", "body")
  assert.equal(full.ok, false)
  assert.match(full.reason, /8000/)

  const ticks = insertFileBlock("", "t.txt", "a ``` b")
  assert.equal(ticks.ok, true)
  assert.match(ticks.text, /^````t\.txt\n/)
  assert.match(ticks.text, /\n````$/)

  const weird = insertFileBlock("", "a\nb`.txt", "body")
  assert.equal(weird.ok, true)
  assert.match(weird.text, /^```a b \.txt\n/)
})


// ---------------------------------------------------------------------------
// Task list (task_list_state -> relay.taskList -> TaskListCard in ComposerCard)
// ---------------------------------------------------------------------------

const taskListJiti = createJiti(import.meta.url, { interopDefault: false, jsx: true })
const {
  TASK_LIST_AUTO_COLLAPSE_MS,
  parseTaskListEvent,
  summarizeTasks,
  taskListAfterEvent,
  pauseTaskSnapshot,
  taskSnapshotAfterEvent,
  EMPTY_TASK_SNAPSHOT,
} = await taskListJiti.import("../ui/src/chat/composer/taskList.ts")

/** Backend contract §task_list_state fixture: three states + activeForm + optional source/at. */
const TASK_LIST_FRAME = {
  type: "task_list_state",
  source: "todo",
  at: 1750000000000,
  tasks: [
    { id: "t1", content: "Review event contract", status: "completed" },
    { id: "t2", content: "Implement taskList consumer", status: "in_progress", activeForm: "Implementing taskList consumer" },
    { id: "t3", content: "Add three skins and 390px layout", status: "pending" },
  ],
}

test("task_list_state fixture: event drives taskList, empty array clears, invalid frame keeps previous", () => {
  let state = []
  state = taskListAfterEvent(state, TASK_LIST_FRAME)
  assert.deepEqual(state, TASK_LIST_FRAME.tasks, "valid event lands as-is without adding frontend fields")

  // New state for same id replaces entire snapshot (not incremental merge)
  state = taskListAfterEvent(state, {
    type: "task_list_state",
    tasks: [
      { id: "t1", content: "Review event contract", status: "completed" },
      { id: "t2", content: "Implement taskList consumer", status: "completed" },
      { id: "t3", content: "Add three skins and 390px layout", status: "completed" },
    ],
  })
  assert.equal(state.length, 3)
  assert.equal(summarizeTasks(state).allComplete, true, "all 3 completed")
  assert.equal(summarizeTasks(state).completed, 3)
  assert.equal(summarizeTasks(state).currentLabel, "All done")

  // Contract: empty array clears; invalid frames (missing tasks / non-array tasks) are ignored and preserve previous state
  state = taskListAfterEvent(state, { type: "task_list_state", tasks: [] })
  assert.deepEqual(state, [], "empty array must clear")
  const before = [{ id: "keep", content: "Keep", status: "pending" }]
  assert.equal(taskListAfterEvent(before, { type: "task_list_state" }), before, "missing tasks leaves state unchanged")
  assert.equal(taskListAfterEvent(before, { type: "task_list_state", tasks: "bad" }), before, "non-array tasks leaves state unchanged")
  assert.equal(taskListAfterEvent(before, null), before)
})

test("task_list_state: dirty entries filtered without fabrication (missing id/content/invalid status/duplicate id skipped)", () => {
  const parsed = parseTaskListEvent({
    type: "task_list_state",
    tasks: [
      { id: "ok", content: " Normal item ", status: "pending", activeForm: " In progress " },
      { id: "", content: "Missing id", status: "pending" },
      { id: "no-content", content: "   ", status: "pending" },
      { id: "bad-status", content: "Invalid status", status: "doing" },
      { id: "ok", content: "Duplicate id", status: "completed" },
      null,
      "not-an-object",
    ],
  })
  assert.deepEqual(parsed, [{ id: "ok", content: "Normal item", status: "pending", activeForm: "In progress" }])
  assert.equal(parseTaskListEvent({ type: "task_list_state", tasks: [] }).length, 0)
  assert.equal(parseTaskListEvent({ type: "task_list_state" }), null)
  assert.equal(
    parseTaskListEvent({ type: "task_list_state", tasks: [{ id: "x", content: "Bad", status: "doing" }] }),
    null,
    "non-empty array with all unrecognized entries is ignored as bad frame instead of clearing",
  )
})

test("task list summary: n/m counts completed only, current item prefers activeForm and falls back to content", () => {
  const active = summarizeTasks(TASK_LIST_FRAME.tasks)
  assert.deepEqual(
    { total: active.total, completed: active.completed, allComplete: active.allComplete },
    { total: 3, completed: 1, allComplete: false },
  )
  assert.equal(active.current?.id, "t2")
  assert.equal(active.currentLabel, "Implementing taskList consumer", "in-progress item displays activeForm")

  const pendingOnly = summarizeTasks([
    { id: "a", content: "Do this first", status: "pending" },
    { id: "b", content: "Do this next", status: "pending" },
  ])
  assert.equal(pendingOnly.current?.id, "a", "when none in progress, current points to first pending item")
  assert.equal(pendingOnly.currentLabel, "Do this first")
  assert.equal(pendingOnly.completed, 0)

  const empty = summarizeTasks([])
  assert.deepEqual(
    { total: empty.total, completed: empty.completed, allComplete: empty.allComplete, current: empty.current, currentLabel: empty.currentLabel },
    { total: 0, completed: 0, allComplete: false, current: null, currentLabel: "" },
  )
  assert.equal(TASK_LIST_AUTO_COLLAPSE_MS, 1500, "all-done stays expanded only briefly for 1.5s")
})

test("task list wiring: useRelay consumes event and exposes taskList, clears on room switch/reconnect, mounted above textarea", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")

  assert.match(relay, /const \[taskSnapshot, setTaskSnapshot\] = useState\(EMPTY_TASK_SNAPSHOT\)/, "one state for list, progress and warning")
  assert.match(relay, /case "task_list_state":[\s\S]{0,260}setTaskSnapshot\(\(current\) => taskSnapshotAfterEvent\(current, event\)\)/)
  assert.match(relay, /taskList: taskSnapshot.tasks,/)
  assert.ok((relay.match(/setTaskSnapshot\(EMPTY_TASK_SNAPSHOT\)/g) || []).length >= 5, "clears on room switch, clearRoom, lazy session, connect, disconnect")
})

test("task snapshot: progress, unavailable state and rows change as one unit", () => {
  const progress = { total: 160, completed: 100 }
  const full = taskSnapshotAfterEvent(EMPTY_TASK_SNAPSHOT, { ...TASK_LIST_FRAME, progress })
  assert.deepEqual(full.progress, progress)
  assert.equal(taskSnapshotAfterEvent(full, { tasks: [{}] }), full)
  const stopped = pauseTaskSnapshot(full)
  assert.equal(stopped.tasks.find(item => item.status === "in_progress"), undefined)
  assert.ok(full.tasks.some(item => item.status === "in_progress"))
  assert.deepEqual(stopped.progress, progress)
  const large = taskSnapshotAfterEvent(full, { tasks: [], unavailable: true })
  assert.deepEqual(large, { tasks: [], unavailable: true })
  assert.deepEqual(taskSnapshotAfterEvent(large, { tasks: [] }), EMPTY_TASK_SNAPSHOT)
  const regular = taskSnapshotAfterEvent(large, TASK_LIST_FRAME)
  assert.ok(regular.tasks.length && !regular.unavailable && !regular.progress)
  const inconsistent = taskSnapshotAfterEvent(full, { ...TASK_LIST_FRAME, progress: { total: 160, completed: 160 } })
  assert.equal(inconsistent.progress, undefined, "cannot claim all tasks complete when an active row is present")
})

// ---------------------------------------------------------------------------
// Host prompt wait// ---------------------------------------------------------------------------
// Host prompt wait (ui_prompt_start/end -> relay.uiPrompt -> status bar in ComposerCard)
// ---------------------------------------------------------------------------

const promptJiti = createJiti(import.meta.url, { interopDefault: false, jsx: true })
const { dialogReceiptOf, dialogsAfterEvent, extStatusAfterEvent, formatDialogTiming, formatPromptWait, normalizeDialogCard, uiPromptAfterEvent } = await promptJiti.import("../ui/src/chat/composer/promptModel.ts")

test("ui_prompt fixture: start sets/updates, end clears, replay of same prompt keeps timer", () => {
  const start = { type: "ui_prompt_start", kind: "confirm", title: "Continue?" }
  const opened = uiPromptAfterEvent(null, start, 1000)
  assert.deepEqual(opened, { kind: "confirm", title: "Continue?", startedAt: 1000 })

  // Replay of same start cached by relay on reconnect: keep first-seen timestamp so wait duration doesn't jump to 0
  assert.equal(uiPromptAfterEvent(opened, start, 9000).startedAt, 1000)
  assert.equal(uiPromptAfterEvent(opened, { ...start, title: "Different prompt" }, 9000).startedAt, 9000, "new prompt restarts timer")
  assert.equal(uiPromptAfterEvent(opened, { type: "ui_prompt_end" }, 9000), null)
  assert.equal(uiPromptAfterEvent(opened, { type: "something_else" }, 9000), opened, "unrelated event kept as-is")

  // Empty payload still marks prompt active without inventing default text/kind
  assert.deepEqual(uiPromptAfterEvent(null, { type: "ui_prompt_start" }, 500), { kind: "", title: "", startedAt: 500 })
  assert.deepEqual(uiPromptAfterEvent(null, { type: "ui_prompt_start", kind: 7, title: null }, 500), {
    kind: "",
    title: "",
    startedAt: 500,
  })
})

test("dialog fixture (O1): multi-slot open/close by dialogId, interleaved without overwriting, bad frames keep previous", () => {
  const open1 = { type: "dialog_open", dialogId: "dlg-1", kind: "select", title: "Pick one", options: ["A", "B"], startedAt: 1000 }
  const open2 = { type: "dialog_open", dialogId: "dlg-2", kind: "confirm", title: "Sure?", message: "Body", timeout: 60000, startedAt: 2000 }
  let dialogs = dialogsAfterEvent([], open1, 5000)
  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0].startedAt, 1000, "timer anchor uses frame startedAt instead of local arrival time")
  dialogs = dialogsAfterEvent(dialogs, open2, 6000)
  assert.equal(dialogs.length, 2, "second interleaved dialog does not overwrite the first")
  dialogs = dialogsAfterEvent(dialogs, { type: "dialog_close", dialogId: "dlg-1" }, 7000)
  assert.deepEqual(dialogs.map((d) => d.dialogId), ["dlg-2"], "close removes only matching slot")
  // Same id replay (reconnect backfill): update in place without adding or resetting startedAt
  const replayed = dialogsAfterEvent(dialogs, open2, 9999)
  assert.equal(replayed.length, 1)
  assert.equal(replayed[0].startedAt, 2000)
  // Bad frames and unrelated events: return same reference
  assert.equal(dialogsAfterEvent(dialogs, { type: "dialog_open", kind: "select" }, 1), dialogs, "missing dialogId does not create card")
  assert.equal(dialogsAfterEvent(dialogs, { type: "dialog_close", dialogId: "nope" }, 1), dialogs)
  assert.equal(dialogsAfterEvent(dialogs, { type: "message_start" }, 1), dialogs)
  // Timing: shows remaining with timeout, elapsed otherwise
  assert.equal(formatDialogTiming(dialogs[0], 2000 + 15000), "0:45 remaining")
  assert.equal(formatDialogTiming({ dialogId: "x", kind: "input", startedAt: 1000 }, 61000), "Waited 1:00")
})

test("dialog fixture (O2): answerable preserved across normalize/replay; denied receipt only for reason=denied", () => {
  const openAns = { type: "dialog_open", dialogId: "dlg-a", kind: "confirm", title: "Drop database?", answerable: true, timeout: 120000, startedAt: 3000 }
  const card = normalizeDialogCard(openAns, 9999)
  assert.equal(card.answerable, true, "answerable:true lands on card (gates interactive UI)")
  assert.equal(card.timeout, 120000)
  // Non-true values are omitted (observer cards must not render answer controls)
  assert.equal(normalizeDialogCard({ ...openAns, answerable: "yes" }, 1).answerable, undefined)
  assert.equal(normalizeDialogCard({ type: "dialog_open", dialogId: "d", kind: "confirm" }, 1).answerable, undefined)
  // Replay same id: preserves answerable and startedAt
  let dialogs = dialogsAfterEvent([], openAns, 5000)
  dialogs = dialogsAfterEvent(dialogs, openAns, 8000)
  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0].answerable, true)
  assert.equal(dialogs[0].startedAt, 3000)

  // Receipt: produced on denied (kind/title from closed card, note verbatim from close frame)
  const receipt = dialogReceiptOf({ type: "dialog_close", dialogId: "dlg-a", reason: "denied", note: "Back up first" }, dialogs[0], 12345)
  assert.deepEqual(receipt, { dialogId: "dlg-a", kind: "confirm", title: "Drop database?", note: "Back up first", at: 12345 })
  // Denied without note still produces receipt (note omitted)
  assert.deepEqual(dialogReceiptOf({ type: "dialog_close", dialogId: "dlg-a", reason: "denied" }, dialogs[0], 7), {
    dialogId: "dlg-a",
    kind: "confirm",
    title: "Drop database?",
    at: 7,
  })
  // Other close reasons leave no receipt: answered / timeout / aborted / O1 close without reason
  for (const reason of ["answered", "timeout", "aborted", undefined]) {
    assert.equal(dialogReceiptOf({ type: "dialog_close", dialogId: "dlg-a", reason }, dialogs[0], 1), null, `reason=${reason} produces no receipt`)
  }
  assert.equal(dialogReceiptOf({ type: "dialog_open", dialogId: "dlg-a" }, dialogs[0], 1), null, "non-close event produces no receipt")
})

test("ext_status fixture (O1): full snapshot normalization, bad frame preserves previous", () => {
  const good = {
    type: "ext_status",
    statuses: { branch: "main" },
    widgets: [{ key: "w", lines: ["line"], placement: "belowEditor" }, { key: "f", factory: true }, { bad: 1 }],
    title: "Title",
    working: { visible: true },
    tap: { state: "failed" },
    at: 42,
  }
  const snap = extStatusAfterEvent(null, good)
  assert.deepEqual(snap.statuses, { branch: "main" })
  assert.equal(snap.widgets.length, 2, "invalid widget entry dropped")
  assert.equal(snap.tap.state, "failed")
  assert.equal(snap.at, 42)
  assert.equal(extStatusAfterEvent(snap, { type: "ext_status", statuses: "bad" }), snap, "non-object statuses does not overwrite")
  assert.equal(extStatusAfterEvent(snap, { type: "other" }), snap)
})

test("wait duration: per-second tick, m:ss, includes hours only past one hour", () => {
  assert.equal(formatPromptWait(0), "0:00")
  assert.equal(formatPromptWait(5_000), "0:05")
  assert.equal(formatPromptWait(133_000), "2:13")
  assert.equal(formatPromptWait(3_723_000), "1:02:03")
  assert.equal(formatPromptWait(-1), "0:00")
})

test("prompt wait wiring: state lives only in useRelay, clears on end/switch/disconnect, mounted on composer stack; O2 answers via onAnswer (R2-1, F4/B-10)", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")

  assert.match(relay, /const \[uiPrompt, setUiPrompt\] = useState<UiPrompt \| null>\(null\)/)
  assert.match(relay, /case "ui_prompt_start":[\s\S]{0,220}case "ui_prompt_end":[\s\S]{0,220}setUiPrompt\(\(current\) => uiPromptAfterEvent\(current, event, Date\.now\(\)\)\)/)
  assert.doesNotMatch(relay.slice(relay.indexOf('case "ui_prompt_start"'), relay.indexOf('case "extension_error"')), /setNotice/, "wait bar uses independent state, not notice slot")
  assert.match(relay, /\n\s+uiPrompt,\n/, "Relay exposes uiPrompt")

  const clears = (relay.match(/setUiPrompt\(null\)/g) || []).length
  assert.ok(clears >= 6, `clears on room switch/clearRoom/disconnect/offline/selection switch (actual ${clears})`)



})

test("attention pipeline wiring (F3 / B-1, B-2, B-3, B-8): edges logged before filter, receipts cleared with room, single count export, receipt built inside reducer", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")

  assert.match(relay, /trackRoomListEdges\(roomTurnTrackerRef\.current, list, roomRef\.current, Date\.now\(\), true\)/)
  assert.match(relay, /const \{ list, openCapped, nextDevices, withdrawn \} = publishRoster\(roster\)/)
  assert.match(relay, /const \{ list, previous, nextDevices, withdrawn \} = publishRoster\(msg\)/)
  const edgeAt = relay.indexOf("trackRoomEventEdge(roomTurnTrackerRef")
  const filterAt = relay.indexOf("if (msg.room && msg.room !== roomRef.current) return")
  assert.ok(edgeAt > 0 && filterAt > edgeAt, "off-room event edge logging runs before room filter returns")
  assert.match(relay, /trackRoomOfflineEdge\(roomTurnTrackerRef\.current, offlineId\)/, "offline uses offline edge without fabricating completion")
  assert.match(relay, /forgetRoomTurnEnd\(roomTurnTrackerRef\.current, id\)/, "entering room clears its settled turn-end record")
  assert.match(relay, /\n\s+roomTurnEnds,\n/, "Relay exposes roomTurnEnds")

  // B-2: receipt cleanup points present (clearRoom / subscribe switch / onclose / connect / selecting unloaded session)
  const receiptClears = (relay.match(/setDialogReceipts\(\[\]\)/g) || []).length
  assert.ok(receiptClears >= 5, `receipts clear on clearRoom/switch/disconnect (actual ${receiptClears})`)


  // B-8: dialog reducer advances dialogsRef synchronously and builds receipt from pre-reduction card (not post-render effect timing)
  assert.match(relay, /dialogsRef\.current = nextDialogs/, "dialogsRef updated synchronously inside reducer")
  assert.match(relay, /const receipt = dialogReceiptOf\(event, closed\)/, "receipt assembled inside reducer")
})

test("attention recovery wiring (R3-1): roster dual seed, room_attention handled before filter, merging solely through seed entrypoint", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")

  // The same atomic projection is used for the auth response, a new
  // snapshot and a merged update. No independent inbox write can race it.
  assert.match(relay, /seedRoomTurnEnds\(tracker, roomTurnSeedsOf\(rawRooms\), roomRef.current\)/)
  assert.match(relay, /seedRoomTurnEnds\(tracker, inboxTurnSeedsOf\(entries\), roomRef.current\)/)
  assert.doesNotMatch(relay, /type === "inbox_update"/)
  // room_attention sits alongside room_offline: must run before room filter return (concerns another room)
  const attentionAt = relay.indexOf('type === "room_attention"')
  const filterAt = relay.indexOf("if (msg.room && msg.room !== roomRef.current) return")
  assert.ok(attentionAt > 0 && filterAt > attentionAt, "room_attention handled before room filter drops frame")
  assert.match(relay, /roomAttentionSeedOf\(msg\.room, msg\.lastTurnEnd\)/, "frame payload sanitized before tracker insert")
  // null (cleared) goes through forget path, matching local clear-on-enter
  assert.match(relay, /forgetRoomTurnEnd\(roomTurnTrackerRef\.current, parsed\.roomId\)/, "cleared summary applied via forget")
})

// ---------------------------------------------------------------------------
// Completion badge (turnEnd -> title & favicon while blurred/hidden, restored on visible)
// ---------------------------------------------------------------------------

const badgeJiti = createJiti(import.meta.url, { interopDefault: false })
const { badgeTitle, completionBadgeSvg, stripTitleMark, svgDataUri } = await badgeJiti.import(
  "../ui/src/chat/composer/faviconBadge.ts",
)

test("badge title: done ● / error !, strips old prefix first, repeated calls don't stack ● ●", () => {
  assert.equal(badgeTitle("Session · pi", "done"), "● Session · pi")
  assert.equal(badgeTitle("Session · pi", "error"), "! Session · pi")
  assert.equal(badgeTitle("✓ Session · pi", "done"), "● Session · pi", "strips usePageTitle background completion mark")
  assert.equal(badgeTitle("● Session · pi", "error"), "! Session · pi", "done/error replace each other")
  assert.equal(badgeTitle(badgeTitle("Session · pi", "done"), "done"), "● Session · pi", "does not stack")
  assert.equal(stripTitleMark("● Session · pi"), "Session · pi")
  assert.equal(stripTitleMark("Disconnected · Session · pi"), "Disconnected · Session · pi", "only strips leading status mark")
  assert.equal(badgeTitle("", "done"), "● pi", "empty title falls back to pi")
})

test("badge favicon: preserves original SVG, blue dot for done, red dot with ! for error, customizable color, valid data URI (P7 B2g: green -> blue, design I02)", () => {
  const original = readFileSync(new URL("../ui/public/favicon.svg", import.meta.url), "utf8")
  const done = completionBadgeSvg(original, "done")
  assert.ok(done.includes('class="mark"'), "original SVG path preserved")
  assert.match(done, /<circle cx="438" cy="438" r="116" fill="#047ABD"/)
  assert.doesNotMatch(done, /M438 366v104/)

  const error = completionBadgeSvg(original, "error")
  assert.match(error, /<circle cx="438" cy="438" r="116" fill="#9C4558"/)
  assert.match(completionBadgeSvg(original, "done", "#123456"), /<circle cx="438" cy="438" r="116" fill="#123456"/, "color parameter")
  assert.match(error, /M438 366v104/, "white ! stem inside red dot")
  assert.match(error, /<circle cx="438" cy="508" r="19" fill="#ffffff"\/>/, "dot of !")
  assert.equal(completionBadgeSvg("not an svg", "done"), "not an svg", "does not fabricate when original SVG unavailable")
  assert.match(svgDataUri(done), /^data:image\/svg\+xml,/)
})

test("completion signal wiring: emitted on busy true->false, errors distinguishable, badge shown only while blurred/hidden, restored on visible", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")
  const badge = source("../ui/src/chat/composer/faviconBadge.ts")
  const html = source("../ui/index.html")

  // useRelay: completion signal + error detection + clear on switch/offline; aborted explicitly locked out
  assert.match(relay, /export type TurnEnd = \{ seq: number; at: number; roomId: string; error: boolean \}/)
  assert.match(relay, /const \[turnEnd, setTurnEnd\] = useState<TurnEnd \| null>\(null\)/)
  assert.match(relay, /setTurnEnd\(\{ seq: turnSeqRef\.current, at: Date\.now\(\), roomId: roomRef\.current, error \}\)/)
  assert.match(relay, /export function lastAssistantFailed/)
  assert.match(relay, /item\.stopReason === "error" \|\| !!item\.errorMessage/)
  assert.match(relay, /ended\.stopReason === "aborted"[\s\S]{0,240}turnEmittedRef\.current = true/, "aborted does not count as completion")
  assert.match(relay, /case "agent_settled":[\s\S]{0,120}finishTurn\(\)/)
  const end = relay.split('case "message_end":')[1].split("break")[0]
  assert.match(end, /finishTurn\(ended\.stopReason === "error"/)
  assert.match(relay, /if \(!msg\.busy\) \{[\s\S]{0,140}finishTurn/, "snapshot/subscribe/room_state busy->false also closes turn")
  assert.match(relay, /\n\s+turnEnd,\n/, "Relay exposes turnEnd")
  assert.ok((relay.match(/setTurnEnd\(null\)/g) || []).length >= 5, "clears stale signal on room switch/clearRoom/offline/auth failure")
  // Local badge: listens only to visibility/focus without Notification/Audio; restores original title/favicon
  assert.match(html, /<link id="app-favicon" rel="icon" type="image\/svg\+xml" href="\/favicon\.svg"/)
  assert.match(badge, /document\.addEventListener\("visibilitychange", update\)/)
  assert.match(badge, /window\.addEventListener\("focus", update\)/)
  assert.match(badge, /window\.addEventListener\("blur", update\)/)
  assert.match(badge, /document\.getElementById\("app-favicon"\)/)
  assert.match(badge, /link\.setAttribute\("href", originalFaviconHref\)/, "restore writes back captured original href")
  assert.match(badge, /document\.title === lastApplied/, "restore overwrites only what it last applied so new room title is not reverted")
  assert.match(badge, /stripTitleMark\(document\.title\)/, "strip old mark before applying")
  assert.match(badge, /new MutationObserver\(apply\)/, "keeps badge without stacking when usePageTitle updates title later")
  assert.match(badge, /signal\.seq === consumedRef\.current/, "each completion signal consumed once so re-blurring doesn't reshow old badge")
  assert.doesNotMatch(badge, /new Notification|Notification\.requestPermission|<audio|AudioContext/, "local badge only; no system notification/sound")
})

test("R4 manual stop does not report turn error: trailing turn after stop (stopReason=error, aborted request) emits no completion/error signal", () => {
  const relay = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  const between = (from, to) => relay.slice(relay.indexOf(from), relay.indexOf(to, relay.indexOf(from)))
  // Stop: set flag, cleared only on next agent_start (new run) or room switch/offline
  const abort = between("const abort = useCallback(async () => {", "await commandSendRef.current(\"abort\")")
  assert.match(abort, /stopRequestedRef\.current = true/)
  assert.match(relay, /if \(event\.type === "agent_start"\) \{[\s\S]{0,160}stopRequestedRef\.current = false/, "unlocks only on new run")
  assert.match(between("const resetTurn = useCallback(", "const finishTurn = useCallback("), /stopRequestedRef\.current = false/)
  // finishTurn: lock without emitting when flag is set -- trailing aborted message after turn_start re-arm is suppressed too
  const finish = between("const finishTurn = useCallback(", "setTurnEnd({ seq: turnSeqRef.current")
  assert.match(finish, /turnEmittedRef\.current = true\s+\/\/[^\n]*\n\s+if \(stopRequestedRef\.current\) return\s+const error =/)
  // In-stream error event: stop / reason=aborted shows no red bar and records no turn error; error field may be whole message object
  const streamError = between('if (assistantMessageEvent.type === "error"', 'case "message_end":')
  assert.match(streamError, /!stopRequestedRef\.current && assistantMessageEvent\.reason !== "aborted"/)
  assert.match(streamError, /typeof failure === "string" \? failure : isRecord\(failure\) && typeof failure\.errorMessage === "string"/)
  // Final aborted message may carry errorMessage: not treated as error
  assert.match(relay, /return item\.stopReason !== "aborted" && \(item\.stopReason === "error" \|\| !!item\.errorMessage\)/)
  assert.match(relay, /return message\.stopReason !== "aborted" && \(message\.stopReason === "error" \|\| !!message\.errorMessage\)/)
})

// ---------------------------------------------------------------------------
// P1 §10-§11: Inspector file preview (get_file) and host diagnostics (get_host_diag)
// P7 B2g: old FileViewer.tsx reducer cases removed (matching filePayloadOf / fileKindOf / fileErrorTextOf live in test/pi-p5-b.test.mjs);
// pure diagnostic helpers moved to pi/model/hostDiag.ts (HostDiagView.tsx already re-exported from there).
// ---------------------------------------------------------------------------

const inspectorJiti = createJiti(import.meta.url, { interopDefault: false, jsx: true })
const {
  attachStateText,
  formatDiagTimestamp,
  formatHostDiag,
  hostDiagErrorCode,
  hostDiagErrorText,
  normalizeHostDiag,
  redactSecrets,
} = await inspectorJiti.import("../ui/src/pi/model/hostDiag.ts")

const codedError = (code, message = "raw") => Object.assign(new Error(message), { code })



const HOST_DIAG_FIXTURE = {
  piVersion: "0.9.1",
  nodeVersion: "22.18.0",
  platform: "darwin",
  arch: "arm64",
  extensionVersion: "0.4.2",
  attach: { active: true, expiresAt: 1_750_000_000_000, deviceId: "dev-01", token: "attach-secret" },
  recentErrors: [
    { code: "spawn_failed", message: "Port in use token=abc123", at: 1_750_000_000_000 },
    "Plain text error",
    { code: "ignored", message: "  " },
    null,
  ],
  logTail: "boot ok\ntoken=sekret123\nbye",
  token: "viewer-token-secret",
}

test("get_host_diag reducer: accepts only contract fields, filters dirty recent errors, normalizes timestamps to ms", () => {
  const diag = normalizeHostDiag(HOST_DIAG_FIXTURE)
  assert.ok(diag)
  assert.deepEqual(
    [diag.piVersion, diag.nodeVersion, diag.platform, diag.arch, diag.extensionVersion],
    ["0.9.1", "22.18.0", "darwin", "arm64", "0.4.2"],
  )
  assert.deepEqual(diag.attach, { active: true, expiresAt: 1_750_000_000_000, deviceId: "dev-01" })
  assert.equal(diag.recentErrors.length, 2, "empty message/non-object entries skipped")
  assert.equal(diag.recentErrors[1].message, "Plain text error")
  assert.match(diag.recentErrors[0].message, /\[redacted\]/)
  assert.doesNotMatch(diag.recentErrors[0].message, /abc123/)
  assert.doesNotMatch(diag.logTail, /sekret123/)
  assert.match(diag.logTail, /token=\[redacted\]/)

  // Convert second-level timestamps to ms; leave invalid values null without inventing time.
  assert.equal(normalizeHostDiag({ ...HOST_DIAG_FIXTURE, attach: { active: false, expiresAt: 1_750_000_000 } }).attach.expiresAt, 1_750_000_000_000)
  assert.equal(normalizeHostDiag({ ...HOST_DIAG_FIXTURE, attach: { active: false, expiresAt: "not-a-date" } }).attach.expiresAt, null)
  assert.equal(normalizeHostDiag({ piVersion: "1", recentErrors: "a\nb" }).recentErrors.length, 2, "string errors split by line")
  assert.equal(normalizeHostDiag({ piVersion: "1", logTail: ["a", "token=x"] }).logTail, "a\ntoken=[redacted]", "log array joined by newline")

  // Recent errors are capped so the entire log doesn't flood the panel.
  const many = normalizeHostDiag({ piVersion: "1", recentErrors: Array.from({ length: 25 }, (_, index) => `e${index}`) })
  assert.equal(many.recentErrors.length, 20)

  assert.equal(normalizeHostDiag(null), null)
  assert.equal(normalizeHostDiag("bad"), null)
  assert.equal(normalizeHostDiag({}), null, "empty object treated as no data")
  const attachOnly = normalizeHostDiag({ attach: { active: false } })
  assert.equal(attachOnly.attach.active, false)
  assert.equal(attachOnly.piVersion, "")
  assert.equal(attachStateText(true), "Connected")
  assert.equal(attachStateText(false), "Not connected")
  assert.equal(attachStateText(null), "Unknown")
})

test("copy diagnostics: allowlisted fields only; common token patterns in logs/errors are masked", () => {
  const diag = normalizeHostDiag(HOST_DIAG_FIXTURE)
  const copy = formatHostDiag(diag)
  assert.match(copy, /^Pi-Remote host diagnostics/)
  assert.match(copy, /Pi: 0\.9\.1/)
  assert.match(copy, /Node: 22\.18\.0/)
  assert.match(copy, /Platform: darwin · arm64/)
  assert.match(copy, /Attach: Connected/)
  assert.match(copy, /Recent errors \(2\):/)
  assert.match(copy, /\[spawn_failed\]/)
  assert.match(copy, /Log tail:/)
  assert.doesNotMatch(copy, /attach-secret|viewer-token-secret|sekret123|abc123/, "unknown token fields and tokens in logs must not be copied")
  assert.match(copy, /\[redacted\]/)

  assert.equal(formatHostDiag(normalizeHostDiag({ piVersion: "1" })).includes("(empty)"), true)
  assert.match(formatDiagTimestamp(null), /^$/)
  assert.match(formatDiagTimestamp(1_750_000_000_000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)

  assert.equal(redactSecrets("Authorization: Bearer abcdefghijklmnop"), "Authorization: Bearer [redacted]")
  assert.equal(redactSecrets("Bearer abcdefghijkl"), "Bearer [redacted]")
  assert.equal(redactSecrets("password: \"hunter2\""), "password: \"[redacted]\"")
  assert.equal(redactSecrets("normal log line"), "normal log line", "does not corrupt normal log lines")

  assert.match(hostDiagErrorText(codedError("unknown_command")), /update the extension/)
  assert.match(hostDiagErrorText(codedError("unsupported", "Current mode does not support get_host_diag")), /Current mode does not support/, "more specific backend reason takes precedence")
  assert.match(hostDiagErrorText(codedError("result_unknown")), /may have already run/)
  assert.match(hostDiagErrorText(codedError("device_offline")), /attach/)
  assert.equal(hostDiagErrorText(new Error("Raw server message")), "Raw server message")
  assert.equal(hostDiagErrorCode(codedError("timeout")), "timeout")
})

test("P1 wiring: useRelay exposes getFile/getHostDiag; Inspector file view uses real responses, diagnostics merged into connection page", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")

  const preview = source("../ui/src/relay/useRelayFilePreview.ts")
  assert.match(relay, /useRelayFilePreview\(\{/)
  // File commands bind their exact session and only the current loader may publish.
  assert.match(preview, /const getFile = useCallback/)
  assert.match(relay, /const getHostDiag = useCallback/)
  assert.match(preview, /if \(!target\) throw new RelayError\("path_required"/)
  assert.match(preview, /runCommand\("get_file", args, sessionId\)/)
  assert.match(preview, /readFilePreview\(scope, \{ command: "get_file", path: target,/)
  assert.match(preview, /readFilePreview\(scope, \{ command: "get_image", entryId: id, blockIndex \}/)
  assert.match(relay, /runCommand\("get_host_diag"\)/)
  assert.match(relay, /runDeviceCommand\(deviceId, "get_host_diag"\)/, "roster mode addresses by device so diagnostics work without an active session")
  assert.match(relay, /\n\s+getFile,\n/)
  assert.match(relay, /\n\s+getHostDiag,\n/)
  // P9 C (spec §5.2): new command list_dirs lists subdirectory names and paths only, never files or contents;
  // file-listing / per-file reading APIs remain disallowed (data interface discipline).
  assert.match(relay, /runDeviceCommand\(deviceId, "list_dirs"/, "P9 C list_dirs goes only through device command (attach fs.browse)")
  assert.doesNotMatch(relay, /read_dir|listFiles|list_files|readdir/, "no file-listing API to avoid accidentally building a file browser")




})

/* ---------- P1 §6: remote pending queue state fixture / local bubble sync / distinct visual from task list ---------- */

const remoteQueueFixture = {
  type: "remote_queue_state",
  rev: 7,
  items: [
    {
      id: "rq_aaaa00000001",
      segment: "steer",
      source: "web",
      text: "Check logs first, then update relay",
      images: [{ mimeType: "image/png", bytes: 1024 }],
      status: "pending",
      at: 1000,
      cid: "cid-a",
    },
    {
      id: "rq_bbbb00000002",
      segment: "follow_up",
      source: "web",
      text: "Update docs after run completes",
      images: [],
      status: "injected",
      at: 1001,
      injectedAt: 1002,
    },
    {
      id: "rq_cccc00000003",
      segment: "steer",
      source: "web",
      text: "This one will fail",
      images: [],
      status: "failed",
      at: 1003,
      error: "Model unavailable",
      code: "internal",
    },
  ],
}

test("remote_queue_state fixture: full frame parsing, pending/injected/failed, and image metadata", () => {
  const parsed = parseRemoteQueueState(remoteQueueFixture)
  assert.ok(parsed)
  assert.equal(parsed.rev, 7)
  assert.deepEqual(parsed.items.map((item) => item.status), ["pending", "injected", "failed"])
  assert.deepEqual(parsed.items.map((item) => item.segment), ["steer", "follow_up", "steer"])
  assert.deepEqual(parsed.items[0].images, [{ mimeType: "image/png", bytes: 1024 }])
  assert.equal(parsed.items[0].cid, "cid-a")
  assert.equal(parsed.items[2].error, "Model unavailable")
  assert.equal(remoteQueuePendingCount(parsed.items), 1)
  assert.equal(canMutateRemoteQueueItem(parsed.items[0]), true)
  assert.equal(canMutateRemoteQueueItem(parsed.items[1]), false)
  assert.equal(canMutateRemoteQueueItem(parsed.items[2]), false)
  assert.equal(remoteQueueSegmentLabel("steer"), "After current turn")
  assert.equal(remoteQueueSegmentLabel("follow_up"), "After it ends")
  assert.equal(remoteQueueStatusLabel("injected"), "Injected")
  assert.equal(remoteQueueImagesLabel(parsed.items[0].images), "1 images")
  assert.equal(remoteQueueTextSummary("a\n b   c"), "a b c")
  assert.equal(remoteQueueTextSummary("x".repeat(120), 10), "xxxxxxxxxx…")
})

test("remote_queue_state fixture: bad frame keeps previous; empty items clears; invalid entries skipped", () => {
  assert.equal(parseRemoteQueueState({ items: "nope" }), null)
  assert.equal(parseRemoteQueueState(null), null)
  const empty = parseRemoteQueueState({ type: "remote_queue_state", rev: -3, items: [] })
  assert.deepEqual(empty, { rev: 0, items: [] })
  const mixed = parseRemoteQueueState({
    rev: 2,
    items: [
      remoteQueueFixture.items[0],
      { id: "bad" },
      { ...remoteQueueFixture.items[1], id: "rq_dup" },
      { ...remoteQueueFixture.items[1], id: "rq_dup" },
    ],
  })
  assert.deepEqual(mixed.items.map((item) => item.id), ["rq_aaaa00000001", "rq_dup"])
})

test("remote queue truncation (R3-3 anti-data-loss): state frame forwards truncated/textLen; single-item response parses full text", () => {
  const parsed = parseRemoteQueueState({
    rev: 1,
    items: [
      { id: "rq_t1", segment: "steer", source: "web", text: "L".repeat(4000), images: [], status: "pending", at: 1, truncated: true, textLen: 5001 },
      { id: "rq_t2", segment: "steer", source: "web", text: "S", images: [], status: "pending", at: 2 },
    ],
  })
  assert.equal(parsed.items[0].truncated, true)
  assert.equal(parsed.items[0].textLen, 5001)
  assert.equal(parsed.items[1].truncated, undefined, "untruncated item carries no flag")
  // queue_get full response: item.truncated=false + full text accepted verbatim by parseRemoteQueueItem
  const full = parseRemoteQueueItem({ id: "rq_t1", segment: "steer", source: "web", text: "L".repeat(5001), images: [], status: "pending", at: 1, truncated: false, textLen: 5001 })
  assert.equal(full.text.length, 5001)
  assert.equal(full.truncated, false)
  assert.equal(parseRemoteQueueItem({ nope: 1 }), null)
  assert.equal(parseRemoteQueueItem(null), null)
})

test("queued full-text hash (C-8): textHash forwarded; cache staleness triggers only on a third distinct hash (C-2)", () => {
  const withHash = parseRemoteQueueItem({ id: "rq_h", segment: "steer", source: "web", text: "body", images: [], status: "pending", at: 1, textHash: "abcd1234" })
  assert.equal(withHash.textHash, "abcd1234", "state frame/response textHash must pass through to UI")
  const noHash = parseRemoteQueueItem({ id: "rq_h", segment: "steer", source: "web", text: "body", images: [], status: "pending", at: 1 })
  assert.equal(noHash.textHash, undefined, "undefined when older extension omits hash, never fabricated")

  const item = (textHash) => ({ id: "rq_h", segment: "steer", source: "web", text: "x", images: [], status: "pending", at: 1, textHash })
  const base = { hash: "h2", frameHash: "h1" }
  // Item disappeared -> stale (clear cache)
  assert.equal(queueFullTextCacheStale(undefined, base), true)
  // Frame caught up with our save (hash == cached content) -> fresh
  assert.equal(queueFullTextCacheStale(item("h2"), base), false)
  // Frame still at snapshot time when cache was written (our save echo hasn't arrived yet) -> fresh, don't clobber cache
  assert.equal(queueFullTextCacheStale(item("h1"), base), false)
  // Frame hash changed to a third value -> another client edited it, stale
  assert.equal(queueFullTextCacheStale(item("h3"), base), true)
  // Fetch case (hash == frameHash): any frame change marks stale
  assert.equal(queueFullTextCacheStale(item("h9"), { hash: "h1", frameHash: "h1" }), true)
  // Missing hash on either side -> not marked stale (cannot compare)
  assert.equal(queueFullTextCacheStale(item(undefined), base), false)
  assert.equal(queueFullTextCacheStale(item("h3"), undefined), false)
  assert.equal(queueFullTextCacheStale(item("h3"), { hash: "", frameHash: "" }), false)
})

test("compaction metrics (R3-3): handles both response shapes; formats savings and percentage; omits missing fields honestly", () => {
  // Flat command response shape ({ ok, ...CompactionResult } from cmdCompact)
  assert.deepEqual(compactionNumbersOf({ ok: true, tokensBefore: 123456, estimatedTokensAfter: 23456 }), { tokensBefore: 123456, estimatedTokensAfter: 23456 })
  // Nested event shape (SDK compaction_end.result)
  assert.deepEqual(compactionNumbersOf({ result: { tokensBefore: 1000, estimatedTokensAfter: 400 } }), { tokensBefore: 1000, estimatedTokensAfter: 400 })
  // Missing/invalid -> null, never guess
  assert.equal(compactionNumbersOf({}), null)
  assert.equal(compactionNumbersOf({ tokensBefore: -1 }), null)
  assert.equal(compactionNumbersOf(null), null)
  assert.equal(compactionNumbersOf({ tokensBefore: "many" }), null)
  assert.equal(compactionResultText(null), "")
  assert.equal(compactionResultText({}), "")
  const text = compactionResultText({ tokensBefore: 123456, estimatedTokensAfter: 23456 })
  assert.equal(text, "Compacted: ~123,456 tokens → 23,456 tokens, saving ~100,000 tokens (~81%)")
  // When only one side is present, show only that side
  assert.equal(compactionResultText({ tokensBefore: 5000 }), "Compacted: ~5,000 tokens before compaction")
  assert.equal(compactionResultText({ estimatedTokensAfter: 800 }), "Compacted: ~800 tokens after compaction")
  // Omit "saving" when after >= before
  assert.equal(compactionResultText({ tokensBefore: 100, estimatedTokensAfter: 120 }), "Compacted: ~100 tokens → 120 tokens")
  assert.equal(formatTokenCount(1234567), "1,234,567")
})

test("R3-3 wiring: queue card full-text fetch hook, useRelay exposes queueFetchFullText/lastCompaction, CompactDialog metrics, sidebar lineage row", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = read("../ui/src/relay/useRelay.ts")
  assert.match(relay, /queueFetchFullText/)
  assert.match(relay, /lastCompaction/)
  assert.match(relay, /compactionNumbersOf/)
  assert.match(relay, /queue_edit", \{ id: target, text, \.\.\.\(baseHash \? \{ baseHash \} : \{\}\) \}/, "queueEdit forwards baseHash (C-8)")
  assert.match(relay, /setLastCompaction\(null\)/, "compaction_start resets lastCompaction (C-5)")
})

test("transcript queue-sync: edit updates optimistic bubble text, failure lands in failed, queue-drop removes only undelivered bubbles", () => {
  let s = reduce(emptyTranscript(), { type: "echo", text: "Old body", cid: "cid-a" })
  assert.equal(s.items[0].text, "Old body")
  s = reduce(s, {
    type: "queue-sync",
    items: [{ ...remoteQueueFixture.items[0], text: "Edited body", status: "pending" }],
  })
  assert.equal(s.items[0].text, "Edited body")
  assert.equal(s.items[0].echo, "Edited body")
  assert.equal(s.items[0].failed, undefined)
  s = reduce(s, {
    type: "queue-sync",
    items: [{ ...remoteQueueFixture.items[0], text: "Edited body", status: "failed", error: "Injection failed" }],
  })
  assert.equal(s.items[0].failed, "Injection failed")
  // Already delivered text is not deleted by a cancel command
  s = reduce(s, { type: "delivered", cid: "cid-a" }, { type: "queue-drop", cid: "cid-a" })
  assert.equal(s.items.length, 1)
  assert.equal(s.items[0].status, "delivered")
})




test("remote queue wiring: useRelay consumes remote_queue_state and exposes queue_get/edit/cancel, event-driven without frontend synthesis", () => {
  const source = readFileSync(new URL("../ui/src/relay/useRelay.ts", import.meta.url), "utf8")
  assert.match(source, /case "remote_queue_state"/)
  assert.match(source, /parseRemoteQueueState\(event\)/)
  assert.match(source, /dispatch\(\{ type: "queue-sync"/)
  assert.match(source, /"queue_edit"/)
  assert.match(source, /"queue_cancel"/)
  assert.match(source, /"queue_get"/)
  assert.match(source, /queueEdit,/)
  assert.match(source, /queueCancel,/)
  assert.match(source, /remoteQueue,/)
})



/* ---------------------------------------------------------------------------
 * Terminal capsule / Working capsule (pure derivation layer + wiring)
 * ------------------------------------------------------------------------- */

const terminalModel = await import("../ui/src/chat/capsules/terminalModel.ts")
const workingModel = await import("../ui/src/chat/capsules/workingModel.ts")
const capsuleFormat = await import("../ui/src/chat/capsules/capsuleFormat.ts")
const {
  TERMINAL_DONE_MS,
  TERMINAL_FAILED_DONE_MS,
  TERMINAL_PREVIEW_LINES,
  TERMINAL_TAIL_LINES,
  TERMINAL_UPDATE_FLUSH_MS,
  applyCarriageReturns,
  applyToolEndMeta,
  holdTerminalItems,
  isTerminalToolName,
  mergeTerminalHistoryItems,
  normalizeTerminalOutput,
  parseToolEndMetaFrame,
  pruneExpiredTerminalItems,
  reduceTerminalEvent,
  reduceTerminalEvents,
  settleTerminalItems,
  shiftTerminalEvent,
  stripAnsi,
  tailTerminalOutput,
  terminalCapsuleView,
  terminalClockOffset,
  terminalDisplayState,
  terminalElapsedMs,
  terminalHistoryItems,
  terminalOutputWindow,
  terminalRetentionMs,
  terminalStateForEnd,
  terminalWindowExpiresAt,
  visibleTerminalItems,
} = terminalModel
const {
  agentActivityLine,
  agentDisplayStatus,
  agentStateAfterEvent,
  parseAgentStateEvent,
  visibleAgentItems,
  workingCapsuleView,
} = workingModel
const { compactCapsuleCount, formatCapsuleElapsed, middleEllipsis } = capsuleFormat

const CAP_NOW = 1_700_000_000_000
const capStart = (id, command = "npm test", extra = {}) => ({
  type: "tool_execution_start",
  toolCallId: id,
  toolName: "bash",
  args: { command },
  startedAt: CAP_NOW,
  ...extra,
})
const capUpdate = (id, text, extra = {}) => ({
  type: "tool_execution_update",
  toolCallId: id,
  toolName: "bash",
  partialResult: { content: [{ type: "text", text }] },
  ...extra,
})
const capEnd = (id, extra = {}) => ({
  type: "tool_execution_end",
  toolCallId: id,
  toolName: "bash",
  isError: false,
  result: { content: [{ type: "text", text: "final" }] },
  endedAt: CAP_NOW + 5000,
  exit_code: 0,
  wall_time_seconds: 5,
  ...extra,
})

test("terminal derivation: 5-way end status + exitCode/termStatus read structured fields only, never parse text", () => {
  assert.equal(terminalStateForEnd({ isError: false, exitCode: 0 }), "succeeded")
  assert.equal(terminalStateForEnd({ isError: true, exitCode: 2 }), "failed")
  assert.equal(terminalStateForEnd({ isError: true, termStatus: "timeout" }), "timed_out")
  assert.equal(terminalStateForEnd({ isError: true, termStatus: "aborted" }), "aborted")
  assert.equal(terminalStateForEnd({ isError: false, exitCode: 2 }), "failed", "non-zero exit code maps to failed even without isError")

  let items = reduceTerminalEvent([], capStart("t1"), CAP_NOW)
  items = reduceTerminalEvent(items, capEnd("t1", { isError: true, exit_code: 2, wall_time_seconds: 4.2, result: { content: [{ type: "text", text: "Command timed out after 5 seconds" }] } }), CAP_NOW + 5000)
  assert.equal(items[0].state, "failed", "'timed out' text does not affect classification")
  assert.equal(items[0].exitCode, 2)
  assert.equal(items[0].durationMs, 4200, "wall_time_seconds s -> ms")

  items = reduceTerminalEvent([], capStart("t2"), CAP_NOW)
  items = reduceTerminalEvent(items, capEnd("t2", { isError: true, termStatus: "timeout" }), CAP_NOW + 5000)
  assert.equal(items[0].state, "timed_out")

  items = reduceTerminalEvent([], capStart("t3"), CAP_NOW)
  items = reduceTerminalEvent(items, capEnd("t3", { isError: true, termStatus: "aborted", wall_time_seconds: 1 }), CAP_NOW + 5000)
  assert.equal(items[0].state, "aborted")
})

test("terminal derivation: recognizes only bash/powershell, dedupes by toolCallId with monotonic state", () => {
  assert.equal(isTerminalToolName("bash"), true)
  assert.equal(isTerminalToolName("PowerShell"), true)
  assert.equal(isTerminalToolName("read"), false)
  assert.equal(isTerminalToolName("subagent"), false)

  let items = []
  items = reduceTerminalEvent(items, capStart("a"), CAP_NOW)
  items = reduceTerminalEvent(items, capStart("a", "npm test"), CAP_NOW + 100)
  items = reduceTerminalEvent(items, capStart("b", "rg TODO", { toolName: "powershell" }), CAP_NOW + 200)
  items = reduceTerminalEvent(items, capStart("c", "cat x", { toolName: "read" }), CAP_NOW + 300)
  items = reduceTerminalEvent(items, { type: "tool_execution_start", toolName: "bash", args: { command: "no id" } }, CAP_NOW)
  assert.equal(items.length, 2, "one entry per id; read and non-bash excluded")
  assert.equal(items[0].startedAt, CAP_NOW, "duplicate start does not reset timer anchor")

  items = reduceTerminalEvent(items, capEnd("a"), CAP_NOW + 5000)
  const settled = items
  items = reduceTerminalEvent(items, capUpdate("a", "late output"), CAP_NOW + 6000)
  assert.equal(items, settled, "settled entry ignores late running update")
  items = reduceTerminalEvent(items, capStart("a"), CAP_NOW + 7000)
  assert.equal(items, settled, "settled entry ignores late start")
  items = reduceTerminalEvent(items, capEnd("a", { isError: true }), CAP_NOW + 8000)
  assert.equal(items, settled, "duplicate/late authoritative end does not overwrite settled state")
})

test("terminal derivation: settled infers abort, late end overrides; batched updates keep latest cumulative snapshot", () => {
  let items = [
    reduceTerminalEvent([], capStart("a"), CAP_NOW)[0],
    reduceTerminalEvent([], capStart("b"), CAP_NOW + 1000)[0],
  ]
  items = reduceTerminalEvents(items, [capUpdate("a", "one"), capUpdate("a", "one\ntwo")], CAP_NOW + 2000)
  assert.equal(items[0].output, "one\ntwo", "later cumulative snapshot replaces earlier one")
  items = settleTerminalItems(items, CAP_NOW + 9000)
  assert.equal(items[0].state, "aborted")
  assert.equal(items[0].inferredEnd, true)
  assert.equal(items[0].durationMs, 9000)
  const inferred = items
  items = reduceTerminalEvent(items, capUpdate("a", "late"), CAP_NOW + 9500)
  assert.equal(items, inferred, "updates still ignored after inferred end")
  items = reduceTerminalEvent(items, capEnd("a", { isError: true, termStatus: "timeout", exit_code: 9, wall_time_seconds: 10 }), CAP_NOW + 10000)
  assert.equal(items[0].state, "timed_out")
  assert.equal(items[0].inferredEnd, false)
  assert.equal(items[0].exitCode, 9)
  assert.equal(items[0].durationMs, 10000)
})

test("terminal escapes are display-only and leave visible links, Unicode and incomplete plain tails intact", () => {
  const esc = "\x1b", st = esc + "\\", bell = "\x07"
  const parts = [
    esc + "]0;title" + bell,
    esc + "]8;;https://example.invalid/" + st, "Open 🧭", esc + "]8;;" + st,
    esc + "Pdata\nmore" + st, esc + "^private" + st, esc + "_data" + st,
    "\u009b31m", " 文件", esc + "[0m", "\nend",
  ]
  assert.equal(stripAnsi(parts.join("")), "Open 🧭 文件\nend")
  assert.equal(stripAnsi("partial" + esc + "Punfinished"), "partialunfinished")
  const large = ("line\n").repeat(100_000) + "keep 🧭\n\nlast\n\n"
  assert.deepEqual(tailTerminalOutput(large, 3), {
    text: "keep 🧭\n\nlast", lines: ["keep 🧭", "", "last"], truncated: true,
  })
  assert.deepEqual(tailTerminalOutput("\nline", 2), { text: "\nline", lines: ["", "line"], truncated: false })
  assert.deepEqual(tailTerminalOutput("\n\n"), { text: "", lines: [], truncated: false })
  assert.deepEqual(tailTerminalOutput("text", 0), { text: "", lines: [], truncated: true })
})

test("terminal derivation: strips ANSI + applies \\r line overwrite; keeps last 200 lines and flags truncation", () => {
  const raw = "\u001b[31mred\u001b[0m\r\n\u001b[2KLine 2\nprogress 10%\rprogress 100%"
  assert.equal(stripAnsi(raw), "red\r\nLine 2\nprogress 10%\rprogress 100%")
  assert.equal(applyCarriageReturns("a\rb\rc"), "c")
  assert.equal(normalizeTerminalOutput(raw), "red\nLine 2\nprogress 100%")
  assert.equal(TERMINAL_TAIL_LINES, 200)

  const text = Array.from({ length: 260 }, (_, index) => `line ${index + 1}`).join("\n")
  const tail = tailTerminalOutput(text)
  assert.equal(tail.lines.length, 200)
  assert.equal(tail.lines[0], "line 61")
  assert.equal(tail.lines[199], "line 260")
  assert.equal(tail.truncated, true)
  assert.equal(tail.text, tail.lines.join("\n"))
  assert.equal(tailTerminalOutput("a\nb").truncated, false)

  let items = reduceTerminalEvent([], capStart("a"), CAP_NOW)
  items = reduceTerminalEvent(items, capUpdate("a", text), CAP_NOW + 1000)
  assert.equal(items[0].output.split("\n").length, 200, "capped at 200 lines in derivation layer to bound DOM")
  assert.equal(items[0].outputTruncated, true)
})

test("terminal stderr: reads only details/structuredContent and strips ANSI; never guesses from merged text", () => {
  let items = reduceTerminalEvent([], capStart("e"), CAP_NOW)
  items = reduceTerminalEvent(
    items,
    capEnd("e", {
      result: {
        content: [{ type: "text", text: "out" }],
        details: { stderr: "\u001b[31mwarn\u001b[0m\nbad" },
      },
    }),
    CAP_NOW + 5000,
  )
  assert.equal(items[0].output, "out", "stdout remains content text")
  assert.equal(items[0].stderr, "warn\nbad", "stderr separated with ANSI stripped")

  let mergedOnly = reduceTerminalEvent([], capStart("m"), CAP_NOW)
  mergedOnly = reduceTerminalEvent(
    mergedOnly,
    capEnd("m", { result: { content: [{ type: "text", text: "out\nwarn\nbad" }] } }),
    CAP_NOW + 5000,
  )
  assert.equal(mergedOnly[0].stderr, undefined, "does not guess stderr from merged text without explicit field")

  let structured = reduceTerminalEvent([], capStart("sc"), CAP_NOW)
  structured = reduceTerminalEvent(
    structured,
    capEnd("sc", { result: { content: [{ type: "text", text: "out" }], structuredContent: { stderr: "structured" } } }),
    CAP_NOW + 5000,
  )
  assert.equal(structured[0].stderr, "structured", "structuredContent may carry stderr too")
})

test("terminal capsule summary: running count / 30s per-window retention (60s for failed) / cancel glyph / offline unknown", () => {
  const running = [reduceTerminalEvent([], capStart("a"), CAP_NOW)[0], reduceTerminalEvent([], capStart("b"), CAP_NOW)[0]]
  let view = terminalCapsuleView(running, CAP_NOW + 10_000)
  assert.equal(view.kind, "running")
  assert.equal(view.count, 2)
  assert.equal(view.unknown, false)
  view = terminalCapsuleView(running, CAP_NOW + 10_000, true)
  assert.equal(view.unknown, true)
  assert.equal(terminalDisplayState(running[0], true), "unknown")
  assert.equal(terminalDisplayState(running[0], false), "running")

  let items = reduceTerminalEvent([], capStart("a"), CAP_NOW)
  items = reduceTerminalEvent(items, capEnd("a"), CAP_NOW + 5000)
  assert.equal(terminalCapsuleView(items, CAP_NOW + 5000).kind, "done")
  assert.equal(terminalCapsuleView(items, CAP_NOW + 5000 + TERMINAL_DONE_MS).kind, "done", "still visible at 30s boundary")
  assert.equal(terminalCapsuleView(items, CAP_NOW + 5000 + TERMINAL_DONE_MS + 1), null, "window disappears after 30s")
  assert.equal(terminalCapsuleView([], CAP_NOW), null, "hidden when 0 items")

  let failed = reduceTerminalEvent([], capStart("f"), CAP_NOW)
  failed = reduceTerminalEvent(failed, capEnd("f", { isError: true, exit_code: 2 }), CAP_NOW + 5000)
  const done = terminalCapsuleView(failed, CAP_NOW + 5000 + 59_000)
  assert.equal(done.kind, "done")
  assert.equal(done.failed, 1)
  assert.equal(done.glyph, "failure")
  assert.equal(terminalCapsuleView(failed, CAP_NOW + 5000 + TERMINAL_FAILED_DONE_MS + 1), null, "failed stays 60s")

  // Each finished window expires on its own timer: succeeded exits at 30s, failed remains until 60s.
  let successWindow = reduceTerminalEvent([], capStart("s"), CAP_NOW)
  successWindow = reduceTerminalEvent(successWindow, capEnd("s"), CAP_NOW + 5000)
  const mixed = [...successWindow, ...failed]
  assert.equal(terminalRetentionMs(successWindow[0]), TERMINAL_DONE_MS)
  assert.equal(terminalRetentionMs(failed[0]), TERMINAL_FAILED_DONE_MS)
  assert.equal(terminalWindowExpiresAt(successWindow[0]), CAP_NOW + 5000 + TERMINAL_DONE_MS)
  assert.deepEqual(
    visibleTerminalItems(mixed, CAP_NOW + 5000 + TERMINAL_DONE_MS + 1).map((item) => item.id),
    ["f"],
    "succeeded window expires first while failed stays",
  )
  const onlyFailed = terminalCapsuleView(mixed, CAP_NOW + 5000 + TERMINAL_DONE_MS + 1)
  assert.equal(onlyFailed.kind, "done")
  assert.equal(onlyFailed.count, 1, "capsule count tracks remaining windows")
  assert.equal(onlyFailed.failed, 1)
  assert.equal(terminalCapsuleView(mixed, CAP_NOW + 5000 + TERMINAL_FAILED_DONE_MS + 1), null, "disappears only after last window expires")

  let aborted = reduceTerminalEvent([], capStart("x"), CAP_NOW)
  aborted = reduceTerminalEvent(aborted, capEnd("x", { isError: true, termStatus: "aborted" }), CAP_NOW + 5000)
  aborted = terminalCapsuleView(aborted, CAP_NOW + 5000)
  assert.equal(aborted.glyph, "cancel")

  const withHint = terminalCapsuleView([...failed, ...running], CAP_NOW + 9000)
  assert.equal(withHint.kind, "running")
  assert.equal(withHint.count, 3, "capsule count sums all visible dock windows (2 running + 1 failed)")
  assert.equal(withHint.failed, 1, "retained failure while running shows only silent ✕ hint")

  // Once an old finished window expires, starting a new terminal must not resurrect it.
  const afterExpiry = reduceTerminalEvent(items, capStart("new", "echo hi", { startedAt: CAP_NOW + 5000 + 31_000 }), CAP_NOW + 5000 + 31_000)
  assert.deepEqual(afterExpiry.map((item) => item.id), ["new"], "expired window does not resurrect on new terminal")
  const withinWindow = reduceTerminalEvent(items, capStart("new", "echo hi", { startedAt: CAP_NOW + 20_000 }), CAP_NOW + 20_000)
  assert.deepEqual(withinWindow.map((item) => item.id), ["a", "new"], "history within retention window stays")
})

test("terminal derivation: cap 20 entries, evict oldest finished first; running never evicted", () => {
  let items = []
  for (let index = 0; index < 25; index += 1) {
    const id = `cap-${index}`
    items = reduceTerminalEvent(items, capStart(id, `echo ${index}`, { startedAt: CAP_NOW + index * 100 }), CAP_NOW + index * 100)
    items = reduceTerminalEvent(items, capEnd(id, { endedAt: CAP_NOW + index * 100 + 50 }), CAP_NOW + index * 100 + 50)
  }
  assert.equal(items.length, 20, "finished entries capped at 20")
  assert.equal(items[0].id, "cap-5", "oldest 5 finished entries evicted first")
  assert.equal(items[19].id, "cap-24")

  let running = []
  for (let index = 0; index < 25; index += 1) {
    running = reduceTerminalEvent(running, capStart(`run-${index}`, "sleep 1", { startedAt: CAP_NOW + index * 10 }), CAP_NOW + index * 10)
  }
  assert.equal(running.length, 25, "all 25 concurrent running commands kept without eviction")
})

test("terminal history rebuild: tool_end_meta supplies exit code/status, never fabricated when absent, idempotent start/end merge", () => {
  const metaFrame = (entries) => ({ type: "tool_end_meta", entries })
  assert.equal(parseToolEndMetaFrame({ type: "other", entries: [] }), null, "accepts only contract frame")
  assert.deepEqual(parseToolEndMetaFrame({ type: "tool_end_meta" }), [], "missing entries is a valid empty frame")
  assert.deepEqual(
    parseToolEndMetaFrame(
      metaFrame([
        { toolCallId: "t1", exitCode: 2, wallTimeSeconds: 4.2, termStatus: "timeout", endedAt: CAP_NOW + 5000, isError: true },
        { toolCallId: "t1", exitCode: 0, endedAt: CAP_NOW },
        { toolCallId: "t2", exit_code: 1, wall_time_seconds: 2 },
        { toolCallId: "", exitCode: 0 },
        { toolCallId: "t3" },
        "bad",
      ]),
    ),
    [
      { toolCallId: "t1", exitCode: 2, wallTimeSeconds: 4.2, termStatus: "timeout", endedAt: CAP_NOW + 5000, isError: true },
      { toolCallId: "t2", exitCode: 1, wallTimeSeconds: 2 },
    ],
    "primary fields take precedence; legacy fields accepted; duplicate/empty id/no-end-evidence entries skipped",
  )

  const meta = parseToolEndMetaFrame(
    metaFrame([{ toolCallId: "m1", exitCode: 2, wallTimeSeconds: 4.2, termStatus: "timeout", endedAt: CAP_NOW + 5000, isError: true }]),
  )
  // Metadata arrives before entry exists: stage only without creating a phantom entry.
  assert.deepEqual(applyToolEndMeta([], meta, CAP_NOW + 5000), [], "does not fabricate terminal without tool entry")
  let items = reduceTerminalEvent([], capStart("m1"), CAP_NOW)
  items = applyToolEndMeta(items, meta, CAP_NOW + 5000)
  assert.equal(items[0].state, "timed_out")
  assert.equal(items[0].exitCode, 2)
  assert.equal(items[0].durationMs, 4200)
  assert.equal(items[0].endedAt, CAP_NOW + 5000)
  const once = applyToolEndMeta(items, meta, CAP_NOW + 9000)
  assert.equal(once, items, "re-applying identical metadata preserves reference")

  // Live end arrives without exit code, then metadata backfills fields and authoritative state.
  let enriched = reduceTerminalEvent([], capStart("m2"), CAP_NOW)
  enriched = reduceTerminalEvent(enriched, capEnd("m2", { exit_code: undefined, wall_time_seconds: undefined }), CAP_NOW + 5000)
  enriched = applyToolEndMeta(
    enriched,
    parseToolEndMetaFrame(metaFrame([{ toolCallId: "m2", exitCode: 7, wallTimeSeconds: 3, endedAt: CAP_NOW + 5000 }])),
    CAP_NOW + 6000,
  )
  assert.equal(enriched[0].state, "failed")
  assert.equal(enriched[0].exitCode, 7)
  assert.equal(enriched[0].durationMs, 3000)
  assert.equal(enriched[0].output, "final", "metadata backfill must not overwrite existing output")
  const enrichedOnce = applyToolEndMeta(
    enriched,
    parseToolEndMetaFrame(metaFrame([{ toolCallId: "m2", exitCode: 7, wallTimeSeconds: 3, endedAt: CAP_NOW + 5000 }])),
    CAP_NOW + 7000,
  )
  assert.equal(enrichedOnce, enriched, "end + duplicate metadata is idempotent")

  // Metadata finishes before live end arrives: live result must still fill output instead of being blocked.
  let metaFirst = reduceTerminalEvent([], capStart("m5"), CAP_NOW)
  metaFirst = applyToolEndMeta(
    metaFirst,
    parseToolEndMetaFrame(metaFrame([{ toolCallId: "m5", exitCode: 0, wallTimeSeconds: 5, endedAt: CAP_NOW + 5000 }])),
    CAP_NOW + 5000,
  )
  assert.equal(metaFirst[0].metaEnded, true)
  metaFirst = reduceTerminalEvent(
    metaFirst,
    capEnd("m5", { result: { content: [{ type: "text", text: "late final" }] } }),
    CAP_NOW + 5100,
  )
  assert.equal(metaFirst[0].output, "late final", "live end result fills empty output")
  assert.equal(metaFirst[0].metaEnded, false)

  // Only id/endedAt without status: leave running state intact rather than assuming success.
  let neutral = reduceTerminalEvent([], capStart("m3"), CAP_NOW)
  const neutralMeta = parseToolEndMetaFrame(metaFrame([{ toolCallId: "m3", endedAt: CAP_NOW + 1000 }]))
  assert.equal(applyToolEndMeta(neutral, neutralMeta, CAP_NOW + 1500), neutral)

  // Late metadata after inferred end: metadata wins.
  let inferred = settleTerminalItems([reduceTerminalEvent([], capStart("m4"), CAP_NOW)[0]], CAP_NOW + 2000)
  inferred = applyToolEndMeta(
    inferred,
    parseToolEndMetaFrame(metaFrame([{ toolCallId: "m4", termStatus: "aborted", exitCode: 130, endedAt: CAP_NOW + 2000 }])),
    CAP_NOW + 2500,
  )
  assert.equal(inferred[0].state, "aborted")
  assert.equal(inferred[0].inferredEnd, false)

  // transcript tool block + metadata = history item; non-bash, missing metadata, and expired history are excluded.
  const transcript = [
    {
      kind: "assistant",
      blocks: [
        { kind: "tool", id: "h1", name: "bash", input: { command: "npm test" }, outputText: "ok\n", stderr: "\u001b[31mwarn\u001b[0m" },
        { kind: "tool", id: "h2", name: "read", input: { path: "README.md" }, outputText: "noise" },
        { kind: "tool", id: "h3", name: "powershell", input: { command: "dir" }, outputText: "dir" },
        { kind: "tool", id: "old", name: "bash", input: { command: "old" }, outputText: "old" },
      ],
    },
  ]
  const metaMap = new Map([
    ["h1", { toolCallId: "h1", exitCode: 0, wallTimeSeconds: 3, endedAt: CAP_NOW + 5000 }],
    ["h2", { toolCallId: "h2", exitCode: 0, wallTimeSeconds: 1, endedAt: CAP_NOW + 5000 }],
    ["h3", { toolCallId: "h3", exitCode: 2, termStatus: "timeout", endedAt: CAP_NOW + 4000 }],
    ["old", { toolCallId: "old", exitCode: 0, endedAt: CAP_NOW - 120_000 }],
  ])
  assert.deepEqual(terminalHistoryItems(transcript, new Map(), CAP_NOW + 6000), [], "no history generated before metadata arrives")
  const history = terminalHistoryItems(transcript, metaMap, CAP_NOW + 6000)
  assert.deepEqual(history.map((item) => item.id), ["h1", "h3"])
  assert.equal(history[0].command, "npm test")
  assert.equal(history[0].durationMs, 3000)
  assert.equal(history[0].startedAt, CAP_NOW + 2000, "derive anchor from endedAt - wallTime instead of using current clock")
  assert.equal(history[0].output, "ok")
  assert.equal(history[0].stderr, "warn", "transcript tool block stderr passed read-only into window")
  assert.equal(history[1].state, "timed_out")
  assert.deepEqual(
    terminalHistoryItems(transcript, metaMap, CAP_NOW + 5000 + TERMINAL_DONE_MS + 1).map((item) => item.id),
    ["h3"],
    "history retains per window: succeeded expires at 30s, timed_out stays until 60s",
  )
  assert.equal(terminalHistoryItems(transcript, metaMap, CAP_NOW + 5000 + TERMINAL_FAILED_DONE_MS + 1).length, 0, "expired history does not flood capsule")
  let current = reduceTerminalEvent([], capStart("live"), CAP_NOW)
  const merged = mergeTerminalHistoryItems(current, history, CAP_NOW + 6000)
  assert.deepEqual(merged.map((item) => item.id), ["live", "h1", "h3"], "sorted by startedAt; anchorless history trails")
  assert.equal(mergeTerminalHistoryItems(merged, history, CAP_NOW + 7000), merged, "history merge is idempotent")
})

test("terminal capsule shows only while command runs, disappears immediately on end without accumulating completions", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  let items = reduceTerminalEvent([], capStart("live"), CAP_NOW)
  const running = terminalCapsuleView(items, CAP_NOW)
  assert.equal(running.kind, "running")
  assert.equal(running.count, 1)
  items = reduceTerminalEvent(items, capEnd("live"), CAP_NOW + 5000)
  const active = items.filter((item) => item.state === "running")
  assert.equal(active.length, 0, "finished entries do not enter capsule/window")
  assert.equal(visibleTerminalItems(active, CAP_NOW + 6000).length, 0)
  assert.equal(terminalCapsuleView(active, CAP_NOW + 6000), null)

})



test("terminal output tail: last 10 lines by default, expands to 200 lines (scrolls inside 240px)", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  assert.equal(TERMINAL_PREVIEW_LINES, 10)
  const lines = Array.from({ length: 26 }, (_, index) => `line ${index + 1}`)
  assert.deepEqual(terminalOutputWindow(lines, false), lines.slice(-10))
  assert.deepEqual(terminalOutputWindow(lines, true), lines)
  assert.deepEqual(terminalOutputWindow(lines.slice(-10), false), lines.slice(-10), "fewer than 10 lines shown as-is")

  const tail = tailTerminalOutput(Array.from({ length: 260 }, (_, index) => `line ${index + 1}`).join("\n"))
  assert.equal(tail.lines.length, 200)
  assert.equal(terminalOutputWindow(tail.lines, true).length, 200, "expanded view still caps at 200 lines")


})


test("terminal clock offset: calibrated on first frame startedAt/at, elapsed uses calibrated anchor, finished freezes at durationMs", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relayStart = capStart("clock", "npm test", { startedAt: CAP_NOW - 5000 })
  const offset = terminalClockOffset(relayStart, CAP_NOW)
  assert.equal(offset, 5000)
  const aligned = shiftTerminalEvent(relayStart, offset)
  assert.equal(aligned.startedAt, CAP_NOW, "event anchor shifted to local clock")
  assert.equal(relayStart.startedAt, CAP_NOW - 5000, "does not mutate original event")

  let items = reduceTerminalEvent([], aligned, CAP_NOW)
  assert.equal(items[0].startedAt, CAP_NOW, "elapsed ticker uses calibrated time")
  assert.equal(terminalElapsedMs(items[0], CAP_NOW + 1500), 1500)
  items = reduceTerminalEvent(
    items,
    shiftTerminalEvent(capEnd("clock", { startedAt: CAP_NOW - 5000, endedAt: CAP_NOW + 5000, wall_time_seconds: 5 }), offset),
    CAP_NOW + 1500,
  )
  assert.equal(items[0].durationMs, 5000)
  assert.equal(terminalElapsedMs(items[0], CAP_NOW + 999_999), 5000, "finished entry stops advancing with now")

  assert.equal(terminalClockOffset({ type: "tool_execution_start", at: CAP_NOW + 2000 }, CAP_NOW), -2000, "at takes precedence")
  assert.equal(terminalClockOffset({ type: "tool_execution_start" }, CAP_NOW), null, "does not fabricate offset without anchor")
  assert.equal(shiftTerminalEvent(relayStart, 0), relayStart, "zero offset preserves reference")

  const relay = source("../ui/src/relay/useRelay.ts")
  const terminals = source("../ui/src/relay/useRelayTerminals.ts")
  assert.match(terminals, /terminalClockOffset\(event, now\)/)
  assert.match(terminals, /terminalClockOffset\(frame, now\)/, "metadata frame can also calibrate first frame")
  assert.match(terminals, /shiftTerminalEvent\(/)
  assert.match(terminals, /terminalOffsetRef\.current = null/, "recalibrates after room switch reset")
  assert.match(relay, /case "tool_end_meta":[\s\S]{0,160}consumeToolEndMeta/)
  assert.match(terminals, /terminalEndMetaRef/, "metadata staged first")
  assert.match(terminals, /applyToolEndMeta\(next, \[meta\], now\)/, "merged after start/end")
  assert.match(relay, /terminalHistoryItems\(transcriptRef\.current\.items/)
  assert.match(
    relay,
    /dispatch\(\{ type: "append", messages, settled \}\)[\s\S]{0,160}terminalHistoryPendingRef\.current = true/,
    "rebuilds history after incremental snapshot lands (tool blocks from disconnect window + staged metadata)",
  )
})


test("terminal capsule formatting: m:ss / h:mm:ss, middle ellipsis, compact 99+", () => {
  assert.equal(formatCapsuleElapsed(0), "0:00")
  assert.equal(formatCapsuleElapsed(65_000), "1:05")
  assert.equal(formatCapsuleElapsed(3_665_000), "1:01:05")
  assert.equal(middleEllipsis("abcdefghij", 5).startsWith("ab"), true)
  assert.equal(middleEllipsis("abcdefghij", 5).endsWith("ij"), true)
  assert.equal(compactCapsuleCount(100), "99+")
  assert.equal(compactCapsuleCount(3), "3")
  assert.equal(TERMINAL_UPDATE_FLUSH_MS, 250)
})

const agentFrame = (agents) => ({ type: "agent_state", agents })
const agent = (over = {}) => ({
  id: "a1",
  seq: 1,
  name: "Reviewer",
  description: "Review changes",
  task: "Inspect relay cache",
  status: "running",
  startedAt: CAP_NOW,
  ...over,
})

test("agent_state fixture: full-frame replace, bad frame keeps previous, dirty entries skipped, depth>1 ignored", () => {
  assert.deepEqual(parseAgentStateEvent(agentFrame([])), [])
  assert.equal(parseAgentStateEvent({ type: "agent_state" }), null, "missing agents is a bad frame")
  assert.equal(parseAgentStateEvent({ type: "agent_state", agents: "bad" }), null)
  assert.equal(parseAgentStateEvent({ type: "agent_state", agents: [{ id: "x", status: "doing" }] }), null, "all-dirty frame does not clear")

  let state = [agent()]
  state = agentStateAfterEvent(state, { type: "agent_state" })
  assert.equal(state.length, 1, "bad frame keeps previous")
  state = agentStateAfterEvent(state, { type: "agent_state", agents: [] })
  assert.deepEqual(state, [], "empty array clears")

  const parsed = parseAgentStateEvent(
    agentFrame([
      agent({ id: "a1", seq: 3, name: "" }),
      agent({ id: "a1", seq: 4 }),
      agent({ id: "deep", depth: 2 }),
      agent({ id: "bad", status: "doing" }),
      agent({ id: "a2", status: "failed", error: "boom\nmore" }),
    ]),
  )
  assert.equal(parsed.length, 2, "duplicate id, depth>1, invalid status skipped")
  assert.equal(parsed[0].name, "Agent 3", "missing name falls back to Agent {seq}")
  assert.equal(parsed[1].status, "failed")
})

test("Working capsule: queued+running count, ✓/✕ summary, done 30s, hidden when empty", () => {
  const items = [
    agent({ id: "a1", status: "running" }),
    agent({ id: "a2", status: "queued", startedAt: null }),
    agent({ id: "a3", status: "succeeded", endedAt: CAP_NOW + 2000 }),
    agent({ id: "a4", status: "failed", endedAt: CAP_NOW + 3000, error: "exit 2" }),
  ]
  let view = workingCapsuleView(items, CAP_NOW + 4000)
  assert.equal(view.kind, "working")
  assert.equal(view.count, 2, "queued counts as active")
  assert.equal(view.succeeded, 1)
  assert.equal(view.failed, 1)
  assert.equal(agentDisplayStatus("queued"), "running", "phase 1 renders queued as running")
  assert.equal(agentActivityLine(items[3]), "exit 2", "failed item activity line uses first line of error")

  assert.equal(workingCapsuleView([], CAP_NOW), null, "not rendered or fabricated without agent_state")

  const doneItems = [
    agent({ id: "a1", status: "succeeded", endedAt: CAP_NOW + 1000 }),
    agent({ id: "a2", status: "succeeded", endedAt: CAP_NOW + 2000 }),
  ]
  view = workingCapsuleView(doneItems, CAP_NOW + 2000 + 29_999)
  assert.equal(view.kind, "done")
  assert.equal(view.count, 2)
  assert.equal(view.glyph, "success")
  assert.equal(workingCapsuleView(doneItems, CAP_NOW + 2000 + 30_001), null, "disappears after 30s")
  assert.equal(visibleAgentItems(doneItems, CAP_NOW + 2000 + 30_001).length, 0)
  assert.equal(visibleAgentItems([...doneItems, agent({ id: "run" })], CAP_NOW + 999_999).length, 3, "history retained while active entry exists")

  const failedDone = workingCapsuleView([agent({ id: "f", status: "failed", endedAt: CAP_NOW + 1000 })], CAP_NOW + 1000)
  assert.equal(failedDone.glyph, "failure")
  assert.equal(failedDone.failed, 1)
})

test("capsule wiring: useRelay consumes tool triple-frame and agent_state, ComposerCard mounts below task card/above textarea", () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
  const relay = source("../ui/src/relay/useRelay.ts")
  const terminals = source("../ui/src/relay/useRelayTerminals.ts")

  assert.match(terminals, /const \[terminalItems, setTerminalItems\] = useState<TerminalItem\[\]>\(\[\]\)/)
  const startAt = relay.indexOf('case "tool_execution_start":')
  const updateAt = relay.indexOf('case "tool_execution_update":')
  assert.ok(startAt > 0 && updateAt > startAt, "tool frames split by start/update/end")
  assert.ok(relay.indexOf("applyTerminalEventNow(event as TerminalEvent)", startAt) > startAt, "start reduces immediately")
  assert.match(relay, /scheduleTerminalUpdate\(event as TerminalEvent\)/, "update uses coalescing queue")
  assert.match(terminals, /setTimeout\(\(\) => \{[\s\S]{0,200}?TERMINAL_UPDATE_FLUSH_MS\)/, "update flushes every 250ms")
  assert.ok(relay.indexOf("applyTerminalEventNow(event as TerminalEvent)", updateAt) > updateAt, "end reduces immediately")
  assert.match(relay, /case "agent_settled"[\s\S]{0,500}settleTerminalsNow\(\)/, "settled fallback")
  assert.match(relay, /case "agent_state":[\s\S]{0,200}setAgentState\(\(current\) => agentStateAfterEvent\(current, event\)\)/)
  assert.match(relay, /event\.type === "agent_start"[\s\S]{0,160}setAgentState\(\(current\) => \(current\.some\(agentIsActive\) \? current : \[\]\)\)/, "Working done state persists until next turn starts")
  assert.match(relay, /\n\s+terminalItems,\n/)
  assert.match(relay, /\n\s+agentState,\n/)
  assert.match(relay, /resetTerminals\(\)[\s\S]{0,100}setAgentState\(\[\]\)/, "clears capsule data on room switch/clearRoom")
})

/* ---- P2: tree jump summarize option + file-level ops for unloaded sessions ---- */

test("tree jump mode: defaults to direct; summarize:true only when explicitly chosen", () => {
  assert.equal(DEFAULT_TREE_JUMP_MODE, "direct", "defaults to pi spec: no summary")
  assert.deepEqual(TREE_JUMP_MODES.map((mode) => mode.id), ["direct", "summarize"])
  assert.deepEqual(TREE_JUMP_MODES.map((mode) => mode.label), ["Jump directly", "Jump and summarize"])
  assert.deepEqual(treeJumpArgs("direct", "leaf-1"), { targetId: "leaf-1" });
  assert.deepEqual(treeJumpArgs("summarize", "leaf-1"), { targetId: "leaf-1", summarize: true });

})

test("inactive session reads and mutations have separate, closed and path-free contracts", async () => {
  const { isMutationFrame, isQueryFrame } = await import("../ui/src/relay/data/contract.generated.ts")
  const target = { accessRevision: "a".repeat(32), deviceId: "desk", sessionId: "entry", clearedAt: 0, fileRevision: "observed" }
  for (const [op, fields] of [["sessions.rename", { name: "Edited" }], ["sessions.fork", {}],
    ["sessions.delete", { requireTrash: true }], ["sessions.export", { format: "jsonl" }]]) {
    const params = { ...target, ...fields }
    const check = op === "sessions.export" ? isQueryFrame : isMutationFrame
    const base = op === "sessions.export" ? { type: "query" } : { type: "mutation", idempotencyKey: "x".repeat(32) }
    const valid = { ...base, op, params, id: "viewer-1" }
    assert.ok(check(valid))
    for (const patch of [{ sessionPath: "/not/accepted" }, { path: "/not/accepted" }, { fileRevision: null },
      { deviceId: undefined }, { sessionId: "" }, { clearedAt: undefined }, { accessRevision: undefined }, { accessRevision: "A".repeat(32) }]) {
      assert.equal(check({ ...valid, params: { ...params, ...patch } }), false)
    }
  }
})

test("CommandChannel: a resend transport failure is unknown after a successful send, never offline", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 1000, graceMs: 500 })
  ch.connected("boot1", true)
  const a = fakeSocket()
  ch.attach(a, plainRoom)
  const p = ch.command("r", "prompt", { cid: "test-3038", message: "one" })
  ch.disconnected()
  ch.attach({ readyState: 1, send() { throw new Error("connection lost") } })
  ch.connected("boot1", true)
  await assert.rejects(p, (e) => e.code === "result_unknown")
})

test("CommandChannel: a relay without safe lookup still refreshes reads but never repeats a write", async () => {
  const ch = new CommandChannel({ acceptTimeoutMs: 500, graceMs: 500 })
  ch.connected("old", false)
  const a = fakeSocket()
  ch.attach(a, plainRoom)
  const write = ch.command("r", "prompt", { cid: "test-3050", message: "one" }).catch((e) => e.code)
  const read = ch.command("r", "get_state", {})
  ch.disconnected()
  const b = fakeSocket()
  ch.attach(b, plainRoom)
  ch.connected("old", false)
  assert.deepEqual(b.sent.map(f => f.command), ["get_state"])
  ch.ack({ id: b.sent[0].id, ok: true, data: {} })
  await read
  assert.equal(await write, "result_unknown")
})

test("CommandChannel: repeated disconnect notifications cannot extend the same reconnect grace", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] })
  const ch = new CommandChannel({ acceptTimeoutMs: 100, graceMs: 50 })
  ch.attach(fakeSocket(), plainRoom)
  const p = ch.command("r", "prompt", { message: "test", cid: "test" }).catch(e => e.code)
  ch.disconnected()
  t.mock.timers.tick(40)
  ch.disconnected()
  t.mock.timers.tick(12)
  assert.equal(ch.size, 0)
  assert.equal(await p, "result_unknown")
})

test("CommandChannel uses the negotiated limit on complete UTF-8 frames including escapes and attachments", async () => {
  const ch = new CommandChannel()
  const ws = fakeSocket()
  ch.attach(ws, plainRoom)
  const images = [{ mimeType: "image/png", data: "a".repeat(180) }]
  const args = {message: '🌍中\n"\\'.repeat(20), cid: "abc", images}
  const encoded = JSON.stringify({type:"command",id:"c1_000000",room:"r",command:"prompt",args,dedupeKey:"c1_000000",expectedDeviceId:"pc",expectedAccountId:"admin",expectedClearedAt:0,expectedAccessRevision:"a".repeat(32)})
  const limit = Buffer.byteLength(encoded)
  assert.ok(limit>encoded.length)
  ch.connected("boot",true,limit-1)
  assert.equal(ch.acceptsMessage("r","prompt",args.message,"abc",images),false)
  assert.equal(ch.acceptsMessage("r","prompt",args.message,"abc"),true)
  assert.equal(ch.acceptsFrame(encoded),false)
  ch.connected("boot",true,limit)
  assert.equal(ch.acceptsFrame(encoded),true)
  assert.equal(ch.acceptsMessage("r","prompt",args.message,"abc",images),true)
  const p=ch.command("r","prompt",args)
  assert.equal(ws.sent.length,1)
  ch.ack({id:ws.sent[0].id,ok:true})
  await p
  for (const bad of [
    ch.command("r","set_session_name",{name:"a".repeat(limit)}),
    ch.command("r","prompt",{cid: "test-3097", message:"中".repeat(limit)}),
    ch.deviceCommand("dev","get_file",{path:"b".repeat(limit)},1000,"timeout"),
  ]) await assert.rejects(bad, e=>e.code==="payload_too_large" && e.retryable===false)
  assert.equal(ch.size,0)
  assert.equal(ws.sent.length,1)
  ch.connected("other",true,NaN)
  assert.equal(ch.acceptsFrame("a".repeat(262144)),true)
  assert.equal(ch.acceptsFrame("中".repeat(88000)),false)
})

test("an exact-fit write becoming too large in lookup mode is unknown and the retry is not transmitted", async () => {
  const ch=new CommandChannel()
  const ws=fakeSocket()
  ch.attach(ws, plainRoom)
  ch.connected("boot",true)
  const p=ch.command("r","prompt",{cid: "test-3112", message:"hi"}).catch(e=>e.code)
  const size=Buffer.byteLength(JSON.stringify(ws.sent[0]))
  ch.disconnected()
  ch.connected("boot",true,size)
  assert.equal(await p,"result_unknown")
  assert.equal(ws.sent.length,1)
})

test("standalone rooms allow live chats only, without making a registered offline device available", () => {
  const list = [room({ online:false }),room({ id:"s2", online:true })]
  const pending=devicesFromRoomList([],list)
  assert.equal(pending.length,1)
  assert.equal(pending[0].roomOnly,true)
  assert.equal(pending[0].online,true)
  assert.equal(pending[0].paired,false)
  assert.equal(composerGate({authed:true,deviceMode:true,devices:pending,selectedDeviceId:"d1",roomId:"s2",online:true}).canSend,true)
  assert.equal(devicesFromRoomList([], [list[0]])[0].online,false)
  const disconnected=devicesFromRoomList([dev(false)],list)
  assert.equal(disconnected[0].online,false)
  assert.equal(disconnected[0].roomOnly,undefined)
  assert.equal(devicesFromRoomList([dev(true)],list)[0].roomOnly,undefined)
})

test("a room reply belongs to the selection and cannot replace more recent field changes", async () => {
  const { createRoomReplyOrder } = await import("../ui/src/relay/roomReplies.ts")
  const order = createRoomReplyOrder()
  const first = order.start("get_state","a")
  const later = order.start("get_state","a")
  assert(!first("model","a"))
  assert(!later("name","b"))
  const select = order.start("set_model","a")
  assert(!later("model","a"))
  assert(later("name","a"))
  order.changed("thinking")
  assert(!later("thinking","a"))
  order.start("set_model","a")
  assert(!select("model","a"))
  order.reset()
  assert(!later("name","a"), "A -> B -> A is a new selection")
  assert(order.start("get_state","a")("model","a"))
})

test("an edit receipt can restore only its own complete pending text, regardless of frame order", async () => {
  const { confirmedQueueEdit } = await import("../ui/src/relay/remoteQueue.ts")
  const first = remoteQueueFixture.items[0]
  const text = "stored ".repeat(800) + "🌱"
  const row = { ...first, text: text.slice(0, 4000), truncated: true, textLen: text.length, textHash: "new" }
  const start = { rev: 10, items: [{ ...row, textHash: "old" }] }
  const response = { ok: true, rev: 11, item: row }
  const edit = (current, data = response) => confirmedQueueEdit(start, current, row.id, text, data)
  for (const current of [start, { rev: 11, items: [row] }, { rev: 13, items: [row, remoteQueueFixture.items[1]] }]) {
    const next = edit(current)
    assert.equal(next.text, text)
    assert.equal(next.truncated, false)
    assert.equal(next.cid, row.cid)
    assert.equal(current.items[0].text.length, 4000)
  }
  for (const change of [{ textHash: "newer" }, { cid: "elsewhere" }, { id: "removed" }, { status: "injected" }, { status: "failed" }]) {
    assert.equal(edit({ rev: 12, items: [{ ...row, ...change }] }), null)
  }
  assert.equal(edit({ rev: 0, items: [row] }), null)
  assert.equal(edit({ rev: 12, items: [] }), null)
  assert.equal(edit(start, { ...response, rev: start.rev }), null)
  for (const change of [{ id: "another" }, { textHash: undefined }, { textLen: 4100 }, { text: "different" }, { truncated: false }]) {
    assert.equal(edit(start, { ...response, item: { ...row, ...change } }), null)
  }
})

test("queue-sync cannot replace the original optimistic text with a clipped preview", () => {
  const text="x".repeat(4000)+" Read the full tail"
  const original=reduceTranscript(emptyTranscript(),{type:"echo",cid:"cid-clip",text})
  const next=reduceTranscript(original,{type:"queue-sync",items:[
    {id:"rq",segment:"steer",text:text.slice(0,4000),cid:"cid-clip",status:"pending",truncated:true,textLen:text.length},
  ]})
  assert.equal(next.items[0].text,text)
  assert.equal(next.items[0].status,"awaiting")
})

test("stream repair replaces only the live assistant body and cannot reopen settled turns", () => {
  const start = { type: "message-start", message: asst("a", { timestamp: 1000, stopReason: "pending", model: "original" }) }
  const replace = { type: "message-preview", message: asst("abcd", { timestamp: 1000, stopReason: "pending" }) }
  let s = reduce(emptyTranscript(), { type: "snapshot", messages: [user("question")] }, start)
  const key = s.liveKey
  assert.equal(reduce(s, { ...replace, message: asst("old", { timestamp: 500 }) }), s)
  s = reduce(s, replace, { type: "message-update", event: { type: "text_delta", contentIndex: 0, delta: "ef" } })
  assert.equal(s.liveKey, key)
  assert.equal(s.items.at(-1).model, "original")
  assert.deepEqual(kinds(s), ["user:question", "assistant:abcdef"])
  s = reduce(s, { type: "message-end", message: asst("done", { timestamp: 1000 }) })
  assert.equal(reduce(s, replace), s)
  assert.equal(s.liveKey, null)
  assert.deepEqual(kinds(s), ["user:question", "assistant:done"])
})

test("replaying a pending start with the same live timestamp does not leave a ghost bubble", () => {
  const first = asst("head", { timestamp: 500, stopReason: "pending" })
  const more = asst("head tail", { timestamp: 500, stopReason: "pending" })
  const s = reduce(emptyTranscript(), { type: "snapshot", messages: [first] }, { type: "message-start", message: more })
  assert.deepEqual(kinds(s), ["assistant:head tail"])
  assert.equal(s.items[0].key, s.liveKey)
})

test("only the requested launch in this directory and device can take the first message", () => {
  const launchId = "e1".repeat(16)
  const raw = { id: "mine", deviceId: "d1", online: true, cwd: "/work", launchId }
  const list = parseRooms([raw, { ...raw, id: "alt", launchId: "01".repeat(16), lastActivity: 9999 }])
  const watch = { kind: "cwd", key: "/work", seen: new Set(), launchId }
  const device = { id: "d1", platform: "linux" }
  assert.equal(findStartedRoom(watch, "d1", list, "linux")?.id, "mine")
  assert.equal(findStartedRoom(watch, "other", list, "linux"), null)
  assert.equal(findStartedRoom(watch, "d1", list.slice(1), "linux"), null)
  assert.equal(findStartedRoom({ ...watch, reportedRoomId: "alt" }, "d1", list, "linux"), null)
  assert.equal(reportedStartState(watch, device, "alt", list), "mismatch")
  assert.equal(reportedStartState(watch, device, "mine", list), "ready")
  assert.equal(parseRooms([{ ...raw, online: false }])[0].launchId, undefined)
  assert.equal(parseRooms([{ ...raw, launchId: "invalid" }])[0].launchId, undefined)
})

test("a terminal hint accepts only an exact generated tmux session", () => {
  assert.equal(tmuxCommand("pi-test-abcdefgh1234"), "tmux attach-session -t '=pi-test-abcdefgh1234'")
  for (const name of [null, {}, 1, "pi-test", "pi-abc-01234567890;", "pi-test-abcdefgh1234\n", "pi-" + "x".repeat(33) + "-abcdefgh1234"]) {
    assert.equal(tmuxCommand(name), undefined)
  }
})
