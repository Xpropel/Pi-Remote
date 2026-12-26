// Run against a trusted local checkout, optionally pass its path as argv[2].
// The two viewers and the relay only use loopback and a temporary data dir.
import assert from "node:assert/strict"
import { resolve } from "node:path"
import { performance } from "node:perf_hooks"
import { setImmediate as tick } from "node:timers/promises"
import { openDataRelay, sessionRows } from "../helpers/data-relay.mjs"
import { createRosterSync } from "../../ui/src/relay/rosterSync.ts"

const bytes = msg => Buffer.byteLength(JSON.stringify(msg))
const caps = ["room.delta", "session.pages", "room.activity", "room.inbox", "session.cleanup", "room.storage"]
const server = process.argv[2] ? resolve(process.argv[2], "relay/server.js") : undefined
const { populate, relay, connect, close } = await openDataRelay({}, server)
try {
  const rows = sessionRows(2500)
  populate(rows, 80)
  const viewers = await Promise.all([connect(caps), connect(caps)])
  const decoders = viewers.map(() => createRosterSync(() => assert.fail("unnecessary resync")))
  const paged = viewers[0].auth.caps.includes("session.pages")
  const unique = new Set()
  const options = paged ? { limit: 100 } : {}
  const [first, second] = await Promise.all(viewers.map(viewer => viewer.query(options)))
  assert.deepEqual(second.sessions, first.sessions)
  assert.equal(first.revision, second.revision)
  let page = first
  let loadedBytes = 0
  do {
    loadedBytes += bytes(page)
    for (const entry of page.sessions) {
      assert.equal(unique.has(entry.id), false)
      unique.add(entry.id)
    }
    if (!page.nextCursor) break
    page = await viewers[0].query({ ...options, cursor: page.nextCursor })
  } while (true)
  assert.equal(unique.size, paged ? rows.length : 200)
  const samples = []
  let conditionalBytes = 0
  const reads = 50
  for (let i = 0; i < reads; i++) {
    const started = performance.now()
    const msg = await viewers[i % viewers.length].query({ ...options, ifRevision: first.revision })
    samples.push(performance.now() - started)
    conditionalBytes += bytes(msg)
    assert.equal(msg.type, "session_list", msg.code)
    if (paged) assert.equal(msg.unchanged, true)
    else assert.deepEqual(msg.sessions, first.sessions)
  }
  samples.sort((a, b) => a - b)
  viewers.forEach((viewer, i) => decoders[i](viewer.auth))
  const roster = msg => msg.type === "room_list" || msg.type === "room_delta"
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
    viewer.send({ type: "list_rooms", id: "barrier" })
    for (let i = 0; ; i++) {
      const reply = await viewer.next(roster)
      const barrier = viewer.auth.caps.includes("room.delta") ? reply.id === "barrier" : i === 20
      if (barrier) {
        assert.equal(reply.type, "room_list")
        assert.deepEqual(reply.rooms, states[n].rooms)
        assert.deepEqual(reply.devices, states[n].devices)
        assert.deepEqual(reply.inbox, states[n].inbox)
        break
      }
      unchangedBytes += bytes(reply)
    }
  }))
  console.log(JSON.stringify({
    unit: "uncompressed UTF-8 JSON bytes", devices: 1, sessions: rows.length, rooms: 80,
    initial: { rows: first.sessions.length, bytes: bytes(first) },
    navigable: { rows: unique.size, bytes: loadedBytes },
    revalidation: { reads, bytes: conditionalBytes, p95ms: +samples[Math.ceil(reads * 0.95) - 1].toFixed(3) },
    broadcast: { viewers: viewers.length, changes, updateBytes, noChanges: 20, unchangedBytes },
  }, null, 2))
} finally { await close() }
