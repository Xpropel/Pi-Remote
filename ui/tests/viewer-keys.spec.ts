import { expect, test } from "@playwright/test"
import { randomBytes, randomUUID } from "node:crypto"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"
import { openKeyedRoom, register, restoreBackup } from "./keyedRoom"

test("a newly trusted viewer receives one key without a room, then reconnects with only a report", async ({ page, browser }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin })
  const extra = await browser.newContext()
  const holder = await extra.newPage()
  try {
    const waiting = await register(page, host.relay, admin)
    const provider = await register(holder, host.relay, admin)
    await restoreBackup(holder)
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    await expect.poll(() => waiting.requests.at(-1)).toBe("ack_report")
    expect(waiting.received).toEqual(["content_key_grant"])
    expect(waiting.requests).toEqual(["viewer_register", "content_key_request", "ack_report"])
    expect(provider.received).toEqual(["content_key_request"])
    expect(provider.requests).toEqual(["viewer_register", "content_key_request", "ack_report", "content_key_grant"])
    await holder.close()
    await page.reload()
    await expect.poll(() => waiting.requests.length).toBe(4)
    expect(waiting.requests.at(-1)).toBe("ack_report")
    await waiting.open()
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    expect(waiting.received).toEqual(["content_key_grant"])
  } finally {
    await page.close()
    await extra.close()
    await host.close()
  }
})

// A real authenticated relay and browser, with a disposable keyed
// publisher standing in for Pi. Hold the final message until the DOM
// proves that each intermediate fragment has actually been decrypted.
test("joining or reloading an encrypted live reply resumes a single bubble before completion", async ({ page }) => {
  const { host, room, roomKey, show, sealAckText, keyBarrier, close } = await openKeyedRoom(page)
  try {
    const timestamp = Date.now()
    const update = (event: object) => host.send({ type: "event", room, event })
    const message = (text: string, stopReason = "pending") => ({
      enc: 1, role: "assistant", h: randomBytes(32).toString("hex"),
      ct: sealAckText(roomKey, JSON.stringify({ role: "assistant", content: [{ type: "text", text }], timestamp, stopReason })),
    })
    const part = (text: string) => update({ type: "message_update", assistantMessageEvent: {
      type: "text_delta", contentIndex: 0, enc: 1, delta: sealAckText(roomKey, text),
    } })
    const resume = async (text: string) => {
      const { requestId } = await host.type("live_preview_request", (frame: { room: string }) => frame.room === room, 6000)
      host.send({ type: "live_preview_result", room, requestId, ok: true, message: message(text) })
      await expect(page.getByText(text, { exact: true })).toHaveCount(1)
      await expect(page.getByText(text, { exact: true })).toBeVisible()
    }
    host.send({ type: "state", room, busy: true })
    update({ type: "message_start", message: message("") })
    part("Reading")
    await keyBarrier(host)
    await show()
    await resume("Reading")
    part(" the document")
    await expect(page.getByText("Reading the document", { exact: true })).toBeVisible()
    await page.reload()
    await resume("Reading the document")
    part(" again")
    const answer = "Reading the document again"
    await expect(page.getByText(answer, { exact: true })).toHaveCount(1)
    update({ type: "message_end", message: message(answer, "stop") })
    host.send({ type: "state", room, busy: false })
    await keyBarrier(host)
    await page.reload()
    await expect(page.getByText(answer, { exact: true })).toHaveCount(1)
    expect(host.frames.filter((frame: { type: string }) => frame.type === "live_preview_request")).toHaveLength(2)
  } finally {
    await close()
  }
})

test("viewer privileges change in place and a delayed list cannot outlive its grant", async ({ page }) => {
  const adminToken = randomUUID()
  const host = await openDataRelay({ adminToken, requireAdminForCommands: false })
  try {
    const viewer = await register(page, host.relay, adminToken)
    const control = await host.connect()
    const rows = page.locator("[data-settings-viewer]")
    const authority = page.locator("[data-viewer-access]")
    const manage = authority.getByRole("button", { name: "Manage viewers" })
    const setRole = async (admin: boolean) => {
      // The same synthetic registration is re-authorized with a changed
      // role by another local administrator. Only public enrollment fields
      // are part of the update. The browser connection stays open.
      const { viewerId } = viewer
      const { signPub, boxPub } = host.relay.index.getViewerRow("admin", viewerId)
      const id = randomUUID()
      control.send({ type: "viewer_register", viewerId, signPub, boxPub, id, adminToken, admin })
      const result = await control.next((frame: { id?: string }) => frame.id === id)
      expect(result.ok).toBe(true)
      await expect.poll(() => viewer.access.at(-1)).toBe(admin)
    }
    await expect(rows).toHaveCount(1)
    // Viewing settings before registration must never submit an empty admin token.
    expect(viewer.authority).toEqual(["list_viewers:signature"])
    const connections = viewer.attempts.length
    await setRole(false)
    await expect(rows).toHaveCount(0)
    await expect(manage).toBeVisible()
    viewer.holdNextList()
    await setRole(true)
    await expect.poll(viewer.held).toBe(true)
    await setRole(false)
    await expect(manage).toBeVisible()
    viewer.release()
    await manage.click()
    await expect(rows).toHaveCount(0)
    await authority.getByLabel("Admin token", { exact: true }).fill(adminToken)
    await authority.getByRole("button", { name: "Use in this tab" }).click()
    await expect(rows).toHaveCount(1)
    expect(viewer.authority).toEqual(["list_viewers:signature", "list_viewers:signature", "list_viewers:token"])
    const stored = await page.evaluate(token => [localStorage, sessionStorage].some(store =>
      Object.values(store).some(value => typeof value === "string" && value.includes(token))), adminToken)
    expect(stored).toBe(false)
    await authority.getByRole("button", { name: "Clear" }).click()
    await expect(rows).toHaveCount(0)
    await setRole(true)
    await expect(rows).toHaveCount(1)
    expect(viewer.authority.at(-1)).toBe("list_viewers:signature")
    expect(viewer.attempts).toHaveLength(connections)
    expect(viewer.failures).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("a temporary registry failure retries the same key without deleting the identity or reverting to the login token", async ({ page }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin })
  try {
    const viewer = await register(page, host.relay, admin)
    await restoreBackup(page)
    await expect.poll(() => viewer.requests.at(-1)).toBe("ack_report")
    await expect(page.locator("[data-settings-viewer]")).toHaveCount(1)
    const original = host.relay.index.getViewerRow.bind(host.relay.index)
    const attempts = viewer.attempts.length
    let fail = true
    host.relay.index.getViewerRow = (account: string, id: string) => {
      if (fail && id === viewer.viewerId) {
        fail = false
        throw new Error("Synthetic temporary read failure")
      }
      return original(account, id)
    }
    await page.reload()
    await expect.poll(() => viewer.failures).toEqual(["server_error"])
    await expect.poll(() => viewer.attempts.slice(attempts), { timeout: 10_000 }).toEqual(["key", "key"])
    await expect.poll(() => viewer.requests.filter(item => item === "ack_report").length).toBe(2)
    await viewer.open()
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    await expect(page.locator("[data-settings-viewer]")).toHaveCount(1)
    expect(viewer.requests.filter(item => item === "viewer_register")).toHaveLength(1)
    expect(viewer.authority.every(item => item === "list_viewers:signature")).toBe(true)
  } finally {
    await page.close()
    await host.close()
  }
})

for (const screen of ["desktop", "phone"]) test(screen + " revoked viewer retains local backup access without showing the prior workspace", async ({ page }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin })
  try {
    host.populate([])
    const viewer = await register(page, host.relay, admin)
    await restoreBackup(page)
    await expect.poll(() => viewer.requests.at(-1)).toBe("ack_report")
    await expect(page.locator("[data-settings-viewer]")).toHaveCount(1)
    if (screen === "phone") {
      await page.setViewportSize({ width: 320, height: 700 })
      const settings = page.locator("[data-pi-settings-mobile]")
      await expect(settings).toBeVisible()
      if (await settings.getAttribute("data-pi-settings-page") !== "devices") {
        await settings.getByRole("button", { name: "Device", exact: true }).click()
      }
    }
    await expect(page.locator('[data-settings-device="pc"]')).toBeVisible()
    const initial = viewer.attempts.length
    const control = await host.connect()
    const id = randomUUID()
    control.send({ type: "viewer_revoke", viewerId: viewer.viewerId, id, adminToken: admin })
    const answer = await control.next((frame: { id?: string }) => frame.id === id)
    expect(answer.ok).toBe(true)
    const blocked = page.locator('[data-viewer-recovery="revoked"]')
    await expect(blocked.getByRole("alert")).toContainText("Access for this viewer was revoked.")
    await expect(page.locator("[data-settings-viewer]")).toHaveCount(0)
    await expect(page.locator('textarea[data-cw-id="pi-composer-input"]')).toHaveCount(0)
    expect(viewer.attempts).toHaveLength(initial)
    // The retry temporarily cannot check the registry. It must not
    // expose the prior session while waiting for a definitive answer.
    const original = host.relay.index.getViewerRow.bind(host.relay.index)
    let unavailable = true
    host.relay.index.getViewerRow = (account: string, target: string) => {
      if (unavailable && target === viewer.viewerId) throw new Error("Synthetic transient outage")
      return original(account, target)
    }
    await blocked.getByRole("button", { name: "Retry key sign-in" }).click()
    await expect.poll(() => viewer.failures[0]).toBe("server_error")
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    await expect(blocked).toBeVisible()
    await expect(page.locator('[data-settings-device="pc"]')).toHaveCount(0)
    unavailable = false
    await expect.poll(() => viewer.failures.at(-1), { timeout: 10_000 }).toBe("device_revoked")
    await expect(blocked).toBeVisible()
    const rejected = viewer.attempts.length
    expect(viewer.attempts.slice(initial).every(mode => mode === "key")).toBe(true)
    const settings = blocked.getByRole("button", { name: "Open Device settings" })
    await expect(settings).toBeInViewport()
    await settings.click()
    await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
    await expect(page.locator("[data-settings-device], [data-sm-viewer], [data-settings-viewer]")).toHaveCount(0)
    await expect(page.getByRole("navigation", { name: "Settings page" })).toHaveCount(0)
    await expect(page.getByRole("button", { name: "Register again" })).toBeDisabled()
    await expect(page.getByRole("alert").filter({ hasText: "Access for this viewer was revoked." })).toBeVisible()
    await page.reload()
    await expect(blocked).toBeVisible()
    expect(viewer.attempts.slice(rejected)).toEqual(["key"])
    await settings.click()
    await page.getByRole("button", { name: "Export backup", exact: true }).click()
    const form = page.locator('[data-sm-identity-panel="export"], [data-settings-identity-panel="export"]')
    const passphrase = randomUUID()
    await form.getByLabel(/Backup password/).fill(passphrase)
    await form.getByLabel("Enter again").fill(passphrase)
    const [backup] = await Promise.all([
      page.waitForEvent("download"),
      form.getByRole("button", { name: "Generate and download backup" }).click(),
    ])
    expect(backup.suggestedFilename()).toMatch(/^pi-remote-identity-backup-\d{4}-\d{2}-\d{2}\.json$/)
    expect(await backup.failure()).toBeNull()
    await backup.delete()
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
    await expect(form).toHaveCount(0)
    await expect(page.getByText("Passphrase backup created", { exact: false })).toBeVisible()
    expect(viewer.attempts.slice(rejected)).toEqual(["key"])
    expect(viewer.requests.filter(item => item === "viewer_register")).toHaveLength(1)
    await page.keyboard.press("Escape")
    await expect(blocked).toBeVisible()
  } finally {
    await page.close()
    await host.close()
  }
})

test("phone viewer administration requires explicit temporary access, separate from the sign-in credential", async ({ page }) => {
  const adminToken = randomUUID()
  const host = await openDataRelay({ adminToken, requireAdminForCommands: false })
  const reads: string[] = []
  try {
    await page.setViewportSize({ width: 360, height: 780 })
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "list_viewers") reads.push(frame.adminToken === adminToken ? "accepted" : "other")
        server.send(raw)
      })
      server.onMessage(raw => client.send(raw))
    })
    await page.goto("http://127.0.0.1:" + host.relay.viewerPort + "/")
    const viewer = page.getByLabel("Viewer token", { exact: true })
    const connect = page.getByRole("button", { name: "Connect", exact: true })
    await viewer.fill(randomUUID())
    await connect.click()
    await expect(page.getByText(/Check the server address and enter its viewer token again/)).toBeVisible()
    await expect(viewer).toBeVisible()
    await expect(page.locator("[data-viewer-recovery]")).toHaveCount(0)
    await viewer.fill(host.relay.cfg.viewerToken)
    await connect.click()
    const devices = async () => {
      await page.getByRole("button", { name: "Settings", exact: true }).click()
      await page.getByRole("button", { name: "Device", exact: true }).click()
    }
    await devices()
    const access = page.locator("[data-viewer-access]")
    const manage = access.getByRole("button", { name: "Manage viewers" })
    await manage.click()
    expect(reads).toEqual([])
    const enter = async (value: string) => {
      await access.getByLabel("Admin token", { exact: true }).fill(value)
      await access.getByRole("button", { name: "Use in this tab" }).click()
    }
    await enter(randomUUID())
    await expect(access.getByRole("alert")).toContainText("Admin token is incorrect")
    await enter(adminToken)
    await expect(page.getByText("No viewer identities have been registered yet")).toBeVisible()
    expect(reads).toEqual(["other", "accepted"])
    await expect(access.getByRole("button", { name: "Clear" })).toBeVisible()
    await page.reload()
    await devices()
    await expect(manage).toBeVisible()
    expect(reads).toEqual(["other", "accepted"])
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1)
  } finally {
    await page.close()
    await host.close()
  }
})
