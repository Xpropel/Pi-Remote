// Compare two v5 consumers of the same computer. The cold consumer has
// no previous window. The warm consumer can send its cached revision.
import assert from "node:assert/strict"
import { openDataRelay, sessionRows } from "../helpers/data-relay.mjs"
import { CommandChannel } from "../../ui/src/relay/commands.ts"
import { QueryClient } from "../../ui/src/relay/data/queryClient.ts"
import { readSessionWindow, readSessionMatches } from "../../ui/src/relay/sessionPages.ts"

const { relay, populate, connect, close } = await openDataRelay()
const clients = new Set()
try {
  const rows = sessionRows(6301)
  populate(rows)
  const deviceId = "pc"
  const signal = new AbortController().signal
  async function reader() {
    const viewer = await connect()
    const accessRevision = viewer.auth.devices.find(device => device.id === deviceId)?.accessRevision
    assert.match(accessRevision, /^[a-f0-9]{32}$/)
    const client = new QueryClient()
    clients.add(client)
    let frames = 0, bytes = 0, retries = 0
    const link = {
      get readyState() { return viewer.socket.readyState },
      send(payload) { viewer.socket.send(payload) },
    }
    client.connect(link, new CommandChannel())
    viewer.socket.on("message", data => {
      const frame = JSON.parse(data)
      if (frame.type !== "result") return
      frames++
      bytes += data.length
      if (!frame.ok) retries++
      client.receive(link, frame)
    })
    function measure() {
      const result = { frames, bytes, retries }
      frames = bytes = retries = 0
      return result
    }
    const read = (cached, mode) => readSessionWindow(client.query, { deviceId, accessRevision, signal, cached, mode })
    const all = async () => {
      let window = await read(undefined, "refresh")
      while (window.page.nextCursor) window = await read(window, "more")
      return window
    }
    return { query: client.query, accessRevision, measure, read, all }
  }

  const warm = await reader()
  const recent = await warm.read(undefined, "refresh")
  warm.measure()
  const target = await readSessionMatches(warm.query, deviceId, warm.accessRevision, rows.at(-1).name, recent.page.nextCursor, signal)
  assert.deepEqual(target.sessions.map(row => row.id), [rows.at(-1).id])
  assert.equal(target.nextCursor, null)
  const search = { initialRows: recent.sessions.length, matches: target.sessions.length, ...warm.measure() }
  assert.equal(search.frames, 1)
  let prior = recent
  while (prior.page.nextCursor) prior = await warm.read(prior, "more")
  assert.equal(prior.sessions.length, rows.length)
  assert.equal(warm.measure().retries, 0)

  assert.ok(relay.index.applyManifest("admin", deviceId, {
    updatedAt: 200001, sessions: [{ ...rows.at(-1), updatedAt: 200001, name: "Edited title" }],
  }).ok)
  const cold = await reader()
  const [all, refreshed] = await Promise.all([cold.all(), warm.read(prior, "refresh")])
  const pages = cold.measure(), changes = warm.measure()
  assert.deepEqual(refreshed.sessions, all.sessions)
  assert.deepEqual(all.sessions.map(row => row.id), relay.index.orderedSessions("admin", deviceId).map(row => row.id))
  assert.equal(all.sessions[0].name, "Edited title")
  assert.equal(pages.frames, 64)
  assert.equal(changes.frames, 1)
  assert.equal(pages.retries + changes.retries, 0)
  assert.ok(changes.bytes < pages.bytes / 100)
  assert.equal(await warm.read(refreshed, "refresh"), refreshed)
  const unchanged = warm.measure()
  assert.equal(unchanged.frames, 1)
  console.log(JSON.stringify({ unit: "uncompressed v5 JSON response bytes", rows: all.sessions.length,
    search, pages, changes, unchanged }, null, 2))
} finally {
  for (const client of clients) client.disconnect()
  await close()
}
