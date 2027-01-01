// Measure decoded viewer frames for opening the same real annual report.
// Use only generated local Pi rows, no provider or personal session folders.
import assert from "node:assert/strict"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { usageScanSnapshot, USAGE_DAYS_MAX } from "../../deploy/lib/attach-usage.cjs"
import { openDataRelay } from "../helpers/data-relay.mjs"

const recordedDays = process.argv.includes("--long-history") ? USAGE_DAYS_MAX + 1 : 366
const root = await mkdtemp(join(tmpdir(), "pi-usage-port-"))
const deviceId = "usage-lab"
const scan = frame => frame.type === "usage_refresh"
const relay = await openDataRelay({ ratePerSec: 500, rateBurst: 500 })
try {
  const folder = join(root, "--sample--")
  const now = new Date(2026, 11, 16, 12)
  const rows = [{ type: "session", id: "annual", version: 3, cwd: root, timestamp: now.toISOString() }]
  for (let i = recordedDays - 1; i >= 0; i--) {
    const date = new Date(now)
    date.setDate(date.getDate() - i)
    const timestamp = date.toISOString()
    rows.push({ type: "message", id: "q" + i, timestamp, message: { role: "user", content: "Hello" } },
      { type: "message", id: "a" + i, timestamp, message: {
        role: "assistant", provider: "local", model: "example", content: [],
        usage: { input: 1010, output: i + 10, cacheRead: 141, cacheWrite: 2, totalTokens: i + 1163 },
      } })
  }
  await mkdir(folder)
  await writeFile(join(folder, "annual.jsonl"), rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  const { snapshot: report } = await usageScanSnapshot({ deviceId, now: now.getTime(), sessionRoot: root, useCache: false })
  assert.equal(report.days.length, Math.min(recordedDays, USAGE_DAYS_MAX))
  assert.equal(!!report.range.hasEarlierDays, recordedDays > USAGE_DAYS_MAX)
  assert.equal(report.coverage.truncated, false)
  const host = await relay.connect([], "local")
  host.send({ type: "device_register", device: {
    sessionAccess: "all", id: deviceId, name: "Desktop", platform: process.platform, projects: [root],
  } })
  await host.next()
  const viewer = await relay.connect()
  let bytes = 0
  viewer.socket.on("message", body => { bytes += body.byteLength })
  const read = viewer.call("usage.get", { deviceId })
  const request = await host.next(scan)
  host.send({ ...request, type: "usage_snapshot", ok: true, snapshot: report })
  const initial = await read
  assert.deepEqual(initial.snapshot, report)
  const snapshotId = initial.snapshotId
  assert.match(snapshotId, /^[a-f0-9]{32}$/)
  const firstBytes = bytes
  async function batch(conditional) {
    bytes = 0
    const start = performance.now()
    const begin = process.cpuUsage()
    const count = 15
    for (let i = 0; i < count; i++) {
      const data = await viewer.call("usage.get", { deviceId, ...(conditional && { ifSnapshotId: snapshotId }) })
      assert.equal(data.snapshotId, snapshotId)
      assert.equal(data.stale, false)
      if (conditional) assert.ok(data.unchanged && !data.snapshot)
      else assert.equal(data.snapshot.days.length, report.days.length)
    }
    const cpu = process.cpuUsage(begin)
    return { conditional, count, meanBytes: Math.round(bytes / count),
      elapsedMs: Math.round(performance.now() - start), cpuMs: Math.round((cpu.user + cpu.system) / 1000) }
  }
  const results = []
  for (const conditional of [false, true, true, false]) results.push(await batch(conditional))
  assert.equal(host.messages.filter(scan).length, 0)
  assert.ok(results[1].meanBytes < results[0].meanBytes / 100)
  console.log(JSON.stringify({ firstBytes, recordedDays, days: report.days.length, scans: 1, results }))
} finally {
  await relay.close()
  await rm(root, { recursive: true, force: true })
}
