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
assert(["reader", "following", "paging", "search"].includes(mode))
assert(Number.isInteger(kib) && kib >= 8 && kib * 1024 <= limits.responseBytes)
assert(Number.isInteger(turns) && turns >= 12 && turns <= 300)
assert(Number.isInteger(cpu) && cpu >= 1 && cpu <= 8)
const viewport = { width: 390, height: 844 }
const label = n => String(n).padStart(3, "0")
const ending = n => "Approved turn " + label(n) + "."
const initial = ["paging", "search"].includes(mode) ? turns : Math.min(8, Math.floor(384 / kib))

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

async function walk(page, cdp, target) {
  const list = page.locator(".pt-transcript")
  const earlier = page.getByRole("button", { name: "Earlier messages", exact: true })
  const gap = list.locator(".pt-gap")
  const seen = new Set()
  const snapshots = [], drift = []
  async function inspect() {
    const rows = await list.locator("article").evaluateAll(items => items.map(item => Number(item.dataset.teamMessage)))
    assert.deepEqual(rows, [...new Set(rows)].sort((a, b) => a - b))
    for (const seq of rows) seen.add(seq)
    if (!drift.length || drift.length % 4 === 0) {
      const frame = await sample(page, cdp, drift.length, target)
      assert(frame.articles <= limits.page * 5 + 1)
      assert(frame.replies * kib * 1024 <= limits.historyBytes * 3 + limits.responseBytes)
      snapshots.push(frame)
    }
  }
  await inspect()
  const move = async forward => {
    const timings = []
    const control = forward ? gap : earlier
    const edge = forward ? "bottom" : "top"
    while (await control.count()) {
      assert(timings.length < turns)
      if (forward) await gap.evaluate(el => el.scrollIntoView({ block: "center" }))
      else await list.evaluate(el => { el.scrollTop = 0 })
      await settle(page)
      const prior = await list.evaluate((el, edge) => {
        const row = edge === "top" ? el.querySelector("article") : el.querySelector(".pt-gap").previousElementSibling
        return { edge, seq: row.dataset.teamMessage, position: row.getBoundingClientRect()[edge] }
      }, edge)
      const started = performance.now()
      await (forward ? gap.getByRole("button") : earlier).tap()
      const changed = await page.waitForFunction(({ edge, seq }) => {
        const row = edge === "top" ? document.querySelector(".pt-thread article") : document.querySelector(".pt-gap")?.previousElementSibling
        return row?.dataset.teamMessage !== seq
      }, prior)
      await changed.dispose()
      await settle(page)
      const after = await list.evaluate((el, { seq, edge }) =>
        el.querySelector('article[data-team-message="' + seq + '"]').getBoundingClientRect()[edge], prior)
      timings.push(performance.now() - started)
      drift.push(Math.abs(after - prior.position))
      await inspect()
    }
    return stats(timings)
  }
  const earlierMs = await move(false)
  assert.equal(seen.size, turns * 2)
  const newerMs = await move(true)
  const jump = page.getByRole("button", { name: "Jump to latest" })
  if (await jump.count()) await jump.tap()
  await settle(page)
  const tail = await sample(page, cdp, drift.length, target)
  assert(tail.tailDistance < 4)
  assert(drift.every(amount => amount < 4))
  return { earlierMs, newerMs, boundaryDriftPx: stats(drift), visited: seen.size, snapshots, tail }
}

async function locate(page) {
  let posts = 0, reads = 0, actions = 0, exposed = false
  const term = ending(2)
  page.on("request", request => {
    if (request.url().endsWith("/messages/search")) posts++
    if (request.url().includes("/messages?before=")) reads++
    if (/approved/i.test(request.url() + (request.headers().referer || ""))) exposed = true
  })
  const button = name => page.getByRole("button", { name, exact: true })
  const dialog = page.getByRole("dialog")
  const hit = dialog.locator(".pt-search-hit")
  await page.evaluate(() => performance.clearResourceTimings())
  const started = performance.now()
  await button("Search messages").tap()
  await dialog.getByRole("searchbox").fill(term)
  assert.equal(posts, 0)
  do {
    const pending = page.waitForRequest(request => request.url().endsWith("/messages/search"))
    await button(actions ? "Search earlier messages" : "Search").tap()
    await pending
    await dialog.locator('form button[type="submit"]').waitFor()
    assert(++actions <= turns)
  } while (!await hit.count() && await button("Search earlier messages").count())
  assert.equal(await hit.count(), 1)
  const resultMs = performance.now() - started
  await hit.tap()
  const selection = page.locator(".pt-found mark")
  await selection.waitFor()
  await settle(page)
  const openedMs = performance.now() - started
  assert.equal(await selection.textContent(), term)
  const state = await selection.evaluate(el => {
    const box = el.closest(".pt-transcript").getBoundingClientRect()
    const rect = el.getBoundingClientRect()
    const bytes = performance.getEntriesByType("resource").filter(row => row.name.includes("/messages"))
      .reduce((total, row) => total + row.decodedBodySize, 0)
    return { visible: rect.top >= box.top && rect.bottom <= box.bottom, responseBytes: bytes }
  })
  assert(!exposed && state.visible && reads === 1 && posts <= actions * 12)
  return { actions, posts, reads, ...state, resultMs: Math.round(resultMs), openedMs: Math.round(openedMs) }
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
  if (mode === "paging" || mode === "search") {
    draft = "Hold this draft"
    await input.fill(draft)
    const result = mode === "search" ? await locate(page) : await walk(page, cdp, target)
    const long = await page.evaluate(() => { window.historyLab.record = false; return window.historyLab.long })
    assert.deepEqual(errors, [])
    assert.equal(await input.inputValue(), draft)
    return { mode, turns, kib, cpu, viewport, browser: browser.version(), ...result, longTaskMs: stats(long) }
  }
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
