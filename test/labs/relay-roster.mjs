// Project the device roster from a long-lived personal account. No real
// credentials, network requests or production paths are involved.
// node --expose-gc test/labs/relay-roster.mjs [count] [rounds] [checkout]
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import { join, resolve } from "node:path"
import { createRequire } from "node:module"

const require = createRequire(import.meta.url)
const count = Number(process.argv[2] || 1000)
const rounds = Number(process.argv[3] || 40)
assert.ok(Number.isSafeInteger(count) && count > 0 && count <= 5000)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 200)
const checkout = resolve(process.argv[4] || ".")
const { AccountIndex, safeKey } = require(join(checkout, "relay/index.js"))
const { buildDeviceList } = require(join(checkout, "relay/devices.js"))
const root = fs.mkdtempSync(join(os.tmpdir(), "relay-roster-"))
const account = "admin"
const file = name => join(root, safeKey(account), name + ".jsonl")
const write = (name, records) => fs.writeFileSync(file(name), records.map(item => JSON.stringify(item)).join("\n") + "\n")
const row = i => "computer-" + i
const digest = i => i.toString(16).padStart(64, "0")
function seed() {
  fs.mkdirSync(join(root, safeKey(account)))
  const devices = [], tokens = []
  for (let i = 0; i < count; i++) {
    const id = row(i)
    devices.push({ kind: "device", id, name: id, projects: [], platform: "linux", lastAttachAt: i + 1, updatedAt: i + 1 })
    const current = { kind: "token", deviceId: id, hash: digest(i), createdAt: i + 1 }
    tokens.push({ ...current, hash: digest(i + count), revokedAt: i + 2 })
    tokens.push(i % 5 === 0 ? { ...current, revokedAt: i + 2 } : current)
  }
  write("devices", devices)
  write("device-tokens", tokens)
}

try {
  seed()
  global.gc?.()
  const base = process.memoryUsage().heapUsed
  const start = performance.now()
  const store = new AccountIndex(root)
  const devices = new Map(), rooms = { map: new Map() }
  const snapshot = () => buildDeviceList(store, devices, rooms, account)
  const first = snapshot()
  const openMs = performance.now() - start
  assert.equal(first.length, count)
  for (const entry of first) assert.equal(entry.paired, Number(entry.id.slice(9)) % 5 !== 0)
  const timings = []
  const cpu = process.cpuUsage()
  for (let n = 0; n < rounds; n++) {
    const begin = performance.now()
    const current = snapshot()
    timings.push(performance.now() - begin)
    assert.equal(current.length, count)
  }
  const spent = process.cpuUsage(cpu)
  timings.sort((a, b) => a - b)
  global.gc?.()
  const heapKiB = global.gc ? (process.memoryUsage().heapUsed - base) / 1024 : null
  console.log(JSON.stringify({ count, rounds, openMs, heapKiB, cpuMs: (spent.user + spent.system) / 1000,
    medianMs: timings[Math.floor(rounds / 2)], p95Ms: timings[Math.ceil(rounds * .95) - 1] },
    (_, value) => typeof value === "number" ? Math.round(value * 1000) / 1000 : value))
  store.release()
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
