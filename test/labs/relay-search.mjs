// Content search cold-start test, independent of any local Pi profile.
// node test/labs/relay-search.mjs [directories] [KB per transcript] [available files]
// The optional final path selects another checkout for A/B measurements.
import assert from "node:assert/strict"
import fs from "node:fs"
import { join, resolve } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { once } from "node:events"
import { openDataRelay } from "../helpers/data-relay.mjs"
import { publisher, observation } from "../helpers/catalog.cjs"

const [dirs, kb, stored] = [32, 128, 100].map((fallback, i) => {
  const n = Number(process.argv[i + 2] ?? fallback)
  assert.ok(Number.isInteger(n) && n >= [1, 0, 0][i] && n <= [256, 512, 200][i])
  return n
})
const server = process.argv[5] ? resolve(process.argv[5], "relay/server.js") : undefined
const width = 200
const deviceId = "pc"
const app = await openDataRelay({ persistTranscripts: true, prewarm: false }, server)
const { relay } = app

function seed() {
  const text = "x".repeat(1024 * kb)
  const sample = JSON.stringify({ k: "msg", seq: 1, m: { role: "user", content: text } }) + "\n"
  const rows = []
  const rootFor = cwd => relay.store._ownedDir({ deviceId, accountId: "admin", project: cwd, platform: "linux" })
  for (let i = 0; i < dirs; i++) {
    const folder = rootFor("/work/p-" + i)
    fs.mkdirSync(folder, { recursive: true })
    // Other transcripts in the same private library.
    for (let j = 0; j < 15; j++) fs.writeFileSync(join(folder, "other-" + j + ".jsonl"), '{"k":"meta","rev":"aaa","seq":0}\n')
  }
  let encrypted = 0
  for (let i = 0; i < width; i++) {
    const id = "row" + String(i).padStart(4, "0")
    const cwd = "/work/p-" + (i % dirs)
    rows.push(observation({ id, cwd, fileRevision: "file-" + i, updatedAt: 9000 - i }))
    if (i >= stored) continue
    const meta = { k: "meta", rev: "revision", seq: 0 }
    const secret = i % 9 === 3
    // Historical files could append metadata late, not just on line one.
    const extra = secret ? JSON.stringify({ ...meta, enc: 1, ackFp: "a".repeat(16),
      rckWrap: Buffer.alloc(60, 2).toString("base64") }) + "\n" : ""
    if (secret) encrypted++
    fs.writeFileSync(join(rootFor(cwd), id + ".jsonl"), JSON.stringify(meta) + "\n" + sample + extra)
  }
  return { rows, encrypted }
}

function instrument() {
  const stats = { readdir: 0, stat: 0, read: 0, bytes: 0, asyncDirectories: 0, asyncStat: 0, opened: 0 }
  const originals = { readdirSync: "readdir", statSync: "stat", lstatSync: "stat", readSync: "read" }
  const restore = []
  for (const [name, field] of Object.entries(originals)) {
    const op = fs[name]
    fs[name] = function (...args) {
      stats[field]++
      const result = op.apply(this, args)
      if (field === "read") stats.bytes += result
      return result
    }
    restore.push(() => { fs[name] = op })
  }
  for (const [name, field] of Object.entries({ readdir: "asyncDirectories", lstat: "asyncStat", open: "opened" })) {
    const op = fs.promises[name]
    fs.promises[name] = function (...args) {
      stats[field]++
      return op.apply(this, args)
    }
    restore.push(() => { fs.promises[name] = op })
  }
  return { stats, close() { for (const fn of restore) fn() } }
}

try {
  const pc = await app.connect([], "local")
  pc.send({ type: "device_register", device: {
    id: deviceId, name: "Bench", sessionAccess: "all", platform: "linux", requiresSealedContent: false,
  } })
  await pc.next(msg => msg.type === "room_list")
  const { rows, encrypted } = seed()
  await publisher(pc).publish(rows, { full: true })
  const [reader, other] = await Promise.all([app.connect(), app.connect()])
  const ping = async () => {
    const done = once(other.socket, "pong")
    other.socket.ping()
    await done
  }
  const turns = []
  for (let sample = 0; sample < 4; sample++) {
    const eventLoop = monitorEventLoopDelay({ resolution: 1 })
    eventLoop.enable()
    await ping()
    const io = instrument()
    const cpu = process.cpuUsage()
    const start = performance.now()
    // Count all cursor continuations. Time to first dispatch matters
    // to interactive clients, total time includes the final page too.
    let cursor, dispatch, competingMs, pages = 0, skipped = 0, scanned = 0
    const ids = new Set()
    do {
      const page = reader.call("sessions.searchContent", { deviceId, query: "lookup", ...(cursor && { cursor }) })
      const competing = !pages && ping().then(() => performance.now() - start)
      const request = await pc.next(frame => frame.type === "content_search")
      dispatch ??= performance.now() - start
      for (const row of request.files) {
        const i = Number(row.id.slice(3))
        assert.ok(i >= stored || i % 9 !== 3)
        assert.ok(!ids.has(row.id))
        ids.add(row.id)
      }
      pc.send({ type: "content_result", requestId: request.requestId, deviceId, ok: true,
        data: { results: [], scannedFiles: request.files.length, partialFiles: 0, skippedFiles: 0 } })
      const data = await page
      competingMs ??= await competing
      skipped += data.skippedFiles
      scanned += data.scannedFiles
      cursor = data.nextCursor
      assert.ok(++pages <= width)
    } while (cursor)
    const total = performance.now() - start
    const usage = process.cpuUsage(cpu)
    io.close()
    await ping()
    eventLoop.disable()
    assert.equal(scanned + skipped, width)
    assert.equal(skipped, encrypted)
    assert.equal(ids.size, width - encrypted)
    turns.push({ dispatch, total, competingMs, blockedMs: eventLoop.max / 1e6,
      cpuMs: (usage.user + usage.system) / 1000, pages, offered: ids.size, ...io.stats })
  }
  console.log(JSON.stringify({ node: process.version, dirs, kb, stored, encrypted, turns },
    (_, value) => typeof value === "number" ? Math.round(value * 100) / 100 : value))
} finally {
  await app.close()
}
