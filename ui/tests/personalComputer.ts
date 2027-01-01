import { createRequire } from "node:module"
import { expect, type Page } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

const load = createRequire(import.meta.url)
const { AttachController } = load("../../deploy/attach.cjs")

/** Every file and directory, even the device's executable search path,
 * belongs to this test. Real attach, catalog, relay and viewer sockets.
 * There is no running session and no model or command execution. */
export async function notebook(page: Page, phone: boolean, privileged = false, prepare?: (agentDir: string) => void) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-files-")))
  const agentDir = join(home, "agent")
  const project = join(home, "work")
  const sessions = join(agentDir, "sessions", "--work--")
  const bin = join(home, "bin")
  mkdirSync(sessions, { recursive: true })
  mkdirSync(bin)
  mkdirSync(project)
  const deviceId = "desk"
  const sessionId = "notes"
  const file = join(sessions, "01_" + sessionId + ".jsonl")
  const timestamp = new Date().toISOString()
  const lines = [
    { type: "session", id: sessionId, version: 3, cwd: project, timestamp },
    { type: "message", id: "q1", parentId: null, timestamp, message: { role: "user", content: "Sample question" } },
    { type: "message", id: "a1", parentId: "q1", timestamp, message: { role: "assistant", content: "First response" } },
    { type: "message", id: "other", parentId: "a1", timestamp, message: { role: "user", content: "Alternative branch" } },
    { type: "message", id: "tool", parentId: "a1", timestamp, message: { role: "toolResult", content: "Private tool output" } },
    { type: "message", id: "a2", parentId: "tool", timestamp, message: { role: "assistant", content: "This branch" } },
    { type: "session_info", id: "name", parentId: "a2", timestamp, name: "Sample notebook" },
  ]
  writeFileSync(file, lines.map(line => JSON.stringify(line)).join("\n") + "\n")
  prepare?.(agentDir)
  const credential = randomUUID()
  const host = await openDataRelay({ requireAdminForCommands: privileged, adminToken: credential })
  const { relay } = host
  const controller = new AttachController({
    relay: "ws://127.0.0.1:" + relay.localPort, token: relay.cfg.localToken,
    env: { HOME: home, PI_REMOTE_PI_BIN: join(bin, "no-runtime"), PI_CODING_AGENT_DIR: agentDir, PATH: bin, PI_OFFLINE: "1" },
    agentDir, projects: [project], dirs: [], deviceId, deviceName: "Workstation", exitHome: home,
    attachFile: join(home, "isolated.json"), writeOut() {}, exit() {}, status: false, launcher: "hidden",
    spawnImpl() { throw new Error("Unexpected device launch") },
  })
  const close = async () => {
    await page.close()
    controller.shutdown()
    await host.close()
    rmSync(home, { recursive: true, force: true })
  }
  try {
    const operations: string[] = []
    const commands: string[] = []
    const mcp: { op: string; params?: object; data?: object }[] = []
    const files: { op: string; params: Record<string, unknown> }[] = []
    const lookup = () => controller.publishedSessions.get(sessionId)?.row
    controller.connect()
    await expect.poll(() => lookup()?.name).toBe("Sample notebook")
    const first = lookup().fileRevision
    const accessRevision = relay.index.getDeviceRow("admin", deviceId)?.sessionPolicy?.revision
    expect(accessRevision).toMatch(/^[a-f0-9]{32}$/)
    const edit = async () => {
      const edited = { type: "session_info", id: "edit", parentId: "name", timestamp, name: "Edited elsewhere" }
      appendFileSync(file, JSON.stringify(edited) + "\n")
      await controller.rescanOnce()
      await expect.poll(() => lookup()?.name).toBe(edited.name)
      return lookup().fileRevision
    }
    if (phone) {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ mobileNav: "list", theme: "light" })))
    }
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const socket = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op) operations.push(frame.op)
        if (frame.type === "command") commands.push(frame.command)
        if (frame.op?.startsWith("mcp.") && frame.params) mcp.push({ op: frame.op, params: frame.params })
        if (/^sessions\.(rename|export|fork|get|delete)$/.test(frame.op) && frame.params) {
          files.push({ op: frame.op, params: frame.params })
        }
        socket.send(raw)
      })
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op?.startsWith("mcp.") && frame.data) mcp.push({ op: frame.op, data: frame.data })
        client.send(raw)
      })
    })
    await page.goto("http://127.0.0.1:" + relay.viewerPort + "/")
    await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    const row = phone ? page.getByRole("button", { name: /^Sample notebook/ }).first()
      : page.locator('[data-pi-row-key="notes"]:visible').first()
    if (!phone) await expect(page.locator('.sb-wsrow-main:visible, [data-pi-row-key="notes"]:visible').first()).toBeVisible()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (!phone && await folder.isVisible()) await folder.click()
    await expect(row).toBeVisible()
    const action = async (name: string) => {
      await row.click({ button: "right" })
      if (phone) await page.getByRole("button", { name: "More actions", exact: true }).click()
      await page.locator(`[data-pi-menu-item="${name}"]:visible`).first().click()
    }
    return { operations, commands, mcp, project, files, close, action, accessRevision, first, edit, lookup, file, controller, credential, deviceId, sessionId }
  } catch (error) {
    await close()
    throw error
  }
}
