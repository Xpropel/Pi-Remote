// Use an isolated production UI build. Synthetic workers report counters
// directly over loopback. This lab never invokes Pi or a model provider.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { parseArgs } from "node:util"
import { service } from "../helpers/team.js"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
const { values } = parseArgs({ options: {
  rounds: { type: "string", default: "3" },
  cpu: { type: "string", default: "4" },
  "usage-reads": { type: "boolean", default: false },
} })
const rounds = Number(values.rounds), cpu = Number(values.cpu)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)
assert(Number.isInteger(cpu) && cpu >= 1 && cpu <= 8)
const viewport = { width: 390, height: 844 }
const dimensions = { projects: 6, turnsPerProject: 40, fragmentsPerTurn: 32 }
const fragment = "Batch 💬 · synthetic text\n"
const bytes = Buffer.byteLength(fragment)
const usage = { input: 118, output: 17, cacheRead: 5, cacheWrite: 0, estimatedUsdMicros: 309 }
const round = n => Number(n.toFixed(2))

function stats(values) {
  const sorted = values.slice().sort((a, b) => a - b)
  const percentile = p => round(sorted[Math.floor((sorted.length - 1) * p)] ?? 0)
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1) }
}

async function setup(f, index) {
  const p = await f.project("Desk " + index)
  const thread = await f.owner.start(p.id, { title: "Busy" })
  const actor = await f.member("Author " + index)
  await f.owner.edit(actor.member.id, { [p.id]: 7 })
  const author = await f.login(actor.key)
  const viewer = await f.connect(author.session)
  await viewer.watch(p.id, thread.id)
  const worker = await f.connect(p.key, true)
  return { p, thread, worker, viewer, author }
}

async function produce({ thread, worker, viewer, author }, turns, results) {
  for (let i = 0; i < dimensions.turnsPerProject; i++) {
    const begin = performance.now()
    const { id: taskId } = await author.submit(thread.id, { message: "Calculate " + i })
    assert.equal((await worker.wait("offer")).taskId, taskId)
    worker.send({ type: "claim", taskId })
    await worker.wait("run")
    const ready = performance.now()
    for (let n = 0; n < dimensions.fragmentsPerTurn; n++) {
      worker.send({ type: "progress", taskId, offset: n * bytes, text: fragment })
    }
    const text = fragment.repeat(dimensions.fragmentsPerTurn)
    worker.send({ type: "result", taskId, state: "done", text, usage })
    const receipt = await worker.wait("settled")
    assert.equal(receipt.disposition, "committed")
    results.push(performance.now() - ready)
    turns.push(performance.now() - begin)
    let displayed = ""
    while (displayed.length < text.length) {
      const part = await viewer.wait("progress")
      assert.equal(part.taskId, taskId)
      assert.equal(part.offset, Buffer.byteLength(displayed))
      displayed += part.text
    }
    assert.equal(displayed, text)
  }
}

async function trial(browser) {
  const cleanup = []
  const lag = monitorEventLoopDelay({ resolution: 10 })
  try {
    const f = await service({ after: fn => cleanup.push(fn) })
    const projects = []
    for (let i = 0; i < dimensions.projects; i++) projects.push(await setup(f, i))
    const desk = await f.project("Foreground")
    const current = await f.owner.start(desk.id, { title: "Interaction" })
    const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, locale: "en-US", serviceWorkers: "block" })
    cleanup.push(() => page.close())
    await page.route("**/*", route => new URL(route.request().url()).origin === f.base ? route.continue() : route.abort())
    const cdp = await page.context().newCDPSession(page)
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
    page.setDefaultTimeout(12000)
    await page.goto(f.base)
    await page.getByLabel("Member login key", { exact: true }).fill(f.owner.key)
    await page.getByRole("button", { name: "Sign in to team", exact: true }).click()
    await page.getByRole("button", { name: /Foreground/ }).click()
    await page.getByRole("button", { name: current.title }).click()
    const input = page.getByLabel("Message", { exact: true })
    await input.focus()
    let done = false
    const typing = [], reads = [], reports = [], turns = [], results = []
    async function type() {
      while (!done) {
        const start = performance.now()
        await cdp.send("Input.insertText", { text: "a" })
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        typing.push(performance.now() - start)
      }
    }
    async function read(paths, samples) {
      for (let i = 0; !done; i++) {
        const start = performance.now()
        await f.owner.call(paths[i % paths.length])
        samples.push(performance.now() - start)
      }
    }
    const startUsage = process.memoryUsage()
    const startCpu = process.cpuUsage()
    lag.enable()
    const start = performance.now()
    await Promise.all([
      Promise.all(projects.map(p => produce(p, turns, results))).finally(() => { done = true }),
      type(),
      read(["projects", "admin/members", "projects/" + desk.id + "/tasks/summary", "threads/" + current.id + "/messages"], reads),
      values["usage-reads"] && read(projects.map(({ p }) => "projects/" + p.id + "/usage?scope=project&days=30"), reports),
    ])
    const elapsed = performance.now() - start
    const spent = process.cpuUsage(startCpu)
    const memory = process.memoryUsage()
    assert.equal(await input.inputValue(), "a".repeat(typing.length))
    for (const { author, p } of projects) {
      assert.equal((await author.summary(p.id)).total, 0)
      const data = await author.call("projects/" + p.id + "/usage?days=7&scope=mine")
      for (const key of ["replies", "reported", "priced"]) {
        assert.equal(data.items.reduce((n, row) => n + row[key], 0), dimensions.turnsPerProject)
      }
      assert.equal(data.items.reduce((n, row) => n + row.estimatedUsdMicros, 0), usage.estimatedUsdMicros * dimensions.turnsPerProject)
    }
    return {
      elapsedMs: round(elapsed), turnsPerSecond: round(turns.length * 1000 / elapsed),
      nodeCpuMs: round((spent.user + spent.system) / 1000),
      nodeRssChangeMiB: round((memory.rss - startUsage.rss) / 1048576),
      nodeLagP95Ms: round(lag.percentile(95) / 1e6), inputThroughTwoFramesMs: stats(typing),
      readMs: stats(reads), usageReadMs: stats(reports), submitToSettlementMs: stats(turns), runToSettlementMs: stats(results),
    }
  } finally {
    lag.disable()
    while (cleanup.length) await cleanup.pop()()
  }
}

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
})
try {
  const samples = []
  for (let i = 0; i < rounds; i++) samples.push(await trial(browser))
  const report = { node: process.version, chromium: browser.version(), viewport, cpu, dimensions, samples }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n")
} finally { await browser.close() }
