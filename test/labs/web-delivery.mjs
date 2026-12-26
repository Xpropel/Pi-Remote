// Build the production UI once, then compare the same entry points under a
// repeatable link budget. Each sample uses a fresh HTTP server for the cold
// navigation, a fresh browser context for each navigation and no user data.
// node test/labs/web-delivery.mjs [rounds=3] [KiB/s=768] [latencyMs=35] [cpu=4]
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { once } from "node:events"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { randomUUID } from "node:crypto"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
const { makeServeWeb } = createRequire(import.meta.url)("../../relay/web.js")
const web = fileURLToPath(new URL("../../web/", import.meta.url))
const [rounds, kib, latency, cpu] = [3, 768, 35, 4].map((v, i) => Number(process.argv[2 + i] ?? v))
assert.ok([rounds, kib, latency, cpu].every(Number.isSafeInteger))
assert.ok(rounds > 0 && kib > 0 && latency >= 0 && cpu > 0)
const browser = await chromium.launch({
  ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }),
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
})

async function sample(url, mode) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true,
    deviceScaleFactor: 1, locale: "en-US", serviceWorkers: "block",
  })
  try {
    const page = await context.newPage()
    const cdp = await context.newCDPSession(page)
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
    await cdp.send("Network.enable")
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false, latency, downloadThroughput: kib * 1024, uploadThroughput: 1024 * 1024,
    })
    const errors = [], coding = {}
    page.on("pageerror", e => errors.push(e.name))
    page.on("response", res => {
      if (res.status() >= 400) errors.push(res.status())
      const value = res.headers()["content-encoding"] || "identity"
      coding[value] = (coding[value] || 0) + 1
    })
    await page.addInitScript(() => {
      window.addEventListener("pi-boot-ready", () => performance.mark("pi-ready"))
    })
    await page.goto(url + "/?" + mode + "=1", { waitUntil: "domcontentloaded" })
    await page.getByLabel(mode === "team" ? "Member login key" : "Viewer token", { exact: true }).waitFor()
    const result = await page.evaluate(async () => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const assets = [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")]
        .filter(entry => /(\.(js|css)$|^\/$)/.test(new URL(entry.name).pathname))
      return {
        ready: Math.round(performance.getEntriesByName("pi-ready")[0].startTime),
        visible: Math.round(performance.now()),
        raw: assets.reduce((sum, entry) => sum + entry.decodedBodySize, 0),
        wire: assets.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
        files: assets.length,
      }
    })
    assert.deepEqual(errors, [])
    assert.ok(result.wire > 0 && result.raw >= result.wire)
    return { ...result, coding }
  } finally { await context.close() }
}

try {
  const report = { version: browser.version(), node: process.version, rounds, kib, latency, cpu, samples: [] }
  for (let i = 0; i < rounds; i++) {
    for (const mode of i % 2 === 0 ? ["team", "personal"] : ["personal", "team"]) {
      const serve = makeServeWeb(web)
      const server = createServer((req, res) => {
        res.setHeader("X-Request-ID", randomUUID())
        serve(req, res)
      })
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
      const url = "http://127.0.0.1:" + server.address().port
      try {
        for (const state of ["cold", "warm"]) {
          const result = await sample(url, mode)
          report.samples.push({ round: i + 1, mode, state, ...result })
        }
      } finally {
        server.closeAllConnections()
        await new Promise(resolve => server.close(resolve))
      }
    }
  }
  console.log(JSON.stringify(report))
} finally { await browser.close() }
