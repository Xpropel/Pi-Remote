// Optional end-to-end check. Build web/ first and install the same Chromium
// used by UI tests. All profiles and credentials are temporary and local.
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import WebSocket from "ws"
import attach from "../../deploy/attach.cjs"
import { openDataRelay } from "../helpers/data-relay.mjs"

const { chromium, expect } = createRequire(new URL("../../ui/package.json", import.meta.url))("@playwright/test")
const home = await mkdtemp(join(tmpdir(), "pi-link-"))
const envPath = join(home, ".env")
const profile = join(home, "agent")
const project = join(home, "example")
const signalSource = new EventEmitter()
const env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: profile, PI_REMOTE_DEVICE_NAME: "Studio computer",
  PI_REMOTE_ATTACH_FILE: join(profile, "attach.json"), PI_SKIP_VERSION_CHECK: "1", DO_NOT_TRACK: "1", PI_OFFLINE: "1" }
let service, browser, host, attempt
try {
  await mkdir(profile)
  await mkdir(project)
  const adminToken = randomUUID()
  service = await openDataRelay({ adminToken, requireAdminForCommands: false })
  const { relay } = service
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
  })
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 460, height: 820 } })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on("pageerror", () => errors.push("link"))
  const output = []
  let windowUrl
  const startLink = path => attach.linkMain({
    relay: "ws://127.0.0.1:" + relay.localPort + "/", viewerPort: relay.viewerPort,
  }, path, {
    env, WebSocketImpl: WebSocket, signalSource, keeperFactory: null, enforceSafety: true,
    openBrowser: false, linkWindow: true, doneLingerMs: 0, regenGraceMs: 0,
    writeOut(line) {
      output.push(line)
      const match = /^Link window: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(line)
      if (match) windowUrl = match[1]
    },
    writeErr() { errors.push("attach") },
  })
  attempt = startLink(envPath)
  await expect.poll(() => !!windowUrl).toBe(true)
  await page.goto(windowUrl)
  await expect(page.locator("#localapprove")).toBeVisible()
  await expect(page.locator(".qrcard:visible")).toHaveCount(0)
  await expect(page.locator("#localapprove")).toHaveAttribute("href", /#pair=/)
  const digits = await page.locator(".digits:visible").innerText()
  assert.match(digits, /^\d{2}$/)
  const popup = page.context().waitForEvent("page")
  await page.locator("#localapprove").click()
  const viewer = await popup
  viewer.on("pageerror", () => errors.push("viewer"))
  viewer.setDefaultTimeout(8000)
  await viewer.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
  await viewer.getByRole("button", { name: "Sign in", exact: true }).click()
  await expect(viewer.getByText("Studio computer", { exact: true })).toBeVisible()
  await expect(viewer.getByText(digits.split("").join(" "), { exact: true })).toBeVisible()
  await expect(page.locator('[data-pane="2"]')).toBeVisible()
  await expect(page.locator(".digits:visible")).toHaveText(digits)
  await viewer.getByLabel("Admin token", { exact: true }).fill(adminToken)
  await viewer.getByRole("button", { name: "Use in this tab", exact: true }).click()
  await viewer.getByRole("button", { name: "Confirm link", exact: true }).click()
  await expect(viewer.getByRole("status")).toHaveText("Linked")
  assert.equal(await attempt, 0)
  const cfg = attach.loadConfig(envPath, env)
  const identity = attach.deviceKeyState(envPath, { env, deviceId: cfg.deviceId })
  assert.equal(identity.state, "ok")
  assert.equal(cfg.deviceToken, "")
  assert.ok(relay.index.getDeviceRow("admin", cfg.deviceId).pairRef)
  const files = [envPath, identity.file]
  if (process.platform !== "win32") for (const file of files) assert.equal((await stat(file)).mode & 0o077, 0)
  const printed = output.join("\n") + await readFile(envPath, "utf8")
  for (const secret of [adminToken, relay.cfg.viewerToken, identity.keys.sign.priv, identity.keys.box.priv]) {
    assert.ok(!printed.includes(secret), "credentials must stay private")
  }
  host = new attach.AttachController({
    env, deviceId: cfg.deviceId, deviceName: cfg.deviceName, agentDir: profile, accountId: cfg.accountId,
    deviceKeys: identity.keys, keyFilePath: identity.file, projects: [project], sessionAccess: "projects",
    launcher: "hidden", status: false, platform: process.platform, attachFile: env.PI_REMOTE_ATTACH_FILE,
    exitHome: home, relay: cfg.relay, WebSocketImpl: WebSocket, writeOut() {},
  })
  host.start()
  await expect.poll(() => host.authed && host.authMode).toBe("key")
  const canceled = join(home, "canceled", ".env")
  await mkdir(join(home, "canceled"))
  windowUrl = undefined
  attempt = startLink(canceled)
  await expect.poll(() => !!windowUrl).toBe(true)
  await page.goto(windowUrl)
  const button = page.getByRole("button", { name: "Cancel request" })
  await expect(button).toBeVisible()
  const link = await page.locator("#localapprove").getAttribute("href")
  const code = new URL(link).hash.slice("#pair=".length)
  const check = await service.connect()
  const params = { ifBoot: check.auth.boot, ifAccountId: check.auth.accountId, code }
  assert.equal((await check.request("pairings.lookup", params)).ok, true)
  await expect(page.locator('[data-pane="2"]')).toBeVisible()
  await button.click()
  await expect(page.locator("#linkstatus")).toContainText("Request canceled")
  assert.equal(await attempt, 130)
  assert.equal((await check.request("pairings.lookup", params)).error.code, "pair_invalid")
  await assert.rejects(readFile(canceled), { code: "ENOENT" })
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ localWindow: true, digitsVisibleDuringApproval: true, privateFiles: true, keyLogin: true, cancel: true }))
} finally {
  signalSource.emit("SIGINT")
  if (attempt) await attempt.catch(() => {})
  host?.shutdown("Link verification completed")
  await browser?.close()
  await service?.close()
  await rm(home, { recursive: true, force: true })
}
