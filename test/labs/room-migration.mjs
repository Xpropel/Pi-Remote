// Exercise the actual two listeners and production persistence. The relay
// lives in a separate process so client-side sealing is not charged to it.
// node test/labs/room-migration.mjs [source MiB=32] [page KiB=2048] [message KiB=32] [receipt latency ms=0]
import assert from "node:assert/strict"
import { fork } from "node:child_process"
import { parentPort, Worker, workerData } from "node:worker_threads"
import crypto from "node:crypto"
import { once } from "node:events"
import net from "node:net"
import { Transform } from "node:stream"
import fs from "node:fs"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import keys from "../helpers/key-room.cjs"
import seal from "../../deploy/lib/attach-launch.cjs"
import { canonicalJson } from "../../relay/canonicalJson.js"

const [mib, pageKiB, itemKiB, delay] = [32, 2048, 32, 0].map((v, i) => Number(process.argv[i + 2] ?? v))
assert.ok(Number.isSafeInteger(delay) && delay >= 0 && delay <= 1000)
const count = Math.ceil(mib * 1024 / itemKiB)
assert.ok([mib, pageKiB, itemKiB].every(n => Number.isSafeInteger(n) && n > 0))
assert.ok(mib <= 160 && itemKiB <= 8000 && pageKiB <= 11000 && count <= 200000)
const pageSize = Math.max(1, Math.floor(pageKiB * 1024 / (Math.ceil(itemKiB * 1024 * 4 / 3) + 400)))
const room = "large-migration"
const tag = crypto.randomBytes(12).toString("hex")
const fixture = "a".repeat(itemKiB * 1024)
const record = i => ({ role: i % 2 ? "assistant" : "user", timestamp: i + 1, content: tag + "-" + i + "-" + fixture })
const round = n => Math.round(n * 100) / 100
const percentile = (values, p) => round(values.slice().sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] || 0)

async function serve() {
  const relay = await keys.boot({ persistTranscripts: true, viewerHost: "127.0.0.1", localHost: "127.0.0.1" })
  let closed = false
  const cleanup = async () => {
    if (closed) return
    closed = true
    try { await relay.close() } finally { fs.rmSync(relay.__dir, { recursive: true, force: true }) }
  }
  process.once("disconnect", cleanup)
  process.on("message", async msg => {
    if (msg.type === "start") {
      for (let i = 0; i < count; i++) {
        relay.store.record(room, { type: "message_end", message: { ...record(i), content: msg.tag + "-" + i + "-" + fixture } })
        if (!((i + 1) % pageSize)) relay.store.flushAll()
      }
      relay.store.flushAll()
      global.gc?.()
      const usage = process.memoryUsage()
      const cost = process.cpuUsage()
      const sample = { rss: usage.rss, heap: usage.heapUsed }
      const watch = setInterval(() => {
        const now = process.memoryUsage()
        sample.rss = Math.max(sample.rss, now.rss)
        sample.heap = Math.max(sample.heap, now.heapUsed)
      }, 5)
      process.once("message", () => {
        clearInterval(watch)
        const time = process.cpuUsage(cost)
        const active = relay.store.rooms.get(room)
        process.send({
          cpuMs: round((time.user + time.system) / 1000), heapGrowthMiB: round((sample.heap - usage.heapUsed) / 2 ** 20),
          rssGrowthMiB: round((sample.rss - usage.rss) / 2 ** 20), count: active.msgCount,
          file: active.file, retained: active.recentBytes, pending: relay.store.migrations.jobs.size,
        })
      })
      process.send({ localPort: relay.localPort, viewerPort: relay.viewerPort })
    }
    if (msg.type === "close") {
      await cleanup()
      process.disconnect()
    }
  })
  process.send({ ready: true })
}

// A viewer in a different event loop must not inherit synchronous page
// preparation or response handling pauses from the writer.
async function observe() {
  const monitor = (await keys.authedViewer(workerData)).conn
  const samples = []
  monitor.ws.on("pong", data => {
    if (data.length === 8) samples.push(performance.now() - data.readDoubleLE())
  })
  const ping = () => {
    const time = Buffer.alloc(8)
    time.writeDoubleLE(performance.now())
    monitor.ws.ping(time)
  }
  const timer = setInterval(ping, 5)
  ping()
  parentPort.postMessage("ready")
  await once(parentPort, "message")
  clearInterval(timer)
  await keys.keyBarrier(monitor)
  monitor.close()
  parentPort.postMessage(samples)
}

// Add controlled latency only to the returning acknowledgements on the
// writer's TCP connection. The second viewer connects directly. There is
// at most one page in flight, so the delay is paid once per receipt.
async function delayedReplies(port) {
  const proxy = net.createServer(writer => {
    const backend = net.connect(port, "127.0.0.1")
    const replies = new Transform({
      transform(data, _, next) { setTimeout(next, delay, null, data) },
    })
    function close() {
      writer.destroy()
      backend.destroy()
      replies.destroy()
    }
    writer.once("error", close).once("close", close)
    backend.once("error", close).once("close", close)
    writer.pipe(backend)
    backend.pipe(replies).pipe(writer)
  })
  proxy.listen(0, "127.0.0.1")
  await once(proxy, "listening")
  return proxy
}

async function main() {
  const server = fork(fileURLToPath(import.meta.url), process.argv.slice(2), {
    env: { ...process.env, PI_MIGRATION_LAB_CHILD: "1" }, execArgv: ["--expose-gc"],
  })
  const next = async () => (await once(server, "message", { signal: AbortSignal.timeout(30000) }))[0]
  let pc, other, monitor, proxy
  try {
    assert.equal((await next()).ready, true)
    server.send({ type: "start", tag })
    const relay = await next()
    const deviceId = "lab-host"
    const pair = keys.genDeviceKeys()
    other = (await keys.authedViewer(relay)).conn
    await keys.pairDeviceWithKeys(relay, other, deviceId, pair)
    if (delay) proxy = await delayedReplies(relay.localPort)
    const endpoint = proxy ? { ...relay, localPort: proxy.address().port } : relay
    pc = (await keys.deviceKeyAuth(endpoint, deviceId, pair)).conn
    const key = crypto.randomBytes(32)
    const pointer = { ackFp: crypto.randomBytes(8).toString("hex"), rckWrap: crypto.randomBytes(60).toString("base64") }
    await keys.reportKey(pc, pointer.ackFp)
    monitor = new Worker(new URL(import.meta.url), { workerData: relay })
    await once(monitor, "message")
    const started = performance.now()
    pc.send({ type: "room_register", room: { id: room, instance: "abcde1223456", epoch: 1, deviceId } })
    const reg = await pc.type("room_registered", () => true, 20000)
    const checkingMs = round(performance.now() - started)
    assert.equal(reg.msgCount, count)
    assert.equal(reg.keyPending, true)
    const { nonce, rev } = reg.migrationSource
    const hash = crypto.createHash("sha256").update("pi-remote-migration-source-v1\n" + room + "\n" + rev + "\n" + nonce + "\n")
    for (let i = 0; i < count; i++) hash.update(canonicalJson(record(i))).update("\n")
    const sourceDigest = hash.digest("hex")
    const transferStart = performance.now()
    const id = crypto.randomBytes(16).toString("hex")
    const receipts = []
    let page = 0, wire = 0
    for (let from = 0; from < count; from += pageSize) {
      const messages = Array.from({ length: Math.min(count - from, pageSize) }, (_, j) => {
        const row = record(from + j)
        const json = JSON.stringify(row)
        const h = crypto.createHmac("sha256", key).update(json).digest("hex")
        return { enc: 1, role: row.role, h, ct: seal.sealAckText(key, json) }
      })
      const landed = from + messages.length
      const final = landed === count
      const lastHash = messages.at(-1).h
      const frame = JSON.stringify({ type: "snapshot", room, busy: false, enc: 1, ...pointer, messages,
        migration: { id, sourceDigest, baseRev: reg.rev, index: page, from, total: count, lastHash, final } })
      wire += Buffer.byteLength(frame)
      const sent = performance.now()
      pc.ws.send(frame)
      const result = await pc.wait(f => f.type === "migration_progress" || f.type === "migration_result" || f.type === "error", 15000)
      receipts.push(performance.now() - sent)
      assert.equal(result.type, final ? "migration_result" : "migration_progress", result.reason)
      assert.equal(result.id, id)
      assert.equal(final ? result.msgCount : result.landed, landed, result.reason)
      assert.equal(result.lastHash, lastHash)
      if (!final) assert.equal(result.index, page)
      page++
    }
    const done = await pc.type("room_registered")
    const elapsedMs = round(performance.now() - started)
    monitor.postMessage("done")
    const [latencies] = await once(monitor, "message")
    assert.notEqual(done.rev, reg.rev)
    assert.equal(done.msgCount, count)
    assert.equal(done.enc, 1)
    server.send({ type: "metrics" })
    const { file, ...metrics } = await next()
    assert.equal(metrics.pending, 0)
    let verified = 0
    for await (const line of createInterface({ input: fs.createReadStream(file) })) {
      assert.equal(line.includes(tag), false)
      const row = JSON.parse(line)
      if (row.k !== "msg") continue
      assert.equal(row.seq, verified + 1)
      assert.equal(row.enc, 1)
      assert.deepEqual(seal.openAckJson(key, row.ct), record(verified++))
    }
    assert.equal(verified, count)
    console.log(JSON.stringify({
      mib, pageKiB, itemKiB, delay, pages: page, verified, wire, elapsedMs, checkingMs, transferMs: round(elapsedMs - (transferStart - started)), ...metrics,
      receiptP95: percentile(receipts, .95), receiptMax: percentile(receipts, 1), probes: latencies.length,
      viewerP95: percentile(latencies, .95), viewerMax: percentile(latencies, 1),
    }))
  } finally {
    if (monitor) await monitor.terminate()
    pc?.close()
    other?.close()
    proxy?.close()
    if (server.connected) {
      const exited = once(server, "exit")
      server.send({ type: "close" })
      await exited
    }
  }
}

if (parentPort) await observe()
else if (process.env.PI_MIGRATION_LAB_CHILD) await serve()
else await main()
