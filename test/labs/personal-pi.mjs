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
    PI_REMOTE_DEVICE_ID: device, PI_REMOTE_SESSION_ACCESS: "projects", PI_REMOTE_PROJECTS: project, PI_REMOTE_ATTACH_FILE: join(profile, "remote-attach.json"),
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
  const viewer = await service.connect(["room.delta", "msg.cid"])
  const target = { deviceId: device }
  assert.ok(viewer.grants.get(device))
  const first = await viewer.call("sessions.list", target)
  assert.equal(first.kind, "page")
  const observed = first.sessions.find(row => row.id === room)
  assert.ok(observed?.messageCount >= 2 && observed.fileRevision)
  const again = await viewer.call("sessions.list", { ...target, ifRevision: first.revision, loaded: first.sessions.length })
  assert.equal(again.kind, "unchanged")
  const lookup = { ...target, sessionId: room }
  const { session } = await viewer.call("sessions.get", lookup)
  assert.deepEqual(session, observed)
  const hits = await viewer.call("sessions.searchContent", { ...target, query: sent })
  assert.equal(hits.results.length, 1)
  assert.equal(hits.results[0].id, room)
  const usage = await viewer.call("usage.get", { ...target, force: true })
  assert.equal(usage.available, true)
  assert.ok(usage.snapshot.summary.totals.messagesUser >= 1)
  assert.ok(!JSON.stringify(usage).includes(sent))
  const settings = await viewer.call("profile.read", target)
  assert.equal(settings.settings.defaultProvider, "fixture")
  const models = await viewer.call("models.list", { ...target, provider: "fixture" })
  assert.ok(models.models.some(m => m.id === "local"))
  assert.ok(!JSON.stringify(models).includes("local-only"))
  const details = await viewer.call("roster.get")
  assert.equal(details.devices.find(d => d.id === device).sessionAccess, "projects")
  assert.equal((await viewer.request("profile.read", { ...target, workspace: dir })).error.code, "cwd_not_allowed")
  await page.reload()
  await answer.first().waitFor()
  assert.equal(await answer.count(), 1)
  assert.equal(model.requests.length, 1)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ room: true, requests: 1, answersAfterReload: 1, catalog: first.total, bodyMatches: hits.results.length, usage: true, models: models.models.length, projectRestriction: true, browserErrors: 0 }))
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
