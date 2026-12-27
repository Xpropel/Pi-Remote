import { once } from "node:events"
import { expect, test, type Page } from "@playwright/test"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

const roomId = "inbox-example"
const deviceId = "desk"
const label = "Visible receipts"
const answer = "The first example is complete."

async function setup(page: Page, phone: boolean, mobileNav?: "list" | "drawer") {
  const app = await openDataRelay({ requireAdminForCommands: true })
  const requests: { op: string; params: Record<string, unknown> }[] = []
  const results: { op: string; ok: boolean }[] = []
  try {
    app.populate([{ id: roomId, name: label, cwd: "/work", path: "/history/test.jsonl",
      updatedAt: 20, fileRevision: "current" }], 0, deviceId)
    const device = await app.connect([], "local")
    device.send({ type: "device_register", device: {
      id: deviceId, name: "Workstation", sessionAccess: "all", platform: "linux", projects: ["/work"],
    } })
    const pong = once(device.socket, "pong")
    device.socket.ping()
    await pong
    const openRoom = async (id: string, name: string) => {
      const host = await app.connect([], "local")
      host.send({ type: "room_register", room: { id, deviceId, label: name,
        name, platform: "linux", cwd: "/work", epoch: 1, instance: "inbox-browser-" + id } })
      await host.next(frame => frame.type === "room_registered")
      const emit = (event: unknown) => host.send({ type: "event", room: id, event })
      const turn = (text: string) => {
        emit({ type: "agent_start" })
        emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }],
          timestamp: Date.now(), stopReason: "stop" } })
        emit({ type: "agent_settled" })
      }
      const start = () => {
        emit({ type: "agent_start" })
        host.send({ type: "state", room: id, busy: true })
      }
      return { start, turn }
    }
    const { turn } = await openRoom(roomId, label)
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1366, height: 800 })
    await page.addInitScript(({ room, mobileNav }) => {
      sessionStorage.setItem("pi_room", room)
      if (mobileNav) localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ mobileNav }))
      // Headless Chromium focuses all Playwright pages. Model an open
      // window whose OS focus is currently on another application.
      document.hasFocus = () => false
    }, { room: roomId, mobileNav })
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op?.startsWith("inbox.")) requests.push(frame)
        server.send(raw)
      })
      server.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op?.startsWith("inbox.")) results.push(frame)
        client.send(raw)
      })
    })
    await page.goto("http://127.0.0.1:" + app.relay.viewerPort)
    await page.getByLabel("Viewer token", { exact: true }).fill(app.relay.cfg.viewerToken)
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible').first()
    const row = page.locator(`[data-pi-row-key="${roomId}"]:visible`).first()
    const folder = page.getByRole("button", { name: "work", exact: true }).first()
    await expect(editor.or(row).or(folder).first()).toBeVisible()
    if (!await editor.isVisible()) {
      if (!await row.isVisible() && await folder.isVisible() && await folder.getAttribute("aria-expanded") === "false") await folder.click()
      if (!await editor.isVisible()) await row.click()
    }
    await expect(editor).toBeVisible()
    return { app, requests, results, turn, openRoom }
  } catch (error) {
    await app.close()
    throw error
  }
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " preserves an unfocused turn, then acknowledges only the result on screen", async ({ page }) => {
    const { app, turn, requests, results } = await setup(page, phone)
    try {
      turn(answer)
      await expect(page.getByText(answer, { exact: true }).first()).toBeVisible()
      const first = app.relay.inbox.snapshot()[0]
      expect(first.receiptId).toMatch(/^[a-f0-9]{32}$/)
      const latest = "The replacement result is visible."
      turn(latest)
      await expect(page.getByText(latest, { exact: true }).first()).toBeVisible()
      const row = app.relay.inbox.snapshot()[0]
      expect(row.receiptId).not.toBe(first.receiptId)
      expect(requests).toEqual([])
      await page.evaluate(() => {
        document.hasFocus = () => true
        window.dispatchEvent(new Event("focus"))
      })
      await expect.poll(() => results.length).toBe(1)
      expect(requests).toHaveLength(1)
      expect(requests[0]).toMatchObject({ type: "mutation", op: "inbox.read", params: {
        ifAccountId: "admin", roomId, deviceId, expectedAt: row.at, key: row.key, ifReceiptId: row.receiptId,
      } })
      expect(requests[0]).not.toHaveProperty("adminToken")
      expect(results[0]).toMatchObject({ ok: true, data: { changed: true } })
      expect(app.relay.inbox.snapshot()).toEqual([])
      expect(app.relay.rooms.peek(roomId).lastTurnEnd).toBeNull()
    } finally { await app.close() }
  })
}

test("a phone Pending item opens the current conversation even after returning to the list", async ({ page }) => {
  const { app, turn, requests } = await setup(page, true)
  try {
    await page.emulateMedia({ reducedMotion: "reduce" })
    turn(answer)
    await expect(page.getByText(answer, { exact: true }).first()).toBeVisible()
    await page.goBack()
    const pending = page.getByRole("button", { name: /Pending/ }).first()
    const entry = page.locator(".pm-inbox-open").first()
    await pending.click()
    await expect(entry).toBeVisible()
    await page.goBack()
    await expect(pending).toBeVisible()
    await pending.click()
    await entry.click()
    await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
    await expect(page.getByText(answer, { exact: true }).first()).toBeVisible()
    await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe(roomId)
    await page.goBack()
    await expect(pending).toBeVisible()
    expect(requests).toEqual([])
  } finally {
    await page.close()
    await app.close()
  }
})

for (const mode of ["list", "drawer"] as const) {
  test("a phone " + mode + " row exposes its unread status, active session and keyboard action", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" })
    const { app, openRoom, requests } = await setup(page, true, mode)
    try {
      const { turn, start } = await openRoom("other-task", "Second report")
      turn(answer)
      if (mode === "list") await page.goBack()
      else await page.getByRole("button", { name: /Open sidebar/ }).click()
      const row = page.locator('[data-pi-row-key="other-task"]:visible').first()
      const active = page.locator(`[data-pi-row-key="${roomId}"]:visible`).first()
      await expect(row.locator('[data-marker="unread"]')).toBeVisible()
      await expect(row).toHaveAccessibleDescription("Unread completions")
      await expect(row).not.toHaveAttribute("aria-current", "page")
      await expect(active).toHaveAttribute("aria-current", "page")
      await expect(row).toHaveAttribute("aria-keyshortcuts", "Shift+F10")
      await row.press("Shift+F10")
      await expect(page.getByRole("dialog", { name: /session actions/ })).toBeVisible()
      await page.keyboard.press("Escape")
      await expect(row).toBeFocused()
      start()
      await expect(row.locator('[data-marker="running"]')).toBeVisible()
      await expect(row).toHaveAccessibleDescription("Running")
      expect(requests).toEqual([])
    } finally {
      await page.close()
      await app.close()
    }
  })
}

test("manual dismissal in Pending cannot clear a newer alert with the same timestamp", async ({ page }) => {
  const { app, requests, results } = await setup(page, false)
  try {
    const alert = { key: "sched:sch_0123456789", accountId: "admin", deviceId, roomId, at: Date.now(), title: "Initial failure" }
    app.relay.inbox.upsertScheduleError(alert)
    app.relay.rooms.broadcastRoomList()
    await page.getByRole("button", { name: /Pending/ }).first().click()
    const list = page.locator("[data-pi-inbox]")
    const button = list.getByRole("button", { name: /Clear:/ }).first()
    await expect(button).toBeVisible()
    const previous = app.relay.inbox.snapshot()[0]
    // Replace on the server before the newer roster is sent.
    app.relay.inbox.upsertScheduleError({ ...alert, title: "Replacement failure" })
    const replacement = app.relay.inbox.snapshot()[0]
    expect(replacement.receiptId).not.toBe(previous.receiptId)
    await button.click()
    await expect.poll(() => results.length).toBe(1)
    expect(requests[0]).toMatchObject({ op: "inbox.dismiss", params: { ifReceiptId: previous.receiptId } })
    expect(results[0]).toMatchObject({ ok: false, error: { code: "inbox_changed" } })
    expect(app.relay.inbox.snapshot()).toEqual([replacement])
    app.relay.rooms.broadcastRoomList()
    await expect(list.getByText(/Replacement failure/).first()).toBeVisible()
    await button.click()
    await expect.poll(() => results.length).toBe(2)
    expect(requests[1]).toMatchObject({ op: "inbox.dismiss", params: { ifReceiptId: replacement.receiptId } })
    expect(results[1]).toMatchObject({ ok: true, data: { changed: true } })
    await expect(button).toHaveCount(0)
    expect(app.relay.inbox.snapshot()).toEqual([])
  } finally { await app.close() }
})
