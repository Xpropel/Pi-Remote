import test, { describe } from "node:test"
import assert from "node:assert/strict"
import { calls, memberName, moduleSurface, nodes, sourceFile, ts } from "./helpers/ts-source.mjs"
import { webcrypto } from "node:crypto"

import { DEFERRED_EVENT_CAP } from "../ui/src/relay/relayTypes.ts"
import { decryptCtText, sealCtText, UNDECRYPTABLE_LABEL, UNDECRYPTABLE_TEXT } from "../ui/src/relay/contentDecrypt.ts"
import {
  acceptPendingFiles,
  acceptPendingImages,
  buildListedSession,
  capGrowingSet,
  clearConnectivity,
  clearNoticeCode,
  cwdLabel,
  filterSessionsMapByDeleted,
  hasNoticeCode,
  headerLine,
  isRecord,
  lostMessageFor,
  newDedupeKey,
  omitRecordKeyWhen,
  resolveLazySessionWithCache,
  resultText,
  roomGroups,
  upsertSortedSessionRow,
} from "../ui/src/relay/relayHelpers.ts"
import {
  applyDecryptedPreviewsToInbox,
  applyDecryptedPreviewsToRooms,
  applyDecryptedPreviewsToSessions,
  decryptArchiveSessionPayload,
  deferEventInEntry,
  deferSnapshotInEntry,
  eventHasContentEnvelope,
  eventHasSealedFields,
  extractStreamErrorDetail,
  isSealedArchiveSession,
  normalizeExtNotifyLevel,
  parseContentKeyGrantMsg,
  parseContentKeyRequestMsg,
  parseKeyMismatchFps,
  parseRemovedTurnKeys,
  parseSwitchCommandReply,
  patchRoomOffline,
  patchRoomWaiting,
  pickAutoSwitchRoom,
  toolExecutionEndPatch,
} from "../ui/src/relay/relayFrameParsers.ts"
import {
  createOrderedShellChain,
  decryptShellOpenBuffer,
  decryptShellOutputEvent,
  isEncryptedShellOutputEvent,
  sealShellInputArgs,
} from "../ui/src/relay/shellCrypto.ts"
import {
  SHELL_TOUCH_KEYS,
  SHELL_TOUCH_KEYS_AFTER_CTRL,
  SHELL_TOUCH_KEYS_BEFORE_CTRL,
  applyStickyCtrl,
  ctrlByteOf,
} from "../ui/src/relay/shellTouchKeys.ts"

const subtle = webcrypto.subtle

async function makeAesKey() {
  return subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"])
}

describe("relayHelpers pure utilities", () => {
  test("cwdLabel, roomGroups, and notice code helpers", () => {
    assert.equal(cwdLabel("/Users/alice/work/Pi-Remote/"), "Pi-Remote")
    assert.equal(cwdLabel("C:\\Users\\alice\\repo\\"), "repo")
    assert.equal(cwdLabel(""), "")

    const rooms = [
      { id: "r1", cwd: "/a/p1", online: true, busy: false, viewers: 1 },
      { id: "r2", cwd: "/a/p1", online: false, busy: false, viewers: 0 },
      { id: "r3", cwd: "", online: true, busy: false, viewers: 0 },
    ]
    const groups = roomGroups(rooms)
    assert.equal(groups.length, 2)
    assert.equal(groups[0][0], "/a/p1")
    assert.equal(groups[0][1].length, 2)
    assert.equal(groups[1][0], "")
    assert.equal(groups[1][1].length, 1)

    const notice = { text: "switching", tone: "warn", codes: ["connectivity", "progress"] }
    assert.equal(hasNoticeCode(notice, "connectivity"), true)
    assert.equal(hasNoticeCode(notice, "truncated"), false)
    assert.equal(clearNoticeCode(notice, "connectivity"), null)
    assert.equal(clearConnectivity(notice), null)
    const kept = { text: "other", tone: "warn", codes: ["truncated"] }
    assert.equal(clearConnectivity(kept), kept)
  })

  test("session row, attachment acceptance, and record/set helpers", () => {
    assert.match(lostMessageFor("compact"), /Compaction/)
    assert.match(lostMessageFor("regenerate"), /Regeneration/)
    assert.match(lostMessageFor("fork"), /session list/)
    assert.match(lostMessageFor("navigate_tree"), /current branch/)
    assert.match(lostMessageFor("prompt"), /message may have been delivered/)

    assert.equal(isRecord({ a: 1 }), true)
    assert.equal(isRecord([]), false)
    assert.equal(isRecord(null), false)
    assert.equal(resultText("hello"), "hello")
    assert.equal(resultText([{ type: "text", text: "ok" }]), "ok")
    assert.equal(resultText({ content: [{ type: "text", text: "nested" }] }), "nested")

    const s = new Set(["a", "b", "c", "d"])
    capGrowingSet(s, 2)
    assert.deepEqual([...s], ["c", "d"])
    assert.notEqual(newDedupeKey(), newDedupeKey())

    const sorted = upsertSortedSessionRow(
      [{ id: "a", path: "/a", name: "", firstMessage: "", cwd: "/", messageCount: 1, sizeBytes: 1, updatedAt: 50, active: false, online: false }],
      { id: "b", path: "/b", name: "", firstMessage: "", cwd: "/", messageCount: 1, sizeBytes: 1, updatedAt: 200, active: false, online: false },
    )
    assert.deepEqual(sorted.map((x) => x.id), ["b", "a"])

    const filtered = filterSessionsMapByDeleted({ d1: sorted }, new Map([["b", Date.now() + 60_000]]), "d1")
    assert.deepEqual(filtered.d1.map((x) => x.id), ["a"])

    const built = buildListedSession({ id: "a" }, sorted[1])
    assert.equal(built.path, "/a")
    const enriched = resolveLazySessionWithCache({ ...built, path: undefined, deviceId: "d1" }, { d1: sorted })
    assert.equal(enriched?.path, "/a")

    const imgs = acceptPendingImages([], [{ data: "AAAA", mimeType: "image/png" }, { data: "", mimeType: "image/png" }])
    assert.equal(imgs.length, 1)
    const files = acceptPendingFiles([{ path: "a.ts", name: "a.ts" }], [{ path: "a.ts", name: "a.ts" }, { path: "b.ts", name: "b.ts" }])
    assert.deepEqual(files.map((f) => f.path), ["b.ts"])

    const rec = { d1: 10, d2: 20 }
    assert.equal(omitRecordKeyWhen(rec, "d1", (v) => v === 99), rec)
    assert.deepEqual(omitRecordKeyWhen(rec, "d1", (v) => v === 10), { d2: 20 })

    const hl = headerLine(
      {
        lazySession: { id: "s1", deviceId: "d1", title: "t", cwd: "/w/proj", online: false, busy: false, viewers: 0, messageCount: 0, updatedAt: 0, openable: false },
        authed: true,
        everConnected: true,
        online: true,
        roomDown: false,
        busy: false,
        deviceMode: true,
        devices: [],
        rooms: [],
        selectedDevice: { id: "d1", name: "Mac", online: true, platform: "darwin", projects: [], browseRoots: [], paired: true, auth: "token", trash: true },
      },
      { id: "s1", cwd: "/w/proj", online: false, busy: false, viewers: 0 },
    )
    assert.equal(hl, "Pending load · proj · Mac")
  })
})

describe("relayFrameParsers pure frame normalizers", () => {
  test("detects content envelopes (including encrypted shell_output) and sealed dialog fields", () => {
    assert.equal(eventHasContentEnvelope({ type: "shell_output", enc: 1, ct: "abc" }), true)
    assert.equal(eventHasContentEnvelope({ type: "shell_output", data: "hi" }), false)
    assert.equal(eventHasSealedFields({ type: "dialog_open", titleEnc: { enc: 1, ct: "ct" } }), true)
    assert.equal(eventHasSealedFields({ type: "dialog_close", noteEnc: "ct" }), true)
    assert.equal(eventHasSealedFields({ type: "dialog_open", title: "plain" }), false)
  })

  test("decryptArchiveSessionPayload decrypts sealed archives and degrades honestly on wrong/missing key", async () => {
    const key = await makeAesKey()
    const otherKey = await makeAesKey()
    const payload = JSON.stringify({
      messages: [{ id: "m1", role: "user", text: "secret body", timestamp: 1000 }],
    })
    const ct = await sealCtText(key, payload, subtle)
    const firstCt = await sealCtText(key, "Hello encrypted world", subtle)
    assert.ok(ct && firstCt)

    const sealedSession = {
      id: "s-enc",
      cwd: "/proj",
      updatedAt: 1000,
      enc: 1,
      ct,
      firstMessage: { enc: 1, ct: firstCt },
      messages: [],
    }
    assert.equal(isSealedArchiveSession(sealedSession), true)

    const opened = await decryptArchiveSessionPayload(sealedSession, key, subtle)
    assert.equal(opened.firstMessage, "Hello encrypted world")
    assert.equal(opened.messages.length, 1)
    assert.equal(opened.messages[0].text, "secret body")

    const missingKey = await decryptArchiveSessionPayload(sealedSession, null, subtle)
    assert.equal(missingKey.firstMessage, UNDECRYPTABLE_LABEL)
    assert.equal(missingKey.messages[0].text, UNDECRYPTABLE_TEXT)

    const wrongKey = await decryptArchiveSessionPayload(sealedSession, otherKey, subtle)
    assert.equal(wrongKey.firstMessage, UNDECRYPTABLE_LABEL)
    assert.equal(wrongKey.messages[0].text, UNDECRYPTABLE_TEXT)
  })

  test("preview substitution preserves object identity when unchanged and updates encrypted entries", () => {
    const previews = new Map([
      ["ct-msg", "Decoded first msg"],
      ["ct-title", "Decoded dialog title"],
    ])
    const plainRoom = { id: "r-plain", cwd: "/p", online: true, busy: false, viewers: 0 }
    const encRoom = {
      id: "r-enc",
      cwd: "/p",
      online: true,
      busy: false,
      viewers: 0,
      firstMessageEnc: "ct-msg",
      waiting: [{ dialogId: "d1", kind: "confirm", title: "encrypted", titleEnc: "ct-title", startedAt: 1 }],
      waitingPrompt: { kind: "confirm", title: "encrypted", titleEnc: "ct-title", startedAt: 1 },
    }
    const nextRooms = applyDecryptedPreviewsToRooms([plainRoom, encRoom], previews)
    assert.equal(nextRooms[0], plainRoom)
    assert.equal(nextRooms[1].firstMessage, "Decoded first msg")
    assert.equal(nextRooms[1].waiting?.[0].title, "Decoded dialog title")
    assert.equal(nextRooms[1].waitingPrompt?.title, "Decoded dialog title")

    const inbox = [{ key: "k1", roomId: "r-enc", state: "waiting", title: "old", titleEnc: "ct-title", updatedAt: 1 }]
    const nextInbox = applyDecryptedPreviewsToInbox(inbox, previews)
    assert.equal(nextInbox[0].title, "Decoded dialog title")

    const sessions = { d1: [{ id: "s1", path: "/s1", name: "", firstMessage: "", firstMessageEnc: "ct-msg", cwd: "/p", messageCount: 1, sizeBytes: 1, updatedAt: 1, active: false, online: false }] }
    const nextSessions = applyDecryptedPreviewsToSessions(sessions, previews)
    assert.equal(nextSessions.d1[0].firstMessage, "Decoded first msg")
    assert.equal(applyDecryptedPreviewsToSessions(sessions, new Map()), sessions)
  })

  test("frame patchers, deferred queue capping, and reply parsers", () => {
    const sender = { from: "b".repeat(16), fromBoxPub: "bp1", accountId: "acc" }
    const blob = { nonce: "n".repeat(16), ct: "c".repeat(64) }
    const target = { to: "a".repeat(16), ...sender }
    assert.deepEqual(parseContentKeyGrantMsg({ ...target, ...blob }), { ...target, blob })
    assert.equal(parseContentKeyGrantMsg({ ...target, blob }), null)
    assert.equal(parseContentKeyGrantMsg({ ...target, ...blob, purpose: "rotation" }), null)
    assert.deepEqual(parseContentKeyRequestMsg(sender), { fromFp: sender.from, fromBoxPub: "bp1", account: "acc" })
    assert.equal(parseContentKeyRequestMsg({ ...sender, accountId: "" }), null)
    assert.equal(parseContentKeyRequestMsg({ ...sender, fromBoxPub: undefined, boxPub: "bp1" }), null)
    assert.deepEqual(parseKeyMismatchFps(["a", "b", 123]), ["a", "b"])
    assert.equal(parseKeyMismatchFps(["only-one"]), null)

    const r = { id: "r1", cwd: "/p", online: true, busy: true, viewers: 1 }
    assert.equal(patchRoomOffline([r], "r1")[0].online, false)
    assert.equal(patchRoomOffline([r], "r1")[0].busy, false)
    const w = patchRoomWaiting(
      [r],
      "r1",
      [{ dialogId: "d1", kind: "confirm", title: "Approve?", startedAt: 10 }],
      { kind: "confirm", title: "Approve?", startedAt: 10 },
    )
    assert.equal(w[0].waitingPrompt?.title, "Approve?")
    assert.equal(w[0].waiting?.[0].dialogId, "d1")

    assert.deepEqual(parseRemovedTurnKeys(["turn:r1:1000", "dialog:r1:d1", "turn:r2:2000"]), [
      { roomId: "r1", at: 1000 },
      { roomId: "r2", at: 2000 },
    ])

    const entry = { enc: true, keyInfo: null, status: null, keyWaiters: [], deferred: null, drainingDeferred: false }
    deferSnapshotInEntry(entry, { type: "snapshot", seq: 1 })
    const overflow = 25
    for (let i = 0; i < DEFERRED_EVENT_CAP + overflow; i++) deferEventInEntry(entry, { type: "room_event", seq: i })
    assert.equal(entry.deferred?.events.length, DEFERRED_EVENT_CAP)
    assert.equal(entry.deferred?.events[0].seq, 0)
    assert.equal(entry.deferred?.events[DEFERRED_EVENT_CAP - 1].seq, DEFERRED_EVENT_CAP - 1)

    const picked = pickAutoSwitchRoom({
      list: [
        { id: "r1", cwd: "/p", online: false, busy: false, viewers: 0 },
        { id: "r2", cwd: "/p", online: true, busy: false, viewers: 0 },
      ],
      devices: [],
      currentRoomId: "r1",
      cwd: "/p",
      pendingSwitch: false,
      expectedRoomId: "r2",
      previous: [],
    })
    assert.equal(picked?.room.id, "r2")

    assert.deepEqual(parseSwitchCommandReply({ sessionFile: "C:\\a\\b.jsonl", sessionId: "r2" }), {
      cancelled: false,
      nextFile: "C:/a/b.jsonl",
      nextRoomId: "r2",
    })
    assert.equal(parseSwitchCommandReply({ cancelled: true })?.cancelled, true)
    assert.equal(extractStreamErrorDetail({ errorMessage: "rate limited" }), "rate limited")
    assert.equal(normalizeExtNotifyLevel("error"), "error")
    assert.equal(normalizeExtNotifyLevel("unknown"), "info")
    const endPatch = toolExecutionEndPatch({ toolName: "bash", isError: true, result: "boom" })
    assert.equal(endPatch.state, "output-error")
    assert.equal(endPatch.errorText, "boom")
  })
})

describe("E2EE PTY shell crypto roundtrip & strict chunk ordering", () => {
  const room = "project-room"
  const keys = { shellId: "sh_0123456789ab", inputId: "b".repeat(32) }
  const part = { ...keys, seq: 42 }
  function output(key, data, seq = part.seq) {
    return sealCtText(key, JSON.stringify({ type: "shell.output", room, shellId: part.shellId, seq, data }), subtle)
  }

  test("shell inputs bind control bytes, ANSI escapes, and UTF-8 to their ordered destination", async () => {
    const rck = await makeAesKey()
    for (const data of ["ls -la\r", "\x03", "\x1b[A", "echo 你好 🚀\n"]) {
      const args = await sealShellInputArgs(rck, room, part, data, subtle)
      assert.ok(args)
      assert.deepEqual(args, { ...part, enc: 1, ct: args.ct })
      assert.deepEqual(JSON.parse(await decryptCtText(rck, args.ct, subtle)), { type: "shell.input", room, ...part, data })
    }
    assert.equal(await sealShellInputArgs(null, room, part, "secret", subtle), null)
    for (const extra of [{ shellId: "" }, { inputId: "" }, { seq: -1 }]) {
      assert.equal(await sealShellInputArgs(rck, room, { ...part, ...extra }, "secret", subtle), null)
    }
  })

  test("the initial shell buffer binds the stream, including an empty terminal", async () => {
    const rck = await makeAesKey()
    const wrongRck = await makeAesKey()
    for (const data of ["", "$ uname -a\r\nDarwin arm64\r\n"]) {
      const bufferEnc = await sealCtText(rck, JSON.stringify({ type: "shell.buffer", room, ...part, data }), subtle)
      const res = { ...part, enc: 1, buffer: "", bufferEnc }
      assert.deepEqual(await decryptShellOpenBuffer(rck, room, res, subtle), { ok: true, text: data })
      for (const change of [{ inputId: "c".repeat(32) }, { buffer: "leak" }, { bufferEnc: "" }, { seq: 5 }]) {
        assert.equal((await decryptShellOpenBuffer(rck, room, { ...res, ...change }, subtle)).ok, false)
      }
      assert.equal((await decryptShellOpenBuffer(rck, "other", res, subtle)).ok, false)
      assert.equal((await decryptShellOpenBuffer(null, room, res, subtle)).ok, false)
      assert.equal((await decryptShellOpenBuffer(wrongRck, room, res, subtle)).ok, false)
    }
    assert.deepEqual(await decryptShellOpenBuffer(null, room, { ...part, buffer: "plain" }, subtle), { ok: true, text: "plain" })
  })

  test("encrypted output rejects a wrong room, input envelope, mixed text or changed sequence", async () => {
    const rck = await makeAesKey()
    const wrongRck = await makeAesKey()
    const data = "\x1b[32mPASS\x1b[0m\r\n"
    const raw = { type: "shell_output", shellId: part.shellId, enc: 1, ct: await output(rck, data), seq: part.seq }
    const opened = await decryptShellOutputEvent(rck, room, raw, subtle)
    assert.equal(isEncryptedShellOutputEvent(raw), true)
    assert.equal(opened.drop, false)
    assert.equal(opened.failures, 0)
    assert.deepEqual(opened.event, { type: raw.type, shellId: part.shellId, data, seq: part.seq })
    const input = await sealShellInputArgs(rck, room, part, data, subtle)
    for (const [key, name, frame] of [
      [wrongRck, room, raw], [null, room, raw], [rck, "other", raw],
      [rck, room, { ...raw, data }], [rck, room, { ...raw, ct: input.ct }], [rck, room, { ...raw, seq: 77 }],
    ]) {
      const res = await decryptShellOutputEvent(key, name, frame, subtle)
      assert.equal(res.drop, true)
      assert.equal(res.failures, 1)
    }
    const plain = { type: "shell_output", shellId: "sh-1", data: "hello", seq: 7 }
    const pass = await decryptShellOutputEvent(null, room, plain, subtle)
    assert.equal(pass.event, plain)
    assert.equal(pass.drop, false)
  })

  test("createOrderedShellChain preserves strict FIFO order across inverted async decryption latencies", async () => {
    const rck = await makeAesKey()
    const chain = createOrderedShellChain()
    const chunks = [
      { seq: 1, text: "chunk-1 ", delayMs: 35 },
      { seq: 2, text: "chunk-2 ", delayMs: 5 },
      { seq: 3, text: "chunk-3 ", delayMs: 15 },
      { seq: 4, text: "chunk-4", delayMs: 1 },
    ]
    const sealed = await Promise.all(
      chunks.map(async (c) => ({
        ...c,
        raw: { type: "shell_output", shellId: part.shellId, enc: 1, ct: await output(rck, c.text, c.seq), seq: c.seq },
      })),
    )

    const delivered = []
    const tasks = sealed.map((item) =>
      chain.enqueue("room-a", async () => {
        await new Promise((r) => setTimeout(r, item.delayMs))
        const res = await decryptShellOutputEvent(rck, room, item.raw, subtle)
        if (!res.drop) delivered.push({ seq: res.event.seq, data: res.event.data })
      }),
    )
    // Also enqueue shell_exit right after output chunks — it MUST arrive last
    tasks.push(
      chain.enqueue("room-a", () => {
        delivered.push({ type: "shell_exit" })
      }),
    )

    await Promise.all(tasks)
    assert.deepEqual(delivered, [
      { seq: 1, data: "chunk-1 " },
      { seq: 2, data: "chunk-2 " },
      { seq: 3, data: "chunk-3 " },
      { seq: 4, data: "chunk-4" },
      { type: "shell_exit" },
    ])
    assert.equal(chain.hasPending("room-a"), false)
  })
})

describe("Mobile PTY touch accessory bar key sequences & sticky Ctrl", () => {
  test("includes all required terminal keys with exact byte/escape sequences", () => {
    const byId = new Map(SHELL_TOUCH_KEYS.map((k) => [k.id, k]))
    assert.equal(SHELL_TOUCH_KEYS_BEFORE_CTRL.map((k) => k.label).join(","), "Esc,Tab")
    assert.equal(byId.get("esc")?.data, "\x1b")
    assert.equal(byId.get("tab")?.data, "\t")
    assert.equal(byId.get("ctrl-c")?.data, "\x03")
    assert.equal(byId.get("ctrl-d")?.data, "\x04")
    assert.equal(byId.get("ctrl-l")?.data, "\x0c")
    assert.equal(byId.get("up")?.data, "\x1b[A")
    assert.equal(byId.get("down")?.data, "\x1b[B")
    assert.equal(byId.get("left")?.data, "\x1b[D")
    assert.equal(byId.get("right")?.data, "\x1b[C")
    assert.equal(byId.get("pipe")?.data, "|")
    assert.equal(byId.get("slash")?.data, "/")
    assert.equal(byId.get("tilde")?.data, "~")
    assert.equal(byId.get("dash")?.data, "-")
    assert.ok(SHELL_TOUCH_KEYS_AFTER_CTRL.length >= 11)
  })

  test("sticky Ctrl maps ASCII letters and symbols to control bytes and preserves trailing chars", () => {
    assert.equal(ctrlByteOf("c"), "\x03")
    assert.equal(ctrlByteOf("C"), "\x03")
    assert.equal(ctrlByteOf("d"), "\x04")
    assert.equal(ctrlByteOf("D"), "\x04")
    assert.equal(ctrlByteOf("z"), "\x1a")
    assert.equal(ctrlByteOf("l"), "\x0c")
    assert.equal(ctrlByteOf("r"), "\x12")
    assert.equal(ctrlByteOf("["), "\x1b")
    assert.equal(ctrlByteOf(" "), "\x00")
    assert.equal(ctrlByteOf("?"), "\x7f")
    assert.equal(ctrlByteOf("\u4e2d"), null)

    assert.deepEqual(applyStickyCtrl("c"), { out: "\x03", transformed: true })
    assert.deepEqual(applyStickyCtrl("d"), { out: "\x04", transformed: true })
    assert.deepEqual(applyStickyCtrl("lfoo"), { out: "\x0cfoo", transformed: true })
    assert.deepEqual(applyStickyCtrl("\u4f60\u597d"), { out: "\u4f60\u597d", transformed: false })
    assert.deepEqual(applyStickyCtrl(""), { out: "", transformed: false })
  })
})

describe("Modularization, export parity, E2EE shell wiring, and Vite 8 polish", () => {
  test("useRelay delegates to focused modules and preserves its type and value exports", () => {
    const relay = sourceFile("ui/src/relay/useRelay.ts")
    const { imports, exports } = moduleSurface(relay)
    for (const mod of [
      "./relayTypes",
      "./relayHelpers",
      "./relayFrameParsers",
      "./relaySocketHelpers",
      "./useRelayCrypto",
      "./useRelayShellCrypto",
      "./data/queryClient.ts",
      "./data/sessionLibrary.ts",
      "./relayActions.ts",
      "./useRelayTranscriptBatch",
      "./useRelaySwitchSync",
      "./useRelayDialogsAndSchedules",
      "./useRelaySessionOps",
      "./useRelayConnectionOps",
      "./useRelayAttachments",
      "./useRelayDrafts",
      "./useRelayOutbox",
      "./useRelayRemoteQueue",
    ]) {
      assert.ok(imports.has(mod), `useRelay must depend on ${mod}`)
    }

    for (const sym of [
      "Device",
      "ListedSession",
      "PendingStart",
      "RoomInfo",
      "SessionEntry",
      "RoomCryptoStatus",
      "SessionRecordInput",
      "UsageState",
      "TurnEnd",
      "ShellStreamEvent",
      "Relay",
    ]) assert.equal(exports.get(sym), "type", sym)
    for (const sym of [
      "composerGate",
      "cwdLabel",
      "headerLine",
      "roomGroups",
      "rosterActive",
      "roomTitle",
      "lastAssistantFailed",
      "lastAssistantMessageFailed",
      "lastAssistantMessageStopped",
      "useRelay",
    ]) assert.equal(exports.get(sym), "value", sym)
    assert.ok(calls(relay, "decryptShellOutputEvent").some(call =>
      call.arguments.map(memberName).join(",") === "key,roomId,rawEvent"))
    const fields = nodes(relay, ts.isShorthandPropertyAssignment).map(field => field.name.text)
    for (const field of ["encryptShellInput", "decryptShellText"]) assert.ok(fields.includes(field), field)
  })

  function jsxValue(file, name, expected) {
    const found = nodes(file, ts.isJsxAttribute).some(attribute => {
      if (attribute.name.text !== name || !attribute.initializer) return false
      if (ts.isStringLiteral(attribute.initializer)) return attribute.initializer.text === expected
      return ts.isJsxExpression(attribute.initializer) && memberName(attribute.initializer.expression) === expected
    })
    assert.ok(found, `Expected ${name} to use ${expected}`)
  }

  test("PiShellPane and PaneContainer wire E2EE shell, mobile touch bar, and i18n t() calls", () => {
    const pane = sourceFile("ui/src/components/pi/conversation/PiShellPane.tsx")
    for (const id of ["pi-shell-touch-bar", "pi-shell-key-ctrl", "pi-shell-key-paste"]) jsxValue(pane, "data-cw-id", id)
    jsxValue(pane, "aria-pressed", "ctrlArmed")
    jsxValue(pane, "onPointerDown", "preventBlur")
    const prevent = nodes(pane, ts.isVariableDeclaration).find(decl => memberName(decl.name) === "preventBlur")
    assert.ok(prevent && calls(prevent, "e.preventDefault").length)

    const commands = calls(pane, "runCommand")
    const open = commands.find(call => call.arguments[0]?.text === "shell_open")
    assert.ok(open && nodes(open, ts.isConditionalExpression).some(node =>
      memberName(node.condition) === "roomEncrypted" && ts.isObjectLiteralExpression(node.whenFalse) &&
      !node.whenFalse.properties.length && ts.isObjectLiteralExpression(node.whenTrue) &&
      node.whenTrue.properties.some(field => field.name?.text === "enc" && field.initializer?.text === "1")))
    assert.ok(calls(pane, "decryptor").some(call => ts.isAwaitExpression(call.parent) &&
      call.arguments.map(memberName).join(",") === "roomId,res"))
    assert.ok(nodes(pane, ts.isNewExpression).some(node => memberName(node.expression) === "ShellInputQueue"))
    assert.ok(commands.some(call => call.arguments[0]?.text === "shell_input" &&
      memberName(call.arguments[1]) === "args" && memberName(call.arguments[2]) === "roomId"))
    assert.ok(nodes(pane, ts.isPropertyAccessExpression).some(prop =>
      prop.questionDotToken && memberName(prop) === "navigator.clipboard.readText"))
    assert.ok(nodes(pane, ts.isCallExpression).some(call => call.expression.name?.text === "paste"))
    const translated = new Set(calls(pane, "t").map(call => call.arguments[0]?.text))
    for (const label of ["Session not loaded", "Device offline", "Starting shell…", "Send Ctrl+C", "Clear terminal", "Restart shell"]) {
      assert.ok(translated.has(label), `UI string should be wrapped in t(): ${label}`)
    }

    const container = sourceFile("ui/src/pi/containers/PaneContainer.tsx")
    jsxValue(container, "roomEncrypted", "roomEncrypted")
    jsxValue(container, "encryptShellInput", "relay.encryptShellInput")
    jsxValue(container, "decryptShellText", "relay.decryptShellText")
    assert.ok(calls(container, "shellAccessOf").some(call => {
      const binding = call.parent.name
      if (!binding || !ts.isObjectBindingPattern(binding)) return false
      const names = new Map(binding.elements.map(field => [field.propertyName?.text, field.name.text]))
      return names.get("available") === "showShell" && names.get("encrypted") === "roomEncrypted"
    }))
    const phone = sourceFile("ui/src/pi/containers/PhoneApp.tsx")
    assert.ok(calls(phone, "shellAccessOf").some(call => memberName(call.arguments[0]) === "relay" &&
      call.parent.name?.text === "available" && call.parent.parent.name?.text === "showShell"))
  })

  test("Vite uses import.meta.dirname and vendor groups without loading the session container on shortcut use", () => {
    const config = sourceFile("ui/vite.config.ts")
    assert.ok(nodes(config, ts.isPropertyAccessExpression).some(prop => memberName(prop) === "import.meta.dirname"))
    const identifiers = new Set(nodes(config, ts.isIdentifier).map(identifier => identifier.text))
    assert.ok(!identifiers.has("__dirname") && !identifiers.has("advancedChunks"))
    assert.ok(nodes(config, ts.isPropertyAssignment).some(prop =>
      prop.name.text === "codeSplitting" && ts.isObjectLiteralExpression(prop.initializer) &&
      prop.initializer.properties.some(field => field.name?.text === "groups" && memberName(field.initializer) === "VENDOR_GROUPS")))
    const shortcuts = sourceFile("ui/src/pi/hooks/usePiShortcuts.ts")
    const dynamic = nodes(shortcuts, ts.isCallExpression).filter(call => call.expression.kind === ts.SyntaxKind.ImportKeyword)
    assert.ok(!dynamic.some(call => call.arguments[0]?.text === "@/pi/containers/NewSessionContainer"))
  })
})

test("automatic session replacements must come from the original device even when working directories match", () => {
  const input = {
    list: [{id:"other",cwd:"/work",deviceId:"other",online:true}],
    deviceId:"original",devices:[],currentRoomId:"old",cwd:"/work",
    pendingSwitch:false,expectedRoomId:null,previous:[],
  }
  assert.deepEqual(pickAutoSwitchRoom(input),{kind:"none"})
  const next={id:"new",cwd:"/work",deviceId:"original",online:true}
  assert.deepEqual(pickAutoSwitchRoom({...input,list:[...input.list,next]}),{kind:"switch",room:next})
})

test("automatic session replacement needs one newly live peer or the precise command result", () => {
  const host = { cwd: "/work", deviceId: "computer", online: true }
  const next = { ...host, id: "next" }
  const second = { ...host, id: "second" }
  const base = { currentRoomId: "active", cwd: "/work", deviceId: "computer", devices: [],
    list: [next], pendingSwitch: false, expectedRoomId: null, previous: [] }
  for (const list of [[next, second], [second, next]]) {
    assert.deepEqual(pickAutoSwitchRoom({ ...base, list }), { kind: "ambiguous" })
    assert.deepEqual(pickAutoSwitchRoom({ ...base, list, pendingSwitch: true }), { kind: "wait-offline" })
    assert.deepEqual(pickAutoSwitchRoom({ ...base, list, pendingSwitch: true, expectedRoomId: "next" }), { kind: "switch", room: next })
  }
  assert.deepEqual(pickAutoSwitchRoom({ ...base, previous: [next] }), { kind: "existing" })
  assert.deepEqual(pickAutoSwitchRoom({ ...base, previous: [{ ...next, online: false }] }), { kind: "switch", room: next })
  assert.deepEqual(pickAutoSwitchRoom({ ...base, pendingSwitch: true }), { kind: "wait-offline" })
  assert.deepEqual(pickAutoSwitchRoom({ ...base, expectedRoomId: "other" }), { kind: "wait-offline" })
})

test("interactive shell visibility follows one unambiguous live copy and its protection status", async () => {
  const { shellAccessOf } = await import("../ui/src/pi/model/shellAccess.ts")
  const sealed = { id: "chat", deviceId: "laptop", enc: true }
  const plain = { id: "chat", deviceId: "desktop", enc: false }
  const session = { rooms: [plain, sealed], roomId: "chat", selectedDeviceId: "laptop" }
  assert.deepEqual(shellAccessOf(session), { available: false, encrypted: true })
  assert.deepEqual(shellAccessOf({ ...session, roomCryptoStatus: "ready" }), { available: true, encrypted: true })
  assert.equal(shellAccessOf({ ...session, roomCryptoStatus: "waiting" }).available, false)
  assert.deepEqual(shellAccessOf({ ...session, selectedDeviceId: "desktop" }), { available: true, encrypted: false })
  for (const selectedDeviceId of ["missing", null]) {
    assert.equal(shellAccessOf({ ...session, selectedDeviceId }).available, false)
  }
  assert.equal(shellAccessOf({ ...session, rooms: [{ ...sealed, enc: undefined }] }).available, false)
  assert.equal(shellAccessOf({ ...session, rooms: [{ ...sealed, previewOnly: true }], roomCryptoStatus: "ready" }).available, false)
  assert.equal(shellAccessOf({ ...session, lazySession: plain }).available, false)
})
