import test from "node:test"
import assert from "node:assert/strict"
import { setImmediate as nextTurn } from "node:timers/promises"
import { RosterPublisher } from "../relay/roster.js"
import { createRosterSync } from "../ui/src/relay/rosterSync.ts"
import { openDataRelay, sessionRows } from "./helpers/data-relay.mjs"

const decode = () => createRosterSync(() => assert.fail("unexpected roster resync"))
const roster = msg => msg.type === "room_list" || msg.type === "room_delta"

test("real broadcast is scoped, opt-in, recovers from a lost delta, and prunes before diffing", async t => {
  const { relay, populate, close, connect } = await openDataRelay()
  t.after(close)
  const rows = sessionRows(16)
  populate(rows, 16)
  populate([{ id: "hidden", name: "unrelated" }], 1, "remote", "other")
  const current = await connect(["room.delta", "room.inbox", "session.cleanup", "room.activity"])
  const limited = await connect(["room.delta"])
  const legacy = await connect(["room.activity"])
  assert.ok(current.auth.caps.includes("room.delta"))
  assert.ok(current.auth.rosterRev)
  assert.equal(current.auth.rooms.length, rows.length)
  assert.ok(!("rosterRev" in legacy.auth))
  const sync = createRosterSync(() => current.send({ type: "list_rooms" }))
  sync(current.auth)
  const first = relay.rooms.peek(rows[0].id)
  first.busy = true
  first.lastEvent = { type: "agent_start", at: 2345 }
  relay.rooms.broadcastRoomList()
  const a = await current.next(roster)
  const b = await limited.next(roster)
  const full = await legacy.next(roster)
  assert.equal(a.type, "room_delta")
  assert.equal(a.baseRev, current.auth.rosterRev)
  assert.equal(a.rooms.upsert.length, 1)
  assert.deepEqual(a.rooms.upsert[0].lastEvent, first.lastEvent)
  assert.ok(!("devices" in a))
  assert.equal(b.type, "room_delta")
  assert.ok(!("lastEvent" in b.rooms.upsert[0]))
  assert.ok(!("inbox" in b))
  assert.equal(full.type, "room_list")
  assert.ok(!("rosterRev" in full))
  const merged = sync(a)
  assert.deepEqual(merged.rooms, full.rooms)
  assert.deepEqual(merged.devices, full.devices)
  assert.deepEqual(merged.inbox, [])
  assert.equal(merged.cleanupPending, false)
  assert.doesNotMatch(JSON.stringify(merged), /unrelated|hidden/)
  // Synchronize using list_rooms as a wire barrier, no time-based silence assumption.
  relay.rooms.broadcastRoomList()
  await nextTurn()
  current.send({ type: "list_rooms" })
  const explicit = await current.next(roster)
  assert.equal(explicit.type, "room_list")
  assert.notEqual(explicit.rosterRev, a.rosterRev)
  sync(explicit)
  first.busy = false
  relay.rooms.broadcastRoomList()
  const missing = await current.next(roster)
  assert.equal(missing.type, "room_delta")
  relay.rooms.map.delete(rows[2].id)
  first.label = "Updated"
  relay.rooms.broadcastRoomList()
  const after = await current.next(roster)
  assert.deepEqual(after.rooms.removed, [rows[2].id])
  assert.equal(sync(after), null)
  const recovered = await current.next(roster)
  assert.equal(recovered.type, "room_list")
  const all = sync(recovered)
  assert.equal(all.rooms.length, rows.length - 1)
  assert.equal(all.rooms[0].label, "Updated")
  assert.equal(all.rooms[0].busy, false)
  first.busy = true
  relay.rooms.broadcastRoomList()
  const resumed = await current.next(roster)
  assert.equal(resumed.baseRev, recovered.rosterRev)
  assert.equal(sync(resumed).rooms[0].busy, true)
})

function socket(caps = ["room.delta"]) {
  const frames = []
  return { readyState: 1, _state: { caps: new Set(caps) }, send: data => frames.push(JSON.parse(data)), frames }
}

function initial() {
  return {
    type: "room_list",
    rooms: Array.from({ length: 20 }, (_, i) => ({ id: "r" + i, nested: { busy: false }, name: "n".repeat(60) })),
    devices: [{ id: "pc" }, { id: "mobile" }],
    inbox: [{ key: "reminder", title: "Reply" }],
    cleanupPending: false,
  }
}

test("exact round trip for mutable values, reordering, appends, removals and multiple viewers", () => {
  const wire = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  const a = socket(), b = socket(), c = socket([])
  const clients = [a, b, c]
  const frame = initial()
  const sync = decode()
  function compare() {
    wire.publish(clients, frame)
    const msg = a.frames.shift()
    assert.deepEqual(msg, b.frames.shift())
    const expected = c.frames.shift()
    const { rosterRev, ...actual } = sync(msg)
    assert.ok(rosterRev > 0)
    assert.deepEqual(actual, expected)
    return msg
  }
  assert.equal(compare().type, "room_list")
  const initialBytes = wire.bytes
  frame.rooms[3].nested.busy = true
  frame.devices.reverse()
  frame.inbox.unshift({ key: "__proto__", title: "new" })
  frame.cleanupPending = true
  const patch = compare()
  assert.equal(patch.type, "room_delta")
  assert.deepEqual(patch.devices.order, ["mobile", "pc"])
  assert.deepEqual(patch.inbox.order, ["__proto__", "reminder"])
  assert.equal(patch.rooms.upsert.length, 1)
  assert.ok(!patch.rooms.order)
  frame.devices.push({ id: "desk" })
  frame.inbox.length = 0
  frame.cleanupPending = false
  const append = compare()
  assert.equal(append.type, "room_delta")
  assert.ok(!append.devices.order)
  assert.deepEqual(append.inbox.removed, ["__proto__", "reminder"])
  for (let i = 1; i <= 65; i++) {
    frame.rooms.unshift({ id: "add-" + i, name: "z".repeat(48) })
    frame.rooms.splice(1 + i % 20, 1)
    if (i % 3 === 0) frame.rooms.reverse()
    if (i % 4 === 0) frame.devices.push(frame.devices.shift())
    if (i % 7 === 0) frame.inbox = [{ key: "alert-" + i, title: "Open" }]
    compare()
  }
  assert.ok(wire.bytes > 0 && wire.bytes < 2 * initialBytes)
  wire.forget(a)
  assert.ok(wire.bytes > 0)
  wire.forget(b)
  assert.equal(wire.bytes, 0)
})

test("a bad collection rolls back the entire delta and requests just one resync until a new base", () => {
  const full = { ...initial(), rosterRev: 12 }
  for (const invalid of [
    { baseRev: 10 }, { rosterRev: 11 }, { cleanupPending: "false" },
    { devices: { upsert: [], removed: ["absent"] } },
    { devices: { upsert: [{ id: "pc" }, { id: "pc" }], removed: [] } },
    { devices: { upsert: [], removed: [], order: ["pc", "pc"] } },
    { devices: { upsert: [], removed: [], order: ["pc", "other"] } },
    { inbox: { upsert: [{ key: "reminder" }], removed: ["reminder"] } },
    { rooms: [] },
  ]) {
    let resyncs = 0
    const sync = createRosterSync(() => resyncs++)
    const delta = { type: "room_delta", baseRev: 12, rosterRev: 14, rooms: { upsert: [], removed: ["r5"] } }
    sync(full)
    assert.equal(sync({ ...delta, ...invalid }), null)
    assert.equal(sync(delta), null)
    assert.equal(resyncs, 1)
    assert.equal(sync(full), full)
    const merged = sync(delta)
    assert.equal(merged.rooms.length, 19)
    assert.equal(full.rooms.length, 20)
    assert.deepEqual(merged.devices, full.devices)
  }
})

test("explicit fallback, transport fitting, constrained cache, serialization failure and legacy messages", () => {
  const frame = initial()
  const client = socket()
  const small = new RosterPublisher({ viewerMaxBufferBytes: 65536 }, 120)
  small.publish([client], frame)
  assert.deepEqual(client.frames.shift(), frame)
  assert.equal(small.bytes, 0)
  const wire = new RosterPublisher({ viewerMaxBufferBytes: 65536 })
  wire.publish([client], frame)
  const baseline = client.frames.shift()
  assert.ok(baseline.rosterRev)
  wire.publish([client], frame)
  assert.equal(client.frames.length, 0)
  wire.publish([client], frame, true)
  assert.equal(client.frames.shift().type, "room_list")
  const previous = client.send
  client.send = () => { throw new Error("transport failed") }
  frame.rooms[0].id = "changed"
  wire.publish([client], frame)
  assert.equal(wire.bytes, 0)
  client.send = previous
  wire.publish([client], frame)
  assert.equal(client.frames.shift().type, "room_list")
  frame.rooms[1].id = frame.rooms[0].id
  wire.publish([client], frame)
  assert.deepEqual(client.frames.shift(), frame)
  assert.equal(wire.bytes, 0)
  let requests = 0
  const sync = createRosterSync(() => requests++)
  const older = { type: "room_list", rooms: [] }
  assert.equal(sync(older), older)
  const unrelated = { type: "event", data: {} }
  assert.equal(sync(unrelated), unrelated)
  sync({ ...baseline, transportLimited: true })
  assert.equal(sync({ type: "room_delta", baseRev: baseline.rosterRev, rosterRev: 50 }), null)
  assert.equal(requests, 1)
})

test("throttled list_rooms recovery observes backoff and cancels when a fresh base arrives or the connection closes", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const requests = []
  const sync = createRosterSync(id => requests.push(id))
  const gap = { type: "room_delta", rosterRev: 3, baseRev: 2 }
  sync(gap)
  const limited = { type: "error", id: requests[0], code: "rate_limited", retryAfterMs: 200 }
  assert.equal(sync(limited), null)
  t.mock.timers.tick(199)
  assert.equal(requests.length, 1)
  t.mock.timers.tick(20)
  assert.equal(requests.length, 2)
  sync(limited)
  sync({ ...initial(), rosterRev: 4 })
  t.mock.timers.tick(300)
  assert.equal(requests.length, 2)
  sync(gap)
  sync(limited)
  sync.dispose()
  t.mock.timers.tick(300)
  assert.equal(requests.length, 3)
})
