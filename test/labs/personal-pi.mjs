// Optional end-to-end check. Requires Pi, a built web/ and the Chromium
// installed for the UI tests. No saved profiles or paid model are used.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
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
  // Use the installed host's own session commands. Its event stream can
  // include unrelated responses from extensions while a switch is pending.
  const output = createInterface({ input: pi.stdout, crlfDelay: Infinity })
  let sequence = 0
  async function rpc(type, fields = {}) {
    const id = "lab-" + ++sequence
    let result
    function receive(line) {
      if (!line.startsWith("{")) return
      const frame = JSON.parse(line)
      if (frame.type === "response" && frame.id === id && frame.command === type) result = frame
    }
    output.on("line", receive)
    try {
      pi.stdin.write(JSON.stringify({ type, id, ...fields }) + "\n")
      await until(() => result, type)
      assert.ok(result.success, "Pi rejected " + type)
      return result.data
    } finally {
      output.off("line", receive)
    }
  }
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
  const viewer = await service.connect(["room.delta"])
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

  // A switch initiated on this computer can arrive while the viewer has
  // an unsent draft. Require the UI to follow only the one live room,
  // keeping the draft, conversation and model inputs separate.
  const original = await rpc("get_state")
  assert.equal(original.sessionId, room)
  assert.ok(original.sessionFile)
  const draft = "Unsent draft in the original session"
  await input.fill(draft)
  const other = "Confirm a separate Pi session"
  async function follow(id, text) {
    await until(() => live()?.id === id, "active Pi session")
    await page.waitForFunction(({ id, text }) => {
      const composer = document.querySelector('textarea[data-cw-id="pi-composer-input"]')
      return sessionStorage.getItem("pi_room") === id && composer?.value === text && !composer.disabled
    }, { id, text })
  }
  assert.equal((await rpc("new_session")).cancelled, false)
  const fresh = await rpc("get_state")
  assert.ok(fresh.sessionId && fresh.sessionId !== room)
  await follow(fresh.sessionId, "")
  assert.equal(await answer.count(), 0)
  await input.fill(other)
  await input.press("Enter")
  await until(() => model.requests.length === 2, "second model request")
  assert.ok(JSON.stringify(model.requests[1].messages).includes(other))
  assert.ok(!JSON.stringify(model.requests[1].messages).includes(sent))
  await answer.first().waitFor()
  await until(() => !live()?.busy && relay.index.getSession("admin", device, fresh.sessionId)?.messageCount >= 2, "independent session manifest")
  assert.equal((await rpc("switch_session", { sessionPath: original.sessionFile })).cancelled, false)
  await follow(room, draft)
  await answer.first().waitFor()
  assert.equal(await answer.count(), 1)
  await input.press("Enter")
  await until(() => model.requests.length === 3, "third model request")
  assert.ok(JSON.stringify(model.requests[2].messages).includes(sent))
  assert.ok(!JSON.stringify(model.requests[2].messages).includes(other))
  assert.ok(JSON.stringify(model.requests[2].messages).includes(draft))
  await answer.nth(1).waitFor()
  await until(() => !live()?.busy && relay.index.getSession("admin", device, room)?.messageCount >= 4, "return session manifest")
  const rooms = await viewer.call("sessions.list", target)
  assert.deepEqual(rooms.sessions.map(s => s.id).sort(), [room, fresh.sessionId].sort())
  assert.equal(rooms.sessions.find(s => s.id === fresh.sessionId)?.messageCount, 2)
  await page.reload()
  await answer.nth(1).waitFor()
  const answersAfterReload = await answer.count()
  assert.equal(answersAfterReload, 2)
  assert.equal(model.requests.length, 3)

  // Exercise the actual reply actions too. The latest answer creates
  // a clone. An earlier answer forks only through the selected message.
  const actions = page.locator('[data-cw-id="pi-reply-fork"]:visible')
  const ids = new Set([room, fresh.sessionId])
  const cloneText = "Continue the latest copy"
  for (const latest of [true, false]) {
    const text = latest ? cloneText : "Continue the earlier branch"
    await actions.nth(latest ? 1 : 0).click()
    await until(() => {
      const id = live()?.id
      return id && !ids.has(id)
    }, "new branch registration")
    const branch = live().id
    ids.add(branch)
    await follow(branch, "")
    const inherited = latest ? 2 : 1
    await answer.nth(inherited - 1).waitFor()
    assert.equal(await answer.count(), inherited)
    assert.equal((await rpc("get_state")).sessionId, branch)
    await input.fill(text)
    await input.press("Enter")
    const count = latest ? 4 : 5
    await until(() => model.requests.length === count, "branch model request")
    const context = JSON.stringify(model.requests.at(-1).messages)
    assert.ok(context.includes(sent) && context.includes(text))
    assert.equal(context.includes(draft), latest)
    assert.equal(context.includes(cloneText), latest)
    assert.ok(!context.includes(other))
    await answer.nth(inherited).waitFor()
    await until(() => !live()?.busy && relay.index.getSession("admin", device, branch)?.messageCount ===
      2 * (inherited + 1), "complete branch index")
    assert.equal((await rpc("switch_session", { sessionPath: original.sessionFile })).cancelled, false)
    await follow(room, "")
    await answer.nth(1).waitFor()
    assert.equal(await answer.count(), 2)
  }
  const all = await viewer.call("sessions.list", target)
  assert.deepEqual(new Set(all.sessions.map(s => s.id)), ids)
  const report = await viewer.call("usage.get", { ...target, force: true })
  assert.notEqual(report.snapshotId, usage.snapshotId)
  const revalidated = await viewer.call("usage.get", { ...target, ifSnapshotId: report.snapshotId })
  assert.equal(revalidated.unchanged, true)
  assert.equal(revalidated.snapshot, undefined)
  const totals = report.snapshot.summary.totals
  assert.equal(model.requests.length, 5)
  assert.equal(totals.sessions, ids.size)
  assert.equal(totals.tokens, model.requests.length * 140)
  assert.equal(totals.messagesUser, model.requests.length)
  assert.equal(totals.messagesAssistant, model.requests.length)
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({
    room: true, requests: model.requests.length, answersAfterReload,
    catalog: all.total, bodyMatches: hits.results.length, usage: totals.tokens, models: models.models.length,
    projectRestriction: true, sessionSwitches: 6, draftRestored: true, browserErrors: errors.length,
  }))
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
