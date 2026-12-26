// Per-file reads in one large private archive. All data and credentials
// are temporary. Run with Node 22.19+ from the project root.
// node test/labs/relay-archive.mjs [siblings] [selections] [KiB] [other checkout] [idLength]
import assert from "node:assert/strict"
import fs from "node:fs"
import { once } from "node:events"
import { join, resolve } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { openDataRelay } from "../helpers/data-relay.mjs"
import { publisher, observation } from "../helpers/catalog.cjs"

const [siblings, count, kb] = [5000, 32, 32].map((fallback, i) => {
  const n = Number(process.argv[i + 2] ?? fallback)
  assert.ok(Number.isSafeInteger(n) && n >= [0, 1, 0][i] && n <= [50000, 64, 1024][i])
  return n
})
const idLength = Number(process.argv[6] ?? 0)
assert.ok(idLength === 0 || (Number.isSafeInteger(idLength) && idLength >= 16 && idLength <= 128))
const other = process.argv[5] ? resolve(process.argv[5], "relay/server.js") : undefined
const app = await openDataRelay({ persistTranscripts: true,
  rateBurst: 2000, ratePerSec: 2000 }, other)
const { relay } = app
const deviceId = "desk", cwd = "/work/one"
const rows = Array.from({ length: count }, (_, i) => observation({ id: "entry-" + i, cwd, fileRevision: "f-" + i }))

function seed() {
  const root = relay.store._ownedDir({ deviceId, accountId: "admin", project: cwd, cwd, platform: "linux" })
  fs.mkdirSync(root, { recursive: true })
  const header = JSON.stringify({ k: "meta", rev: "version", seq: 0 }) + "\n"
  const text = JSON.stringify({ k: "msg", seq: 1, m: { role: "user", content: "A".repeat(kb * 1024) } }) + "\n"
  for (const row of rows) fs.writeFileSync(join(root, row.id + ".jsonl"), header + text)
  for (let i = 0; i < siblings; i++) {
    const id = idLength ? ("unrelated-" + i).padEnd(idLength, "a") : "unrelated-" + i
    fs.closeSync(fs.openSync(join(root, id + ".jsonl"), "wx"))
  }
}

function countIO() {
  const stats = { asyncLists: 0, names: 0, syncLists: 0, diskReads: 0, syncStat: 0 }
  const restore = []
  for (const [api, name, field] of [
    [fs.promises, "readdir", "asyncLists"], [fs, "readdirSync", "syncLists"], [fs.promises, "open", "diskReads"],
    [fs, "lstatSync", "syncStat"], [fs, "statSync", "syncStat"],
  ]) {
    const original = api[name]
    api[name] = function(...args) {
      stats[field]++
      const value = original.apply(this, args)
      if (name === "readdir") return value.then(rows => { stats.names += rows.length; return rows })
      if (name === "readdirSync") stats.names += value.length
      return value
    }
    restore.push(() => { api[name] = original })
  }
  return { stats, close() { for (const restoreOne of restore) restoreOne() } }
}

function p95(numbers) {
  return numbers.sort((a, b) => a - b)[Math.ceil(numbers.length * .95) - 1]
}

try {
  // Separate the service startup scan from interactive archive reads.
  await relay.store.prewarmReady()
  seed()
  const pc = await app.connect([], "local")
  pc.send({ type: "device_register", device: {
    sessionAccess: "all", id: deviceId, platform: "linux", name: "Workstation", requiresSealedContent: false,
  } })
  await pc.next(m => m.type === "room_list")
  await publisher(pc, deviceId).publish(rows, { full: true })
  const [viewer, observer] = await Promise.all([app.connect(), app.connect()])
  async function preview(row, cached) {
    const id = (cached ? "again-" : "preview-") + row.id
    const result = viewer.call("sessions.preview", { deviceId, sessionId: row.id }, id)
    if (cached) return (await result).session.messages[0].text
    const request = await pc.next(m => m.type === "session_preview")
    assert.equal(request.sessionId, row.id)
    assert.equal(request.fileRevision, row.fileRevision)
    pc.send({ type: "session_archive", deviceId, previewId: request.previewId, fileRevision: row.fileRevision,
      session: { id: row.id, messages: [{ id: "user", role: "user", text: row.id }] } })
    assert.equal((await result).state, "loading")
    const event = await viewer.next(m => m.type === "update" && m.id === id)
    return event.data.session.messages[0].text
  }
  async function exportOne(row) {
    const ref = { deviceId, sessionId: row.id, fileRevision: row.fileRevision }
    const result = viewer.call("sessions.export", { ...ref, clearedAt: 0 })
    const request = await pc.next(m => m.type === "session_file")
    assert.equal(request.sessionId, row.id)
    assert.equal(request.fileRevision, row.fileRevision)
    pc.send({ type: "session_file_result", deviceId, requestId: request.requestId, ok: true,
      data: { ...ref, text: row.id, bytes: row.id.length, chars: row.id.length, format: "text" } })
    return (await result).text
  }
  const turns = []
  global.gc?.()
  const baseHeap = process.memoryUsage().heapUsed
  for (const mode of ["preview", "cache", "export", "export"]) {
    const loop = monitorEventLoopDelay({ resolution: 1 })
    loop.enable()
    const io = countIO()
    const before = process.cpuUsage()
    const start = performance.now()
    const delays = [], competing = []
    for (const row of rows) {
      const at = performance.now()
      const reading = mode === "export" ? exportOne(row) : preview(row, mode === "cache")
      const pong = once(observer.socket, "pong").then(() => performance.now() - at)
      observer.socket.ping()
      assert.equal(await reading, row.id)
      delays.push(performance.now() - at)
      competing.push(await pong)
    }
    const total = performance.now() - start
    const cpu = process.cpuUsage(before)
    io.close()
    loop.disable()
    global.gc?.()
    const heapKiB = global.gc ? (process.memoryUsage().heapUsed - baseHeap) / 1024 : null
    turns.push({ mode, total, heapKiB, cpuMs: (cpu.user + cpu.system) / 1000, readP95: p95(delays),
      observerP95: p95(competing), maxBlock: loop.max / 1e6, ...io.stats })
  }
  console.log(JSON.stringify({ siblings, count, kb, idLength, turns },
    (_, value) => typeof value === "number" ? Math.round(value * 100) / 100 : value))
} finally {
  await app.close()
}
