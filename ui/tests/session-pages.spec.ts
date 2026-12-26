import { expect, test, type Page } from "@playwright/test"
import { openDataRelay, sessionRows } from "../../test/helpers/data-relay.mjs"

async function library(page: Page) {
  const { relay, connect, close } = await openDataRelay()
  try {
    const deviceId = "desk"
    const source = await connect(["session.preview", "session.preview-status", "session.resync"], "local")
    source.send({ type: "device_register", device: { id: deviceId, name: "My device", platform: "linux", projects: ["/work"] } })
    await expect.poll(() => relay.index.getDeviceRow("admin", deviceId)?.name).toBe("My device")
    const rows = sessionRows(259).map((row, i) => ({
      ...row, cwd: "/work", updatedAt: Date.now() - 10000 - i, name: "Notebook " + i,
    }))
    const publish = (sessions: typeof rows, full = false) =>
      source.send({ type: "session_manifest", deviceId, full, scope: "device", root: "/sessions", updatedAt: Date.now(), sessions })
    publish(rows, true)
    await expect.poll(() => relay.index.listSessions("admin", deviceId).total).toBe(259)
    const login = async () => {
      await page.goto("http://127.0.0.1:" + relay.viewerPort + "/")
      await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
      await page.getByRole("button", { name: "Connect", exact: true }).click()
      await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 259")
    }
    const rename = async (i: number, name: string) => {
      publish([{ ...rows[i], updatedAt: Date.now(), name }])
      await expect.poll(() => relay.index.getSession("admin", deviceId, rows[i].id)?.name).toBe(name)
    }
    return { login, rename, close, source }
  } catch (error) {
    await close()
    throw error
  }
}

test("a stale page and a lost roster delta recover across the real viewer and device sockets", async ({ page }) => {
  const host = await library(page)
  const more = page.locator("[data-load-older-sessions]:visible").first()
  let release: (() => void) | undefined
  let stale = 0, recoveries = 0, lost = 0, drop = false
  try {
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "list_rooms" && frame.id === "roster_sync") recoveries++
        if (frame.type === "get_sessions" && frame.cursor && !release) {
          release = () => server.send(raw)
          return
        }
        server.send(raw)
      })
      server.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "error" && frame.code === "stale_cursor") stale++
        if (frame.type === "room_delta" && drop) {
          drop = false
          lost++
          return
        }
        client.send(raw)
      })
    })
    await host.login()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (await folder.isVisible()) await folder.click()
    await more.click()
    await expect.poll(() => !!release).toBe(true)
    await expect(more).toBeDisabled()
    await host.rename(258, "Moved while paging")
    release!()
    await expect.poll(() => stale).toBe(1)
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(more).toHaveCount(0)
    const keys = page.locator(".sb-scroll [data-pi-row-key]")
    await expect(keys).toHaveCount(259)
    await expect(keys.first()).toContainText("Moved while paging")
    expect(await keys.evaluateAll(items => new Set(items.map(el => el.getAttribute("data-pi-row-key"))).size)).toBe(259)
    drop = true
    await host.rename(257, "The dropped change")
    await expect.poll(() => lost).toBe(1)
    await host.rename(256, "The next change")
    await expect.poll(() => recoveries).toBe(1)
    await expect(keys.filter({ hasText: "The dropped change" })).toBeVisible()
    await expect(keys.filter({ hasText: "The next change" })).toBeVisible()
    await expect(keys).toHaveCount(259)
    expect(recoveries).toBe(1)
  } finally {
    await page.close()
    await host.close()
  }
})

test("mobile search keeps the query while loading the final page from a real device", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav: "list" })))
  const host = await library(page)
  try {
    await host.login()
    await page.getByRole("button", { name: "Search", exact: true }).click()
    const query = page.getByLabel("Search sessions", { exact: true })
    await query.fill("Notebook 258")
    const more = page.locator(".pm-search-results [data-load-older-sessions]")
    await expect(more).toContainText("100 / 259")
    await more.click()
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(query).toHaveValue("Notebook 258")
    await expect(more).toHaveCount(0)
    await expect(page.locator(".pm-search-row", { hasText: "Notebook 258" })).toHaveCount(1)
  } finally {
    await page.close()
    await host.close()
  }
})

test("preview retry reads the file without sending a prompt or starting Pi", async ({ page }) => {
  const host = await library(page)
  const writes: string[] = []
  host.source.socket.on("message", (raw: Buffer) => {
    const msg = JSON.parse(String(raw))
    if (msg.type === "command") {
      // Device connection and selection read settings and model lists.
      // A preview retry cannot issue any mutation, even under another name.
      if (!["get_state", "get_settings", "get_available_models", "get_commands", "get_prevent_sleep", "get_mcp_servers"].includes(msg.command)) {
        writes.push(msg.command)
      }
    } else if (["harness_start", "message"].includes(msg.type)) writes.push(msg.type)
  })
  try {
    await host.login()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (await folder.isVisible()) await folder.click()
    await page.locator('[data-pi-row-key="session-00000"]').first().click()
    const nextRead = () => host.source.next((msg: { type: string; legacy?: boolean }) => msg.type === "session_preview" && !msg.legacy)
    const read = await nextRead()
    const line = page.locator('[data-pi-part="stream-top"]')
    await expect(line).toContainText("Loading session preview")
    host.source.send({ ...read, type: "session_preview_result", ok: false, code: "not_found" })
    await expect(line).toContainText("The device could not find this session file.")
    await line.getByRole("link", { name: "Retry preview" }).click()
    const retry = await nextRead()
    expect(retry.previewId).not.toBe(read.previewId)
    expect(retry.sessionId).toBe(read.sessionId)
    const archive = (previewId: string, text: string) => host.source.send({
      type: "session_archive", previewId, deviceId: retry.deviceId,
      session: { id: retry.sessionId, messages: [{ role: "user", text }] },
    })
    archive(retry.previewId, "Current preview from the computer")
    archive(read.previewId, "Obsolete file result")
    await expect(page.getByText("Current preview from the computer", { exact: true })).toBeVisible()
    await expect(page.getByText("Obsolete file result", { exact: true })).toHaveCount(0)
    await expect(line.getByText("Retry preview")).toHaveCount(0)
    expect(writes).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})
