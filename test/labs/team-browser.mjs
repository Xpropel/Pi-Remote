// Run after building ui/. All data is disposable and the only permitted
// destination is the loopback service created here. No Pi process is started.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { performance } from "node:perf_hooks"
import { setTimeout as wait } from "node:timers/promises"
import { parseArgs } from "node:util"
import { gzipSync } from "node:zlib"
import { fixture, service } from "../helpers/team.js"
import { openTeam } from "../../team/database.js"
import { limits } from "../../team/protocol/models.mjs"
import { dimensions, populate, stamp } from "./team-data.mjs"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
const { values } = parseArgs({ options: {
  rounds: { type: "string", default: "1" }, cpu: { type: "string", default: "4" },
  kib: { type: "string", default: "160" }, shape: { type: "string", default: "markdown" },
  latency: { type: "string", default: "0" },
} })
const { shape } = values
const rounds = Number(values.rounds), rate = Number(values.cpu), kib = Number(values.kib), latency = Number(values.latency)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)
assert(Number.isInteger(kib) && kib >= 8 && kib <= 192)
assert(Number.isInteger(rate) && rate >= 1 && rate <= 8)
assert(Number.isInteger(latency) && latency >= 0 && latency <= 200)
assert(["markdown", "code", "plain", "unicode"].includes(shape))
const viewport = { width: 390, height: 844 }
const tidy = []
const t = { after: fn => tidy.push(fn) }
const round = n => Number(n.toFixed(1))
const p95 = a => a.length ? round([...a].sort((x, y) => x - y)[Math.floor((a.length - 1) * 0.95)]) : 0

function seed() {
  const profile = fixture(t)
  const db = openTeam(profile.dir)
  try {
    const project = stamp(900000), thread = stamp(900001)
    const owner = db.one("SELECT id FROM members WHERE role='admin'").id
    db.run("INSERT INTO projects(id,device,name,active,revision,host_hash,approval) VALUES(?,?,?,1,1,?,1)",
      project, "Studio", "Review queue", stamp(900002))
    db.run("INSERT INTO threads(id,project,title,created,updated) VALUES(?,?,?,?,?)", thread, project, "Report", Date.now(), Date.now())
    db.run("INSERT INTO grants(member,project,bits) VALUES(?,?,?)", owner, project, 127)
    populate(db, project, thread)
    db.write(() => {
      const row = db.db.prepare(
        "INSERT INTO jobs(id,request,fingerprint,member,member_rev,project,project_rev,thread,prompt,created,state,review_id) " +
        "VALUES(?,?,?,?,1,?,1,?,?,?,?,?)",
      )
      for (let i = 0; i < 3 * limits.page; i++) {
        const state = i < limits.page ? "queued" : i < 2 * limits.page ? "approval" : "interrupted"
        row.run(stamp(1000000 + i), "extra-" + stamp(i), stamp(i), state === "approval" ? stamp(1 + i) : owner,
          project, thread, ("Request " + i + " ").padEnd(limits.promptBytes, "x"), Date.now(), state,
          state === "approval" ? stamp(2000000 + i) : null)
      }
    })
    return profile
  } finally { db.close() }
}

function pieces() {
  let bytes = 0
  const lines = [], fragments = []
  for (let n = 1; ; n++) {
    const i = String(n).padStart(4, "0")
    const line = {
      markdown: "### Task " + i + "\n\n**Status " + i + "** Grouped results & notes on the current dataset. We checked the response in the browser and measured the duration of the request. The queue is now ready.\n\n",
      unicode: "### 阶段 " + i + "\n\n**任务进度** 这是一个使用中文、标点和混合字符进行压力测试的长段落。当前状态为就绪，结果已记录并经过检查。💬\n\n",
      code: "  const value" + i + " = 1000 + 2048 + 4096 // many sequential lines of source code here\n",
      plain: "Report " + i + " by the team. This line includes a few sentences of plain text. More notes about progress follow. ",
    }[shape]
    bytes += Buffer.byteLength(line)
    if (bytes > kib * 1024 - 100) break
    lines.push(line)
  }
  const group = Math.ceil(lines.length / 48)
  for (let i = 0; i < lines.length; i += group) fragments.push(lines.slice(i, i + group).join(""))
  if (shape === "code") {
    fragments[0] = "\x60\x60\x60js\n" + fragments[0]
    fragments[fragments.length - 1] += "\x60\x60\x60\n\n"
  }
  fragments[fragments.length - 1] += "\n\nPreview complete.\n\n"
  return fragments
}

async function profile(page) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Emulation.setCPUThrottlingRate", { rate })
  await cdp.send("Performance.enable")
  if (latency) {
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency, downloadThroughput: 3 * 1024 * 1024, uploadThroughput: 1024 * 1024,
    })
  }
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]))
  await page.addInitScript(() => {
    const sample = window.__measurement = { start: 0, long: [], frames: [], inputs: [] }
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.startTime >= sample.start) sample.long.push(entry.duration)
    }).observe({ type: "longtask", buffered: true })
    const frame = ts => {
      if (sample.last) sample.frames.push(ts - sample.last)
      sample.last = ts
      requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
    document.addEventListener("input", () => {
      const start = performance.now()
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (start >= sample.start) sample.inputs.push(performance.now() - start)
      }))
    })
  })
  const measure = async (action, boot = false) => {
    const before = await metrics()
    if (!boot) await page.evaluate(() => Object.assign(window.__measurement,
      { start: performance.now(), last: null, frames: [], inputs: [], long: [] }))
    await action()
    const sample = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const { start, long, frames, inputs } = window.__measurement
      return { long, frames, inputs, elapsed: performance.now() - start, elements: document.getElementsByTagName("*").length }
    })
    const after = await metrics()
    return {
      elapsedMs: round(sample.elapsed), taskMs: round(1000 * (after.TaskDuration - before.TaskDuration)),
      scriptMs: round(1000 * (after.ScriptDuration - before.ScriptDuration)),
      layoutMs: round(1000 * (after.LayoutDuration - before.LayoutDuration)), heapMiB: round(after.JSHeapUsedSize / 1048576),
      longTasks: sample.long.length, maxLongMs: Math.max(0, ...sample.long),
      blockingMs: round(sample.long.reduce((sum, n) => sum + Math.max(0, n - 50), 0)), elements: sample.elements,
      frameP95Ms: p95(sample.frames), ...(sample.inputs.length ? { inputTwoFramesP95Ms: p95(sample.inputs) } : {}),
    }
  }
  return { measure, cdp }
}

async function trial(browser, f, index) {
  const page = await browser.newPage({ viewport, isMobile: true, hasTouch: true, serviceWorkers: "block", locale: "en-US" })
  try {
    await page.route("**/*", route => new URL(route.request().url()).origin === f.base ? route.continue() : route.abort())
    const errors = []
    page.on("pageerror", error => errors.push(error.name))
    const { cdp, measure } = await profile(page)
    const button = name => page.getByRole("button", { name, exact: typeof name === "string" })
    const field = name => page.getByLabel(name, { exact: true })
    const out = { index }
    out.boot = await measure(async () => {
      await page.goto(f.base + "/?team=1")
      await field("Member login key").waitFor()
    }, true)
    const files = await page.evaluate(() => performance.getEntriesByType("resource")
      .map(entry => new URL(entry.name).pathname).filter(p => /^\/assets\/[\w.-]+\.(js|css)$/.test(p)))
    const assets = [...new Set(files)].map(file => readFileSync(new URL("../../web" + file, import.meta.url)))
    out.boot.scriptAndStyleBytes = assets.reduce((sum, file) => sum + file.length, 0)
    out.boot.estimatedGzipBytes = assets.reduce((sum, file) => sum + gzipSync(file).length, 0)
    await field("Member login key").fill(f.owner.key)
    out.home = await measure(async () => {
      await button("Sign in to team").click()
      await button(/Review queue/).waitFor()
    })
    out.members = await measure(async () => {
      await button("Manage members").click()
      await page.locator(".pt-admin-item").first().waitFor()
    })
    assert.equal(await page.locator(".pt-admin-item").count(), limits.page)
    out.grants = await measure(async () => {
      await page.locator(".pt-admin-item .pt-item").first().click()
      await page.locator(".pt-grants").first().waitFor()
    })
    out.toggle = await measure(() => page.locator(".pt-grants").first().getByRole("checkbox").first().click())
    await button("Close").click()
    const search = field("Search members")
    await search.focus()
    out.search = await measure(async () => {
      for (const ch of "User 325") {
        await cdp.send("Input.insertText", { text: ch })
        await wait(15)
      }
      await page.getByText("User 325", { exact: true }).waitFor()
    })
    assert.equal(await page.locator(".pt-admin-item").count(), 1)
    await button("Back").click()
    await button(/Review queue/).click()
    out.tasks = await measure(async () => {
      await button(/Tasks 120/).click()
      await page.locator('[data-task-section="active"] .pt-task').first().waitFor()
    })
    out.reviews = await measure(async () => {
      await button(/Reviews 40/).click()
      await page.locator('[data-task-section="reviews"] .pt-task').first().waitFor()
    })
    assert.equal(await page.locator(".pt-task").count(), limits.page)
    await button("Close").click()
    await button("Back").click()
    await button(/Notebook/).click()
    const open = () => button("Long output").click()
    await open()
    const input = field("Message")
    await input.fill("Measure the response")
    await page.evaluate(() => {
      document.querySelector(".pt-compose").addEventListener("submit", () => { window.__sent = performance.now() }, { once: true })
      new MutationObserver((_, observer) => {
        if (!document.querySelector(".pt-transcript")?.textContent.includes("Initial response.")) return
        window.__initial = performance.now()
        observer.disconnect()
      }).observe(document.querySelector(".pt-conversation"), { subtree: true, childList: true, characterData: true })
    })
    await button("Send").click()
    const { taskId } = await f.worker.wait("offer")
    f.worker.send({ type: "claim", taskId })
    await f.worker.wait("run")
    const start = "Initial response.\n\n"
    let offset = 0
    const progress = text => {
      f.worker.send({ type: "progress", taskId, offset, text })
      offset += Buffer.byteLength(text)
    }
    await page.evaluate(() => { window.__preview = performance.now() })
    progress(start)
    await page.waitForFunction(() => window.__initial > 0)
    const latencies = await page.evaluate(() => [window.__initial - window.__sent, window.__initial - window.__preview])
    out.submitToTextMs = round(latencies[0])
    out.firstFragmentToTextMs = round(latencies[1])
    const fragments = pieces()
    await input.focus()
    await cdp.send("HeapProfiler.collectGarbage")
    const commands = [], pending = []
    out.stream = await measure(async () => {
      for (let i = 0; i < fragments.length; i++) {
        progress(fragments[i])
        if (i % 3 === 1) {
          const then = performance.now()
          pending.push(cdp.send("Input.insertText", { text: "x" }).then(() => commands.push(performance.now() - then)))
        }
        await wait(38)
      }
      await page.waitForFunction(() => document.querySelector(".pt-transcript")?.textContent.includes("Preview complete."))
      await Promise.all(pending)
    })
    out.stream.fragments = fragments.length
    out.stream.bodyBytes = offset
    out.stream.inputCommandP95Ms = p95(commands)
    assert.equal(await input.inputValue(), "x".repeat(commands.length))
    const final = start + fragments.join("") + "Canonical finish."
    const complete = () => page.waitForFunction(() => {
      const el = document.querySelector(".pt-transcript")
      return el?.textContent.includes("Canonical finish.") && el.scrollHeight - el.scrollTop - el.clientHeight <= 2
    })
    out.complete = await measure(async () => {
      f.worker.send({ type: "result", taskId, state: "done", text: final })
      assert.equal((await f.worker.wait("settled")).disposition, "committed")
      await complete()
    })
    assert((await f.owner.history(f.threadId)).items.at(-1).body === final)
    await button("Back").click()
    await button("Additional").click()
    await page.getByText(/Everyone with access/).waitFor()
    await button("Back").click()
    out.reopen = await measure(async () => { await open(); await complete() })
    assert.equal(await input.inputValue(), "x".repeat(commands.length))
    assert.deepEqual(errors, [])
    return out
  } finally { await page.close() }
}

try {
  const f = await service(t, seed())
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
  tidy.unshift(() => browser.close())
  const trials = []
  const p = await f.project("Notebook")
  await f.owner.start(p.id, { title: "Additional" })
  const worker = await f.connect(p.key, true)
  for (let i = 1; i <= rounds; i++) {
    const thread = await f.owner.start(p.id, { title: "Long output" })
    trials.push(await trial(browser, { ...f, worker, threadId: thread.id }, i))
    await f.owner.remove(thread.id)
  }
  worker.ws.close()
  await worker.closed
  const report = { node: process.version, chromium: browser.version(), viewport, rate, latency, dimensions, kib, shape, trials }
  process.stdout.write(JSON.stringify(report, null, 2) + "\n")
} finally {
  for (const close of tidy) await close()
}
