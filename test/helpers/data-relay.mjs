import assert from "node:assert/strict"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRequire } from "node:module"
import WebSocket from "ws"

const require = createRequire(import.meta.url)

/** @param {number} count */
export function sessionRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: "session-" + String(i).padStart(5, "0"),
    updatedAt: 10_000 + Math.floor((count - i) / 4),
    cwd: "/work/project-" + i % 4, path: "/sessions/" + i + ".jsonl",
    name: "Notes for session " + i, firstMessage: "Review the latest changes and report results. ".repeat(3),
    messageCount: i + 2, lastModel: { provider: "local", modelId: "test" }, lastThinkingLevel: "high",
  }))
}

/** Fields shared by frame selectors. Each operation supplies its own
 * response body after the matching frame is selected.
 * @typedef {{ type: string, id?: string, op?: string, command?: string, ok?: boolean }} FrameHeader
 */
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
    relay.index.upsertDevice(accountId, { sessionAccess: "all", id: deviceId, platform: "linux", name: "Workstation", updatedAt: 1 })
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
    // A query may finish after another read or an unsolicited update.
    // Preserve unmatched frames and match concurrent readers by identity.
    const grants = new Map()
    /** @type {FrameHeader[]} */
    const messages = []
    const waiters = new Set()
    socket.on("message", raw => {
      const msg = JSON.parse(raw.toString())
      if (msg.type === "auth_result" || (msg.type === "result" && msg.op === "roster.get" && msg.ok) ||
          (msg.type === "update" && msg.op === "roster")) {
        const snapshot = msg.type === "auth_result" ? msg : msg.data
        if (snapshot.kind !== "changes") grants.clear()
        const devices = snapshot.devices
        for (const id of devices?.removed || []) grants.delete(id)
        for (const d of Array.isArray(devices) ? devices : devices?.upsert || []) {
          if (d.accessRevision) grants.set(d.id, d.accessRevision)
          else grants.delete(d.id)
        }
      }
      for (const waiter of waiters) {
        if (waiter.match(msg)) return waiter.resolve(msg)
      }
      messages.push(msg)
    })
    socket.on("close", () => {
      for (const waiter of waiters) waiter.reject(new Error("Closed while awaiting a frame"))
    })
    await once(socket, "open")
    let seq = 0
    const send = frame => socket.send(JSON.stringify(frame))
    /** @param {(frame: FrameHeader) => boolean} [match] */
    async function next(match = () => true) {
      const i = messages.findIndex(match)
      if (i !== -1) return messages.splice(i, 1)[0]
      return new Promise((resolve, reject) => {
        const done = fn => value => {
          clearTimeout(timer)
          waiters.delete(waiter)
          fn(value)
        }
        const waiter = { match, resolve: done(resolve), reject: done(reject) }
        const timer = setTimeout(() => waiter.reject(new Error("Missing frame on local test socket")), 5000)
        waiters.add(waiter)
      })
    }
    function scoped(op, params) {
      if (!op.startsWith("sessions.") && !op.startsWith("mcp.") && op !== "usage.get") return params
      if (!params?.deviceId || Object.hasOwn(params, "accessRevision")) return params
      return { ...params, accessRevision: grants.get(params.deviceId) ?? "0".repeat(32) }
    }
    async function request(op, params = {}, id = "q" + ++seq) {
      send({ type: "query", op, params: scoped(op, params), id })
      return next(msg => msg.id === id && (msg.type === "result" || msg.type === "error"))
    }
    async function mutate(op, params, options = {}) {
      const id = options.id || "w" + ++seq
      send({ type: "mutation", op, idempotencyKey: randomUUID(), ...options, id, params: scoped(op, params) })
      return next(msg => msg.id === id && (msg.type === "result" || msg.type === "error"))
    }
    async function call(op, params, id) {
      const reply = await request(op, params, id)
      if (!reply.ok) {
        const error = reply.error ?? reply
        throw Object.assign(new Error(error.message), error)
      }
      assert.equal(reply.op, op)
      return reply.data
    }
    send({ type: "auth", role, token: role === "viewer" ? relay.cfg.viewerToken : relay.cfg.localToken, proto: 5, caps })
    const auth = await next(msg => msg.type === "auth_result")
    assert.equal(auth.ok, true, auth.code)
    assert.equal(auth.proto, 5)
    assert.equal(typeof auth.accountId, "string")
    assert.match(auth.boot, /^[a-f0-9]{12}$/)
    return { auth, send, next, request, call, mutate, socket, messages, grants, scoped }
  }
  async function close() {
    for (const socket of sockets) socket.terminate()
    await relay.close()
    await rm(dir, { recursive: true, force: true })
  }
  return { relay, populate, connect, close }
}
