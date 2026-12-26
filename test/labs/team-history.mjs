// Requires an isolated production UI build and Playwright Chromium.
// Synthetic replies only. No user data or model calls.
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { performance } from "node:perf_hooks"
import { parseArgs } from "node:util"
import { service } from "../helpers/team.js"
import { limits } from "../../team/protocol/models.mjs"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
const { values } = parseArgs({ options: {
  mode: { type: "string", default: "reader" },
  kib: { type: "string", default: "64" },
  turns: { type: "string", default: "120" },
  cpu: { type: "string", default: "4" },
} })
const { mode } = values
const kib = Number(values.kib), turns = Number(values.turns), cpu = Number(values.cpu)
assert(["reader", "following"].includes(mode))
assert(Number.isInteger(kib) && kib >= 8 && kib * 1024 <= limits.responseBytes)
assert(Number.isInteger(turns) && turns >= 12 && turns <= 300)
assert(Number.isInteger(cpu) && cpu >= 1 && cpu <= 8)
const viewport = { width: 390, height: 844 }
const label = n => String(n).padStart(3, "0")
const ending = n => "Approved turn " + label(n) + "."
const initial = Math.min(8, Math.floor(384 / kib))

function output(n) {
  const intro = "### Delivery notes " + label(n) + "\n\n"
  const block = "**Current status** The review includes the updated delivery dates, feedback from contributors, " +
    "the checklist for the release and the dependencies that remain before work can begin.\n\n"
  const end = "\n\n" + ending(n)
  const body = intro + block.repeat(Math.floor((kib * 1024 - intro.length - end.length) / block.length))
  return body.padEnd(kib * 1024 - end.length, " ") + end
}
function stats(samples) {
  const sorted = samples.slice().sort((a, b) => a - b)
  const value = p => Math.round((sorted[Math.floor((sorted.length - 1) * p)] ?? 0) * 10) / 10
  return { n: sorted.length, p50: value(.5), p95: value(.95), max: value(1) }
}

async function observe(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
  await cdp.send("Performance.enable")
  await page.addInitScript(() => {
    const report = window.historyLab = { long: [], input: [], record: false }
    new PerformanceObserver(list => {
      if (report.record) for (const row of list.getEntries()) report.long.push(row.duration)
    }).observe({ type: "longtask" })
    document.addEventListener("input", event => {
      if (!report.record || !event.target.matches(".pt-compose textarea")) return
      const at = performance.now()
      requestAnimationFrame(() => requestAnimationFrame(() => report.input.push(performance.now() - at)))
    }, true)
  })
  return cdp
}

const settle = page => page.evaluate(async () => {
  for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame)
})
async function sample(page, cdp, n, target) {
  await settle(page)
  const recording = await page.evaluate(() => {
    const prior = window.historyLab.record
    window.historyLab.record = false
    return prior
  })
  await cdp.send("HeapProfiler.collectGarbage")
  await page.evaluate(async prior => {
    await new Promise(requestAnimationFrame)
    window.historyLab.record = prior
  }, recording)
  const state = await page.locator(".pt-transcript").evaluate((list, question) => {
    const rows = [...list.querySelectorAll("article")]
    const anchor = rows.find(el => el.textContent.endsWith(question))
    return {
      articles: rows.length,
      replies: rows.filter(el => el.dataset.sender === "assistant").length,
      elements: list.getElementsByTagName("*").length,
      anchor: anchor ? Math.round(anchor.getBoundingClientRect().top - list.getBoundingClientRect().top) : null,
      tailDistance: Math.round(list.scrollHeight - list.scrollTop - list.clientHeight),
      gap: !!list.querySelector(".pt-gap"),
    }
  }, target)
  const metrics = (await cdp.send("Performance.getMetrics")).metrics
  const heap = metrics.find(row => row.name === "JSHeapUsedSize").value
  return { n, ...state, heapMiB: Number((heap / 1048576).toFixed(2)) }
}

async function run(t) {
  const f = await service(t)
  const project = await f.project("Data")
  const thread = await f.owner.start(project.id, { title: "Release notes" })
  const host = await f.connect(project.key, true)
  const add = async n => {
    const job = await f.owner.submit(thread.id, { message: "Question " + label(n) })
    await host.wait("offer")
    host.send({ type: "claim", taskId: job.id })
    await host.wait("run")
    host.send({ type: "result", taskId: job.id, state: "done", text: output(n) })
    await host.wait("settled")
  }
  for (let i = 1; i <= initial; i++) await add(i)
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, locale: "en-US", serviceWorkers: "block" })
  const cdp = await observe(page)
  const errors = [], timings = [], samples = []
  page.on("pageerror", error => errors.push(error.name))
  page.setDefaultTimeout(15000)
  await page.goto(f.base)
  await page.getByLabel("Member login key").fill(f.owner.key)
  await page.getByRole("button", { name: "Sign in to team" }).tap()
  await page.getByRole("button", { name: /Workspace/ }).tap()
  await page.getByRole("button", { name: thread.title }).tap()
  const waitForTail = async n => {
    const handle = await page.waitForFunction(end =>
      document.querySelector(".pt-thread article:last-child")?.textContent.endsWith(end), ending(n))
    await handle.dispose()
  }
  await waitForTail(initial)
  await settle(page)
  const target = "Question " + label(Math.min(initial, 3))
  if (mode === "reader") await page.getByText(target, { exact: true }).evaluate(el => el.scrollIntoView({ block: "center" }))
  samples.push(await sample(page, cdp, initial, target))
  const input = page.locator(".pt-compose textarea")
  await page.evaluate(() => { window.historyLab.record = true })
  let draft = ""
  for (let i = initial + 1; i <= turns; i++) {
    const begin = performance.now()
    await add(i)
    if (i % 3 === 0) {
      draft = "Draft " + label(i)
      await input.fill(draft)
    }
    await waitForTail(i)
    timings.push(performance.now() - begin)
    if (i % 12 === 0 || i === turns) samples.push(await sample(page, cdp, i, target))
  }
  const report = await page.evaluate(() => { window.historyLab.record = false; return window.historyLab })
  assert.deepEqual(errors, [])
  assert.equal(await input.inputValue(), draft)
  assert((await f.owner.history(thread.id)).items.at(-1).body.endsWith(ending(turns)))
  for (const row of samples) {
    if (mode === "reader") {
      assert(row.articles <= initial * 2 + limits.page + 1)
      assert(row.anchor !== null && Math.abs(row.anchor - samples[0].anchor) < 4)
      if (row.replies < row.n) assert(row.gap)
    } else {
      assert(row.articles <= limits.page + 1)
      assert(row.tailDistance < 4)
    }
  }
  return {
    mode, turns, kib, cpu, viewport, browser: browser.version(), samples,
    submitToDOMMs: stats(timings), inputToTwoFramesMs: stats(report.input), longTaskMs: stats(report.long),
    blockingMs: Math.round(report.long.reduce((sum, ms) => sum + Math.max(0, ms - 50), 0)),
  }
}

const cleanup = []
try {
  console.log(JSON.stringify(await run({ after: callback => cleanup.push(callback) }), null, 2))
} finally {
  while (cleanup.length) await cleanup.pop()()
}
