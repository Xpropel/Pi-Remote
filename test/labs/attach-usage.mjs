// node --expose-gc test/labs/attach-usage.mjs [files=1200] [projects=8] [toolMiB=1]
// 32–32768 files, 1–min(500, files) projects, 0–8 MiB of tool results.
// Example: node --expose-gc test/labs/attach-usage.mjs 30000 500 6
// Synthetic Pi logs in a temporary home. Only the relay transport is mocked.
// Times and memory are observations. Counts, cancellation and cleanup are checked.
import assert from "node:assert/strict"
import { once } from "node:events"
import fs from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { Worker } from "node:worker_threads"

const files = Number(process.argv[2] ?? 1200)
const projects = Number(process.argv[3] ?? 8)
const toolMiB = Number(process.argv[4] ?? 1)
assert.ok(Number.isSafeInteger(files) && files >= 32 && files <= 32768, "invalid file count")
assert.ok(Number.isSafeInteger(projects) && projects >= 1 && projects <= Math.min(files, 500), "invalid project count")
assert.ok(Number.isSafeInteger(toolMiB) && toolMiB >= 0 && toolMiB <= 8, "invalid tool payload size")

const require = createRequire(import.meta.url)
const deviceId = "usage-lab"
const home = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), "pi-usage-lab-")))
const profile = join(home, "profile")
const cachePath = join(profile, "usage-days-v5.json")
const env = { HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home, PATH: "",
  PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" }
for (const name of Object.keys(process.env)) if (name.startsWith("PI_")) delete process.env[name]
Object.assign(process.env, env)
const line = value => JSON.stringify(value) + "\n"
const round = n => Math.round(n * 10) / 10
const mib = n => round(n / 1048576)
const id = i => "sample-" + String(i).padStart(5, "0")
const timestamp = Date.now() - 1_000

function seed() {
  const { encodeCwdDir } = require("../../deploy/lib/attach-launch.cjs")
  const roots = Array.from({ length: projects }, (_, i) => join(home, "work-" + i))
  const folders = roots.map(cwd => {
    fs.mkdirSync(cwd, { mode: 0o700 })
    const dir = join(profile, "sessions", encodeCwdDir(cwd, process.platform))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  })
  const log = (i, parentId, role, text, totalTokens) => line({
    type: "message", id: i, parentId, message: { timestamp, role, content: [{ type: "text", text }],
      ...(totalTokens && { model: "sample", provider: "offline", usage: { totalTokens } }) },
  })
  const rows = log("a", null, "user", "Review the sample") + log("b", "a", "assistant", "First reply", 66) +
    log("c", "b", "user", "Continue") + log("d", "c", "assistant", "Second reply", 45)
  let long = "", last = "d"
  for (let i = 0; i < toolMiB * 16; i++) {
    long += log("tool-" + i, last, "toolResult", "x".repeat(65536))
    last = "tool-" + i
  }
  long += log("final", last, "assistant", "After tools", 22)
  const samples = []
  for (let i = 0; i < files; i++) {
    const dir = i % projects
    const file = join(folders[dir], "2026-01-01T00-00-00-000Z_" + id(i) + ".jsonl")
    const header = { type: "session", version: 3, id: id(i), cwd: roots[dir], timestamp: new Date(timestamp).toISOString() }
    fs.writeFileSync(file, line(header) + rows + (i ? "" : long), { mode: 0o600 })
    if (i < 32) samples.push({ file, last: i ? "d" : "final" })
  }
  return { roots, samples }
}

let ctl, phase, added = 0
const open = fs.promises.open
const post = Worker.prototype.postMessage
async function measure(name, run) {
  global.gc?.()
  phase = { cacheRead: 0, cacheWritten: 0, readers: new Map() }
  // Only trace the two comparable single-file updates. Worker batches
  // and the startup measurements should not pay for this instrumentation.
  const parse = JSON.parse
  let toolRows
  if (name === "tools" || name === "tools-repeat") {
    toolRows = 0
    JSON.parse = (raw, ...rest) => {
      if (typeof raw === "string" && raw.startsWith('{"type":"message","id":"tool-')) toolRows++
      return parse(raw, ...rest)
    }
  }
  const gaps = []
  const start = performance.now(), cpu = process.cpuUsage()
  let last = start
  function tick() { const now = performance.now(); gaps.push(now - last); last = now }
  const timer = setInterval(tick, 2)
  let report
  try {
    report = await run()
    for (const worker of phase.readers.keys()) worker.ref()
    await Promise.all(phase.readers.values())
    tick()
  } finally {
    clearInterval(timer)
    JSON.parse = parse
  }
  const elapsedMs = round(last - start), spent = process.cpuUsage(cpu)
  const { cacheRead, cacheWritten, readers } = phase
  assert.ok(readers.size <= 1)
  phase = undefined
  gaps.sort((a, b) => a - b)
  global.gc?.()
  const memory = process.memoryUsage()
  if (report) {
    const { summary, coverage } = report
    assert.equal(coverage.files, files)
    assert.equal(coverage.truncated, false)
    assert.equal(coverage.parsedFiles + coverage.cacheHitFiles, files)
    assert.equal(summary.totals.sessions, files)
    assert.equal(summary.totals.messagesUser, 2 * files + added)
    assert.equal(summary.totals.tokens, 111 * files + 22)
  }
  console.log(JSON.stringify({ phase: name, files, projects, toolMiB, elapsedMs, cpuMs: round((spent.user + spent.system) / 1000),
    gap99Ms: round(gaps[Math.ceil(gaps.length * .99) - 1]), gapMaxMs: round(gaps.at(-1)),
    rssMiB: mib(memory.rss), heapMiB: mib(memory.heapUsed), gc: !!global.gc, readers: readers.size,
    cacheRead, cacheWritten, toolRows, parsed: report?.coverage.parsedFiles, reused: report?.coverage.cacheHitFiles }))
}

try {
  const { AttachController } = require("../../deploy/attach.cjs")
  const { usageScanSnapshot } = require("../../deploy/lib/attach-usage.cjs")
  const { connectCatalog } = require("../helpers/attach-v5.cjs")
  const history = require("../../deploy/lib/session-folders.cjs")
  const { roots, samples } = seed()
  const replies = []
  ctl = new AttachController({ deviceId, env, projects: roots, agentDir: profile, exitHome: home,
    sessionAccess: "all", status: false, launcher: "hidden", attachFile: join(home, "window.json"),
    writeOut() {}, exit() {}, spawnSyncImpl() { assert.fail("Unexpected process") } })
  connectCatalog(ctl, { push(frame) { if (frame.type === "usage_snapshot") replies.push(frame) } })
  ctl.onlineRooms = Array.from({ length: 16 }, (_, i) => ({ id: id(i + 1), online: true }))
  await ctl.publishLibrary()
  assert.equal(ctl.publishedSessions.size, files)
  fs.promises.open = async (file, ...args) => {
    const fd = await open(file, ...args)
    if (phase && file === cachePath) {
      const read = fd.read.bind(fd)
      fd.read = async (...args) => { const result = await read(...args); phase.cacheRead += result.bytesRead; return result }
    }
    if (phase && file.startsWith(cachePath + ".")) {
      const write = fd.writeFile.bind(fd)
      fd.writeFile = async data => { phase.cacheWritten += Buffer.byteLength(data); return write(data) }
    }
    return fd
  }
  Worker.prototype.postMessage = function (batch, ...args) {
    if (phase && Array.isArray(batch) && batch[0]?.file?.startsWith(profile) && !phase.readers.has(this)) {
      phase.readers.set(this, once(this, "exit"))
    }
    return post.call(this, batch, ...args)
  }
  const refresh = requestId => ctl.handleMessage({ type: "usage_refresh", deviceId, requestId })
  const cancel = requestId => ctl.handleMessage({ type: "usage_cancel", deviceId, requestId })
  await measure("cancel", async () => {
    const pending = refresh("leaving")
    await nextTurn()
    cancel("leaving")
    await pending
    assert.equal(ctl.usageRead, null)
    assert.equal(replies.length, 0)
    assert.ok(!fs.existsSync(cachePath))
  })
  // Measure a complete scan independently of the live protocol timeout.
  const folders = () => history.folders(ctl)
  const scan = async () => (await usageScanSnapshot({ deviceId, cachePath, indexed: ctl.publishedFiles,
    sources: folders(), checkScope: folders, memo: ctl.usageMemo ??= {} })).snapshot
  await measure("cold", scan)
  await measure("concurrent", async () => {
    const first = refresh("desktop")
    assert.equal(first, refresh("phone"))
    assert.equal(first, refresh("closed"))
    cancel("closed")
    await first
    assert.deepEqual(replies.map(x => x.requestId), ["desktop", "phone"])
    assert.ok(replies.every(x => x.ok))
    assert.deepEqual(replies[0].snapshot, replies[1].snapshot)
    return replies[0].snapshot
  })
  function append(index) {
    const item = samples[index]
    const next = "additional-" + ++added
    fs.appendFileSync(item.file, line({ type: "message", id: next, parentId: item.last,
      message: { role: "user", timestamp, content: "More activity" } }))
    item.last = next
  }
  for (const [name, indexes] of [["other", [31]], ["active", [1]], ["repeat", [1]],
    ["sixteen", Array.from({ length: 16 }, (_, i) => i + 1)], ["tools", [0]], ["tools-repeat", [0]]]) {
    indexes.forEach(append)
    await measure(name, scan)
  }
  ctl.usageMemo = {}
  await measure("reopen", scan)
} finally {
  fs.promises.open = open
  Worker.prototype.postMessage = post
  ctl?.shutdown()
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
}
