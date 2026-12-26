// Run against a v5 checkout, optionally pass its path as argv[2].
// The two viewers and the relay only use loopback and a temporary data dir.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setImmediate as tick } from "node:timers/promises"
import { openDataRelay, sessionRows } from "../helpers/data-relay.mjs"
import { observeRoster, rosterQuery } from "../helpers/observe-roster.cjs"

const bytes = msg => Buffer.byteLength(JSON.stringify(msg))
const caps = ["room.delta", "session.pages", "room.activity", "room.inbox", "session.cleanup", "room.storage"]
const server = process.argv[2] ? resolve(process.argv[2], "relay/server.js") : undefined
const { populate, relay, connect, close } = await openDataRelay({}, server)
try {
  const rows = sessionRows(2500)
  populate(rows, 80)
  const viewers = await Promise.all([connect(caps), connect(caps)])
  const decoders = viewers.map(() => observeRoster())
  const unique = new Set()
  const options = { deviceId: "pc", limit: 100 }
  const list = async (viewer, params) => {
    const message = await viewer.request("sessions.list", { ...options, ...params })
    assert.equal(message.ok, true, message.error?.code)
    return message
  }
  const [initial, other] = await Promise.all(viewers.map(viewer => list(viewer)))
  const first = initial.data, second = other.data
  assert.equal(first.kind, "page")
  assert.deepEqual(second.sessions, first.sessions)
  assert.equal(first.revision, second.revision)
  let page = initial
  let loadedBytes = 0
  do {
    loadedBytes += bytes(page)
    for (const entry of page.data.sessions) {
      assert.equal(unique.has(entry.id), false)
      unique.add(entry.id)
    }
    if (!page.data.nextCursor) break
    page = await list(viewers[0], { cursor: page.data.nextCursor })
  } while (true)
  assert.equal(unique.size, rows.length)
  const samples = []
  let conditionalBytes = 0
  const reads = 50
  for (let i = 0; i < reads; i++) {
    const started = performance.now()
    const msg = await list(viewers[i % viewers.length], { ifRevision: first.revision, loaded: first.sessions.length })
    samples.push(performance.now() - started)
    conditionalBytes += bytes(msg)
    assert.equal(msg.data.kind, "unchanged")
  }
  samples.sort((a, b) => a - b)
  viewers.forEach((viewer, i) => decoders[i](viewer.auth))
  const roster = msg => msg.type === "update" && msg.op === "roster"
  const changes = 80
  let updateBytes = 0, unchangedBytes = 0
  const states = []
  for (let i = 0; i < changes; i++) {
    const room = relay.rooms.peek(rows[i].id)
    room.busy = true
    room.lastEvent = { type: "agent_start", at: 200000 + i }
    relay.rooms.broadcastRoomList()
    await Promise.all(viewers.map(async (viewer, n) => {
      const msg = await viewer.next(roster)
      updateBytes += bytes(msg)
      const result = decoders[n](msg)
      states[n] = result
      assert.equal(result.rooms.find(item => item.id === room.id)?.busy, true)
    }))
  }
  // An explicit list request is a barrier. Count any redundant pushes
  // between the last known state change and the explicit response.
  for (let i = 0; i < 20; i++) {
    relay.rooms.broadcastRoomList()
    await tick()
  }
  await Promise.all(viewers.map(async (viewer, n) => {
    viewer.send(rosterQuery("barrier"))
    for (;;) {
      const raw = await viewer.next(m => roster(m) || m.id === "barrier")
      const reply = decoders[n](raw)
      if (reply.id === "barrier") {
        assert.equal(reply.type, "roster")
        assert.deepEqual(reply.rooms, states[n].rooms)
        assert.deepEqual(reply.devices, states[n].devices)
        assert.deepEqual(reply.inbox, states[n].inbox)
        break
      }
      unchangedBytes += bytes(raw)
    }
  }))
  assert.equal(unchangedBytes, 0, "Unchanged rosters cannot produce traffic")
  console.log(JSON.stringify({
    unit: "uncompressed UTF-8 JSON bytes", devices: 1, sessions: rows.length, rooms: 80,
    initial: { rows: first.sessions.length, bytes: bytes(initial) },
    navigable: { rows: unique.size, bytes: loadedBytes },
    revalidation: { reads, bytes: conditionalBytes, p95ms: +samples[Math.ceil(reads * 0.95) - 1].toFixed(3) },
    broadcast: { viewers: viewers.length, changes, updateBytes, noChanges: 20, unchangedBytes },
  }, null, 2))
} finally { await close() }
