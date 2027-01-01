// Send real room events to a disposable personal relay. No Pi profile,
// provider, camera or external service is needed. Build ui/ first.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createRequire } from "node:module"
import { parseArgs } from "node:util"
import { p95, profile, round } from "../helpers/browser-measure.mjs"
import { openDataRelay } from "../helpers/data-relay.mjs"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("playwright")
const { values } = parseArgs({ options: {
  rounds: { type: "string", default: "1" },
  cpu: { type: "string", default: "2" },
  width: { type: "string", default: "390" },
  rows: { type: "string", default: "900" },
  stream: { type: "string", default: "reply" },
  shape: { type: "string", default: "tools" },
} })
const { shape, stream } = values
const rounds = Number(values.rounds), rate = Number(values.cpu)
const rows = Number(values.rows), width = Number(values.width)
assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 10)
assert(Number.isInteger(rate) && rate >= 1 && rate <= 8)
assert(Number.isInteger(width) && width >= 320 && width <= 1920)
assert(Number.isInteger(rows) && rows >= 2 && rows <= 2000 && rows % 2 === 0)
assert(["text", "tools"].includes(shape))
assert(["reply", "list", "terminal"].includes(stream))
const room = "local-chat", deviceId = "desk", label = "Local review"
const bursts = 24, fragments = 48

function snapshot() {
  const messages = []
  const start = Date.now() - (rows + 1) * 1000
  for (let i = 0; i < rows; i++) {
    const role = i % 2 ? "assistant" : "user"
    const timestamp = start + i * 1000
    const content = "Entry " + i + " · Review the latest changes."
    if (role === "user" || shape === "text") {
      messages.push({ role, content, timestamp })
      continue
    }
    const id = "edit-" + i
    messages.push({ role, content: [
      { type: "text", text: content },
      { type: "toolCall", id, name: "edit", arguments: { path: "entry-" + i + ".md" } },
    ], timestamp })
    messages.push({ role: "toolResult", toolName: "edit", toolCallId: id, content: "Saved",
      details: { patch: "@@ -1,1 +1,1 @@\n-before\n+after\n" }, timestamp: timestamp + 1 })
  }
  return messages
}

async function seed(app) {
  app.populate([{ id: room, name: label, cwd: "/work", path: "/history/chat.jsonl",
    updatedAt: Date.now(), fileRevision: "first" }], 0, deviceId)
  const device = await app.connect([], "local")
  device.send({ type: "device_register", device: { id: deviceId, name: "Computer", sessionAccess: "all",
    platform: "linux", projects: ["/work"] } })
  await device.next(message => message.type === "room_list")
  const host = await app.connect([], "local")
  host.send({ type: "room_register", room: {
    id: room, deviceId, label, name: label, platform: "linux", cwd: "/work", epoch: 1, instance: "local-ui",
  } })
  await host.next(message => message.type === "room_registered")
  host.send({ type: "snapshot", room, messages: snapshot() })
  const synced = once(host.socket, "pong")
  host.socket.ping()
  await synced
  return event => host.send({ type: "event", room, event })
}

// A running local command can have thousands of short output lines. Read
// the middle while it grows, then move to the bottom to resume following.
async function terminalTrial({ page, editor, emit, measure, timestamp, draft }) {
  const send = delta => emit({ type: "bash_execution_update", delta })
  const card = page.locator('[data-pi-part="transcript"] [data-pi-part="terminal-card"]').last()
  const panel = card.locator('[data-pi-part="terminal-output"]')
  let output = "First output\n"
  send(output)
  await card.locator("button[aria-expanded]").first().click()
  await panel.waitFor()
  await editor.focus()
  const delays = []
  const scroll = next => panel.evaluate(async (el, next) => {
    if (next !== null) {
      el.scrollTop = next === "end" ? el.scrollHeight : next
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
    return { top: el.scrollTop, remaining: el.scrollHeight - el.clientHeight - el.scrollTop }
  }, next)
  let anchor, reading, following
  const sample = await measure(async () => {
    for (let i = 0; i < bursts; i++) {
      const marker = "end-" + String(i).padStart(3, "0")
      const at = performance.now()
      for (let j = 0; j < fragments; j++) {
        const delta = "Step " + i + "." + j + "\nfirst\n中文\n" + (j === fragments - 1 ? marker : "last") + "\n"
        output += delta
        send(delta)
      }
      if (i % 3 === 0) {
        await page.keyboard.insertText("!")
        draft += "!"
      }
      await page.waitForFunction(text => document.querySelector('[data-pi-part="transcript"] [data-pi-part="terminal-output"]')
        ?.textContent?.includes(text), marker)
      delays.push(performance.now() - at)
      if (i === 6) anchor = await scroll(240)
      if (i === 15) {
        reading = await scroll(null)
        await scroll("end")
      }
    }
    following = await scroll(null)
    emit({ type: "message_end", message: { role: "bashExecution", command: "local-check", output, exitCode: 0, timestamp } })
    emit({ type: "agent_settled" })
    await card.getByText("local-check", { exact: true }).waitFor()
  })
  assert.equal(await editor.inputValue(), draft)
  assert.equal(await panel.innerText(), output.slice(0, -1))
  assert.ok(anchor.top > 0 && anchor.remaining > 0)
  assert.equal(reading.top, anchor.top)
  assert.ok(following.remaining <= 2)
  assert.equal(await page.getByText("local-check", { exact: true }).count(), 1)
  const nodes = await panel.locator("*").count()
  return { ...sample, burstP95Ms: p95(delays), replyChars: output.length, draftChars: draft.length, nodes, anchor, reading, following }
}

function replyDelta(i, j, marker) {
  const end = j === fragments - 1
  if (stream !== "list") return end ? " " + marker + " " : j % 3 ? "abc" : "中"
  if (j % 3 === 0) return "- **Review " + i + "." + Math.floor(j / 3) + "** "
  if (j % 3 === 1) return "confirm that the long answer preserves every item on a narrow screen"
  return (end ? " " + marker : "") + "\n"
}

async function trial(browser) {
  const app = await openDataRelay({ ratePerSec: 2000, rateBurst: 4000 })
  let page
  try {
    const emit = await seed(app)
    const base = "http://127.0.0.1:" + app.relay.viewerPort
    page = await browser.newPage({ viewport: { width, height: 844 }, isMobile: width < 768,
      hasTouch: width < 768, serviceWorkers: "block", reducedMotion: "reduce", locale: "en-US" })
    await page.route("**/*", route => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
    const errors = []
    page.on("pageerror", error => errors.push(error.name))
    const { measure } = await profile(page, { rate })
    await page.addInitScript(id => {
      sessionStorage.setItem("pi_room", id)
      // Do not include speculative page downloads in the streaming trial.
      Object.defineProperty(navigator, "connection", { value: { saveData: true }, configurable: true })
    }, room)
    await page.goto(base)
    await page.getByLabel("Viewer token", { exact: true }).fill(app.relay.cfg.viewerToken)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible').first()
    const row = page.locator('[data-pi-row-key="local-chat"]:visible').first()
    await editor.or(row).first().waitFor()
    if (!await editor.isVisible()) await row.click()
    await page.getByText("Entry " + (rows - 1) + " ·").first().waitFor()
    let draft = "Keep this separate."
    await editor.fill(draft)
    const timestamp = Date.now()
    const message = { role: "assistant", timestamp, provider: "local", model: "example" }
    const update = fields => emit({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
    emit({ type: "message_end", message: { role: "user", timestamp: timestamp - 1, content: "Measure the stream" } })
    if (stream === "terminal") {
      const response = await terminalTrial({ page, editor, emit, measure, timestamp, draft })
      assert.deepEqual(errors, [])
      return response
    }
    emit({ type: "agent_start" })
    emit({ type: "message_start", message: { ...message, content: [] } })
    update({ type: "text_start" })
    const listing = stream === "list"
    let answer = listing ? "- **First answer**\n" : "First answer "
    update({ type: "text_delta", delta: answer })
    await page.getByText("First answer", { exact: true }).first().waitFor()
    const delays = []
    const sample = await measure(async () => {
      for (let i = 0; i < bursts; i++) {
        const marker = "end-" + String(i).padStart(3, "0")
        const at = performance.now()
        for (let j = 0; j < fragments; j++) {
          const delta = replyDelta(i, j, marker)
          answer += delta
          update({ type: "text_delta", delta })
        }
        if (i % 3 === 0) {
          await page.keyboard.insertText("!")
          draft += "!"
        }
        // Let the next burst follow the reader's actual progress.
        await page.waitForFunction(text => {
          const all = document.querySelectorAll('[data-pi-part="assistant"]')
          return all[all.length - 1]?.textContent?.includes(text)
        }, marker)
        delays.push(performance.now() - at)
      }
      update({ type: "text_end", content: answer })
      // Wait for the authoritative message, including a final correction
      // that the streamed text alone can never satisfy.
      if (listing) answer = answer.trimEnd() + " · confirmed\n"
      emit({ type: "message_end", message: { ...message, content: [{ type: "text", text: answer }], stopReason: "stop" } })
      emit({ type: "agent_settled" })
      if (listing) {
        await page.locator('[data-pi-part="assistant"] li').filter({ hasText: "· confirmed" }).waitFor()
      } else await page.getByText(answer.trim(), { exact: true }).waitFor()
    })
    assert.equal(await editor.inputValue(), draft)
    if (listing) {
      const reply = page.locator('[data-pi-part="assistant"]').last()
      assert.equal(await reply.locator("ul").count(), 1)
      assert.deepEqual(await reply.locator("li").allTextContents(), answer.trimEnd().split("\n").map(row => row.slice(2).replaceAll("**", "")))
    } else assert.equal(await page.getByText(answer.trim(), { exact: true }).count(), 1)
    assert.deepEqual(errors, [])
    return { ...sample, burstP95Ms: p95(delays), replyChars: answer.length, draftChars: draft.length }
  } finally {
    try { await page?.close() } finally { await app.close() }
  }
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"] })
try {
  const trials = []
  for (let i = 0; i < rounds; i++) trials.push(await trial(browser))
  console.log(JSON.stringify({ node: process.version, chromium: browser.version(), width, rate, rows, shape, stream, bursts, fragments,
    trials, averageTaskMs: round(trials.reduce((n, t) => n + t.taskMs, 0) / trials.length) }, null, 2))
} finally {
  await browser.close()
}
