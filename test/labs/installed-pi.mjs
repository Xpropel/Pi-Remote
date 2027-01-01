// Optional release exercise on a disposable device archive. Use the Pi
// installation on PATH and only the fixture model on loopback. All other
// inputs, including the extension, come from the packaged application.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import { createRequire } from "node:module"
import { createServer } from "node:net"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { testModel } from "../helpers/team-model.js"

const { chromium } = createRequire(new URL("../../ui/package.json", import.meta.url))("@playwright/test")

function environment(home, profile) {
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, PI_CODING_AGENT_DIR: profile,
    LANG: "C.UTF-8", PI_SKIP_VERSION_CHECK: "1", PI_OFFLINE: "1", DO_NOT_TRACK: "1",
  }
  for (const key of ["SystemRoot", "PATHEXT", "TMPDIR", "TEMP", "TMP", "npm_config_cache", "npm_config_offline"]) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function openBrowser() {
  return chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
}

async function selectPorts(save) {
  const pair = [createServer(), createServer()]
  try {
    for (const server of pair) {
      server.listen(0, "127.0.0.1")
      await once(server, "listening")
    }
    const ports = pair.map(server => server.address().port)
    save(ports)
    return ports
  } finally {
    await Promise.all(pair.filter(s => s.listening).map(s => new Promise(resolve => s.close(resolve))))
  }
}

async function serving(address) {
  try {
    const result = await fetch(address + "healthz", { signal: AbortSignal.timeout(1500) })
    return result.ok && (await result.json()).proto === 5
  } catch { return false }
}

export async function installedPi(root, home) {
  const project = join(home, "Work 一")
  const profile = join(home, "pi")
  for (const folder of [project, profile]) fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  const env = environment(home, profile)
  const cli = (script, ...args) => {
    const result = spawnSync(process.execPath, ["deploy/" + script + ".cjs", ...args], {
      cwd: root, env, encoding: "utf8", timeout: 120000,
    })
    assert.equal(result.status, 0, script + " " + (args[0]?.split("=")[0] || "setup"))
    return result.stdout
  }
  const selected = ["--projects-only", "--workspace=" + project]
  cli("personal", "--plan", ...selected)
  for (const file of [join(root, ".env"), join(root, "relay/config.json"), join(root, "node_modules"), join(profile, "extensions")]) {
    assert.ok(!fs.existsSync(file), "plan unexpectedly changed the installation")
  }
  cli("personal", ...selected)
  const config = () => JSON.parse(fs.readFileSync(join(root, "relay/config.json"), "utf8"))
  const initial = config()
  const ports = await selectPorts(pair => cli("personal", "--ports=" + pair.join(",")))
  cli("personal")
  cli("personal", "--check")
  assert.ok(!fs.existsSync(join(root, "ui/node_modules")))
  const current = config()
  assert.deepEqual([current.localHost, current.viewerHost], ["127.0.0.1", "127.0.0.1"])
  assert.deepEqual([current.localPort, current.viewerPort], ports)
  for (const key of ["localToken", "adminToken", "viewerToken"]) assert.ok(current[key] && current[key] === initial[key])
  const address = "http://127.0.0.1:" + current.viewerPort + "/"
  const model = await testModel(home)
  const errors = []
  let pi, exited, browser
  try {
    // No explicit --extension, relay URL or token in the Pi environment.
    pi = spawn("pi", ["--offline", "--no-approve", "--no-tools", "--no-mcp", "--no-skills",
      "--no-context-files", "--no-prompt-templates", "--mode", "rpc", "--model", "fixture/local"], {
      cwd: project, env, stdio: ["pipe", "ignore", "ignore"],
    })
    exited = new Promise(resolve => pi.once("close", resolve))
    await once(pi, "spawn")
    const deadline = Date.now() + 20000
    while (!await serving(address)) {
      if (pi.exitCode !== null || Date.now() > deadline) throw new Error("Pi did not start its bundled relay")
      await delay(80)
    }
    cli("personal", "--status")
    const diagnostic = cli("personal", "--diagnose", "--json")
    assert.ok(JSON.parse(diagnostic).ok)
    assert.ok(!diagnostic.includes(home) && !diagnostic.includes(current.viewerToken))
    browser = await openBrowser()
    const page = await browser.newPage({ locale: "en-US" })
    page.on("pageerror", err => errors.push(err.name))
    page.setDefaultTimeout(16000)
    await page.goto(address)
    await page.getByLabel("Viewer token", { exact: true }).fill(current.viewerToken)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    const input = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
    const prompt = "Check automatic startup from a device archive"
    await input.fill(prompt)
    await input.press("Enter")
    const answer = page.getByText("Team reply confirmed", { exact: true })
    await answer.first().waitFor()
    await page.reload()
    await answer.first().waitFor()
    assert.equal(await answer.count(), 1)
    assert.equal(model.requests.length, 1)
    assert.ok(JSON.stringify(model.requests[0].messages).includes(prompt))
    assert.deepEqual(errors, [])
  } finally {
    try { await browser?.close() } finally {
      model.close()
      if (pi?.pid && pi.exitCode === null) {
        pi.stdin.end()
        pi.kill("SIGTERM")
        const timer = setTimeout(() => pi.kill("SIGKILL"), 3000)
        try { await exited } finally { clearTimeout(timer) }
      }
      cli("attach", "--stop")
      assert.equal(await serving(address), false, "the temporary viewer must stop before cleanup")
    }
  }
}

export async function installedTeam(root, home, address, api, key, readMessages) {
  fs.mkdirSync(home, { mode: 0o700 })
  const dir = join(home, "Private worker")
  const codeFile = join(home, "enrollment")
  const options = { cwd: root, env: environment(home, join(dir, "pi")), stdio: "ignore" }
  async function command(...args) {
    const child = spawn(process.execPath, ["deploy/team.cjs", ...args], { ...options, timeout: 30000 })
    const [status] = await once(child, "close")
    assert.equal(status, 0, "team " + args[0])
  }
  const browser = await openBrowser()
  let model, worker, stopped
  try {
    const page = await browser.newPage({ locale: "en-US" })
    const errors = []
    page.on("pageerror", err => errors.push(err.name))
    page.setDefaultTimeout(16000)
    const button = name => page.getByRole("button", { name, exact: true })
    const field = name => page.getByLabel(name, { exact: true })
    const confirm = name => page.getByRole("dialog").getByRole("button", { name, exact: true }).click()
    await page.goto(address)
    await field("Team server address").fill(address)
    await field("Member login key").fill(key)
    await button("Sign in to team").click()
    await button("Set up projects").click()
    await field("Device name").fill("Laptop")
    await field("Project name").fill("Release check")
    await field("Your member key").fill(key)
    await confirm("Register project")
    const code = await field("Enrollment code").inputValue()
    const response = await fetch(api + "hosts/inspections", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code }),
    })
    assert.equal(response.status, 200)
    const { data: { project } } = await response.json()
    assert.equal(project.name, "Release check")
    assert.equal(project.device, "Laptop")
    fs.writeFileSync(codeFile, code, { flag: "wx", mode: 0o600 })
    await command("enroll", "--server", address, "--host-dir", dir, "--code-file", codeFile,
      "--confirm", project.id, "--grant-owner")
    fs.unlinkSync(codeFile)
    model = await testModel(dir)
    await command("host", "--host-dir", dir, "--check")
    assert.equal(model.requests.length, 0)
    worker = spawn(process.execPath, ["deploy/team.cjs", "host", "--host-dir", dir], options)
    stopped = new Promise(resolve => worker.once("close", resolve))
    await once(worker, "spawn")
    await page.getByText("Device enrolled · Online", { exact: true }).waitFor()
    assert.equal(await field("Enrollment code").count(), 0)
    await button("Open project").click()
    await button("New session").click()
    await field("Session title").fill("Package validation")
    await confirm("Create session")
    const text = "Check one reply on the packaged team service"
    await field("Message").fill(text)
    // Chromium can discard superseded no-store response bodies. Observe the
    // send URL, then require both a committed UI row and a fresh server read.
    const prefix = api + "threads/"
    const [submit] = await Promise.all([
      page.waitForRequest(request => request.method() === "POST" &&
        request.url().startsWith(prefix) && request.url().endsWith("/tasks")),
      button("Send").click(),
    ])
    const thread = submit.url().slice(prefix.length, -"/tasks".length)
    assert.match(thread, /^[\w-]+$/)
    const answer = "Team reply confirmed"
    const committed = page.locator('article[data-sender="assistant"][data-team-message]')
    await committed.getByText(answer, { exact: true }).waitFor()
    const history = await readMessages(thread)
    assert.equal(history.thread.id, thread)
    assert.equal(history.running, null)
    assert.deepEqual(history.items.map(({ role, body }) => [role, body]), [["user", text], ["assistant", answer]])
    const [prompt, reply] = history.items
    assert.equal(prompt.taskId, reply.taskId)
    assert.equal(await committed.getAttribute("data-team-message"), String(reply.seq))
    assert.equal(model.requests.length, 1)
    assert.ok(JSON.stringify(model.requests[0].messages).includes(text))
    assert.deepEqual(errors, [])
  } finally {
    if (worker?.pid && worker.exitCode === null) {
      worker.kill("SIGTERM")
      const timer = setTimeout(() => worker.kill("SIGKILL"), 5000)
      try { await stopped } finally { clearTimeout(timer) }
    }
    model?.close()
    await browser.close()
  }
}
