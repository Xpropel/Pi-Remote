import { expect, test, type Page } from "@playwright/test"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { notebook } from "./personalComputer"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { isMutationFrame, isQueryFrame, type McpRow } from "../src/relay/data/contract.generated"

const project = "/work/project with a longer registered name"
const deviceId = "desktop"
const computer = { ...historyGrant, id: deviceId, name: "Local computer", online: true, projects: [project], platform: "linux" }
const server = (i: number): McpRow => ({
  name: "example-" + String(i).padStart(3, "0"), transport: "stdio", enabled: true, exposure: "deferred", editable: true,
  source: "global", timeout: 60, hasCommand: true, hasArgs: true, hasUrl: false, hasCwd: true,
  hasDescription: true, envCount: 2, headerCount: 0, toolExposureCount: 0, hasManagedAuth: false, shadowsGlobal: false,
})

/** Control the exact ordering of remote edits, list reads and receipts.
 * The test exercises the compiled viewer and validates every MCP frame. */
async function fixture(page: Page, phone: boolean) {
  if (phone) {
    await page.setViewportSize({ width: 320, height: 720 })
    await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ mobileNav: "list", theme: "light" })))
  }
  const rows = Array.from({ length: 120 }, (_, i) => server(i))
  const reads: Record<string, unknown>[] = [], writes: Record<string, unknown>[] = [], unexpected: string[] = []
  let duplicate = false, projectEnabled: boolean | undefined, rev = 1
  let deny = false
  const revision = () => rev.toString(16).padStart(32, "0")
  const emit = (workspace: string | null) => ({
    type: "update", op: "mcp", data: { workspace, deviceId, revision: revision() },
  })
  let remote: (workspace?: string) => void
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, socket => {
    const send = (data: object) => socket.send(JSON.stringify(data))
    remote = workspace => {
      rev++
      rows[0].timeout = 180
      send(emit(workspace ?? null))
    }
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, op, id, params } = frame
      const reply = (data: object) => send({ type: "result", id, op, ok: true, data })
      const selected = (): McpRow[] => params.workspace ? rows.map(item =>
        item.name === rows[0].name && projectEnabled !== undefined
          ? { ...item, source: "override", enabled: projectEnabled, shadowsGlobal: true }
          : { ...item, source: "inherited" }) : rows
      if (type === "auth") return send({ ...viewerHello, devices: [computer], rooms: [] })
      if (type === "ping") return send({ type: "pong", rosterRev: 1 })
      if (op === "mcp.servers") {
        if (!isQueryFrame(frame)) throw new Error("Invalid MCP query")
        reads.push(params)
        const list = selected().filter(item => !params.query || item.name.includes(params.query))
        const start = params.cursor ? Number(params.cursor.split(".")[1]) : 0
        const end = Math.min(list.length, start + params.limit)
        return reply({ deviceId, workspace: params.workspace ?? null, revision: revision(), total: list.length,
          invalidCount: 0, servers: list.slice(start, end), nextCursor: end < list.length ? "s".repeat(16) + "." + end : null })
      }
      if (op === "mcp.update") {
        if (!isMutationFrame(frame)) throw new Error("Invalid MCP edit")
        writes.push(params)
        if (deny || params.ifRevision !== revision()) return send({
          type: "result", op, id, ok: false, error: { code: "revision_conflict", message: "Computer-side raw error omitted", retryable: true },
        })
        const { name, change, workspace } = params
        const index = rows.findIndex(item => item.name === name)
        if (workspace) projectEnabled = change.kind === "remove" ? undefined : change.patch.enabled
        else rows[index] = { ...rows[index], ...change.patch }
        rev++
        const event = emit(workspace ?? null)
        if (duplicate) send(event)
        reply({ ...event.data, changed: true, restartRequired: false,
          ...(change.kind === "remove" ? { removed: name } : { server: selected()[index] }) })
        send(event)
        return
      }
      if (type === "query") return send(emptyData(frame))
      if (type === "command" || type === "mutation") unexpected.push(frame.command || op)
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("synthetic-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(page.getByText(computer.name, { exact: true }).first()).toBeVisible()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Extensions", exact: true }).click()
  const body = page.locator("[data-mcp-servers]:visible")
  const first = body.locator('[data-mcp-name="example-000"]')
  await expect(first).toBeVisible()
  return { body, first, reads, writes, rows, unexpected,
    duplicate: () => { duplicate = true }, conflict: () => { deny = true }, remote: (workspace?: string) => remote(workspace) }
}

for (const phone of [false, true]) {
  const platform = phone ? "phone" : "desktop"
  test(platform + " reads only a bounded MCP page and applies an echoed toggle without reloading the catalog", async ({ page }) => {
    const app = await fixture(page, phone)
    const { body, first, reads, writes, unexpected } = app
    expect(reads).toEqual([{ deviceId, accessRevision: historyGrant.accessRevision, limit: 25 }])
    await expect(body.locator("[data-mcp-name]")).toHaveCount(25)
    await expect(body).not.toContainText("Not connected")
    await expect(body.getByRole("button", { name: "Add MCP server" })).toBeDisabled()
    expect(await body.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThan(2)
    app.duplicate()
    const toggle = first.getByRole("switch")
    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await expect(body.getByRole("status").first()).toContainText("Saved")
    expect(reads).toHaveLength(1)
    expect(writes).toEqual([{
      deviceId, accessRevision: historyGrant.accessRevision, ifRevision: "1".padStart(32, "0"),
      name: "example-000", change: { kind: "settings", patch: { enabled: false } },
    }])
    await body.getByRole("button", { name: "Next", exact: true }).click()
    await expect(body.getByText("example-025", { exact: true })).toBeVisible()
    expect(reads.at(-1)?.cursor).toBeUndefined()
    await body.getByRole("button", { name: "Previous", exact: true }).click()
    await expect(toggle).not.toBeChecked()
    const count = reads.length
    await body.getByRole("searchbox").fill("example-119")
    await expect(body.getByText("example-119", { exact: true })).toBeVisible()
    await expect(body.locator("[data-mcp-name]")).toHaveCount(1)
    expect(reads).toHaveLength(count + 1)
    expect(unexpected).toEqual([])
  })

  test(platform + " edits only project overrides and restores inheritance after confirmation", async ({ page }) => {
    const { body, first, reads, writes, rows } = await fixture(page, phone)
    await body.getByLabel("MCP configuration").selectOption(project)
    await expect(body).toContainText("trusted sessions")
    await expect(first).toContainText("Inherited")
    expect(reads.at(-1)?.workspace).toBe(project)
    await first.getByRole("button", { name: "Edit example-000" }).click()
    const dialog = page.locator("[data-mcp-editor]")
    const exposure = dialog.getByLabel("Tool exposure tier")
    await expect(exposure).toHaveValue("deferred")
    await expect(exposure.locator("option")).toHaveText([
      "codemode (recommended · on-demand code)", "deferred (on-demand search)",
      "direct (full injection)", "hidden (save config only)",
    ])
    await expect(first).toContainText("deferred (on-demand search)")
    await expect(dialog.getByLabel("Timeout (seconds)")).toHaveCount(0)
    await expect(dialog.getByRole("button", { name: "Delete server" })).toHaveCount(0)
    await dialog.getByLabel("Status").selectOption("off")
    await dialog.getByRole("button", { name: "Save", exact: true }).click()
    await expect(first).toContainText("Project override")
    expect(rows[0].enabled).toBe(true)
    expect(writes[0]).toMatchObject({ deviceId, workspace: project, change: { kind: "settings", patch: { enabled: false } } })
    await first.getByRole("button", { name: "Edit example-000" }).click()
    await dialog.getByRole("button", { name: "Remove override" }).click()
    await expect(dialog).toContainText("restores the computer settings")
    expect(writes).toHaveLength(1)
    await dialog.getByRole("button", { name: "Confirm delete server?" }).click()
    await expect(first).toContainText("Inherited")
    await expect(first.getByRole("switch")).toBeChecked()
    expect(writes[1]).toMatchObject({ deviceId, workspace: project, change: { kind: "remove" } })
    expect(rows[0].enabled).toBe(true)
  })
}

test("a remote edit blocks an obsolete form and a lost conflict never resends or exposes the raw error", async ({ page }) => {
  const app = await fixture(page, false)
  const { body, first, reads, writes } = app
  const edit = first.getByRole("button", { name: "Edit example-000" })
  await edit.click()
  const dialog = page.locator("[data-mcp-editor]")
  const save = dialog.getByRole("button", { name: "Save", exact: true })
  await dialog.getByLabel("Timeout (seconds)").fill("120")
  app.remote(project)
  await expect(save).toBeEnabled()
  expect(reads).toHaveLength(1)
  app.remote()
  await expect(save).toBeDisabled()
  await expect(dialog.getByRole("alert")).toContainText("Review the latest list")
  expect(writes).toEqual([])
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
  await expect(first).toContainText("180 s")
  await edit.click()
  await dialog.getByLabel("Timeout (seconds)").fill("140")
  app.conflict()
  await save.click()
  await expect(dialog.getByRole("alert")).toContainText("Review the latest list")
  await expect(body).not.toContainText("Computer-side raw error")
  expect(writes).toHaveLength(1)
  expect(writes[0]?.change).toEqual({ kind: "settings", patch: { timeout: 140 } })
})

for (const phone of [false, true]) {
  const platform = phone ? "phone" : "desktop"
  test(platform + " preserves unedited MCP fields on disk and detects an external update without starting a process", async ({ page }) => {
    let file = ""
    const original = {
      type: "stdio", command: "local-example-only", args: ["--option", "private-fixture-argument"],
      env: { FIRST: "fixture-environment", SECOND: "preserve-second" },
      enabled: false, timeout: 60, exposure: "codemode", description: "private-fixture-description",
    }
    const host = await notebook(page, phone, false, root => {
      file = join(root, "mcp.json")
      const mcpServers = Object.fromEntries(Array.from({ length: 100 }, (_, index) =>
        [server(index).name, { ...original, enabled: index === 1 }]))
      writeFileSync(file, JSON.stringify({ localValue: true, mcpServers }))
    })
    try {
      const saved = () => JSON.parse(readFileSync(file, "utf8"))
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      const previous = host.commands.length
      await page.getByRole("button", { name: "Extensions", exact: true }).click()
      const body = page.locator("[data-mcp-servers]:visible")
      const first = body.locator('[data-mcp-name="example-000"]')
      const edit = first.getByRole("button", { name: "Edit example-000" })
      await expect(first).toContainText("60 s")
      await expect(body.locator("[data-mcp-name]")).toHaveCount(25)
      expect(host.commands.slice(previous)).not.toContain("get_commands")
      expect(host.operations.filter(op => op === "mcp.servers")).toHaveLength(1)
      await edit.click()
      const dialog = page.locator("[data-mcp-editor]")
      const timeout = dialog.getByLabel("Timeout (seconds)")
      const save = dialog.getByRole("button", { name: "Save", exact: true })
      await timeout.fill("180")
      await save.click()
      await expect(dialog).toHaveCount(0)
      await expect(first).toContainText("180 s")
      expect(saved().mcpServers["example-000"]).toEqual({ ...original, timeout: 180 })
      expect(host.operations.filter(op => op === "mcp.servers")).toHaveLength(1)
      const intent = host.mcp.filter(entry => entry.op === "mcp.update" && entry.params)
      expect(intent).toHaveLength(1)
      expect(intent[0].params).toEqual({ deviceId: host.deviceId, accessRevision: host.accessRevision,
        name: "example-000", ifRevision: expect.stringMatching(/^[a-f0-9]{32}$/),
        change: { kind: "settings", patch: { timeout: 180 } } })
      await edit.click()
      await timeout.fill("240")
      const data = saved()
      data.mcpServers["example-000"].timeout = 420
      writeFileSync(file, JSON.stringify(data))
      await save.click()
      await expect(dialog.getByRole("alert")).toContainText("Review the latest list")
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
      await expect(first).toContainText("420 s")
      expect(saved()).toEqual(data)
      expect(host.operations.filter(op => op === "mcp.update")).toHaveLength(2)
      await body.getByLabel("MCP configuration").selectOption(host.project)
      const second = body.locator('[data-mcp-name="example-001"]')
      await expect(second).toContainText("Inherited")
      await second.getByRole("switch").click()
      await expect(second).toContainText("Project override")
      await expect(second.getByRole("switch")).not.toBeChecked()
      const projectFile = join(host.project, ".pi", "mcp.json")
      expect(JSON.parse(readFileSync(projectFile, "utf8")).mcpServers["example-001"]).toEqual({ enabled: false })
      expect(saved()).toEqual(data)
      expect(JSON.stringify(host.mcp)).not.toMatch(/private-fixture|fixture-environment|preserve-second|local-example-only|SECOND|FIRST/)
      expect(host.controller.spawnedBySession.size).toBe(0)
    } finally { await host.close() }
  })
}
