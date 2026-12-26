import { expect, test } from "@playwright/test"
import { randomBytes, randomUUID } from "node:crypto"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"
import { changeViewer, openKeyedRoom, register, restoreBackup } from "./keyedRoom"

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
    expect(waiting.requests).toEqual(["viewers.register", "content_key_request", "ack_report"])
    expect(provider.received).toEqual(["content_key_request"])
    expect(provider.requests).toEqual(["viewers.register", "content_key_request", "ack_report", "content_key_grant"])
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
      await changeViewer(host.relay, control, viewer.viewerId, admin)
      await expect.poll(() => viewer.access.at(-1)).toBe(admin)
    }
    await expect(rows).toHaveCount(1)
    // Viewing settings before registration must never submit an empty admin token.
    expect(viewer.authority).toEqual(["viewers.list:signature"])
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
    expect(viewer.authority).toEqual(["viewers.list:signature", "viewers.list:signature", "viewers.list:token"])
    const stored = await page.evaluate(token => [localStorage, sessionStorage].some(store =>
      Object.values(store).some(value => typeof value === "string" && value.includes(token))), adminToken)
    expect(stored).toBe(false)
    await authority.getByRole("button", { name: "Clear" }).click()
    await expect(rows).toHaveCount(0)
    await setRole(true)
    await expect(rows).toHaveCount(1)
    expect(viewer.authority.at(-1)).toBe("viewers.list:signature")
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
    expect(viewer.requests.filter(item => item === "viewers.register")).toHaveLength(1)
    expect(viewer.authority.every(item => item === "viewers.list:signature")).toBe(true)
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
    await changeViewer(host.relay, control, viewer.viewerId, null)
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
    expect(viewer.requests.filter(item => item === "viewers.register")).toHaveLength(1)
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
        if (frame.op === "viewers.list") reads.push(frame.adminToken === adminToken ? "accepted" : "other")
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

for (const screen of ["desktop", "phone"]) test(screen + " pages viewer enrollments and rechecks the exact row before revocation", async ({ page }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin })
  try {
    const { genViewerKeys } = (await import("node:module")).createRequire(import.meta.url)("../../test/helpers/key-room.cjs")
    const index = host.relay.index
    for (let i = 1; i <= 81; i++) {
      const { signPub, boxPub } = genViewerKeys()
      index.upsertViewer("admin", { viewerId: "reader-" + i, name: "Reader " + i, signPub, boxPub }, i)
    }
    const viewer = await register(page, host.relay, admin)
    if (screen === "phone") {
      await page.setViewportSize({ width: 320, height: 700 })
      const settings = page.locator("[data-pi-settings-mobile]")
      await expect(settings).toBeVisible()
      if (await settings.getAttribute("data-pi-settings-page") !== "devices") {
        await settings.getByRole("button", { name: "Device", exact: true }).click()
      }
    }
    const row = screen === "phone" ? "data-sm-viewer" : "data-settings-viewer"
    const rows = page.locator("[" + row + "]")
    const pages = page.locator("[data-viewer-pages]")
    const position = pages.getByRole("status")
    const next = pages.getByRole("button", { name: "Next page" })
    const previous = pages.getByRole("button", { name: "Previous page" })
    await expect(position).toHaveText("1–40 / 82")
    await expect(rows).toHaveCount(40)
    await expect(previous).toBeDisabled()
    const footer = page.locator("[data-viewer-footer]")
    await footer.getByRole("button", { name: "Next page" }).click()
    await expect(position).toHaveText("41–80 / 82")
    await expect(pages).toBeFocused()
    await expect(pages).toBeInViewport()
    await expect(rows.first()).toBeInViewport()
    await next.click()
    await expect(position).toHaveText("81–82 / 82")
    await expect(rows).toHaveCount(2)
    await expect(next).toBeDisabled()
    await previous.click()
    await expect(position).toHaveText("41–80 / 82")
    // A concurrent edit invalidates the cursor. Resume at the first
    // page and require fresh confirmation instead of mixing pages.
    index.upsertViewer("admin", { viewerId: "reader-81", name: "Reviewed" })
    await next.click()
    await expect(position).toHaveText("1–40 / 82")
    const target = page.locator("[" + row + '="reader-81"]')
    const revoke = target.getByRole("button", { name: "Revoke", exact: true })
    const confirm = page.getByRole("button", { name: "Confirm revocation" })
    await expect(target).toContainText("Reviewed")
    await revoke.click()
    await expect(confirm).toBeInViewport()
    const confirmation = page.getByRole("group", { name: /Revoke viewer “Reviewed”/ })
    await expect(confirmation).toContainText(/([a-f0-9]{4} ){3}[a-f0-9]{4}/)
    const cancel = confirmation.getByRole("button", { name: "Cancel" })
    await expect(cancel).toBeFocused()
    await cancel.press("Escape")
    await expect(confirm).toHaveCount(0)
    await expect(revoke).toBeFocused()
    await revoke.click()
    await expect(confirm).toBeInViewport()
    index.upsertViewer("admin", { viewerId: "reader-81", name: "Changed after review" })
    await confirm.click()
    await expect(target).toContainText("Changed after review")
    expect(index.getViewerRow("admin", "reader-81").revokedAt).toBeFalsy()
    await expect(confirm).toHaveCount(0)
    await revoke.click()
    await confirm.click()
    await expect.poll(() => !!index.getViewerRow("admin", "reader-81").revokedAt).toBe(true)
    await expect(target).toHaveCount(0)
    expect(viewer.authority.filter(op => op.startsWith("viewers.revoke"))).toEqual(["viewers.revoke:signature", "viewers.revoke:signature"])
    expect(await pages.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
  } finally {
    await page.close()
    await host.close()
  }
})

for (const phone of [false, true]) test((phone ? "phone" : "desktop") + " edits a viewer name and role without replacing its key or reconnecting", async ({ page, browser }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin, requireAdminForCommands: false })
  const extra = await browser.newContext({ locale: "en-US" })
  const peer = await extra.newPage()
  try {
    const target = await register(peer, host.relay, admin)
    const editor = await register(page, host.relay, admin)
    const targetLogins = target.attempts.length
    const record = () => host.relay.index.getViewerRow("admin", target.viewerId)
    const originalKey = record().signPub
    if (phone) {
      await page.setViewportSize({ width: 320, height: 700 })
      const settings = page.locator("[data-pi-settings-mobile]")
      await expect(settings).toBeVisible()
      if (await settings.getAttribute("data-pi-settings-page") !== "devices") {
        await settings.getByRole("button", { name: "Device", exact: true }).click()
      }
    }
    const row = (id: string) => page.locator((phone ? "[data-sm-viewer=" : "[data-settings-viewer=") + '"' + id + '"]')
    const edit = (id: string) => row(id).getByRole("button", { name: "Edit", exact: true })
    const form = page.locator(".settings-viewer-editor")
    const role = form.getByRole("checkbox", { name: "Administrator" })
    const name = form.getByRole("textbox", { name: "Display name" })
    await edit(editor.viewerId).click()
    await expect(role).toHaveCount(0)
    await expect(name).toBeFocused()
    await name.fill("Own browser")
    await form.getByRole("button", { name: "Apply changes" }).click()
    await expect(row(editor.viewerId)).toContainText("Own browser")
    await expect(row(editor.viewerId).getByRole("button", { name: "Revoke" })).toHaveCount(0)
    await edit(target.viewerId).click()
    await name.fill("Tablet 平板")
    await role.uncheck()
    await expect(form.getByRole("button", { name: "Remove administrator access" })).toBeEnabled()
    await name.press("Escape")
    await expect(edit(target.viewerId)).toBeFocused()
    expect(record().admin).toBe(true)
    await edit(target.viewerId).click()
    await expect(name).toHaveValue("")
    await name.fill("Tablet 平板")
    await role.uncheck()
    expect(await form.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1)
    const sizes = await form.evaluate(element => {
      const [back, apply] = Array.from(element.querySelectorAll("button"), button => button.getBoundingClientRect())
      const outer = element.getBoundingClientRect()
      const field = element.querySelector('input[type="text"]')!.getBoundingClientRect()
      return { inset: field.left - outer.left, height: apply.height, apart: Math.max(apply.top - back.bottom, apply.left - back.right) }
    })
    expect(sizes.inset).toBeGreaterThanOrEqual(10)
    expect(sizes.height).toBeGreaterThanOrEqual(phone ? 44 : 30)
    expect(sizes.apart).toBeGreaterThanOrEqual(6)
    await form.getByRole("button", { name: "Remove administrator access" }).click()
    await expect(row(target.viewerId)).toContainText("Tablet 平板")
    await expect.poll(() => target.access.at(-1)).toBe(false)
    await expect(peer.locator("[data-settings-viewer]")).toHaveCount(0)
    await expect(peer.getByRole("button", { name: "Manage viewers" })).toBeVisible()
    await edit(target.viewerId).click()
    await expect(role).not.toBeChecked()
    await role.check()
    await form.getByRole("button", { name: "Grant administrator access" }).click()
    await expect.poll(() => target.access.at(-1)).toBe(true)
    await expect(peer.locator("[data-settings-viewer]")).toHaveCount(2)
    await expect(row(target.viewerId)).toContainText("Administrator")
    await expect(row(target.viewerId)).toContainText("Online")
    expect(record().signPub === originalKey).toBe(true)
    expect(target.attempts).toHaveLength(targetLogins)
    expect(editor.authority.filter(op => op.startsWith("viewers.update"))).toEqual(Array(3).fill("viewers.update:signature"))
  } finally {
    await page.close()
    await extra.close()
    await host.close()
  }
})

test("approving enrollment alone does not give a viewer administrator rights or retain the one-time token", async ({ page }) => {
  const admin = randomUUID()
  const host = await openDataRelay({ adminToken: admin, requireAdminForCommands: false })
  try {
    const viewer = await register(page, host.relay, admin, { administrator: false, name: "  Reading tablet  " })
    const row = host.relay.index.getViewerRow("admin", viewer.viewerId)
    expect(row.admin).toBe(false)
    expect(row.name).toBe("Reading tablet")
    await expect(page.getByRole("button", { name: "Manage viewers" })).toBeVisible()
    await expect(page.locator("[data-settings-viewer]")).toHaveCount(0)
    expect(viewer.authority).toEqual([])
    await restoreBackup(page)
    await expect.poll(() => viewer.requests.at(-1)).toBe("ack_report")
    await page.getByRole("button", { name: "Register again" }).click()
    await expect(page.locator("[data-pi-registration] input")).toBeVisible()
    await page.locator("[data-pi-registration] input").fill(admin)
    await page.getByRole("button", { name: "Register again" }).click()
    await expect.poll(() => viewer.requests.filter(op => op === "viewers.register").length).toBe(2)
    await expect.poll(() => viewer.attempts.filter(op => op === "key").length).toBe(2)
    await expect(page.getByRole("button", { name: "Manage viewers" })).toBeVisible()
    const updated = host.relay.index.getViewerRow("admin", viewer.viewerId)
    expect(updated.admin).toBe(false)
    expect(updated.name).toBe("Reading tablet")
    expect(viewer.authority).toEqual([])
    expect(await page.evaluate(token => [localStorage, sessionStorage].some(s => Object.values(s)
      .some(value => String(value).includes(token))), admin)).toBe(false)
  } finally {
    await page.close()
    await host.close()
  }
})
