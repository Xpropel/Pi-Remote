// Read a private schedule table from disk, then project all room previews
// and check which rooms must survive an idle sweep. No clocks or real jobs.
// node --expose-gc test/labs/schedule-roster.mjs [rooms] [entries] [repeats] [checkout]
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const root = resolve(process.argv[5] || ".")
const { ScheduleStore } = createRequire(import.meta.url)(join(root, "relay/scheduleStore.js"))
const rooms = Number(process.argv[2] || 2000)
const entries = Number(process.argv[3] || 1000)
const repeats = Number(process.argv[4] || 15)
for (const [n, max] of [[rooms, 50000], [entries, 25000], [repeats, 100]]) {
  assert.ok(Number.isSafeInteger(n) && n >= 1 && n <= max)
}
const accountId = "admin", deviceId = "pc", now = 1800000000000
const active = Math.min(24, entries, rooms)
const temporary = mkdtempSync(join(tmpdir(), "pi-timer-read-"))
const ids = Array.from({ length: rooms }, (_, i) => ({ id: "room-" + i, deviceId, accountId }))
const store = new ScheduleStore(temporary, { now: () => now })
const key = i => "intent-" + String(i).padStart(10, "0")
function seed() {
  const file = store._file(accountId)
  mkdirSync(dirname(file), { recursive: true })
  const rows = Array.from({ length: entries }, (_, i) => ({
    id: "sch_" + i.toString(16).padStart(16, "0"), creationKey: key(i),
    accountId, deviceId, roomId: ids[i % rooms].id, segment: "follow_up", text: "Schedule only for testing. ".repeat(10),
    createdAt: now - entries + i, stateAt: now, nextAt: now + 60000, at: now + 60000, expireAt: now + 86400000,
    kind: "once", firedCount: 0, ...(i < active ? { state: "armed" } : { state: "retired", retireReason: "canceled" }),
  }))
  writeFileSync(file, JSON.stringify({ v: 1, accountId, entries: rows }))
}

function timed(read, expected) {
  let observed
  const samples = []
  for (let n = 0; n < repeats + 2; n++) {
    const start = performance.now()
    observed = read()
    const elapsed = performance.now() - start
    assert.equal(observed, expected)
    if (n >= 2) samples.push(elapsed)
  }
  samples.sort((a, b) => a - b)
  return { median: +samples[Math.floor(repeats / 2)].toFixed(3), max: +samples.at(-1).toFixed(3) }
}

try {
  seed()
  global.gc?.()
  const memory = process.memoryUsage().heapUsed
  const start = performance.now()
  store.prime(accountId)
  const loadMs = +(performance.now() - start).toFixed(2)
  assert.equal(store.unavailable(accountId), false)
  const lists = timed(() => {
    let found = 0
    for (const { id } of ids) found += store.listRoom(accountId, id, now, deviceId).length
    return found
  }, entries)
  const retained = timed(() => {
    let found = 0
    for (const room of ids) if (store.keepsRoom(room, now)) found++
    return found
  }, active)
  const reconciled = timed(() => {
    let found = 0
    for (let i = 0; i < entries; i++) if (store.findCreation(accountId, key(i), now)) found++
    return found
  }, entries)
  global.gc?.()
  const heapKiB = Math.round((process.memoryUsage().heapUsed - memory) / 1024)
  console.log(JSON.stringify({ root, rooms, entries, loadMs, heapKiB, lists, retained, reconciled }))
} finally {
  rmSync(temporary, { force: true, recursive: true })
}
