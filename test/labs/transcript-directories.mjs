// Reopen one private project with many unrelated transcripts. All data is
// synthetic. node --expose-gc test/labs/transcript-directories.mjs 5000 32 [checkout] [segmentEvery] [idLength]
import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import { join, resolve } from "node:path"
import { monitorEventLoopDelay } from "node:perf_hooks"
import { setImmediate as tick } from "node:timers/promises"

const siblings = Number(process.argv[2] ?? 5000)
const count = Number(process.argv[3] ?? 32)
const segmentEvery = Number(process.argv[5] ?? 4)
assert.ok(Number.isSafeInteger(segmentEvery) && segmentEvery >= 0 && segmentEvery <= 128)
assert.ok(Number.isSafeInteger(siblings) && siblings >= 0 && siblings <= 50000)
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 128)
const idLength = Number(process.argv[6] ?? 0)
assert.ok(idLength === 0 || (Number.isSafeInteger(idLength) && idLength >= 16 && idLength <= 128))
const { RoomStore } = createRequire(import.meta.url)(resolve(process.argv[4] ?? ".", "relay/store.js"))
const target = { accountId: "admin", deviceId: "desk", cwd: "/work", platform: "linux", project: "/work" }
const ids = Array.from({ length: count }, (_, i) => "trial-" + i)
const dir = fs.mkdtempSync(join(os.tmpdir(), "pi-directory-test-"))
const settings = { persist: true, maxRoomFileBytes: 128 * 1024 * 1024 }

async function seed() {
  const db = new RoomStore(dir, { ...settings, prewarm: false })
  const root = db._ownedDir(target)
  fs.mkdirSync(root, { recursive: true })
  await db.close()
  const meta = { k: "meta", seq: 0, rev: "abbacedde123" }
  for (const [i, id] of ids.entries()) {
    const enc = i % 3 === 1
    const header = JSON.stringify(enc ? { ...meta, enc: 1, ackFp: "a".repeat(16), rckWrap: id } : meta) + "\n"
    const m = enc ? { enc: 1, role: "user", h: "a".repeat(64), ct: "A".repeat(64) } : { role: "user", content: id }
    const text = JSON.stringify({ k: "msg", seq: 1, m }) + "\n"
    if (segmentEvery && i % segmentEvery === Math.floor(segmentEvery / 2)) {
      fs.writeFileSync(join(root, id + ".0001.jsonl"), header)
      fs.writeFileSync(join(root, id + ".jsonl"), text)
    } else fs.writeFileSync(join(root, id + ".jsonl"), header + text)
  }
  for (let i = 0; i < siblings; i++) {
    const id = idLength ? ("unrelated-" + i).padEnd(idLength, "a") : "unrelated-" + i
    fs.closeSync(fs.openSync(join(root, id + ".jsonl"), "wx"))
  }
}

function instrument() {
  const counts = { syncLists: 0, asyncLists: 0, names: 0, stats: 0, syncs: 0, renames: 0 }
  const restore = []
  for (const [api, key, kind] of [
    [fs, "readdirSync", "syncLists"], [fs.promises, "readdir", "asyncLists"],
    [fs, "fsyncSync", "syncs"], [fs, "renameSync", "renames"],
    [fs, "statSync", "stats"], [fs, "lstatSync", "stats"], [fs.promises, "lstat", "stats"],
  ]) {
    const original = api[key]
    api[key] = function(...args) {
      counts[kind]++
      const value = original.apply(this, args)
      if (key === "readdirSync") counts.names += value.length
      if (key === "readdir") return value.then(entries => { counts.names += entries.length; return entries })
      return value
    }
    restore.push(() => { api[key] = original })
  }
  return { counts, stop() { for (const revert of restore) revert() } }
}

const results = []
async function measure(step, run) {
  global.gc?.()
  const base = process.memoryUsage().heapUsed
  const io = instrument()
  const loop = monitorEventLoopDelay({ resolution: 1 })
  loop.enable()
  await tick()
  const before = process.cpuUsage()
  const start = performance.now()
  const elapsed = []
  try {
    if (step === "prewarm") await run()
    else for (const [i, id] of ids.entries()) {
      const at = performance.now()
      run(id, i)
      elapsed.push(performance.now() - at)
      await tick()
    }
  } finally {
    io.stop()
    loop.disable()
  }
  const cpu = process.cpuUsage(before)
  const total = performance.now() - start
  const first = elapsed[0]
  elapsed.sort((a, b) => a - b)
  global.gc?.()
  results.push({ step, total, first, p95: elapsed[Math.ceil(.95 * elapsed.length) - 1],
    cpuMs: (cpu.user + cpu.system) / 1000, maxBlock: loop.max / 1e6,
    heapKiB: (process.memoryUsage().heapUsed - base) / 1024, ...io.counts })
}

let db
try {
  await seed()
  await measure("prewarm", async () => {
    db = new RoomStore(dir, settings)
    await db.prewarmReady()
  })
  for (const id of ids) assert.equal(db.bindTranscript(id, target), true)
  for (const step of ["probe", "repeat"]) await measure(step, (id, i) => {
    assert.equal(db.encInfo(id)?.rckWrap ?? null, i % 3 === 1 ? id : null)
    assert.equal(db.capInfo(id), null)
    assert.ok(db.lastActivityOf(id))
    assert.ok(db.exists(id))
  })
  assert.equal(db.rooms.size, 0)
  await measure("open", (id, i) => {
    const info = db.info(id)
    assert.equal(info.indexFailed, false)
    assert.equal(info.enc, Number(i % 3 === 1))
    assert.equal(info.msgCount, 1)
    assert.equal(db.snapshot(id).items.length, 1)
  })
  console.log(JSON.stringify({ siblings, count, segmentEvery, idLength, results }))
} finally {
  await db?.close()
  fs.rmSync(dir, { recursive: true, maxRetries: 3 })
}
