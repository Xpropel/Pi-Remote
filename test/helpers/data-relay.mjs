import assert from "node:assert/strict"
import { once, on } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import WebSocket from "ws"

const require = createRequire(import.meta.url)

export function sessionRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: "session-" + String(i).padStart(5, "0"),
    updatedAt: 10_000 + Math.floor((count - i) / 4),
    cwd: "/work/project-" + i % 4, path: "/sessions/" + i + ".jsonl",
    name: "Notes for session " + i, firstMessage: "Review the latest changes and report results. ".repeat(3),
    messageCount: i + 2, lastModel: { provider: "local", modelId: "test" }, lastThinkingLevel: "high",
  }))
}

export async function openDataRelay(options = {}, server = "../../relay/server.js") {
  const { startRelay } = require(server)
  const dir = await mkdtemp(join(tmpdir(), "pi-interface-"))
  const sockets = new Set()
  let relay
  try {
    relay = await startRelay({
      localHost: "127.0.0.1", viewerHost: "127.0.0.1",
      localPort: 0, viewerPort: 0, quiet: true, exitOnListenError: false,
      dataDir: join(dir, "rooms"), accountsDir: join(dir, "accounts"),
      localToken: randomUUID(), viewerToken: randomUUID(), perMessageDeflate: false,
      persistTranscripts: false, ...options,
    })
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  function populate(rows, rooms = 0, deviceId = "pc", accountId = "admin") {
    relay.index.upsertDevice(accountId, { id: deviceId, platform: "linux", name: "Workstation", updatedAt: 1 })
    const applied = relay.index.applyManifest(accountId, deviceId, { full: true, sessions: rows, updatedAt: 100_000 })
    assert.equal(applied.ok, true)
    for (const row of rows.slice(0, rooms)) {
      Object.assign(relay.rooms.get(row.id), { accountId, deviceId, cwd: row.cwd, label: row.name, online: true })
    }
  }
  async function connect(caps = [], role = "viewer") {
    const port = role === "viewer" ? relay.viewerPort : relay.localPort
    const socket = new WebSocket("ws://127.0.0.1:" + port, { perMessageDeflate: false })
    sockets.add(socket)
    await once(socket, "open")
    const stream = on(socket, "message", { close: ["close"] })
    let seq = 0
    const send = frame => socket.send(JSON.stringify(frame))
    async function next(match = () => true) {
      const timer = setTimeout(() => socket.terminate(), 5000)
      try {
        for (;;) {
          const { done, value } = await stream.next()
          if (done) throw new Error("Socket closed while awaiting a frame")
          const message = JSON.parse(value[0])
          if (match(message)) return message
        }
      } finally { clearTimeout(timer) }
    }
    async function query(input = {}) {
      const id = "q" + ++seq
      send({ type: "get_sessions", deviceId: "pc", ...input, id })
      return next(msg => msg.id === id)
    }
    send({ type: "auth", role, token: role === "viewer" ? relay.cfg.viewerToken : relay.cfg.localToken, proto: 4, caps })
    const auth = await next(msg => msg.type === "auth_result")
    assert.equal(auth.ok, true)
    return { auth, send, next, query, socket }
  }
  async function close() {
    for (const socket of sockets) socket.terminate()
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { relay, populate, connect, close }
}
