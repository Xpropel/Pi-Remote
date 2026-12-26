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
