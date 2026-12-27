// Reproducible personal API load lab. Run on an idle local host:
//   node test/labs/relay-load.mjs 10000
// The relay gets its own process and a private ephemeral data directory.
// Sample pongs on a separate event loop. A publisher can spend tens of
// milliseconds serializing a large catalog even when the relay is idle.
import assert from "node:assert/strict"
import { once } from "node:events"
import { fork } from "node:child_process"
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"
import { randomBytes } from "node:crypto"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { fileURLToPath } from "node:url"
import { setImmediate as nextTurn } from "node:timers/promises"
import { openDataRelay } from "../helpers/data-relay.mjs"
import WebSocket from "ws"

const caps = ["session.batch", "session.resync", "session.pages", "session.changes", "session.search", "room.delta"]
const version = 5
const now = () => performance.now()
const rounded = value => Number(value.toFixed(3))
const distribution = numbers => {
  const sorted = [...numbers].sort((a, b) => a - b)
  const at = q => rounded(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] || 0)
  return { n: sorted.length, p50: at(.5), p95: at(.95), max: at(1) }
}
const memory = () => {
  const { heapUsed, rss, external } = process.memoryUsage()
  return { heapMB: rounded(heapUsed / 1048576), rssMB: rounded(rss / 1048576), externalMB: rounded(external / 1048576) }
}

async function child() {
  const { relay, close } = await openDataRelay({ ratePerSec: 3000, rateBurst: 3000 })
  const delay = monitorEventLoopDelay({ resolution: 1 })
  let cpu, elu, started
  process.on("message", async command => {
    if (command?.remove) {
      process.send(relay.index.forgetSession("admin", "pc", command.remove))
      return
    }
    if (command === "close") {
      process.removeAllListeners("disconnect")
      delay.disable()
      await close()
      process.disconnect()
      return
    }
    if (command === "begin") {
      delay.reset()
      delay.enable()
      cpu = process.cpuUsage()
      elu = performance.eventLoopUtilization()
      started = now()
      process.send("started")
      return
    }
    if (command === "end") {
      const cost = process.cpuUsage(cpu)
      const spent = performance.eventLoopUtilization(elu)
      delay.disable()
      process.send({
        ms: rounded(now() - started), cpuMs: rounded((cost.user + cost.system) / 1000),
        activeMs: rounded(spent.active), eventLoopP99ms: rounded(delay.percentile(99) / 1e6),
        eventLoopMaxMs: rounded(delay.max / 1e6), ...memory(),
      })
      return
    }
    if (command === "memory") {
      global.gc()
      process.send({ ...memory(), peakMB: rounded(process.resourceUsage().maxRSS / 1024) })
    }
  })
  process.once("disconnect", () => { void close() })
  process.send({
    local: [relay.localPort, relay.cfg.localToken],
    viewer: [relay.viewerPort, relay.cfg.viewerToken],
  })
}

async function connect(role, [port, token]) {
  const socket = new WebSocket("ws://127.0.0.1:" + port, { perMessageDeflate: false })
  const inbox = [], waiting = new Set()
  const stats = { bytes: 0, frames: 0, sent: 0, uploads: 0, encodeMs: 0, sendMs: 0, peakBuffered: 0 }
  function send(value) {
    const start = now()
    const text = JSON.stringify(value)
    const encoded = now()
    stats.sent += Buffer.byteLength(text)
    stats.uploads++
    socket.send(text)
    stats.encodeMs += encoded - start
    stats.sendMs += now() - encoded
    stats.peakBuffered = Math.max(stats.peakBuffered, socket.bufferedAmount)
  }
  function next(match) {
    const i = inbox.findIndex(match)
    if (i !== -1) return Promise.resolve(inbox.splice(i, 1)[0])
    return new Promise((resolve, reject) => {
      const reader = { match, resolve: value => { clearTimeout(timer); waiting.delete(reader); resolve(value) } }
      const timer = setTimeout(() => { waiting.delete(reader); reject(new Error("No correlated reply")) }, 15000)
      waiting.add(reader)
    })
  }
  socket.on("message", raw => {
    stats.bytes += raw.length
    stats.frames++
    const frame = JSON.parse(raw.toString())
    for (const reader of waiting) if (reader.match(frame)) return reader.resolve(frame)
    if (frame.type === "error") throw new Error(frame.code)
    if (frame.type !== "update") inbox.push(frame)
  })
  await once(socket, "open")
  send({ type: "auth", token, role, proto: version, caps })
  const auth = await next(f => f.type === "auth_result")
  assert.equal(auth.ok, true)
  let seq = 0
  async function read(op, params) {
    const id = "read" + ++seq
    send({ type: "query", op, id, params: { deviceId: "pc", accessRevision: auth.accessRevision, ...params } })
    const frame = await next(f => f.id === id)
    assert.ok(frame.ok, frame.error?.code)
    return frame.data
  }
  return { socket, send, next, read, auth, stats }
}

// Neither the relay child nor the loopback publisher can defer the
// observer's timers or pong handling by doing synchronous JavaScript.
async function observe() {
  const { socket } = await connect("viewer", workerData)
  let sample, barrier
  const pings = []
  const ping = () => socket.ping(String(now()))
  socket.on("pong", raw => {
    const stamp = raw.toString()
    if (stamp === "barrier") {
      clearTimeout(barrier)
      assert.ok(pings.length, "viewer ping was not acknowledged")
      parentPort.postMessage(distribution(pings))
    } else if (Number.isFinite(Number(stamp))) pings.push(now() - Number(stamp))
  })
  parentPort.on("message", command => {
    if (command === "begin") {
      pings.length = 0
      sample = setInterval(ping, 5)
      ping()
      parentPort.postMessage("started")
    } else {
      clearInterval(sample)
      barrier = setTimeout(() => { throw new Error("No observer pong") }, 15000)
      socket.ping("barrier")
    }
  })
  parentPort.postMessage("ready")
}

function rows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: "log-" + String(i).padStart(5, "0"), path: "/sessions/project-" + (i % 17) + "/" + i + ".jsonl",
    name: "Review notes " + i, firstMessage: "Review this result 检查输出内容 with me. ".repeat(3),
    cwd: "/workspace/demo-" + i % 17, createdAt: i + 1, updatedAt: count - i + 10,
    messageCount: i + 1, sizeBytes: i * 123 + 1, active: false, fileRevision: "r-" + i,
    lastModel: { provider: "local", modelId: "test-only" }, lastThinkingLevel: "high", parentSession: null,
  }))
}

function writer(pc) {
  let sequence = 0
  let digest, total
  const target = {
    deviceId: "pc", root: "/sessions", coverage: "tree", generation: pc.auth.manifestBatch.generation,
  }
  async function confirm(id) {
    const receipt = await pc.next(f => f.type === "session_manifest_applied" && f.batchId === id)
    assert.ok(receipt.ok, receipt.code)
    assert.equal(receipt.sequence, sequence)
    digest = receipt.catalogDigest
  }
  async function publish(input, full) {
    const id = randomBytes(16).toString("hex")
    const updatedAt = Date.now()
    const count = Math.max(1, Math.ceil(input.length / 400))
    if (full) total = input.length
    sequence++
    for (let index = 0; index < count; index++) {
      const sessions = input.slice(index * 400, (index + 1) * 400)
      const batch = { id, index, count, total: input.length }
      pc.send({
        type: "session_manifest", ...target, scope: "device", sequence, batch, full, truncated: false, updatedAt, sessions,
      })
    }
    await confirm(id)
  }
  async function verify(replacements) {
    const batchId = randomBytes(16).toString("hex")
    assert.match(digest, /^[a-f0-9]{64}$/)
    const proof = { ...target, sequence: ++sequence, batchId, total }
    pc.send(replacements ? { type: "session_catalog_patch", ...proof, baseDigest: digest, replacements }
      : { type: "session_catalog_check", ...proof, digest })
    await confirm(batchId)
  }
  return { verify, publish }
}

async function run(count) {
  assert.ok(Number.isSafeInteger(count) && count >= 500 && count <= 15000)
  const start = now()
  const processHost = fork(fileURLToPath(import.meta.url), ["--relay"], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], execArgv: ["--expose-gc"],
  })
  function ask(command) {
    const event = once(processHost, "message")
    if (command) processHost.send(command)
    return event.then(([data]) => data)
  }
  const peers = []
  let observer
  const report = { version, count, node: process.version }
  try {
    const endpoints = await ask()
    report.startMs = rounded(now() - start)
    observer = new Worker(new URL(import.meta.url), { workerData: endpoints.viewer })
    const [pc, a, b] = await Promise.all([
      connect("local", endpoints.local), connect("viewer", endpoints.viewer), connect("viewer", endpoints.viewer),
      once(observer, "message"),
    ])
    peers.push(pc, a, b)
    const sample = command => {
      const answer = once(observer, "message")
      observer.postMessage(command)
      return answer.then(([data]) => data)
    }
    pc.send({ type: "device_register", device: { sessionAccess: "all", id: "pc", name: "Lab", platform: "linux", requiresSealedContent: false } })
    const registered = await pc.next(f => f.type === "room_list" && f.devices.some(d => d.accessRevision))
    const accessRevision = registered.devices.find(d => d.id === "pc").accessRevision
    for (const peer of [a, b]) peer.auth.accessRevision = accessRevision
    const measure = async (name, iterations, operation) => {
      const timings = []
      for (const p of [a, b]) p.stats.bytes = p.stats.frames = 0
      pc.stats.sent = pc.stats.uploads = pc.stats.encodeMs = pc.stats.sendMs = pc.stats.peakBuffered = 0
      await Promise.all([ask("begin"), sample("begin")])
      for (let i = 0; i < iterations; i++) {
        const t = now()
        await operation(i)
        timings.push(now() - t)
      }
      const [server, otherViewerMs] = await Promise.all([ask("end"), sample("end")])
      report[name] = {
        ...server, requestsMs: distribution(timings), otherViewerMs,
        computerEncodeMs: rounded(pc.stats.encodeMs), computerSendMs: rounded(pc.stats.sendMs),
        computerPeakBuffered: pc.stats.peakBuffered,
        bytes: a.stats.bytes + b.stats.bytes, frames: a.stats.frames + b.stats.frames,
        computerBytes: pc.stats.sent, computerFrames: pc.stats.uploads,
      }
    }
    const data = rows(count)
    const { publish, verify } = writer(pc)
    report.empty = await ask("memory")
    await measure("import", 1, () => publish(data, true))
    const first = await a.read("sessions.list", { limit: 100 })
    assert.equal(first.total, count)
    assert.equal(first.sessions[0].name, data[0].name)
    report.populated = await ask("memory")
    await measure("unchanged", 40, () => verify())
    assert.ok(report.unchanged.computerBytes < 40 * 512)
    // Keep measuring the full upload when no useful proof is available.
    await measure("fullReplay", 4, () => publish(data, true))
    await measure("firstPage", 80, async i => {
      const result = await (i % 2 ? a : b).read("sessions.list", { limit: 100 })
      assert.equal(result.total, count)
      assert.equal(result.sessions.length, 100)
    })
    await measure("conditional", 150, async i => {
      const result = await (i % 2 ? a : b).read("sessions.list", { limit: 100, ifRevision: first.revision })
      assert.equal(result.kind, "unchanged")
    })
    await measure("search", 24, async i => {
      const result = await (i % 2 ? a : b).read("sessions.search", { query: "absent keyword " + i })
      assert.equal(result.sessions.length, 0)
    })
    await measure("patch", 24, async i => {
      const pos = data.length - 81 - i
      data[pos] = { ...data[pos], updatedAt: count + 50 + i, fileRevision: "patch-" + i, name: "Patch " + i }
      await verify([data[pos]])
      const result = await b.read("sessions.list", { limit: 100 })
      assert.equal(result.sessions[0].id, data[pos].id)
      assert.equal(result.sessions[0].name, "Patch " + i)
    })
    assert.ok(report.patch.computerBytes < 24 * 1024)
    await measure("oneChange", 80, async i => {
      const pos = data.length - 1 - i
      data[pos] = { ...data[pos], updatedAt: count + 100 + i, fileRevision: "edit-" + i, name: "Edit " + i }
      await publish([data[pos]], false)
      const result = await a.read("sessions.list", { limit: 100 })
      assert.equal(result.sessions[0].id, data[pos].id)
    })
    await measure("deletion", 12, async i => {
      const id = data[100 + i].id
      const event = once(processHost, "message")
      processHost.send({ remove: id })
      const [ok] = await event
      assert.equal(ok, true)
    })
    await nextTurn()
    report.final = await ask("memory")
    assert.equal((await a.read("sessions.list", { limit: 1 })).total, count - 12)
    return report
  } finally {
    await observer?.terminate()
    peers.forEach(peer => peer.socket.terminate())
    if (processHost.connected) {
      const exit = once(processHost, "exit")
      processHost.send("close")
      await exit
    }
  }
}

if (!isMainThread) await observe()
else if (process.argv[2] === "--relay") await child()
else console.log(JSON.stringify(await run(+(process.argv[2] ?? 10000))))
