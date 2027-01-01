import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as turn } from "node:timers/promises"
import { rosterAccess, pruneRosterArchives, retiredCiphertexts } from "../ui/src/relay/rosterAccess.ts"
import { historyRevision, replacedRoomIds, retiredHistory } from "../ui/src/relay/data/sessionAccess.ts"
import { isCancelFrame, isQueryFrame, isRosterData } from "../ui/src/relay/data/contract.generated.ts"
import { SessionChecks } from "../ui/src/relay/data/sessionChecks.ts"
import { SessionLibrary } from "../ui/src/relay/data/sessionLibrary.ts"
import { SessionPreview } from "../ui/src/relay/sessionPreview.ts"
import { QueryClient } from "../ui/src/relay/data/queryClient.ts"
import { CommandChannel } from "../ui/src/relay/commands.ts"
import { RosterSync } from "../ui/src/relay/rosterSync.ts"
import { roomTarget, sameSession, sameTarget } from "../ui/src/relay/sessionTarget.ts"
import {
  EMPTY_OUTBOX, nextReplay, outboxOf, outboxReducer, parseOutbox, serializeOutbox,
} from "../ui/src/pi/model/outbox.ts"
import { sessionDraftKey } from "../ui/src/relay/drafts.ts"

const A = "a".repeat(32), B = "b".repeat(32), C = "c".repeat(32)
const desk = { id: "desk", accountId: "home", online: true, sessionAccess: "all", accessRevision: A }
const laptop = { ...desk, id: "laptop", accessRevision: "d".repeat(32) }
const limited = { ...desk, sessionAccess: "projects", accessRevision: B }
const owner = { relayId: "ws://127.0.0.1/", accountId: desk.accountId, loginId: "login" }
const target = { ...owner, deviceId: desk.id, accessRevision: A }
const revision = "z".repeat(16)
function roster(rosterRev, devices = [desk, laptop]) {
  const rooms = devices.map(device => ({
    id: device.id + "-room", deviceId: device.id, accountId: owner.accountId, online: true, busy: false, cwd: "/work",
  }))
  const inbox = rooms.map(room => ({ key: room.id + "-note", roomId: room.id, deviceId: room.deviceId }))
  return { rosterRev, devices, rooms, inbox, cleanupPending: false }
}
function transport(t, withdraw) {
  const sent = []
  const socket = { readyState: 1, send(payload) { sent.push(JSON.parse(payload)) } }
  const channel = new CommandChannel()
  const client = new QueryClient()
  client.connect(socket, channel, undefined, withdraw)
  t.after(() => { client.disconnect(); channel.dispose("done") })
  const receive = ({ id, op }, reply, type = "result") => client.receive(socket, { id, op, type, ...reply })
  const success = (frame, data, type) => receive(frame, { ok: true, data }, type)
  const failure = (frame, type) => receive(frame, { ok: false, error: {
    code: "access_changed", message: "Reload the shared projects", retryable: true, retryAfterMs: 5,
  } }, type)
  return { socket, channel, client, sent, success, failure }
}
function listOf(deviceId, name, start = 0) {
  return {
    kind: "page", deviceId, revision, sessions: [{
      id: "note-" + start, name, fileRevision: "v1", firstMessage: "", cwd: "/work", path: "/work/" + start + ".jsonl",
      parentSession: null, updatedAt: 10 - start, messageCount: 1, sizeBytes: 1, active: false, online: false,
    }], total: 3, truncated: start < 2, nextCursor: start === 2 ? null : revision + "." + (start + 1),
  }
}

test("history requires a complete grant, including an offline device and each projects-to-projects change", () => {
  const absent = { id: desk.id, online: true }
  assert.ok(isRosterData(roster(1, [absent])))
  assert.equal(historyRevision(absent), undefined)
  for (const device of [
    { ...absent, sessionAccess: "all" }, { ...absent, accessRevision: A },
    { ...desk, sessionAccess: "unrestricted" }, { ...desk, accessRevision: "a".repeat(31) },
    { ...desk, accessRevision: "A".repeat(32) },
  ]) {
    assert.equal(isRosterData(roster(2, [device])), false)
    assert.equal(historyRevision(device), undefined)
  }
  assert.equal(historyRevision({ ...desk, roomOnly: true }), undefined)
  assert.equal(historyRevision({ ...limited, online: false }), B)
  assert.equal(isQueryFrame({ type: "query", op: "usage.get", id: "u", params: { deviceId: desk.id } }), false)
  const before = [limited, laptop]
  assert.deepEqual(retiredHistory(before, [laptop, { ...limited, online: false }]), new Set())
  for (const device of [undefined, absent, desk, { ...limited, accessRevision: C }, { ...limited, accountId: "guest" }]) {
    assert.deepEqual(retiredHistory(before, [device, laptop].filter(Boolean)), new Set([desk.id]))
  }
})

test("lost roster push after a denial hides the old device immediately and stale repairs cannot resurrect it", async () => {
  let answer
  const requests = []
  const published = []
  const sync = new RosterSync((op, params, { signal }) => new Promise(resolve => {
    requests.push({ op, params, signal }); answer = resolve
  }), value => published.push(value), () => assert.fail("no disconnect"))
  const base = roster(1)
  sync.seed(base, owner.accountId)
  sync.withdraw(desk.id, B)
  assert.equal(requests.length, 0)
  sync.withdraw(desk.id, A)
  sync.withdraw(desk.id, A)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].op, "roster.get")
  assert.equal(published.length, 1)
  const masked = published[0]
  assert.deepEqual(masked.rooms, [base.rooms[1]])
  assert.deepEqual(masked.inbox, [base.inbox[1]])
  assert.equal(historyRevision(masked.devices[0]), undefined)
  assert.equal(masked.devices[1], laptop)
  assert.equal(base.devices[0], desk)
  answer(roster(2))
  await turn()
  assert.equal(historyRevision(published.at(-1).devices[0]), undefined)
  sync.receive({ type: "update", op: "roster", data: {
    kind: "changes", rosterRev: 3, baseRev: 2,
    devices: { upsert: [limited], removed: [] }, rooms: { upsert: [], removed: [base.rooms[0].id] },
    inbox: { upsert: [], removed: [base.inbox[0].key] },
  } })
  assert.equal(historyRevision(published.at(-1).devices[0]), B)
  assert.deepEqual(published.at(-1).rooms, [base.rooms[1]])
  sync.withdraw(desk.id, A)
  assert.equal(requests.length, 1)
  sync.dispose()
})

test("a pending continuation is cancelled on a grant change, and only that computer loses its page and cursor", async t => {
  const { sent, client, success } = transport(t)
  const library = new SessionLibrary(client.query)
  t.after(() => library.reset())
  const list = [desk, laptop]
  library.connect(owner, new Map())
  library.roster(list, laptop.id)
  success(sent.at(-1), listOf(laptop.id, "Independent"))
  await turn()
  const peer = library.snapshot().sessionsByDevice[laptop.id]
  assert.equal(peer[0].name, "Independent")
  library.roster(list, desk.id)
  success(sent.at(-1), listOf(desk.id, "Old"))
  await turn()
  library.more(desk.id)
  success(sent.at(-1), listOf(desk.id, "Older", 1))
  await turn()
  assert.equal(library.snapshot().sessionPages.desk.loaded, 2)
  library.more(desk.id)
  const pending = sent.at(-1)
  assert.equal(pending.params.cursor, revision + ".2")
  library.disconnect()
  client.retireHistory(desk.id)
  library.connect(owner, new Map())
  library.roster([limited, laptop], desk.id)
  const current = sent.find(frame => frame.params?.accessRevision === B)
  assert.ok(current)
  assert.deepEqual(current.params, { deviceId: desk.id, accessRevision: B, limit: 100 })
  assert.equal(library.snapshot().sessionPages.desk.loaded, 0)
  assert.equal(library.snapshot().sessionsByDevice.desk, undefined)
  assert.equal(library.snapshot().sessionsByDevice.laptop[0], peer[0])
  success(pending, listOf(desk.id, "Must remain hidden", 2))
  await turn()
  assert.equal(library.snapshot().sessionsByDevice.desk, undefined)
  success(current, listOf(desk.id, "Permitted"))
  await turn()
  assert.equal(library.snapshot().sessionsByDevice.desk[0].name, "Permitted")
  library.roster([laptop], laptop.id)
  assert.equal(library.snapshot().sessionsByDevice.desk, undefined)
  library.roster([{ ...desk, accessRevision: C }, laptop], desk.id)
  assert.deepEqual(sent.at(-1).params, { deviceId: desk.id, accessRevision: C, limit: 100 })
  assert.equal(library.snapshot().sessionsByDevice.desk, undefined)
})

test("denials retire active and queued readers, never dispatch a stale search and preserve another computer", async t => {
  const withdrawn = []
  const { sent, client, success, failure } = transport(t, (id, revision) => {
    withdrawn.push({ id, revision })
    client.retireHistory(id)
  })
  const jobs = []
  for (let i = 0; i < 9; i++) {
    jobs.push(assert.rejects(client.query("sessions.search", { deviceId: desk.id, query: "term " + i, accessRevision: A }), { code: "access_changed" }))
  }
  const other = client.query("usage.get", { deviceId: laptop.id, accessRevision: laptop.accessRevision })
  assert.equal(sent.length, 4)
  failure(sent[0])
  await Promise.all(jobs)
  const searches = sent.filter(frame => frame.op === "sessions.search")
  assert.equal(searches.filter(isQueryFrame).length, 4)
  assert.equal(searches.length, 7)
  assert.deepEqual(searches.filter(isCancelFrame).map(frame => frame.id), sent.slice(1, 4).map(frame => frame.id))
  assert.deepEqual(withdrawn, [{ id: desk.id, revision: A }])
  const request = sent.at(-1)
  assert.equal(request.op, "usage.get")
  success(request, { available: false, reason: "no_data", deviceId: laptop.id })
  assert.equal((await other).reason, "no_data")
  assert.equal(client.size, 0)
})

test("a denied preview update cancels a delayed decrypt and cannot publish an archive from the old grant", async t => {
  let unlock
  const pending = new Promise(resolve => { unlock = resolve })
  const withdrawn = []
  const { sent, client, success, failure } = transport(t, (...args) => withdrawn.push(args))
  const saved = []
  const states = []
  const preview = new SessionPreview(client.watchPreview, value => states.push(value))
  const target = { deviceId: desk.id, sessionId: "shared", accessRevision: A }
  const stop = preview.select({
    server: { accountId: owner.accountId }, target, current: () => true, decrypt: () => pending,
    store: (_, session) => saved.push(session),
  })
  const request = sent[0]
  const row = { deviceId: desk.id, sessionId: "shared", state: "ready", session: { id: "shared", messages: [], enc: 1, ct: "sealed" } }
  success(request, row)
  failure(request, "update")
  assert.deepEqual(withdrawn, [[desk.id, A]])
  assert.equal(states.at(-1).status.code, "access_changed")
  unlock({ id: "shared", messages: [{ role: "user", content: "Old" }] })
  success(request, row, "update")
  await turn()
  assert.deepEqual(saved, [])
  stop()
  assert.equal(sent.filter(msg => msg.type === "cancel").length, 1)
})

test("a hidden or unknown ID is never a deletion and a late previous-scope check cannot purge local text", async t => {
  const { sent, client, success } = transport(t)
  const applied = []
  const checks = new SessionChecks(client.query)
  t.after(() => checks.disconnect())
  checks.connect(async result => { applied.push(result); return true })
  checks.roster([{ id: desk.id }])
  checks.add([{ deviceId: desk.id, ids: ["hidden", "visible"] }])
  assert.equal(sent.length, 0)
  checks.roster([desk])
  const old = sent[0]
  assert.equal(old.params.accessRevision, A)
  checks.roster([limited])
  const stale = { deviceId: desk.id, accessRevision: A, removed: ["hidden"], restored: [], pending: [] }
  checks.receive({ type: "update", op: "sessions.check", data: stale }, () => true)
  success(old, stale)
  await turn()
  assert.deepEqual(applied, [])
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[1], { type: "cancel", op: old.op, id: old.id })
  const fresh = sent[2]
  assert.equal(fresh.params.accessRevision, B)
  success(fresh, { ...stale, accessRevision: B, removed: [], restored: [["visible", 8]] })
  await turn()
  assert.deepEqual(applied, [{ deviceId: desk.id, accessRevision: B, removed: [], restored: [["visible", 8]], pending: [] }])
  checks.roster([])
  checks.receive({ type: "update", op: "sessions.check", data: { ...stale, accessRevision: B } }, () => true)
  assert.equal(applied.length, 1)
})

test("drafts persist for a physical session while queued delivery requires a grant and explicit review after reauthorization", () => {
  const roomId = "same"
  const restored = { ...target, accessRevision: C }
  const original = { type: "enqueue", roomId, target, text: "Private text", at: 20, cid: "message_1", dedupeKey: "unique_1" }
  const state = parseOutbox(serializeOutbox(outboxReducer(EMPTY_OUTBOX, original)))
  assert.equal(sessionDraftKey(roomId, target), sessionDraftKey(roomId, restored))
  assert.ok(sameSession(target, restored))
  assert.equal(sameTarget(target, restored), false)
  assert.equal(nextReplay(state, roomId, target)?.text, original.text)
  assert.deepEqual(outboxOf(state, roomId, null), [])
  for (const owner of [{ deviceId: "laptop" }, { accountId: "another" }, { clearedAt: 5 }, { relayId: "new" }]) {
    assert.deepEqual(outboxOf(state, roomId, { ...target, ...owner }), [])
  }
  for (const revision of [null, B, C]) {
    const changed = { ...target, accessRevision: revision }
    assert.equal(nextReplay(state, roomId, changed), null)
    const item = outboxOf(state, roomId, changed)[0]
    assert.equal(item.status, "failed")
    assert.equal(item.unknown, true)
    assert.equal(item.text, original.text)
    const retry = { type: "retry", target: changed, roomId, cid: item.cid, nextCid: "message_2", nextDedupeKey: "unique_2" }
    assert.equal(outboxReducer(state, retry), state)
    const reviewed = outboxReducer(state, { ...retry, reviewed: true })
    if (revision) {
      assert.equal(nextReplay(reviewed, roomId, changed)?.cid, retry.nextCid)
      assert.equal(nextReplay(reviewed, roomId, target), null)
    } else assert.equal(reviewed, state)
  }
  const unbound = outboxReducer(EMPTY_OUTBOX, { ...original, target: undefined })
  assert.deepEqual(outboxOf(unbound, roomId, target), [])
  assert.equal(nextReplay(unbound, roomId, target), null)
  assert.equal(outboxOf(unbound, roomId)[0].text, original.text)
})

test("pending signatures and reconnect command lookups never carry an old grant to a new room", async t => {
  let release
  const held = new Promise(resolve => { release = resolve })
  const { socket, channel, sent } = transport(t)
  let version = A
  const current = () => roomTarget({ deviceId: desk.id, accountId: owner.accountId, accessRevision: version, enc: false }, "")
  channel.attach(socket, current, () => version)
  channel.connected("boot", true, undefined, async frame => { await held; return frame })
  const signed = channel.deviceCommand(desk.id, "set_prevent_sleep", {}, 2000, "late")
  const send = channel.command("shared", "prompt", { cid: "test-279", message: "first" })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].expectedAccessRevision, A)
  channel.disconnected()
  const unknown = assert.rejects(send, { code: "result_unknown" })
  version = B
  channel.attach(socket, current, () => version)
  channel.connected("boot", true)
  release()
  await Promise.all([unknown, assert.rejects(signed)])
  assert.equal(sent.length, 1)
  version = undefined
  const liveOnly = channel.command("shared", "prompt", { cid: "test-291", message: "only while online" })
  assert.equal(sent.length, 2)
  assert.equal(Object.hasOwn(sent[1], "expectedAccessRevision"), false)
  channel.disconnected()
  channel.attach(socket, current, () => version)
  channel.connected("boot", true)
  await assert.rejects(liveOnly, { code: "result_unknown" })
  assert.equal(sent.length, 2)
})

test("an address moving to another computer retires in-flight commands even outside the active editor", async t => {
  const peers = [
    { id: "copy", deviceId: "studio" }, { id: "same", deviceId: "studio" },
    { id: "gone", deviceId: "studio" }, { id: "restored", deviceId: "studio" },
  ]
  const changed = replacedRoomIds(peers, [
    { ...peers[0], deviceId: "laptop" }, peers[1], { ...peers[3], clearedAt: 8 },
  ])
  assert.deepEqual([...changed], ["copy", "gone", "restored"])
  const { channel, socket, sent } = transport(t)
  channel.attach(socket, () => ({ deviceId: "studio", accountId: "home", enc: false }))
  const prompt = channel.command("copy", "prompt", { cid: "test-312", message: "Only Studio" })
  const lookup = channel.command("gone", "get_state")
  const same = channel.command("same", "get_state")
  const [first, second, third] = sent
  channel.retireAccess(new Set(), changed)
  await assert.rejects(prompt, { code: "result_unknown" })
  await assert.rejects(lookup, { code: "access_changed" })
  assert.equal(channel.ack({ id: first.id, ok: true }), false)
  assert.equal(channel.ack({ id: second.id, ok: true }), false)
  assert.equal(channel.ack({ id: third.id, ok: true, data: "ok" }), true)
  assert.equal(await same, "ok")
})

test("a phone link resolves one row without changing the page and cannot restore a withdrawn or hidden target", async t => {
  const { sent, client, success } = transport(t)
  const library = new SessionLibrary(client.query)
  t.after(() => library.reset())
  library.connect(owner, new Map())
  library.roster([desk, laptop], desk.id)
  success(sent.at(-1), listOf(desk.id, "Visible page"))
  await turn()
  const initial = library.snapshot()
  const session = listOf(desk.id, "Earlier conversation", 2).sessions[0]
  const resolved = { deviceId: desk.id, revision, session }
  const lookup = () => library.locate(desk.id, session.id, new AbortController().signal)
  const pending = lookup()
  assert.equal(sent.at(-1).op, "sessions.get")
  assert.deepEqual(sent.at(-1).params, { deviceId: desk.id, sessionId: session.id, accessRevision: A })
  success(sent.at(-1), resolved)
  assert.deepEqual(await pending, { ...session, deviceId: desk.id, accessRevision: A })
  assert.equal(library.snapshot(), initial)
  const stale = lookup()
  const retired = sent.at(-1)
  library.roster([limited, laptop], desk.id)
  success(retired, resolved)
  await assert.rejects(stale, { name: "AbortError" })
  success(sent.at(-1), listOf(desk.id, "Shared project"))
  await turn()
  library.invalidate({ deviceId: desk.id, ids: [session.id] })
  const gone = lookup()
  assert.equal(sent.at(-1).params.accessRevision, B)
  success(sent.at(-1), resolved)
  assert.equal(await gone, null)
  const interrupted = lookup()
  const previous = sent.at(-1)
  library.disconnect()
  library.connect({ ...owner, loginId: "another-login" }, new Map())
  library.roster([limited, laptop], desk.id)
  success(previous, resolved)
  await assert.rejects(interrupted, { name: "AbortError" })
})

test("one withdrawal stops both device and room work without making another device's queued work stale", async t => {
  const { sent, channel, socket } = transport(t)
  channel.attach(socket, id => ({ deviceId: id === "gone" ? "desk" : "main", accountId: "home", enc: false }))
  const write = channel.command("gone", "prompt", { cid: "pending", message: "One request" })
  const read = channel.command("changed", "get_state")
  const other = channel.command("keep", "get_state")
  const [first, second, third] = sent
  const rejected = [
    assert.rejects(write, { code: "result_unknown" }),
    assert.rejects(read, { code: "access_changed" }),
  ]
  channel.retireAccess(new Set(["desk"]), new Set(["changed"]))
  await Promise.all(rejected)
  assert.equal(channel.ack({ id: first.id, ok: true }), false)
  assert.equal(channel.ack({ id: second.id, ok: true }), false)
  assert.equal(channel.ack({ id: third.id, ok: true, data: "kept" }), true)
  assert.equal(await other, "kept")
  assert.equal(sent.length, 3)
})

test("retiring several device searches in one step never starts the next withdrawn reader", async t => {
  const { sent, client, success } = transport(t)
  const retired = new Set(["desk", "studio"])
  const jobs = Array.from({ length: 10 }, (_, i) => assert.rejects(
    client.query("sessions.search", { deviceId: i % 2 ? "studio" : "desk", query: "read " + i, accessRevision: A }),
    { code: "access_changed" },
  ))
  const other = client.query("usage.get", { deviceId: "other", accessRevision: A })
  assert.equal(sent.length, 4)
  client.retireHistories(retired)
  await Promise.all(jobs)
  assert.equal(sent.length, 9)
  assert.equal(sent.filter(isQueryFrame).length, 5)
  assert.deepEqual(sent.filter(isCancelFrame).map(frame => frame.id), sent.slice(0, 4).map(frame => frame.id))
  assert.equal(sent[8].params.deviceId, "other")
  success(sent[8], { available: false, reason: "no_data", deviceId: "other" })
  assert.equal((await other).reason, "no_data")
  assert.equal(client.size, 0)
})

test("roster changes preserve archived and live copies on independent computers and retire only an obsolete generation", () => {
  const live = { id: "copy", deviceId: desk.id, accountId: owner.accountId, online: true, clearedAt: 20 }
  const lazy = { id: "copy", deviceId: laptop.id, clearedAt: 10, firstMessageEnc: "old-title" }
  const selected = { roomId: "", selectedDeviceId: desk.id, lazy, draft: null }
  const devices = [desk, laptop]
  const next = list => ({ list, nextDevices: devices, positions: new Map(list.map((room, at) => [room.id, at])) })
  const entries = new Map([
    ["desk\ncopy", { id: "copy", clearedAt: 20 }],
    ["laptop\ncopy", { id: "copy", clearedAt: 10 }],
    ["laptop\nother", { id: "other", clearedAt: 5 }],
  ])
  for (const list of [[], [live], [{ ...live, deviceId: laptop.id, clearedAt: 10 }], [{ ...live, deviceId: laptop.id, clearedAt: 9 }]]) {
    const change = rosterAccess([], devices, next(list), selected, false)
    assert.equal(change.withdrawn, false)
    assert.equal(change.replaced, null)
    assert.equal(pruneRosterArchives(entries, next(list), change.retired), false)
    assert.equal(entries.size, 3)
  }
  const replacement = next([{ ...live, deviceId: laptop.id }])
  const changed = rosterAccess([], devices, replacement, selected, false)
  assert.equal(changed.withdrawn, true)
  assert.deepEqual(changed.expired, new Set(["copy"]))
  assert.deepEqual(changed.replaced, lazy)
  assert.deepEqual(retiredCiphertexts(changed, [], {}, []), new Set(["old-title"]))
  assert.equal(pruneRosterArchives(entries, replacement, changed.retired), true)
  assert.deepEqual([...entries.keys()], ["desk\ncopy", "laptop\nother"])
  assert.equal(pruneRosterArchives(entries, next([]), new Set(["laptop"])), true)
  assert.deepEqual([...entries.keys()], ["desk\ncopy"])
})

test("a partial roster cannot confirm missing live ownership, while an authoritative history can", () => {
  const { devices, rooms } = roster(1)
  const [first, second] = rooms
  const selected = { roomId: first.id, selectedDeviceId: laptop.id, lazy: null, draft: target }
  const change = (list, limited = false, nextDevices = devices) =>
    rosterAccess(rooms, devices, { list, nextDevices }, selected, limited)
  assert.equal(change([second]).withdrawn, false)
  assert.equal(change([second], true).withdrawn, true)
  assert.equal(change([second], false, [laptop]).withdrawn, true)
  assert.equal(change([{ ...first, clearedAt: 25 }, second]).withdrawn, true)
  assert.equal(change([{ ...first, deviceId: laptop.id }, second]).withdrawn, true)
  assert.equal(change([second, first]).withdrawn, false)
  assert.equal(change([second, first]).current, first)
  assert.deepEqual(change([second, first]).expired, new Set())
  assert.deepEqual(change([{ ...first, online: false }, second]).expired, new Set())
})

test("removing a grant releases only titles and previews owned by the withdrawn device or room", () => {
  const { rooms, devices } = roster(1)
  rooms[0].firstMessageEnc = "old-room"
  rooms[0].waiting = [{ titleEnc: "old-waiting" }]
  rooms[0].waitingPrompt = { titleEnc: "old-prompt" }
  rooms[1].firstMessageEnc = "keep"
  const next = { list: rooms, nextDevices: [limited, laptop] }
  const selected = { roomId: rooms[1].id, selectedDeviceId: laptop.id, draft: null, lazy: null }
  const revoked = rosterAccess(rooms, devices, next, selected, false)
  assert.deepEqual(revoked.retired, new Set(["desk"]))
  assert.deepEqual(revoked.expired, new Set([rooms[0].id]))
  assert.equal(revoked.withdrawn, false)
  const texts = retiredCiphertexts(revoked, rooms, {
    desk: [{ firstMessageEnc: "old-list" }], laptop: [{ firstMessageEnc: "keep-list" }],
  }, [
    { deviceId: "desk", roomId: "inactive", titleEnc: "old-inbox" },
    { roomId: rooms[0].id, titleEnc: "old-note" },
    { roomId: rooms[1].id, titleEnc: "keep-note" },
  ])
  assert.deepEqual(texts, new Set(["old-room", "old-waiting", "old-prompt", "old-list", "old-inbox", "old-note"]))
})
