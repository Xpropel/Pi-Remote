import { createRequire } from "node:module"
import { randomUUID } from "node:crypto"
import { expect, type Page } from "@playwright/test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"
const load = createRequire(import.meta.url)
const { respond } = load("../../deploy/lib/attach-profile.cjs")
const { refresh, cancel } = load("../../deploy/lib/attach-usage.cjs")

/** Run the actual profile and usage handlers against isolated files. The
 * viewer never starts a Pi process or connects to any model provider. */
export async function computer(page: Page, phone: boolean, requireAdminForCommands = false) {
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
  // Newest first. Use the workstation's local calendar, accounting for
  // 23- and 25-hour days, and keep the JSONL itself in chronological order.
  const usageDays = (tokens: readonly (number | null)[]) => {
    if (tokens.every(value => value === null)) {
      if (existsSync(series)) unlinkSync(series)
      return
    }
    const now = new Date()
    const rows: object[] = []
    for (let i = tokens.length - 1; i >= 0; i--) {
      if (tokens[i] === null) continue // No records that day. Zero still records both messages.
      const stamp = i ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - i, 12) : now
      const timestamp = stamp.toISOString()
      if (!rows.length) rows.push({ type: "session", id: "fixture", version: 3, cwd: project, timestamp })
      rows.push(
        { type: "message", id: "q" + i, timestamp, message: { role: "user", timestamp: +stamp, content: "Synthetic question" } },
        { type: "message", id: "r" + i, timestamp, message: {
          role: "assistant", timestamp: +stamp, provider: "test-host", model: "local-model",
          usage: { input: tokens[i], output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens[i] },
        } },
      )
    }
    writeFileSync(series, rows.map(row => JSON.stringify(row)).join("\n") + "\n")
  }
  const usage = (tokens: number) => usageDays([tokens])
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
      host, close, deviceId, write, read, usage, usageDays, project, credential,
      count: (type: string) => reads.filter(value => value === type).length,
      hold: () => { blockUsage = true },
      release: () => { blockUsage = false; resume?.() },
    }
  } catch (error) {
    await close()
    throw error
  }
}
