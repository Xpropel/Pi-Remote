// node --expose-gc test/labs/relay-retention.mjs [rooms] [expired] [checkout]
// Exercise the actual background sweep. Every file belongs to this run.
import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { setImmediate as tick } from "node:timers/promises"

const count = Number(process.argv[2] ?? 5000)
const expired = Number(process.argv[3] ?? 100)
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 60000)
assert.ok(Number.isSafeInteger(expired) && expired >= 0 && expired <= count)
const require = createRequire(resolve(process.argv[4] ?? ".", "package.json"))
const { RoomStore } = require("./relay/store.js")
const { sweepInBackground } = require("./relay/retention.js")
require("./relay/util.js").setQuiet(true)
const root = fs.mkdtempSync(join(tmpdir(), "pi-sweep-"))
const dir = join(root, "pc", "workspace")
const store = new RoomStore(root, { persist: true, prewarm: false })
const records = new Map()
const rooms = { map: records, peek: id => records.get(id) }
const idFor = i => "session-" + String(i).padStart(26, "0")
function write(name, old) {
  const file = join(dir, name + ".jsonl")
  fs.closeSync(fs.openSync(file, "wx"))
  if (old) fs.utimesSync(file, 1, 1)
}

try {
  await store.prewarmReady()
  fs.mkdirSync(dir, { recursive: true })
  for (let i = 0; i < count; i++) write(idFor(i), i < expired)
  for (const id of ["open", "scheduled", "newer"]) write(id, true)
  write("newer.0001", false)
  records.set("open", { online: true })
  records.set("scheduled", { online: false, viewers: new Set() })
  rooms.shellHasArmedSchedule = room => room === records.get("scheduled")
  const loop = monitorEventLoopDelay({ resolution: 1 })
  const options = { store, rooms, dataDir: root, retentionDays: 30 }
  const results = []
  for (const expected of [expired, 0]) {
    global.gc?.()
    const heap = process.memoryUsage().heapUsed
    loop.reset()
    loop.enable()
    await tick()
    const before = process.cpuUsage()
    const start = performance.now()
    const task = sweepInBackground(options)
    const firstYield = performance.now() - start
    assert.equal(await task, expected)
    const total = performance.now() - start
    const cpu = process.cpuUsage(before)
    loop.disable()
    global.gc?.()
    const heapKiB = (process.memoryUsage().heapUsed - heap) / 1024
    const remaining = new Set(fs.readdirSync(dir))
    assert.equal(remaining.size, count - expired + 4)
    for (let i = 0; i < count; i++) assert.equal(remaining.has(idFor(i) + ".jsonl"), i >= expired)
    for (const id of ["open", "scheduled", "newer", "newer.0001"]) assert.ok(remaining.has(id + ".jsonl"))
    results.push({ removed: expected, firstYield, total, cpuMs: (cpu.user + cpu.system) / 1000,
      maxDelay: loop.max / 1e6, p99: loop.percentile(99) / 1e6, heapKiB })
  }
  console.log(JSON.stringify({ count, expired, results }, (key, v) => typeof v === "number" ? Math.round(v * 100) / 100 : v))
} finally {
  await store.close()
  fs.rmSync(root, { recursive: true, maxRetries: 3 })
}
