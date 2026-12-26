// Exercise the same page loader over two real viewer connections.
// One uses session.pages alone. The other also opts in to session.changes.
import assert from "node:assert/strict"
import { openDataRelay, sessionRows } from "../helpers/data-relay.mjs"
import { RelayError } from "../../ui/src/relay/devices.ts"
import { SessionPageLoader } from "../../ui/src/relay/sessionPages.ts"

const { relay, populate, connect, close } = await openDataRelay()
try {
  const rows = sessionRows(6301)
  populate(rows)
  const lookup = await connect(["session.pages", "session.search"])
  const recent = await lookup.query({ limit: 100 })
  const target = await lookup.query({ type: "search_sessions", query: rows.at(-1).name, cursor: recent.nextCursor })
  assert.equal(target.type, "session_matches")
  assert.deepEqual(target.sessions.map(row => row.id), [rows.at(-1).id])
  assert.equal(target.nextCursor, null)
  const search = { initialRows: recent.sessions.length, matchReplies: 1, matches: target.sessions.length,
    bytes: Buffer.byteLength(JSON.stringify(target)) }
  async function reader(changes) {
    const client = await connect(changes ? ["session.pages", "session.changes"] : ["session.pages"])
    const loader = new SessionPageLoader()
    let frames = 0, bytes = 0, retries = 0
    const send = async frame => {
      const reply = await client.query(frame)
      if (reply.type === "error") {
        retries++
        throw new RelayError(reply.code, reply.message, reply.retryAfterMs)
      }
      assert.equal(reply.type, "session_list")
      frames++
      bytes += Buffer.byteLength(JSON.stringify(reply))
      return reply
    }
    async function load(mode) {
      const read = loader.begin("pc", mode, true, changes)
      assert.ok(read)
      try {
        const result = await loader.fetch(read, send)
        loader.commit(read, result)
        return result
      } finally { loader.finish(read) }
    }
    let current = await load("ensure")
    while (current.truncated) current = await load("more")
    assert.equal(current.sessions.length, rows.length)
    return async () => {
      frames = bytes = retries = 0
      current = await load("refresh")
      assert.deepEqual(current.sessions.map(r => r.id), relay.index.orderedSessions("admin", "pc").map(r => r.id))
      return { frames, bytes, retries, rows: current.sessions.length, title: current.sessions[0].name }
    }
  }
  const readers = await Promise.all([reader(false), reader(true)])
  assert.ok(relay.index.applyManifest("admin", "pc", {
    updatedAt: 200001, sessions: [{ ...rows.at(-1), updatedAt: 200001, name: "Edited title" }],
  }).ok)
  const [pages, changes] = await Promise.all(readers.map(read => read()))
  assert.equal(pages.title, "Edited title")
  assert.equal(changes.title, pages.title)
  assert.equal(pages.frames, 64)
  assert.equal(changes.frames, 1)
  assert.equal(pages.retries, 0)
  assert.equal(changes.retries, 0)
  console.log(JSON.stringify({ unit: "uncompressed JSON response bytes", search, pages, changes }, null, 2))
} finally { await close() }
