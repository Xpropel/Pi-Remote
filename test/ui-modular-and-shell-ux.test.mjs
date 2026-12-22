import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import { webcrypto } from "node:crypto"

import { DEFERRED_EVENT_CAP } from "../ui/src/relay/relayTypes.ts"
import { decryptCtText, sealCtText, UNDECRYPTABLE_LABEL, UNDECRYPTABLE_TEXT } from "../ui/src/relay/contentDecrypt.ts"
import {
  acceptPendingFiles,
  acceptPendingImages,
  applySessionRenameToList,
  buildListedSession,
  capGrowingSet,
  clearConnectivity,
  clearNoticeCode,
  cwdLabel,
  filterSessionsMapByDeleted,
  forkedSessionRow,
  hasNoticeCode,
  headerLine,
  isRecord,
  lostMessageFor,
  newDedupeKey,
  omitRecordKeyWhen,
  resolveLazySessionWithCache,
  resultText,
  roomGroups,
  sessionFileRow,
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
  parsePairCreateReply,
  parseRemovedTurnKeys,
  parseRenameFileReply,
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
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8")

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

    const row = sessionFileRow({ id: "s1", path: "/p/s1.jsonl", name: "alpha", cwd: "/p", updatedAt: 100 })
    assert.equal(row?.id, "s1")
    assert.equal(row?.name, "alpha")
    assert.equal(sessionFileRow({ id: "", path: "/p" }), null)

    const forked = forkedSessionRow({ deviceId: "d1", session: { id: "s2", path: "/p/s2.jsonl", cwd: "/p", name: "branch" } })
    assert.equal(forked?.id, "s2")
    assert.equal(forked?.deviceId, "d1")
    assert.equal(forked?.title, "branch")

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

    const renamed = applySessionRenameToList(sorted, "a", "/a", "renamed", "darwin", 999)
    assert.equal(renamed.find((x) => x.id === "a")?.name, "renamed")
    assert.equal(renamed.find((x) => x.id === "a")?.updatedAt, 999)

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
    const grant = parseContentKeyGrantMsg({ to: "t1", from: "fp1", boxPub: "bp1", accountId: "acc", nonce: "n1", ct: "c1" })
    assert.deepEqual(grant, { to: "t1", from: "fp1", fromBoxPub: "bp1", accountId: "acc", blob: { nonce: "n1", ct: "c1" } })
    assert.deepEqual(parseContentKeyRequestMsg({ from: "fp2", fromBoxPub: "pub", accountId: "" }, "default"), {
      fromFp: "fp2",
      fromBoxPub: "pub",
      account: "default",
    })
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

    const entry = { enc: true, keyInfo: null, status: null, keyWaiters: [], ackRequested: false, deferred: null, drainingDeferred: false }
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
      expectedSessionFile: null,
      knownRoomIds: new Set(["r1"]),
    })
    assert.equal(picked?.room.id, "r2")

    assert.deepEqual(parseSwitchCommandReply({ sessionFile: "C:\\a\\b.jsonl", sessionId: "r2" }), {
      cancelled: false,
      nextFile: "C:/a/b.jsonl",
      nextRoomId: "r2",
    })
    assert.equal(parseSwitchCommandReply({ cancelled: true })?.cancelled, true)
    assert.equal(parseRenameFileReply({ name: "new-name", id: "s1" }, "fallback").actual, "new-name")
    assert.equal(parsePairCreateReply({ code: "123456", expiresAt: 5000 })?.code, "123456")
    assert.equal(extractStreamErrorDetail({ errorMessage: "rate limited" }), "rate limited")
    assert.equal(normalizeExtNotifyLevel("error"), "error")
    assert.equal(normalizeExtNotifyLevel("unknown"), "info")
    const endPatch = toolExecutionEndPatch({ toolName: "bash", isError: true, result: "boom" })
    assert.equal(endPatch.state, "output-error")
    assert.equal(endPatch.errorText, "boom")
  })
})

describe("E2EE PTY shell crypto roundtrip & strict chunk ordering", () => {
  test("sealShellInputArgs seals control bytes, ANSI escapes, and UTF-8 with no plaintext data", async () => {
    const rck = await makeAesKey()
    const samples = ["ls -la\r", "\x03", "\x1b[A", "echo \u4f60\u597d \u{1F680}\n"]
    for (const sample of samples) {
      const args = await sealShellInputArgs(rck, "sh-1", sample, subtle)
      assert.ok(args)
      assert.equal(args.shellId, "sh-1")
      assert.equal(args.enc, 1)
      assert.equal("data" in args, false, "must never include plaintext data field")
      const opened = await decryptCtText(rck, args.ct, subtle)
      assert.equal(opened, sample)
    }
    // Fail-closed when key or shellId is missing
    assert.equal(await sealShellInputArgs(null, "sh-1", "secret", subtle), null)
    assert.equal(await sealShellInputArgs(rck, "", "secret", subtle), null)
  })

  test("decryptShellOpenBuffer decrypts bufferEnc, allows empty encrypted buffer, and fails closed on bad key/ct", async () => {
    const rck = await makeAesKey()
    const wrongRck = await makeAesKey()
    const scrollback = "$ uname -a\r\nDarwin arm64\r\n"
    const bufferEnc = await sealCtText(rck, scrollback, subtle)

    const ok = await decryptShellOpenBuffer(rck, { enc: 1, bufferEnc }, subtle)
    assert.deepEqual(ok, { ok: true, text: scrollback })

    const emptyEnc = await decryptShellOpenBuffer(rck, { enc: 1, bufferEnc: "" }, subtle)
    assert.deepEqual(emptyEnc, { ok: true, text: "" })

    const noKey = await decryptShellOpenBuffer(null, { enc: 1, bufferEnc }, subtle)
    assert.equal(noKey.ok, false)

    const badKey = await decryptShellOpenBuffer(wrongRck, { enc: 1, bufferEnc }, subtle)
    assert.equal(badKey.ok, false)

    const plain = await decryptShellOpenBuffer(null, { buffer: "plain scrollback" }, subtle)
    assert.deepEqual(plain, { ok: true, text: "plain scrollback" })
  })

  test("decryptShellOutputEvent decrypts encrypted output, preserves seq, and drops corrupt frames", async () => {
    const rck = await makeAesKey()
    const wrongRck = await makeAesKey()
    const ct = await sealCtText(rck, "\x1b[32mPASS\x1b[0m\r\n", subtle)
    const raw = { type: "shell_output", shellId: "sh-1", enc: 1, ct, seq: 42 }

    assert.equal(isEncryptedShellOutputEvent(raw), true)
    const opened = await decryptShellOutputEvent(rck, raw, subtle)
    assert.equal(opened.drop, false)
    assert.equal(opened.failures, 0)
    assert.equal(opened.event.data, "\x1b[32mPASS\x1b[0m\r\n")
    assert.equal(opened.event.seq, 42)
    assert.equal("ct" in opened.event, false)
    assert.equal("enc" in opened.event, false)

    const corrupt = await decryptShellOutputEvent(wrongRck, raw, subtle)
    assert.equal(corrupt.drop, true)
    assert.equal(corrupt.failures, 1)

    const missingKey = await decryptShellOutputEvent(null, raw, subtle)
    assert.equal(missingKey.drop, true)
    assert.equal(missingKey.failures, 1)

    const plain = { type: "shell_output", shellId: "sh-1", data: "hello", seq: 7 }
    const pass = await decryptShellOutputEvent(rck, plain, subtle)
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
        raw: { type: "shell_output", shellId: "sh-1", enc: 1, ct: await sealCtText(rck, c.text, subtle), seq: c.seq },
      })),
    )

    const delivered = []
    const tasks = sealed.map((item) =>
      chain.enqueue("room-a", async () => {
        await new Promise((r) => setTimeout(r, item.delayMs))
        const res = await decryptShellOutputEvent(rck, item.raw, subtle)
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
  test("useRelay.ts is modularized (>1,500 lines cut) and re-exports every previous public symbol", () => {
    const src = read("ui/src/relay/useRelay.ts")
    const lineCount = src.split("\n").length
    assert.ok(lineCount < 5100, `expected useRelay.ts < 5100 lines (down from 6535), got ${lineCount}`)

    for (const mod of [
      "./relayTypes",
      "./relayHelpers",
      "./relayFrameParsers",
      "./relaySocketHelpers",
      "./useRelayCrypto",
      "./useRelayShellCrypto",
      "./useRelayUsage",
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
      assert.ok(src.includes(`from "${mod}"`), `useRelay.ts should import ${mod}`)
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
      "composerGate",
      "cwdLabel",
      "forkedSessionRow",
      "headerLine",
      "roomGroups",
      "rosterActive",
      "roomTitle",
      "lastAssistantFailed",
      "lastAssistantMessageFailed",
      "lastAssistantMessageStopped",
      "useRelay",
    ]) {
      assert.match(src, new RegExp(`export\\b[^\\n]*\\b${sym}\\b`), `useRelay.ts must still export ${sym}`)
    }
    assert.match(src, /decryptShellOutputEvent\(key, rawEvent\)/)
    assert.match(src, /encryptShellInput/)
    assert.match(src, /decryptShellText/)
  })

  test("PiShellPane and PaneContainer wire E2EE shell, mobile touch bar, and i18n t() calls", () => {
    const pane = read("ui/src/components/pi/conversation/PiShellPane.tsx")
    assert.match(pane, /data-cw-id="pi-shell-touch-bar"/)
    assert.match(pane, /data-cw-id="pi-shell-key-ctrl"/)
    assert.match(pane, /data-cw-id="pi-shell-key-paste"/)
    assert.match(pane, /aria-pressed=\{ctrlArmed\}/)
    assert.match(pane, /onPointerDown=\{preventBlur\}/)
    assert.match(pane, /e\.preventDefault\(\)/)
    assert.match(pane, /roomEncrypted \? \{ enc: 1 \} : \{\}/)
    assert.match(pane, /res\.bufferEnc/)
    assert.match(pane, /runCommand\("shell_input", \{ shellId: sid, enc: 1, ct \}\)/)
    assert.match(pane, /navigator\.clipboard\?\.readText/)
    assert.match(pane, /paste/i)
    // User-facing strings are wrapped in t() under English-first i18n
    for (const label of ["Session not loaded", "Device offline", "Starting shell…", "Send Ctrl+C", "Clear terminal", "Restart shell"]) {
      assert.equal(pane.includes(`t("${label}")`), true, `UI string should be wrapped in t(): ${label}`)
    }

    const container = read("ui/src/pi/containers/PaneContainer.tsx")
    assert.match(container, /roomEncrypted=\{roomEncrypted\}/)
    assert.match(container, /encryptShellInput=\{relay\.encryptShellInput\}/)
    assert.match(container, /decryptShellText=\{relay\.decryptShellText\}/)
    assert.match(container, /!roomEncrypted \|\| relay\.roomCryptoStatus === "ready"/)
  })

  test("Vite 8 config uses import.meta.dirname and codeSplitting, and usePiShortcuts removes ineffective dynamic import", () => {
    const viteCfg = read("ui/vite.config.ts")
    assert.match(viteCfg, /import\.meta\.dirname/)
    assert.equal(viteCfg.includes("__dirname"), false)
    assert.match(viteCfg, /codeSplitting:\s*\{\s*groups:\s*VENDOR_GROUPS\s*\}/)
    assert.equal(viteCfg.includes("advancedChunks"), false)

    const shortcuts = read("ui/src/pi/hooks/usePiShortcuts.ts")
    assert.equal(shortcuts.includes("import(\"@/pi/containers/NewSessionContainer\")"), false)
  })
})

test("automatic session replacements must come from the original device even when working directories match", () => {
  const input = {
    list: [{id:"other",cwd:"/work",deviceId:"other",online:true}],
    deviceId:"original",devices:[],currentRoomId:"old",cwd:"/work",
    pendingSwitch:false,expectedRoomId:null,expectedSessionFile:null,knownRoomIds:new Set(["old"]),
  }
  assert.deepEqual(pickAutoSwitchRoom(input),{kind:"none"})
  const next={id:"new",cwd:"/work",deviceId:"original",online:true}
  assert.deepEqual(pickAutoSwitchRoom({...input,list:[...input.list,next]}),{kind:"switch",room:next})
})
