// Run node --expose-gc test/labs/attach-history.mjs [--long] [optional v5 checkout].
// --long selects one 18,000-message history with 12 steady appends, plus
// first-change, preview and recovery checks. All logs are synthetic.
// Test the same real files and attach code with or without an earlier checkout.
// Only the WebSocket and final catalog receipt are simulated. The append path
// bypasses the normal 40ms debounce so the sample measures actual host work.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import path from "node:path"
import os from "node:os"
import fs from "node:fs"
import { performance } from "node:perf_hooks"
import { setImmediate as nextTurn } from "node:timers/promises"

const args = process.argv.slice(2)
const long = args.includes("--long")
if (long) args.splice(args.indexOf("--long"), 1)
if (args.length > 1 || args[0]?.startsWith("--")) {
  throw new Error("Run node --expose-gc test/labs/attach-history.mjs [--long] [v5 checkout]")
}
const target = args[0] ? path.resolve(args[0]) : fileURLToPath(new URL("../..", import.meta.url))
const load = createRequire(path.join(target, "package.json"))
const { AttachController } = load("./deploy/attach.cjs")
const library = load("./deploy/lib/attach-library.cjs")
const { connectCatalog, preview } = load("./test/helpers/attach-v5.cjs")
const { encodeCwdDir } = load("./deploy/lib/attach-launch.cjs")
const MiB = 1024 * 1024
const denseRecordBytes = 256
const longMessages = 18_000
const id = "test-room"
const row = value => JSON.stringify({ timestamp: "2026-04-28T09:30:10.000Z", ...value }) + "\n"
const message = (id, parentId, role, content) => row({ type: "message", id, parentId, message: { role, content } })
const rounded = value => Number(value.toFixed(2))
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]

function seed(file, cwd, kind, bytes) {
  const write = data => fs.appendFileSync(file, data, { mode: 0o600 })
  write(row({ type: "session", version: 3, id, cwd }))
  const image = kind === "image", opening = kind === "longQuestion", dense = kind === "dense"
  const question = image ? [
    { type: "text", text: "question 0" },
    { type: "image", mimeType: "image/png", data: "A".repeat(bytes) },
  ] : "question 0" + (opening ? "x".repeat(bytes) : "")
  write(message("q", null, "user", question))
  const count = dense ? Math.ceil(bytes / denseRecordBytes) : kind === "blocks" ? 128 : 1
  const output = "x".repeat(dense ? 108 : image || opening ? 512 : Math.ceil(bytes / count))
  for (let i = 0; i < count; i++) {
    const role = dense ? (i % 2 ? "user" : "assistant") : "toolResult"
    write(message("t" + i, i ? "t" + (i - 1) : "q", role, output))
  }
  write(message("reply", "t" + (count - 1), "assistant", "reply"))
  return dense ? count + 2 : 2
}

function rewriteAndGrow(file, append) {
  const fd = fs.openSync(file, "r+")
  try {
    const start = Buffer.alloc(4096)
    fs.readSync(fd, start, 0, start.length, 0)
    const offset = start.indexOf("question 0")
    assert.ok(offset > 0)
    fs.writeSync(fd, Buffer.from("question 1"), 0, 10, offset)
  } finally { fs.closeSync(fd) }
  append()
}

async function sample(name, repetitions, prepare, action) {
  const elapsed = [], cpu = [], peak = [], reads = []
  const original = fs.readSync
  let bytes = 0
  fs.readSync = function (...args) {
    const n = original.apply(this, args)
    bytes += n
    return n
  }
  try {
    global.gc?.()
    for (let i = 0; i < repetitions; i++) {
      prepare?.()
      bytes = 0
      const started = performance.now(), usage = process.cpuUsage()
      let previous = started, maxGap = 0
      const tick = () => {
        const now = performance.now()
        maxGap = Math.max(maxGap, now - previous)
        previous = now
      }
      const timer = setInterval(tick, 1)
      try {
        await action(i)
        tick()
      } finally { clearInterval(timer) }
      const cost = process.cpuUsage(usage)
      elapsed.push(performance.now() - started)
      cpu.push((cost.user + cost.system) / 1000)
      peak.push(maxGap)
      reads.push(bytes)
      await nextTurn()
    }
    global.gc?.()
  } finally { fs.readSync = original }
  return {
    name, repetitions,
    medianMs: rounded(median(elapsed)), medianCpuMs: rounded(median(cpu)),
    medianReadBytes: median(reads), worstGapMs: rounded(Math.max(...peak)),
    retainedHeapMiB: rounded(process.memoryUsage().heapUsed / MiB),
    // This is the process high-water mark, including earlier samples.
    processPeakRssMiB: rounded(process.resourceUsage().maxRSS / 1024),
  }
}

async function history(kind, bytes) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pi-history-")))
  const agentDir = path.join(home, "profile"), cwd = path.join(home, "workspace")
  const folder = path.join(agentDir, "sessions", encodeCwdDir(cwd))
  const file = path.join(folder, "1_" + id + ".jsonl")
  let ctl
  try {
    fs.mkdirSync(cwd)
    fs.mkdirSync(folder, { recursive: true })
    const initialMessages = seed(file, cwd, kind, bytes)
    if (long) assert.equal(initialMessages, longMessages)
    const fileBytes = fs.statSync(file).size
    ctl = new AttachController({
      agentDir, env: { HOME: home, PI_CODING_AGENT_DIR: agentDir },
      sessionAccess: "projects", projects: [cwd], deviceId: "office", accountId: "admin",
      status: false, exitHome: home, attachFile: path.join(agentDir, "window.json"), writeOut() {}, exit() {},
    })
    const frames = []
    connectCatalog(ctl, frames)
    const rowOf = () => ctl.publishedSessions.get(id)?.row
    let parent = "reply", n = 0
    const append = () => {
      const next = "a" + (++n)
      fs.appendFileSync(file, message(next, parent, n % 2 ? "user" : "assistant", "Update " + n))
      parent = next
    }
    async function hint() {
      ctl.handleMessage({ type: "session_changed", deviceId: ctl.deviceId, sessionId: id })
      await library.runScan(ctl, false, null, null, true)
      assert.equal(rowOf()?.messageCount, initialMessages + n)
      frames.length = 0
    }
    async function read(i) {
      await preview(ctl, id, "preview" + i)
      assert.equal(frames.at(-1).type, "session_archive")
      const session = frames.at(-1).session
      assert.equal(session.messageCount, initialMessages + n)
      assert.equal(session.messages.at(-1).text, n ? "Update " + n : "reply")
      frames.length = 0
    }
    const measurements = []
    const footprint = () => (ctl.libraryIndexes?.bytes || 0) + (ctl.libraryIndexes?.scratch?.byteLength || 0)
    measurements.push(await sample("initial", 1, null, () => ctl.publishLibrary()))
    assert.equal(rowOf()?.messageCount, initialMessages)
    measurements.push(await sample("firstPreview", 1, null, read))
    const firstPreviewIndexBytes = footprint()
    assert.ok(firstPreviewIndexBytes <= 8 * MiB)
    measurements.push(await sample("firstChange", 1, append, hint))
    measurements.push(await sample("secondChange", 1, append, hint))
    const repetitions = long ? 12 : bytes <= MiB ? 41 : 7
    measurements.push(await sample("append", repetitions, append, hint))
    measurements.push(await sample("preview", 5, null, read))
    const previewIndexBytes = footprint()
    assert.ok(previewIndexBytes <= 8 * MiB)
    measurements.push(await sample("rewriteThenAppend", 1, () => rewriteAndGrow(file, append), hint))
    assert.ok(rowOf().firstMessage.startsWith("question 1"), "prefix change must be visible")
    measurements.push(await sample("appendAfterRewrite", 3, append, hint))
    const indexBytes = ctl.libraryIndexes?.bytes || 0
    const scratchBytes = ctl.libraryIndexes?.scratch?.byteLength || 0
    assert.ok(indexBytes + scratchBytes <= 8 * MiB)
    if (kind === "short") assert.equal(indexBytes + scratchBytes, 0)
    console.log(JSON.stringify({ kind, bytes, fileBytes, initialMessages, indexBytes, scratchBytes,
      firstPreviewIndexBytes, previewIndexBytes, measurements }))
  } finally {
    ctl?.shutdown()
    fs.rmSync(home, { recursive: true, force: true })
  }
}

// The opening question and final reply are also visible messages.
const cases = long ? [["dense", (longMessages - 2) * denseRecordBytes]] : [
  ["short", 24 * 1024], ["dense", 768 * 1024], ["longQuestion", MiB],
  ["blocks", 32 * MiB], ["image", 12 * MiB], ["single", 24 * MiB],
]
for (const [kind, bytes] of cases) await history(kind, bytes)
