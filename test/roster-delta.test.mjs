import { createRosterProjection } from "../ui/src/relay/rosterProjection.ts"
import { hiddenKey } from "../ui/src/relay/deletedSessions.ts"
import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as nextTurn } from "node:timers/promises"
import { RosterPublisher } from "../relay/roster.js"
import { RosterSync, applyRosterUpdate, validRoster } from "../ui/src/relay/rosterSync.ts"
import { isUpdateFrame, isResultFrame } from "../protocol/personal.mts"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"
import { authRoster } from "./helpers/observe-roster.cjs"

const roster = msg => msg.type === "update" && msg.op === "roster"
const update = data => ({ type: "update", op: "roster", data })

test("real roster deltas are pruned before diffing and a lost revision is repaired with one read", async t => {
  const { relay, populate, close, connect } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(16)
  populate(rows, 16)
  populate([{ id: "hidden", name: "unrelated" }], 1, "remote", "other")
  const current = await connect(["room.inbox", "session.cleanup", "room.activity"])
  const limited = await connect()
  const initial = authRoster(current.auth)
  assert.equal(initial.rooms.length, rows.length)
  assert.equal(initial.cleanupPending, false)
  assert.ok(initial.rosterRev > 0 && limited.auth.rosterRev > 0)
  const first = relay.rooms.peek(rows[0].id)
  first.busy = true
  first.lastEvent = { type: "agent_start", at: 2345 }
  relay.rooms.broadcastRoomList()
  const a = await current.next(roster), b = await limited.next(roster)
  assert.ok(isUpdateFrame(a) && isUpdateFrame(b))
  assert.equal(a.data.kind, "changes")
  assert.equal(a.data.baseRev, initial.rosterRev)
  assert.equal(a.data.rooms.upsert.length, 1)
  assert.deepEqual(a.data.rooms.upsert[0].lastEvent, first.lastEvent)
  assert.ok(!("devices" in a.data))
  assert.equal(b.data.kind, "changes")
  assert.ok(!("lastEvent" in b.data.rooms.upsert[0]))
  const merged = applyRosterUpdate(initial, a.data)
  assert.doesNotMatch(JSON.stringify(merged), /unrelated|hidden/)
  relay.rooms.broadcastRoomList()
  await nextTurn()
  const explicit = await current.call("roster.get")
  assert.ok(explicit.rosterRev > merged.rosterRev)
  assert.deepEqual(merged, { ...explicit, rosterRev: merged.rosterRev })
  assert.ok(!current.messages.some(roster))
  const responses = []
  const repairs = []
  const sync = new RosterSync((op, params) => {
    const job = current.call(op, params)
    repairs.push(job)
    return job
  }, data => responses.push(data), () => assert.fail("repair failed"))
  sync.seed(explicit, current.auth.accountId)
  t.after(() => sync.dispose())
  first.busy = false
  relay.rooms.broadcastRoomList()
  const missing = await current.next(roster)
  assert.equal(missing.data.kind, "changes")
  relay.rooms.map.delete(rows[2].id)
  first.label = "Updated"
  relay.rooms.broadcastRoomList()
  const after = await current.next(roster)
  assert.deepEqual(after.data.rooms.removed, [rows[2].id])
  assert.equal(applyRosterUpdate(explicit, after.data), null)
  sync.receive(after)
  sync.receive(after)
  assert.equal(repairs.length, 1)
  await repairs[0]
  assert.equal(responses.length, 1)
  const restored = responses[0]
  assert.equal(restored.rooms.length, rows.length - 1)
  assert.equal(restored.rooms[0].label, "Updated")
  assert.equal(restored.rooms[0].busy, false)
  first.busy = true
  relay.rooms.broadcastRoomList()
  const resumed = await current.next(roster)
  assert.equal(resumed.data.baseRev, restored.rosterRev)
  assert.equal(sync.receive(resumed), true)
  assert.equal(responses.at(-1).rooms[0].busy, true)
  // A missed final update is visible on heartbeat, even if no more
  // changes occur. A late old delta cannot reopen an already closed gap.
  first.busy = false
  relay.rooms.broadcastRoomList()
  const final = await current.next(roster)
  current.send({ type: "ping" })
  const pong = await current.next(m => m.type === "pong")
  assert.equal(pong.rosterRev, final.data.rosterRev)
  sync.receive(pong)
  assert.equal(repairs.length, 2)
  await repairs[1]
  assert.equal(responses.at(-1).rooms[0].busy, false)
  sync.receive(resumed)
  assert.equal(repairs.length, 2)
})

function socket() {
  const frames = []
  return { readyState: 1, _state: { accountId: "admin" }, send: data => frames.push(JSON.parse(data)), frames }
}
const room = id => ({ id, accountId: "admin", deviceId: "pc", busy: false, online: true, cwd: "/work", label: "n".repeat(60) })
function initial() {
  return {
    rooms: Array.from({ length: 20 }, (_, i) => ({ ...room("r" + i), nested: { busy: false } })),
    devices: [{ id: "pc", online: true }, { id: "mobile", online: false }],
    inbox: [{ key: "reminder", title: "Reply" }],
    cleanupPending: false,
  }
}

test("every revision equals a fresh projection after nested edits, moves, insertions and deletions", () => {
  const wire = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  const a = socket(), b = socket(), c = socket()
  const clients = [a, b, c]
  const frame = initial()
  let previous
  function compare() {
    wire.publish(clients, frame)
    const msg = a.frames.shift()
    assert.deepEqual(msg, b.frames.shift())
    assert.deepEqual(msg, c.frames.shift())
    assert.ok(isUpdateFrame(msg))
    previous = applyRosterUpdate(previous, msg.data)
    assert.ok(validRoster(previous, "admin"))
    assert.deepEqual(previous, { ...frame, rosterRev: msg.data.rosterRev })
    return msg.data
  }
  assert.equal(compare().kind, "snapshot")
  const initialBytes = wire.bytes
  frame.rooms[3].nested.busy = true
  frame.devices.reverse()
  frame.inbox.unshift({ key: "__proto__", title: "new" })
  frame.cleanupPending = true
  const patch = compare()
  assert.equal(patch.kind, "changes")
  assert.deepEqual(patch.devices.order, ["mobile", "pc"])
  assert.deepEqual(patch.inbox.order, ["__proto__", "reminder"])
  assert.equal(patch.rooms.upsert.length, 1)
  assert.ok(!patch.rooms.order)
  frame.devices.push({ id: "desk", online: false })
  frame.inbox.length = 0
  frame.cleanupPending = false
  const append = compare()
  assert.equal(append.kind, "changes")
  assert.ok(!append.devices.order)
  assert.deepEqual(append.inbox.removed, ["__proto__", "reminder"])
  for (let i = 1; i <= 1000; i++) {
    frame.rooms.unshift(room("add-" + i))
    frame.rooms.splice(1 + i % 20, 1)
    if (i % 3 === 0) frame.rooms.reverse()
    if (i % 4 === 0) frame.devices.push(frame.devices.shift())
    if (i % 7 === 0) frame.inbox = [{ key: "alert-" + i, title: "Open" }]
    compare()
  }
  assert.ok(wire.bytes > 0 && wire.bytes < 2 * initialBytes)
  wire.forget(a)
  wire.forget(b)
  assert.ok(wire.bytes > 0)
  wire.forget(c)
  assert.equal(wire.bytes, 0)
})

test("invalid content rolls back every collection, triggers a single repair and keeps newer data", async () => {
  for (const invalid of [
    { baseRev: 10 }, { cleanupPending: "false" },
    { devices: { upsert: [], removed: ["absent"] } },
    { devices: { upsert: [{ id: "pc", online: true }, { id: "pc", online: true }], removed: [] } },
    { devices: { upsert: [], removed: [], order: ["pc", "pc"] } },
    { devices: { upsert: [], removed: [], order: ["pc", "other"] } },
    { inbox: { upsert: [{ key: "reminder" }], removed: ["reminder"] } },
    { rooms: [] }, { rooms: { upsert: [{ ...room("r2"), accountId: "another" }], removed: [] } },
  ]) {
    const base = { ...initial(), rosterRev: 12 }
    let resyncs = 0
    const responses = []
    const sync = new RosterSync(async () => {
      resyncs++
      return { ...base, rosterRev: 14 }
    }, value => responses.push(value), assert.fail)
    sync.seed(base, "admin")
    const delta = { kind: "changes", baseRev: 12, rosterRev: 14, rooms: { upsert: [], removed: ["r5"] } }
    assert.equal(sync.receive(update({ ...delta, ...invalid })), true)
    assert.equal(sync.receive(update({ ...delta, ...invalid })), true)
    assert.equal(resyncs, 1)
    assert.deepEqual(responses, [])
    assert.equal(base.rooms.length, 20)
    await nextTurn()
    assert.equal(responses[0].rooms.length, 20)
    sync.receive(update({ ...delta, baseRev: 14, rosterRev: 15 }))
    assert.equal(responses[1].rooms.length, 19)
    assert.equal(responses[1].devices, base.devices)
    sync.dispose()
  }
})

test("low memory and a failed send cannot leave hidden baselines or cause loss of the next update", () => {
  const frame = initial(), client = socket()
  const small = new RosterPublisher({ viewerMaxBufferBytes: 65536 }, 120)
  small.publish([client], frame)
  assert.equal(client.frames.shift().data.kind, "snapshot")
  assert.equal(small.bytes, 0)
  const wire = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  wire.publish([client], frame)
  const baseline = client.frames.shift().data
  assert.ok(baseline.rosterRev)
  wire.publish([client], frame)
  assert.equal(client.frames.length, 0)
  wire.publish([client], frame, { id: "reload", op: "roster.get" })
  assert.ok(isResultFrame(client.frames.shift()))
  const previous = client.send
  client.send = () => { throw new Error("transport failed") }
  frame.rooms[0].id = "changed"
  wire.publish([client], frame)
  assert.equal(wire.bytes, 0)
  client.send = previous
  wire.publish([client], frame)
  assert.equal(client.frames.shift().data.kind, "snapshot")
  assert.equal(applyRosterUpdate({ ...baseline, transportLimited: true }, {
    kind: "changes", baseRev: baseline.rosterRev, rosterRev: 50,
  }), null)
})

test("an overdue repair cannot supersede a newer snapshot and cancellation releases the pending read", async () => {
  const requests = [], applied = []
  const sync = new RosterSync((op, params, options) => new Promise(resolve => {
    requests.push({ op, params, options, resolve })
  }), data => applied.push(data.rosterRev), assert.fail)
  sync.seed({ ...initial(), rosterRev: 1 }, "admin")
  sync.receive(update({ kind: "changes", rosterRev: 3, baseRev: 2 }))
  sync.receive({ type: "pong", rosterRev: 4 })
  assert.equal(requests.length, 1)
  sync.receive(update({ kind: "snapshot", rosterRev: 5, ...initial() }))
  assert.equal(requests[0].options.signal.aborted, true)
  requests[0].resolve({ ...initial(), rosterRev: 4 })
  await nextTurn()
  assert.deepEqual(applied, [5])
  sync.receive({ type: "pong", rosterRev: 6 })
  assert.equal(requests.length, 2)
  sync.dispose()
  assert.equal(requests[1].options.signal.aborted, true)
})

test("a later pong invalidates an older roster repair even without another push", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const replies = [], applied = []
  const sync = new RosterSync(() => new Promise(resolve => replies.push(resolve)),
    state => applied.push(state.rosterRev), assert.fail)
  t.after(() => sync.dispose())
  sync.seed({ ...initial(), rosterRev: 1 }, "admin")
  sync.receive({ type: "pong", rosterRev: 3 })
  sync.receive({ type: "pong", rosterRev: 8 })
  sync.receive({ type: "pong", rosterRev: 5 })
  assert.equal(replies.length, 1)
  replies[0]({ ...initial(), rosterRev: 4 })
  await nextTurn()
  assert.deepEqual(applied, [], "revision four cannot close a known gap to eight")
  t.mock.timers.tick(300)
  assert.equal(replies.length, 2)
  replies[1]({ ...initial(), rosterRev: 8 })
  await nextTurn()
  assert.deepEqual(applied, [8])
  sync.receive({ type: "pong", rosterRev: 8 })
  assert.equal(replies.length, 2)
})

test("a one-row roster update retains the rest of its already-checked base", () => {
  let reads = 0
  const base = { ...initial(), rosterRev: 12 }
  base.rooms[15] = { ...base.rooms[15], get busy() { reads++; return false } }
  const applied = []
  const sync = new RosterSync(assert.fail, state => applied.push(state), assert.fail)
  sync.seed(base, "admin")
  reads = 0
  const next = (n, patch) => sync.receive(update({ kind: "changes", rosterRev: n, baseRev: n - 1, ...patch }))
  next(13, { rooms: { upsert: [{ ...room("r1"), busy: true }], removed: [] } })
  next(14, { devices: { upsert: [{ id: "pc", online: false }], removed: [] } })
  next(15, { rooms: { upsert: [], removed: [] }, cleanupPending: true })
  assert.equal(applied.length, 3)
  assert.equal(reads, 0, "no redundant schema walk over unchanged sessions")
  assert.notEqual(applied[0].rooms, base.rooms)
  assert.equal(applied[0].rooms[1].busy, true)
  assert.equal(base.rooms[1].busy, false)
  assert.equal(applied[0].rooms[15], base.rooms[15])
  assert.equal(applied[2].rooms, applied[0].rooms)
  assert.equal(applied[2].inbox, base.inbox)
  const appended = { ...room("extra"), online: false }
  next(16, { rooms: { upsert: [appended], removed: [] } })
  next(17, { rooms: { upsert: [], removed: ["r1"] } })
  assert.equal(applied[3].rooms.length, 21)
  assert.equal(applied[4].rooms.at(-1), appended)
  assert.equal(applied[4].rooms[1].id, "r2")
  sync.dispose()
})

test("foreign and duplicate rows cannot enter a roster through a snapshot or a single-row change", async () => {
  const base = { ...initial(), rosterRev: 1 }
  const snapshot = { ...base, kind: "snapshot", rosterRev: 2 }
  for (const payload of [
    { ...snapshot, devices: [{ ...base.devices[0], accountId: "other" }] },
    { ...snapshot, rooms: [base.rooms[0], base.rooms[0]] },
    { ...snapshot, inbox: [...base.inbox, ...base.inbox] },
    { ...snapshot, devices: [...base.devices, ...base.devices] },
    { kind: "changes", baseRev: 1, rosterRev: 2, devices: {
      removed: [], upsert: [{ ...base.devices[0], accountId: "other" }],
    } },
    { kind: "changes", baseRev: 1, rosterRev: 2, rooms: {
      removed: [], upsert: [{ ...base.rooms[0], accountId: "other" }],
    } },
  ]) {
    const applied = []
    const sync = new RosterSync(async () => ({ ...base, rosterRev: 3 }), state => applied.push(state), assert.fail)
    sync.seed(base, "admin")
    sync.receive(update(payload))
    assert.deepEqual(applied, [])
    await nextTurn()
    assert.deepEqual(applied.map(state => state.rosterRev), [3])
    sync.dispose()
  }
})

test("a queued repair timer from an earlier login cannot run against a replacement roster", async t => {
  const callbacks = []
  t.mock.method(globalThis, "setTimeout", fn => { callbacks.push(fn); return 1 })
  t.mock.method(globalThis, "clearTimeout", () => {})
  const applied = [], requests = []
  const sync = new RosterSync(async () => {
    requests.push(true)
    if (requests.length < 3) throw new Error("temporary failure")
    return { ...initial(), rosterRev: 9 }
  }, row => applied.push(row.rosterRev), assert.fail)
  t.after(() => sync.dispose())
  sync.seed({ ...initial(), rosterRev: 1 }, "admin")
  sync.refresh()
  await nextTurn()
  assert.equal(callbacks.length, 1)
  sync.seed({ ...initial(), rosterRev: 7 }, "admin")
  sync.refresh()
  await nextTurn()
  assert.equal(callbacks.length, 2)
  callbacks[0]()
  await nextTurn()
  assert.equal(requests.length, 2)
  assert.deepEqual(applied, [])
  callbacks[1]()
  await nextTurn()
  assert.equal(requests.length, 3)
  assert.deepEqual(applied, [9])
})

function exampleView() {
  const owner = { relayId: "a".repeat(32), accountId: "private" }
  const device = Object.freeze({
    id: "alpha", name: "Laptop", online: true, sessionAccess: "projects", accessRevision: "b".repeat(32),
  })
  const room = (id, online) => Object.freeze({ id, accountId: owner.accountId, deviceId: device.id, online, busy: false, cwd: "/demo" })
  const live = room("live", true), past = room("past", false)
  const notice = Object.freeze({ key: "notice", roomId: past.id, accountId: owner.accountId, deviceId: device.id,
    kind: "done", subkind: "turn", at: 1, title: "Reply" })
  const wire = { rooms: [live, past], devices: [device], inbox: [notice], rosterRev: 1, cleanupPending: false }
  assert(validRoster(wire, owner.accountId))
  return { owner, device, live, past, notice, wire }
}

test("a one-room update preserves all untouched projections, without modifying the wire or the previous view", () => {
  const { wire, device, live, past, owner } = exampleView()
  const project = createRosterProjection()
  const present = data => project(data, owner, new Set(), null, () => false)
  const before = present(wire)
  const change = { ...live, busy: true }
  const update = applyRosterUpdate(wire, { kind: "changes", baseRev: 1, rosterRev: 2, rooms: { upsert: [change], removed: [] } })
  const next = present(update)
  assert.notEqual(next.list, before.list)
  assert.notEqual(next.list[0], before.list[0])
  assert.equal(next.list[1], before.list[1])
  assert.equal(next.nextDevices, before.nextDevices)
  assert.equal(next.entries, before.entries)
  assert.equal(next.list[0].busy, true)
  assert.equal(before.list[0].busy, false)
  assert.equal(next.nextDevices[0].accountId, owner.accountId)
  assert.equal(next.list[0].accessRevision, device.accessRevision)
  assert.equal(device.accountId, undefined)
  assert.equal(past.accessRevision, undefined)
  const metadata = present({ ...update, cleanupPending: true })
  assert.equal(metadata.list, next.list)
  assert.equal(metadata.entries, next.entries)
  assert.equal(metadata.nextDevices, next.nextDevices)
  assert.equal(next.rawRooms, update.rooms)
})

test("reusing wire rows respects grant changes, hidden and purged sessions, online exceptions and the open room", () => {
  const { wire, device, past, owner } = exampleView()
  const project = createRosterProjection()
  const hidden = new Set()
  let removed = false
  const present = (row, open = null) => project({ ...wire, devices: [row] }, owner, hidden, open, () => removed)
  const first = present(device)
  hidden.add(hiddenKey(past.id, { ...owner, deviceId: device.id }))
  hidden.add("live")
  assert.deepEqual(present(device).rawRooms.map(row => row.id), ["live"])
  assert.equal(present(device, past.id).list.length, 2)
  removed = true
  assert.equal(present(device, past.id).list.length, 1)
  hidden.clear()
  removed = false
  const blocked = present({ id: device.id, online: true })
  assert.equal(blocked.list.length, 1)
  assert.equal(blocked.entries.length, 0)
  assert.equal(blocked.list[0].accessRevision, undefined)
  const granted = present({ ...device, accessRevision: "c".repeat(32) })
  assert.equal(granted.list.length, 2)
  assert.equal(granted.entries.length, 1)
  assert.notEqual(granted.list[0], first.list[0])
  assert.notEqual(granted.list[1], first.list[1])
  assert.equal(first.list[0].accessRevision, device.accessRevision)
  assert.equal(granted.list[0].accessRevision, "c".repeat(32))
  assert.equal(blocked.list[0].accessRevision, undefined)
})

test("a placeholder never authorizes history and a fresh connection cannot reuse another view's rows", () => {
  const { wire, device, owner, live, past, notice } = exampleView()
  const view = createRosterProjection()
  const read = (project, value, scope = owner) => project(value, scope, new Set(), null, () => false)
  const initial = read(view, wire)
  const restricted = read(view, { ...wire, devices: [] })
  assert(restricted.nextDevices[0].roomOnly)
  assert(restricted.nextDevices[0].online)
  assert.equal(restricted.nextDevices[0].accountId, owner.accountId)
  assert.deepEqual(restricted.rawRooms, [live])
  assert.equal(restricted.entries.length, 0)
  const inactive = read(view, { ...wire, devices: [], rooms: [past] })
  assert.equal(inactive.nextDevices[0].online, false)
  assert.equal(inactive.list.length, 0)
  const mismatch = read(view, { ...wire, inbox: [
    { ...notice, accountId: "other" }, { ...notice, deviceId: "wrong" }, { ...notice, roomId: "elsewhere", deviceId: null },
  ] })
  assert.equal(mismatch.entries.length, 0)
  const fresh = read(createRosterProjection(), wire)
  const other = read(view, wire, { ...owner, relayId: "another" })
  for (const next of [fresh, other]) {
    assert.deepEqual(next, initial)
    assert.notEqual(next.list[0], initial.list[0])
    assert.notEqual(next.nextDevices[0], initial.nextDevices[0])
    assert.notEqual(next.entries[0], initial.entries[0])
  }
  const alternate = read(view, { ...wire, rooms: [], inbox: [] }, { ...owner, accountId: "alt" })
  assert.equal(alternate.nextDevices[0].accountId, "alt")
  assert.equal(initial.nextDevices[0].accountId, owner.accountId)
  assert.equal(device.accountId, undefined)
})

test("projected rows follow the wire order after a removal, a reinsert and a same-ID replacement", () => {
  const { wire, owner, live, past, notice } = exampleView()
  const render = createRosterProjection()
  const read = (rooms, inbox = wire.inbox) => render({ ...wire, rooms, inbox }, owner, new Set(), null, () => false)
  const third = { ...live, id: "third", name: "Other" }
  const initial = read([live, past, third])
  const swapped = read([third, live, past])
  for (const [index, prior] of [2, 0, 1].entries()) assert.equal(swapped.list[index], initial.list[prior])
  const fewer = read([third, past])
  assert.equal(fewer.list[1], initial.list[1])
  const replaced = read([third, past, { ...live, deviceId: "other", name: "Replaced" }], [
    { ...notice, roomId: live.id }, { ...notice, roomId: live.id, key: "other", deviceId: "other" },
  ])
  assert.equal(replaced.list[2].accessRevision, undefined)
  assert.equal(replaced.list[2].name, "Replaced")
  assert.deepEqual(replaced.entries.map(row => row.key), ["other"])
  const back = read([third, past, live])
  assert.notEqual(back.list[2], replaced.list[2])
  assert.equal(back.list[2].deviceId, "alpha")
  assert.equal(replaced.list[2].deviceId, "other")
  const shorter = read([third])
  assert.equal(shorter.list[0], initial.list[2])
  assert.equal(shorter.entries.length, 1, "an authorized archived room may retain an inbox reminder")
  const gone = read([], [])
  assert.equal(gone.list.length + gone.rawRooms.length + gone.entries.length, 0)
})

test("roster updates encode untouched rows only once across viewers and bases", () => {
  const publisher = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  const clients = [socket(), socket(), socket()]
  const frame = initial()
  let reads = 0
  const title = "Обзор · 📄 · 复盘"
  frame.rooms[2] = { ...frame.rooms[2], get label() { reads++; return title } }
  publisher.publish(clients.slice(0, 2), frame)
  publisher.publish(clients.slice(2), frame)
  const bases = clients.map(peer => peer.frames.shift().data)
  reads = 0
  publisher.publish(clients, frame)
  assert(clients.every(peer => !peer.frames.length))
  assert.equal(reads, 1)
  reads = 0
  frame.rooms[0].busy = true
  publisher.publish(clients, frame)
  assert.equal(reads, 1)
  for (const [i, client] of clients.entries()) {
    const update = client.frames.shift().data
    assert.equal(update.kind, "changes")
    assert.equal(update.baseRev, bases[i].rosterRev)
    const next = applyRosterUpdate(bases[i], update)
    assert.equal(next.rooms[0].busy, true)
    assert.equal(next.rooms[2].label, title)
  }
})

test("a transport-limited roster never becomes the basis for a later patch", () => {
  const publisher = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  const client = socket()
  const frame = initial()
  publisher.publish([client], { ...frame, transportLimited: true })
  assert.equal(client.frames.shift().data.transportLimited, true)
  assert.equal(publisher.bytes, 0)
  frame.rooms[0].busy = true
  publisher.publish([client], frame)
  assert.equal(client.frames.shift().data.kind, "snapshot")
  assert(publisher.bytes > 0)
})

test("a one-row delta may not conceal a full roster above the exact UTF-8 transport boundary", () => {
  for (const difference of [0, -1, 1]) {
    const frame = initial()
    const nextRoom = { ...frame.rooms[4], label: '预览\\路径 "文件" 🎸\n'.repeat(120) }
    const target = { ...frame, rooms: frame.rooms.map((row, index) => index === 4 ? nextRoom : row) }
    const full = JSON.stringify({ type: "update", op: "roster", data: { kind: "snapshot", ...target, rosterRev: 2 } })
    const bytes = Buffer.byteLength(full)
    const client = socket()
    const seen = []
    client._viewerFlow = { deliver(data, size) { seen.push({ data, size }); return true } }
    const publisher = new RosterPublisher({ viewerMaxBufferBytes: bytes + difference })
    publisher.publish([client], frame)
    frame.rooms[4] = nextRoom
    publisher.publish([client], frame)
    assert.equal(seen.length, 2)
    if (difference < 0) {
      assert.deepEqual(seen[1], { data: full, size: bytes })
      assert.equal(publisher.bytes, 0)
    } else {
      assert.equal(JSON.parse(seen[1].data).data.kind, "changes")
      assert(publisher.bytes > 0)
    }
  }
})

test("a fresh viewer, a delayed viewer and an explicit reader converge without rebasing a silent peer", () => {
  const publisher = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  const [late, current, fresh] = [socket(), socket(), socket()]
  const frame = initial()
  publisher.publish([late], frame)
  let left = late.frames.shift().data
  const sent = left.rosterRev
  frame.rooms.reverse()
  frame.devices[0].online = false
  publisher.publish([current], frame, { op: "roster.get", id: "list" })
  let middle = current.frames.shift().data
  publisher.publish([current, fresh, late], frame)
  assert.equal(current.frames.length, 0)
  assert.equal(current._rosterRev, middle.rosterRev)
  const part = late.frames.shift().data
  assert.equal(part.baseRev, sent)
  left = applyRosterUpdate(left, part)
  let right = fresh.frames.shift().data
  assert.equal(right.kind, "snapshot")
  right = applyRosterUpdate(null, right)
  assert.deepEqual(left, right)
  assert.deepEqual(left, { ...middle, rosterRev: right.rosterRev })
  const peers = [late, current, fresh]
  for (let i = 1; i <= 100; i++) {
    frame.rooms.splice(i % frame.rooms.length, 1)
    frame.rooms.splice((i * 7) % frame.rooms.length, 0, { ...room("alias-" + i), label: "新名字 " + i + " 🎨" })
    if (i % 5 === 0) frame.inbox.push({ key: "alert-" + i, title: "Check" })
    if (i % 9 === 0) {
      publisher.forget(late)
      left = undefined
    }
    if (i % 4 === 0) {
      publisher.publish([current], frame, { op: "roster.get", id: "list-" + i })
      middle = current.frames.shift().data
    }
    publisher.publish(peers, frame)
    const next = [left, middle, right].map((base, index) => {
      const client = peers[index]
      const message = client.frames.shift()
      if (message) assert(isUpdateFrame(message))
      const merged = message ? applyRosterUpdate(base, message.data) : base
      assert.deepEqual(merged, { ...frame, rosterRev: client._rosterRev })
      return merged
    })
    ;[left, middle, right] = next
  }
  for (const client of peers) publisher.forget(client)
  assert.equal(publisher.bytes, 0)
})

test("viewer login computes the account's roster once, without rebuilding other accounts for logging", async t => {
  const { relay, populate, connect, close } = await openDataRelay()
  t.after(close)
  populate(sessionRows(60), 60)
  populate([{ id: "outside" }], 1, "other", "another")
  await nextTurn()
  const listing = t.mock.method(relay.rooms, "list")
  const viewer = await connect(["room.inbox"])
  assert.equal(viewer.auth.rooms.length, 60)
  assert.equal(listing.mock.callCount(), 1)
})

test("each device catalog is bound once per roster and a later observation or deletion invalidates its preview", async t => {
  const { relay, populate, close } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(540)
  const a = rows.filter((_, i) => i % 2 === 0)
  const b = rows.filter((_, i) => i % 2 !== 0)
  populate(a, a.length, "one")
  populate(b, b.length, "two")
  const open = t.mock.method(relay.index, "sessionCatalog")
  const list = relay.rooms.list()
  assert.equal(open.mock.callCount(), 2)
  assert.deepEqual(open.mock.calls.map(call => call.arguments.slice(0, 2)).sort(), [["admin", "one"], ["admin", "two"]])
  assert.equal(list.length, rows.length)
  for (let i = 0; i < rows.length; i++) {
    assert.equal(list[i].deviceId, i % 2 ? "two" : "one")
    assert.equal(list[i].firstMessage, rows[i].firstMessage)
    assert.equal(list[i].name, rows[i].name)
  }
  open.mock.restore()
  const changedAt = Date.now()
  assert.equal(relay.index.applyManifest("admin", "one", { sessions: [
    { ...a[0], firstMessage: "new preview", updatedAt: changedAt },
  ] }).ok, true)
  assert.ok(relay.index.forgetSession("admin", "two", b[0].id, changedAt))
  const refreshed = relay.rooms.list()
  assert.equal(refreshed[0].firstMessage, "new preview")
  assert.equal(refreshed[1].firstMessage, null)
  assert.equal(refreshed[1].clearedAt, changedAt)
  assert.equal(list[1].firstMessage, b[0].firstMessage)
})

test("interleaved rooms over the catalog pool size use each handle before the pool moves on", async t => {
  const { relay, populate, close } = await openDataRelay()
  t.after(close)
  const { MAX_OPEN } = await import("../relay/catalogStore.js")
  const count = MAX_OPEN + 2
  const rows = sessionRows(count * 3)
  for (let i = 0; i < count; i++) populate(rows.filter((_, k) => k % count === i), 0, "host-" + i)
  rows.forEach((row, i) => Object.assign(relay.rooms.get(row.id), {
    accountId: "admin", deviceId: "host-" + i % count, online: true, cwd: row.cwd,
  }))
  const opens = t.mock.method(relay.index, "sessionCatalog")
  for (let i = 1; i <= 2; i++) {
    const list = relay.rooms.list()
    assert.equal(opens.mock.callCount(), count * i)
    assert.deepEqual(list.map(row => row.name), rows.map(row => row.name))
    assert.ok(relay.index.catalogs.live.size <= MAX_OPEN)
  }
})

test("a broadcast with no open peer skips the catalog, while an owning device sees only its own bare roster", async t => {
  const { relay, populate, close } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(61)
  populate(rows.slice(0, 30), 30, "pc")
  populate(rows.slice(30, 60), 30, "other")
  populate(rows.slice(60), 1, "outside", "another")
  await nextTurn()
  const rooms = relay.rooms
  const snapshots = t.mock.method(rooms, "deviceSnapshot")
  const lookups = t.mock.method(relay.index, "sessionCatalog")
  const schedules = t.mock.method(rooms, "schedulesOf")
  const frames = []
  const peer = { _deviceId: "pc", _state: { accountId: "admin" }, readyState: 3, send: raw => frames.push(JSON.parse(raw)) }
  t.mock.method(rooms, "deviceConns", () => [peer])
  rooms.broadcastRoomList()
  await nextTurn()
  assert.equal(lookups.mock.callCount(), 0)
  assert.equal(snapshots.mock.callCount(), 0)
  assert.equal(schedules.mock.callCount(), 0)
  assert.equal(frames.length, 0)
  const host = rooms.peek(rows[0].id)
  host.hostInstance = "test-instance"
  host.lastEvent = { type: "agent_start", at: 22 }
  peer.readyState = 1
  rooms.broadcastRoomList()
  rooms.broadcastRoomList()
  await nextTurn()
  assert.deepEqual(lookups.mock.calls.map(call => call.arguments.slice(0, 2)), [["admin", "pc"]])
  assert.equal(snapshots.mock.callCount(), 1)
  assert.equal(schedules.mock.callCount(), 0)
  assert.equal(frames.length, 1)
  assert.deepEqual(frames[0].devices.map(d => d.id), ["pc"])
  assert.deepEqual(frames[0].rooms.map(r => r.id), rows.slice(0, 30).map(r => r.id))
  assert.equal(frames[0].rooms[0].hostInstance, "test-instance")
  assert.equal(frames[0].rooms[0].firstMessage, rows[0].firstMessage)
  assert.equal("lastEvent" in frames[0].rooms[0], false)
  assert.equal("waiting" in frames[0].rooms[0], false)
  assert.equal("schedules" in frames[0].rooms[0], false)
  rooms.broadcastRoomList()
  await nextTurn()
  assert.equal(frames.length, 1)
})

test("login, an explicit roster read and a shared live broadcast each take one matching device snapshot", async t => {
  const { relay, populate, close, connect } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(8)
  populate(rows, rows.length, "pc")
  populate([{ id: "outside" }], 1, "away", "another")
  await nextTurn()
  const rooms = relay.rooms
  const snapshots = t.mock.method(rooms, "deviceSnapshot")
  const lookups = t.mock.method(relay.index, "sessionCatalog")
  const schedules = t.mock.method(rooms, "schedulesOf")
  const basic = await connect()
  assert.equal(basic.auth.rooms.length, rows.length)
  assert.deepEqual(snapshots.mock.calls.map(call => call.arguments[0]), ["admin"])
  assert.deepEqual(lookups.mock.calls.map(call => call.arguments.slice(0, 2)), [["admin", "pc"]])
  assert.equal(schedules.mock.callCount(), 0)
  const page = await basic.call("roster.get")
  assert.deepEqual(page.rooms, basic.auth.rooms)
  assert.equal(snapshots.mock.callCount(), 2)
  assert.equal(schedules.mock.callCount(), 0)
  const full = await connect(["room.activity", "room.schedule", "room.dialogs", "room.storage", "crypto.content"])
  assert.equal(snapshots.mock.callCount(), 3)
  assert.equal(schedules.mock.callCount(), rows.length)
  assert.equal(full.auth.rooms[0].schedules.length, 0)
  const room = rooms.peek(rows[0].id)
  room.sessionName = "renamed"
  room.lastEvent = { type: "agent_start", at: 31 }
  room.hostInstance = "host-window"
  const frames = []
  const peer = { _deviceId: "pc", _state: { accountId: "admin" }, readyState: 1, send: raw => frames.push(JSON.parse(raw)) }
  t.mock.method(rooms, "deviceConns", () => [peer])
  rooms.broadcastRoomList()
  const [a,b] = await Promise.all([basic.next(roster), full.next(roster)])
  assert.equal(snapshots.mock.callCount(), 4)
  assert.equal(schedules.mock.callCount(), rows.length * 2)
  assert.equal(lookups.mock.callCount(), 4)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].rooms[0].hostInstance, "host-window")
  assert.equal("lastEvent" in frames[0].rooms[0], false)
  assert.equal("hostInstance" in a.data.rooms.upsert[0], false)
  assert.equal("hostInstance" in b.data.rooms.upsert[0], false)
  assert.equal("lastEvent" in a.data.rooms.upsert[0], false)
  assert.deepEqual(b.data.rooms.upsert[0].lastEvent, room.lastEvent)
})

test("unchanged large device lists stay quiet until a local change or re-registration", async t => {
  const { once } = await import("node:events")
  const { relay, populate, connect, close } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(700)
  populate(rows, rows.length, "desktop")
  populate([{ ...rows[0], id: "other-room" }], 1, "other")
  const host = await connect([], "local")
  const register = () => host.send({ type: "device_register", device: {
    id: "desktop", name: "Local", sessionAccess: "all", platform: "linux", projects: ["/work"],
  } })
  const list = frame => frame.type === "room_list"
  register()
  const first = await host.next(list)
  assert.equal(first.rooms.length, rows.length)
  assert.ok(JSON.stringify(first).length > 256 * 1024)
  for (let i = 0; i < 3; i++) {
    relay.rooms.peek("other-room").sessionName = "elsewhere " + i
    relay.rooms.broadcastRoomList()
    await nextTurn()
  }
  const pong = once(host.socket, "pong")
  host.socket.ping()
  await pong
  assert.equal(host.messages.filter(list).length, 0)
  const entry = relay.rooms.peek(rows.at(-1).id)
  for (const name of ["更新 1", "更新 2"]) {
    entry.sessionName = name
    relay.rooms.broadcastRoomList()
    const frame = await host.next(list)
    assert.equal(frame.rooms.at(-1).name, name)
  }
  register()
  assert.equal((await host.next(list)).rooms.at(-1).name, "更新 2")
})

test("a failed device send does not consume its roster or retain a large body", async t => {
  const { relay, populate, close } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(700)
  populate(rows, rows.length, "pc")
  let attempts = 0
  const peer = { _deviceId: "pc", _state: { accountId: "admin" }, readyState: 1, send(raw) {
    attempts++
    if (attempts === 1) throw new Error("simulated send failure")
    assert.ok(raw.length > 256 * 1024)
  } }
  t.mock.method(relay.rooms, "deviceConns", () => [peer])
  for (const expected of [1, 2, 2]) {
    relay.rooms.broadcastRoomList()
    await nextTurn()
    assert.equal(attempts, expected)
  }
  assert.equal(typeof peer._lastDeviceRoster, "string")
  assert.ok(peer._lastDeviceRoster.length < 128)
})
