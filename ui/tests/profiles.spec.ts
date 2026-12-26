import { createRequire } from "node:module"
import { randomUUID } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

const load = createRequire(import.meta.url)
const { respond } = load("../../deploy/lib/attach-profile.cjs")
const { refresh, cancel } = load("../../deploy/lib/attach-usage.cjs")

/** Run the actual profile and usage handlers against isolated files. The
 * viewer never starts a Pi process or connects to any model provider. */
async function computer(page: Page, phone: boolean, requireAdminForCommands = false) {
  const home = mkdtempSync(join(tmpdir(), "pi-portal-"))
  const root = join(home, "agent")
  const project = join(home, "work")
  const sessions = join(root, "sessions")
  const file = join(root, "settings.json")
  const series = join(sessions, "--work--", "fixture.jsonl")
  mkdirSync(join(sessions, "--work--"), { recursive: true })
  mkdirSync(project)
  const write = (value: object) => writeFileSync(file, JSON.stringify(value))
  const read = () => JSON.parse(readFileSync(file, "utf8"))
  write({ images: { autoResize: true }, localOnly: "not-visible" })
  const usage = (totalTokens: number) => {
    const timestamp = new Date().toISOString()
    const rows = [
      { type: "session", id: "fixture", version: 3, cwd: project, timestamp },
      { type: "message", id: "question", timestamp, message: { role: "user", timestamp: Date.now(), content: "Synthetic question" } },
      { type: "message", id: "reply", timestamp, message: {
        role: "assistant", timestamp: Date.now(), provider: "test-host", model: "local-model",
        usage: { input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens },
      } },
    ]
    writeFileSync(series, rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  }
  usage(4250)
  const credential = randomUUID()
  const host = await openDataRelay({ requireAdminForCommands, adminToken: credential })
  const deviceId = "desk"
  const close = async () => {
    await page.close()
    await host.close()
    rmSync(home, { recursive: true, force: true })
  }
  try {
    const attach = await host.connect([], "local")
    const reads: string[] = []
    let blockUsage = false
    let resume: (() => void) | undefined
    const bridge = {
      deviceId, authed: true, platform: process.platform, projects: [project], onlineRooms: [],
      ws: attach.socket, env: { PI_CODING_AGENT_DIR: root }, sessionRoot: () => sessions,
      configAgentDir: () => root, runtimeEnv: () => ({}), activeSessionCount: () => 0,
      refreshLauncher() {}, send: attach.send,
    }
    attach.socket.on("message", (raw: Buffer) => {
      const frame = JSON.parse(String(raw))
      reads.push(frame.type)
      if (frame.type === "profile_read" || frame.type === "profile_update") respond(bridge, frame)
      if (frame.type === "usage_cancel") cancel(bridge, frame)
      if (frame.type === "usage_refresh") {
        if (blockUsage) resume = () => { void refresh(bridge, frame) }
        else void refresh(bridge, frame)
      }
    })
    attach.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId, name: "Workstation", platform: process.platform, projects: [project] } })
    await expect.poll(() => host.relay.index.getDeviceRow("admin", deviceId)?.name).toBe("Workstation")
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 960 })
    await page.goto("http://127.0.0.1:" + host.relay.viewerPort + "/")
    await page.getByLabel("Viewer token", { exact: true }).fill(host.relay.cfg.viewerToken)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    return {
      host, close, deviceId, write, read, usage, project, credential,
      count: (type: string) => reads.filter(value => value === type).length,
      hold: () => { blockUsage = true },
      release: () => { blockUsage = false; resume?.() },
    }
  } catch (error) {
    await close()
    throw error
  }
}

for (const phone of [false, true]) {
  const layout = phone ? "phone" : "desktop"

  test(layout + " edits the selected computer without a Pi room, detects a disk conflict, and receives peer changes", async ({ page }) => {
    const { host, deviceId, close, write, read, count } = await computer(page, phone)
    try {
      if (phone) await page.getByRole("button", { name: "General", exact: true }).click()
      const toggle = page.getByRole("switch", { name: "Automatically resize images before sending" })
      await expect(toggle).toBeEnabled()
      await expect(toggle).toBeChecked()
      await toggle.click()
      await expect.poll(() => read().images.autoResize).toBe(false)
      await expect(toggle).toBeEnabled()
      expect(read().localOnly).toBe("not-visible")
      expect(count("profile_read")).toBe(1)
      expect(count("profile_update")).toBe(1)
      expect(host.relay.rooms.map.size).toBe(0)

      // This is an external disk edit, so the next save has a stale revision.
      write({ ...read(), steeringMode: "all" })
      await toggle.click()
      await expect(page.getByText("Settings changed. Review the latest values before saving again.").first()).toBeVisible()
      await expect(toggle).toBeEnabled()
      await expect(toggle).not.toBeChecked()
      expect(count("profile_read")).toBe(2)
      expect(count("profile_update")).toBe(2)
      expect(read().steeringMode).toBe("all")

      const peer = await host.connect()
      const current = await peer.call("profile.read", { deviceId })
      const reply = await peer.mutate("profile.update", {
        deviceId, patch: { images: { autoResize: true } }, ifRevision: current.revision,
      })
      expect(reply.ok).toBe(true)
      await expect(toggle).toBeChecked()
      expect(count("profile_read")).toBe(4)
      expect(count("profile_update")).toBe(3)
      expect(await page.evaluate(() => localStorage.getItem("pi_remote_pi_settings_v2.write_overlay"))).toBeNull()
    } finally {
      await close()
    }
  })

  test(layout + " reports the computer's usage and keeps the current chart during a manual refresh", async ({ page }) => {
    const { count, close, usage, hold, release } = await computer(page, phone)
    try {
      await page.getByRole("button", { name: "Usage activity", exact: true }).click()
      const body = page.locator(phone ? '[data-sm-page="usage"]' : '[data-settings-page="usage"]')
      await expect(body).toContainText("local-model")
      await expect(body).toContainText("device time")
      await expect(body).toContainText("4.3")
      expect(count("usage_refresh")).toBe(1)
      usage(7900)
      hold()
      await body.getByRole("button", { name: /^Refresh\b/ }).click()
      await expect.poll(() => count("usage_refresh")).toBe(2)
      await expect(body.getByRole("button", { name: /^Refreshing/ })).toBeDisabled()
      await expect(body).toContainText("4.3")
      release()
      await expect(body).toContainText("7.9")
      await expect(body.getByRole("button", { name: /^Refresh\b/ })).toBeEnabled()
      expect(count("usage_refresh")).toBe(2)
    } finally {
      await close()
    }
  })
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " requests admin access inline, never saves it, and keeps viewer access after reload", async ({ page }) => {
    const { close, credential, read, count } = await computer(page, phone, true)
    try {
      const openGeneral = async () => {
        if (phone) await page.getByRole("button", { name: "General", exact: true }).click()
      }
      await openGeneral()
      const access = page.locator("[data-profile-access]")
      const field = access.getByLabel("Admin token", { exact: true })
      const submit = access.getByRole("button", { name: "Use in this tab" })
      const toggle = page.getByRole("switch", { name: "Automatically resize images before sending" })
      await expect(toggle).toBeDisabled()
      await field.fill("example-wrong-credential")
      await submit.click()
      await expect(toggle).toBeEnabled()
      await toggle.click()
      await expect(field).toHaveValue("")
      await expect(toggle).toBeDisabled()
      expect(count("profile_update")).toBe(0)
      await field.fill(credential)
      await submit.click()
      await expect(toggle).toBeEnabled()
      await toggle.click()
      await expect.poll(() => read().images.autoResize).toBe(false)
      expect(count("profile_update")).toBe(1)
      const retained = await page.evaluate(value => [localStorage, sessionStorage].some(area =>
        Object.values(area).some(item => typeof item === "string" && item.includes(value))), credential)
      expect(retained).toBe(false)
      await page.reload()
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await openGeneral()
      await expect(toggle).toBeDisabled()
      await expect(field).toHaveValue("")
      await expect(toggle).not.toBeChecked()
    } finally {
      await close()
    }
  })
}
