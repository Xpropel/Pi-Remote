import { expect, test } from "@playwright/test"
import { once } from "node:events"
import { createRequire } from "node:module"
import { computer } from "./profileComputer"

const WS = createRequire(import.meta.url)("ws")

async function claim(port: number, code: string, name: string) {
  const socket = new WS("ws://127.0.0.1:" + port)
  try {
    await once(socket, "open")
    const reply = once(socket, "message")
    socket.send(JSON.stringify({ type: "pair", proto: 5, code, device: { name, platform: "linux" } }))
    const [raw] = await reply
    return JSON.parse(String(raw))
  } finally { socket.close() }
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " cancels an unused pairing, resumes the same intent and revokes the reviewed registration", async ({ page }) => {
    const offers: { key: string; replacing?: string }[] = []
    const cancellations: string[] = []
    const revocations: string[] = []
    const replies: { code: string; pairRef: string }[] = []
    let drop = "pairings.create"
    const unexpected: string[] = []
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, viewer => {
      const relay = viewer.connectToServer()
      viewer.onMessage(raw => {
        const f = JSON.parse(String(raw))
        if (f.op === "pairings.create") offers.push({ key: f.idempotencyKey, replacing: f.params.replacePairRef })
        if (f.op === "pairings.cancel") cancellations.push(f.idempotencyKey)
        if (f.op === "devices.revoke") revocations.push(f.params.ifPairRef)
        const managing = f.type === "list_viewers" || (f.type === "mutation" &&
          ["pairings.create", "pairings.cancel", "devices.revoke"].includes(f.op))
        if (f.type === "pair_create" || f.type === "device_revoke" || (f.adminToken && !managing)) unexpected.push(f.type)
        relay.send(raw)
      })
      relay.onMessage(raw => {
        const f = JSON.parse(String(raw))
        if (f.type === "result" && f.ok && f.op === "pairings.create") replies.push(f.data)
        if (f.type === "result" && f.ok && f.op === drop) {
          // The relay committed the change, but the viewer cannot use the
          // receipt. Do not wait for a wall clock timeout to test retries.
          drop = ""
          viewer.send(JSON.stringify({ ...f, data: {} }))
        } else viewer.send(raw)
      })
    })
    const { host, credential, close } = await computer(page, phone)
    try {
      await page.getByRole("button", { name: "Device", exact: true }).first().click()
      const panel = page.locator(phone ? '[data-sm-page="devices"]' : '[data-settings-page="devices"]')
      const open = () => panel.getByText("Add device", { exact: true }).first().click()
      const dialog = page.locator("[data-pi-device-pairing]")
      const button = (name: string) => dialog.getByRole("button", { name, exact: true })
      const shown = dialog.locator("[data-pi-pair-code]")
      await open()
      await expect(button("Generate pairing code")).toBeDisabled()
      await dialog.getByLabel("Admin token", { exact: true }).fill(credential)
      await button("Use in this tab").click()
      await button("Generate pairing code").click()
      await expect(dialog.getByRole("alert")).toContainText("No confirmation")
      await expect(shown).toHaveCount(0)
      expect(offers.length).toBe(1)
      await button("Check previous request").click()
      await expect(shown).toHaveAttribute("aria-label", replies[0].code)
      expect(offers[1]).toEqual(offers[0])
      expect(replies[1].pairRef).toBe(replies[0].pairRef)
      await page.getByRole("button", { name: "Done", exact: true }).last().click()
      await expect(dialog).toHaveCount(0)
      await open()
      await expect(shown).toHaveCount(0)
      await button("Check previous request").click()
      await expect(shown).toHaveAttribute("aria-label", replies[0].code)
      expect(offers[2]).toEqual(offers[0])
      await button("Regenerate").click()
      await expect.poll(() => replies.length).toBe(4)
      await expect(shown).toHaveAttribute("aria-label", replies[3].code)
      expect(offers[3].replacing).toBe(replies[0].pairRef)
      expect(offers[3].key).not.toEqual(offers[0].key)
      expect((await claim(host.relay.localPort, replies[0].code, "Old offer")).ok).toBe(false)
      drop = "pairings.cancel"
      await button("Cancel pairing code").click()
      await expect(shown).toHaveCount(0)
      await button("Retry cancellation").click()
      await expect(dialog.getByRole("status")).toContainText("Pairing code cancelled")
      expect(cancellations).toEqual([cancellations[0], cancellations[0]])
      expect((await claim(host.relay.localPort, replies[3].code, "Cancelled")).ok).toBe(false)
      await button("Generate pairing code").click()
      await expect(shown).toBeVisible()
      await expect.poll(() => replies.length).toBe(5)
      const current = replies[4]
      const foreign = await host.connect()
      const unrelated = await foreign.mutate("pairings.create", { ifBoot: foreign.auth.boot, ifAccountId: "admin" }, { adminToken: credential })
      expect((await claim(host.relay.localPort, unrelated.data.code, "Other computer")).ok).toBe(true)
      await expect(dialog.getByText("Other computer", { exact: true })).toBeVisible()
      await expect(shown).toHaveAttribute("aria-label", current.code)
      const registration = await claim(host.relay.localPort, current.code, "Laptop")
      expect(registration.ok).toBe(true)
      await expect(dialog.locator("[data-pi-pair-done]")).toContainText("Laptop")
      await expect(shown).toHaveCount(0)
      const laptop = dialog.locator('[data-pi-roster="' + registration.deviceId + '"]')
      await laptop.getByRole("button", { name: "Revoke", exact: true }).click()
      expect(revocations).toEqual([])
      await laptop.getByRole("button", { name: "Click revoke again" }).click()
      await expect.poll(() => revocations).toEqual([current.pairRef])
      await expect.poll(() => host.relay.index.hasDeviceToken("admin", registration.deviceId)).toBe(false)
      await expect(dialog.locator("[data-pi-pair-done]")).toHaveCount(0)
      expect(unexpected).toEqual([])
      expect(await page.evaluate(secrets => [location.href, ...Object.values(localStorage), ...Object.values(sessionStorage)]
        .some(entry => secrets.some(value => String(entry).includes(value))), [credential, ...replies.map(r => r.code)])).toBe(false)
    } finally { await close() }
  })
}

test("losing a delegated administrator role retires its open code only", async ({ page }) => {
  const { register } = await import("./keyedRoom")
  const { randomUUID } = await import("node:crypto")
  const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
  const adminToken = randomUUID()
  const host = await openDataRelay({ adminToken, requireAdminForCommands: false })
  try {
    const { viewerId, access } = await register(page, host.relay, adminToken)
    const controller = await host.connect()
    const other = await controller.mutate("pairings.create", {
      ifAccountId: controller.auth.accountId, ifBoot: controller.auth.boot,
    }, { adminToken })
    await page.getByText("Add device", { exact: true }).first().click()
    const dialog = page.locator("[data-pi-device-pairing]")
    const code = dialog.locator("[data-pi-pair-code]")
    const generate = dialog.getByRole("button", { name: "Generate pairing code", exact: true })
    await expect(dialog.getByText("Using this viewer’s administrator access.")).toBeVisible()
    await generate.click()
    await expect(code).toBeVisible()
    const issued = (await code.getAttribute("aria-label"))!
    const { signPub, boxPub } = host.relay.index.getViewerRow("admin", viewerId)
    const id = randomUUID()
    controller.send({ type: "viewer_register", id, viewerId, signPub, boxPub, admin: false, adminToken })
    expect((await controller.next((f: { id?: string }) => f.id === id)).ok).toBe(true)
    await expect.poll(() => access.at(-1)).toBe(false)
    await expect(code).toHaveCount(0)
    await expect(generate).toBeDisabled()
    expect((await claim(host.relay.localPort, issued, "Withdrawn")).ok).toBe(false)
    expect((await claim(host.relay.localPort, other.data.code, "Independent")).ok).toBe(true)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a real disconnect after issuance waits for an explicit retry and returns the same code", async ({ page }) => {
  let logins = 0
  const keys: string[] = []
  let lost: string | undefined
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, viewer => {
    const relay = viewer.connectToServer()
    viewer.onMessage(raw => {
      const f = JSON.parse(String(raw))
      if (f.op === "pairings.create") keys.push(f.idempotencyKey)
      relay.send(raw)
    })
    relay.onMessage(raw => {
      const f = JSON.parse(String(raw))
      if (f.type === "auth_result" && f.ok) logins++
      if (!lost && f.type === "result" && f.op === "pairings.create" && f.ok) {
        lost = f.data.code
        void viewer.close({ code: 1012, reason: "Service interruption" })
        void relay.close()
      } else viewer.send(raw)
    })
  })
  const { credential, close } = await computer(page, true)
  try {
    await page.getByRole("button", { name: "Device", exact: true }).first().click()
    const open = () => page.locator('[data-sm-page="devices"]').getByText("Add device", { exact: true }).first().click()
    await open()
    const dialog = page.locator("[data-pi-device-pairing]")
    await dialog.getByLabel("Admin token", { exact: true }).fill(credential)
    await dialog.getByRole("button", { name: "Use in this tab" }).click()
    await dialog.getByRole("button", { name: "Generate pairing code", exact: true }).click()
    await expect.poll(() => logins, { timeout: 15_000 }).toBeGreaterThan(1)
    if (!(await dialog.isVisible())) await open()
    await expect(dialog.locator("[data-pi-pair-code]")).toHaveCount(0)
    const retry = dialog.getByRole("button", { name: "Check previous request", exact: true })
    await expect(retry).toBeEnabled()
    expect(keys.length).toBe(1)
    await retry.click()
    await expect(dialog.locator("[data-pi-pair-code]")).toHaveAttribute("aria-label", lost!)
    expect(keys).toEqual([keys[0], keys[0]])
  } finally { await close() }
})
