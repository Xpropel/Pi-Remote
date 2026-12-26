// Optional end-to-end check. Requires Pi, a built web/ and the Chromium
// installed for the UI tests. No saved profiles or paid model are used.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"
import WebSocket from "ws"
import { AttachController } from "../../deploy/attach.cjs"
import { testModel } from "../helpers/team-model.js"
import { openDataRelay } from "../helpers/data-relay.mjs"

const requireUI = createRequire(new URL("../../ui/package.json", import.meta.url))
const { chromium } = requireUI("@playwright/test")
const dir = await mkdtemp(join(tmpdir(), "pi-personal-smoke-"))
const project = join(dir, "project")
const profile = join(dir, "pi")
const bundle = fileURLToPath(new URL("../../extension/pi-remote-sync.ts", import.meta.url))
let browser, model, service, host, pi, exited
try {
  await mkdir(profile)
  await mkdir(project)
  service = await openDataRelay()
  const { relay } = service
  model = await testModel(dir)
  const args = [
    "--offline", "--no-approve", "--no-tools", "--no-mcp", "--no-extensions",
    "--no-skills", "--no-context-files", "--no-prompt-templates",
    "--extension", bundle, "--mode", "rpc", "--model", "fixture/local",
  ]
  const device = "local-pi"
  const env = {
    PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: profile, LANG: "C.UTF-8",
    PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", DO_NOT_TRACK: "1",
    PI_REMOTE_RELAY: "ws://127.0.0.1:" + relay.localPort + "/", PI_REMOTE_TOKEN: relay.cfg.localToken,
    PI_REMOTE_DEVICE_ID: device, PI_REMOTE_PROJECTS: project, PI_REMOTE_ATTACH_FILE: join(profile, "remote-attach.json"),
  }
  await mkdir(join(profile, "sessions"))
  host = new AttachController({
    env, deviceId: device, projects: [project], agentDir: profile, accountId: "admin", platform: process.platform,
    launcher: "hidden", status: false, attachFile: env.PI_REMOTE_ATTACH_FILE, exitHome: dir,
    relay: env.PI_REMOTE_RELAY, token: env.PI_REMOTE_TOKEN, WebSocketImpl: WebSocket, writeOut() {},
  })
  host.start()
  await until(() => host.authed && !!relay.index.getDeviceRow("admin", device), "device registration")
  pi = spawn("pi", args, { cwd: project, stdio: ["pipe", "pipe", "pipe"], env })
  const ready = once(pi, "spawn")
  exited = new Promise(resolve => pi.once("close", resolve))
  pi.stdout.resume()
  pi.stderr.resume()
  await ready
  async function until(condition, name) {
    const deadline = Date.now() + 20000
    for (;;) {
      if (condition()) return
      if (pi?.exitCode != null) throw new Error("Pi exited during " + name + " (code " + pi.exitCode + ")")
      if (Date.now() >= deadline) throw new Error("Not observed in the local test: " + name)
      await delay(40)
    }
  }
  const live = () => relay.rooms.list().find(row => row.deviceId === device && row.online)
  await until(live, "real Pi room registration")
  const room = live().id
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
  const page = await browser.newPage({ locale: "en-US" })
  const errors = []
  page.on("pageerror", err => errors.push(err.message))
  page.setDefaultTimeout(15000)
  await page.goto("http://127.0.0.1:" + relay.viewerPort + "/")
  await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const input = page.locator('textarea[data-cw-id="pi-composer-input"]')
  await input.waitFor()
  const sent = "Confirm this local personal test"
  await input.fill(sent)
  await input.press("Enter")
  await until(() => model.requests.length === 1, "one loopback request")
  assert.equal(model.requests[0].model, "local")
  assert.ok(JSON.stringify(model.requests[0].messages).includes(sent))
  const answer = page.getByText("Team reply confirmed", { exact: true })
  await answer.first().waitFor()
  await until(() => !live()?.busy && relay.index.getSession("admin", device, room)?.messageCount >= 2, "session manifest update")
  const viewer = await service.connect(["session.pages", "session.changes", "usage.cancel", "session.preview"])
  const first = await viewer.query({ deviceId: device })
  assert.equal(first.type, "session_list", first.code)
  assert.ok(first.sessions.some(row => row.id === room && row.messageCount >= 2))
  assert.ok((await viewer.query({ deviceId: device, ifRevision: first.revision, loaded: first.sessions.length })).unchanged)
  viewer.send({ type: "usage_get", requestId: "activity", force: true, deviceId: device })
  const usage = await viewer.next(f => f.type === "usage_snapshot" && f.requestId === "activity")
  assert.equal(usage.available, true)
  assert.ok(usage.snapshot.summary.totals.messagesUser >= 1)
  assert.ok(!JSON.stringify(usage).includes(sent))
  await page.reload()
  await answer.first().waitFor()
  assert.equal(await answer.count(), 1)
  assert.equal(model.requests.length, 1)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ room: true, requests: 1, answersAfterReload: 1, catalog: first.total, usage: true, browserErrors: 0 }))
} finally {
  await browser?.close()
  if (pi && pi.exitCode === null) {
    pi.stdin.end()
    pi.kill("SIGTERM")
    const timer = setTimeout(() => pi.kill("SIGKILL"), 3000)
    try { await exited } finally { clearTimeout(timer) }
  }
  host?.shutdown("Smoke test completed")
  model?.close()
  await service?.close()
  await rm(dir, { recursive: true, force: true })
}
