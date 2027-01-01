// node --expose-gc test/labs/attach-models.mjs [models=400] [providers=4] [custom|installed]
// 101–30000 models, 1–100 providers. Example: 30000 40 custom.
// Real host handlers and paged responses, simulated in-process transport.
// Only synthetic profile and installation data. No providers are contacted.
import assert from "node:assert/strict"
import fs from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"

const total = Number(process.argv[2] ?? 400)
const providers = Number(process.argv[3] ?? 4)
const mode = process.argv[4] ?? "custom"
assert.ok(Number.isSafeInteger(total) && total >= 101 && total <= 30000, "invalid model count")
assert.ok(Number.isSafeInteger(providers) && providers >= 1 && providers <= 100, "invalid provider count")
assert.ok(mode === "custom" || mode === "installed", "expected custom or installed")
const require = createRequire(import.meta.url)
const deviceId = "model-lab"
const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "pi-model-lab-")))
const profile = join(home, "profile")
const config = join(profile, "models.json")
const env = { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: "",
  PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", PI_REMOTE_PI_BIN: join(home, "no-runtime") }
for (const name of Object.keys(process.env)) if (name.startsWith("PI_")) delete process.env[name]
Object.assign(process.env, env)
const modelId = i => "sample-" + String(i).padStart(5, "0")
const providerId = i => "lab-" + String(i).padStart(3, "0")
function write(file, body) { fs.writeFileSync(file, JSON.stringify(body), { mode: 0o600 }) }

function seed() {
  fs.mkdirSync(profile, { mode: 0o700 })
  let data
  if (mode === "installed") {
    const pkg = name => {
      const dir = join(home, "node_modules", "@earendil-works", name)
      fs.mkdirSync(dir, { mode: 0o700, recursive: true })
      write(join(dir, "package.json"), { name: "@earendil-works/" + name, version: "1.10.0" })
      return dir
    }
    env.PI_REMOTE_PI_BIN = join(pkg("pi-coding-agent"), "pi.js")
    fs.writeFileSync(env.PI_REMOTE_PI_BIN, 'throw new Error("Not an executable Pi installation")')
    data = join(pkg("pi-ai"), "dist", "providers", "data")
    fs.mkdirSync(data, { mode: 0o700, recursive: true })
  }
  const groups = {}
  for (let i = 0; i < providers; i++) {
    const provider = providerId(i)
    const models = []
    for (let n = i; n < total; n += providers) {
      // Compact definitions keep even the 30k case inside Pi's 1 MiB configuration limit.
      const row = { id: modelId(n) }
      if (total <= 4096) Object.assign(row, { name: "Model " + n, input: ["text"],
        contextWindow: 32768, maxTokens: 8192, reasoning: n % 3 === 0 })
      models.push(row)
    }
    if (!data) groups[provider] = { models }
    else {
      for (let at = 0; at < models.length; at += 10000) {
        const group = models.slice(at, at + 10000).map(row => ({ type: "chat", provider, ...row }))
        write(join(data, provider + "-" + at + ".json"), { fixture: group })
      }
    }
  }
  if (!data) write(config, { providers: groups })
}

const open = fs.openSync
let ctl, serial = 0, metrics
const round = value => Math.round(value * 10) / 10
async function measure(phase, run) {
  global.gc?.()
  metrics = { requests: 0, replies: 0, bytes: 0, configOpens: 0 }
  const start = performance.now(), cpu = process.cpuUsage()
  let last = start, gap = 0
  function tick() { const t = performance.now(); gap = Math.max(gap, t - last); last = t }
  const timer = setInterval(tick, 1)
  let result
  try { result = await run(); tick() } finally { clearInterval(timer) }
  const spent = process.cpuUsage(cpu)
  global.gc?.()
  const { rss, heapUsed } = process.memoryUsage()
  console.log(JSON.stringify({ phase, total, providers, mode, ...metrics,
    elapsedMs: round(last - start), cpuMs: round((spent.user + spent.system) / 1000), gapMaxMs: round(gap),
    rssMiB: round(rss / 1048576), heapMiB: round(heapUsed / 1048576), gc: !!global.gc }))
  return result
}

try {
  seed()
  const { AttachController } = require("../../deploy/attach.cjs")
  const { connectCatalog } = require("../helpers/attach-v5.cjs")
  const { isModelsData } = require("../../deploy/lib/contract.generated.mjs")
  const replies = new Map()
  ctl = new AttachController({ deviceId, env, projects: [], agentDir: profile, exitHome: home,
    status: false, launcher: "hidden", attachFile: join(home, "window.json"),
    writeOut() {}, exit() {}, spawnSyncImpl() { assert.fail("Unexpected process") } })
  connectCatalog(ctl, { push(reply) {
    assert.equal(reply.type, "models_result")
    assert.ok(!replies.has(reply.requestId))
    metrics.bytes += Buffer.byteLength(JSON.stringify(reply))
    metrics.replies++
    replies.set(reply.requestId, reply)
  } })
  fs.openSync = (file, ...args) => {
    if (file === config) metrics.configOpens++
    return open(file, ...args)
  }
  async function get(op, args = {}, expected = "ok") {
    const requestId = "page_" + ++serial
    metrics.requests++
    const read = ctl.handleMessage({ type: "models_request", deviceId, requestId, op, limit: 100, ...args })
    if (expected === "cancel") ctl.handleMessage({ type: "models_cancel", deviceId, requestId })
    await read
    const response = replies.get(requestId)
    replies.delete(requestId)
    if (expected === "cancel") { assert.equal(response, undefined); return }
    if (expected !== "ok") { assert.equal(response?.code, expected); return }
    assert.ok(response?.ok, response?.code)
    assert.ok(isModelsData(op, response.data))
    return response.data
  }
  const revision = await measure("eight-readers", async () => {
    const pages = await Promise.all(Array.from({ length: 8 }, () => get("models.providers")))
    const first = pages[0]
    assert.equal(first.total, providers)
    assert.equal(first.providers.reduce((n, row) => n + row.modelCount, 0), total)
    assert.ok(pages.every(page => page.revision === first.revision))
    return first.revision
  })
  const readPages = async query => {
    const count = query ? 100 : total
    let cursor, first
    const seen = new Set()
    do {
      const page = await get("models.list", { ...(cursor && { cursor }), ...(query && { query }) })
      assert.equal(page.total, count)
      assert.equal(page.revision, revision)
      first ??= page.nextCursor
      for (const row of page.models) {
        const n = Number(row.id.slice(7))
        assert.ok(n < count && row.id === modelId(n))
        assert.equal(row.provider, providerId(n % providers))
        assert.equal(row.editable, mode === "custom")
        assert.ok(!seen.has(n))
        seen.add(n)
      }
      cursor = page.nextCursor
      if (cursor) assert.ok(page.models.length > 0)
      await nextTurn()
    } while (cursor)
    assert.equal(seen.size, count)
    return first
  }
  const cursor = await measure("all-pages", () => readPages())
  assert.ok(cursor)
  await measure("filter", () => readPages("sample-000"))
  await measure("cancel", () => get("models.list", { cursor }, "cancel"))
  assert.equal(ctl.modelRequests.size, 0)
  const next = mode === "custom" ? JSON.parse(fs.readFileSync(config, "utf8")) : {
    providers: { [providerId(0)]: { models: [{ id: modelId(0) }] } },
  }
  next.providers[providerId(0)].models[0].name = "Changed locally"
  write(config, next)
  await measure("edit-and-reload", async () => {
    await get("models.list", { cursor }, "stale_cursor")
    const refreshed = await get("models.list", { provider: providerId(0) })
    assert.notEqual(refreshed.revision, revision)
    assert.equal(refreshed.models[0].name, "Changed locally")
  })
  assert.equal(ctl.modelRequests.size, 0)
  assert.equal(replies.size, 0)
} finally {
  fs.openSync = open
  ctl?.shutdown()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
}
