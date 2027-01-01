// Measure the account-scoped online-device projection. No sockets or LAN
// interfaces are accessed. An observer represents an open Devices page.
// node test/labs/controller-directory.mjs [connections] [observers] [rounds] [checkout]
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { resolve, join } from "node:path"
import { setImmediate as drain } from "node:timers/promises"
const count = Number(process.argv[2] || 80)
const observers = Number(process.argv[3] ?? 2)
const rounds = Number(process.argv[4] || 20)
const checkout = resolve(process.argv[5] || ".")
assert.ok(Number.isSafeInteger(count) && count >= 1 && count <= 500)
assert.ok(Number.isSafeInteger(observers) && observers >= 0 && observers <= count)
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100)
const api = createRequire(import.meta.url)(join(checkout, "relay/controllers.js"))
const accountId = "admin"
const config = { viewerHost: "0.0.0.0", lanPolicy: "private-subnet", viewerPort: 7002, publicUrl: "https://example.invalid/" }
const metrics = { frames: 0, bytes: 0, networkReads: 0 }
let last
const deps = { networkInterfaces: () => { metrics.networkReads++; return {} } }
const viewers = new Set(Array.from({ length: count }, (_, i) => ({
  readyState: 1, _state: { authed: true, accountId, caps: new Set(["viewer.controllers"]),
    controller: api.createControllerMeta({ label: "Device " + i }, "", { now: 10000 + i }) },
  send(text) { last = text; metrics.frames++; metrics.bytes += Buffer.byteLength(text) },
})))
const directory = api.ControllerDirectory && new api.ControllerDirectory({ viewers }, config, {}, deps)
const changed = directory ? () => directory.changed() : api.createControllersBroadcaster({ viewers }, config, {}, deps)
if (directory) {
  for (const socket of [...viewers].slice(0, observers)) directory.watch(socket, accountId)
}
const samples = []
for (let i = 0; i < rounds + 2; i++) {
  if (i === 2) { for (const key in metrics) metrics[key] = 0 }
  const start = performance.now()
  changed()
  await drain()
  if (i >= 2) samples.push(performance.now() - start)
}
if (last) {
  const sent = JSON.parse(last)
  assert.equal((sent.data ?? sent).controllers.length, count)
}
assert.equal(metrics.frames, rounds * (directory ? observers : count))
samples.sort((a, b) => a - b)
console.log(JSON.stringify({ checkout, count, observers, rounds, ...metrics,
  medianMs: +samples[Math.floor(rounds / 2)].toFixed(3), maxMs: +samples.at(-1).toFixed(3) }))
