import { expect, test } from "@playwright/test"
import { computer } from "./profileComputer"
import { qrToSvgDataUrl } from "../src/lib/qrEncode"
import { buildControllerJoinPayload } from "../src/relay/controllers"

for (const phone of [false, true]) {
  const layout = phone ? "phone" : "desktop"
  test(layout + " watches the online list while visible and shares an address before a credential", async ({ page }) => {
    const pending: (() => void)[] = []
    const frames: { id: string; type: string }[] = []
    const leaks: string[] = []
    let defer = false
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, viewer => {
      const relay = viewer.connectToServer()
      viewer.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.op === "controllers.watch") frames.push({ type: frame.type, id: frame.id })
        if (frame.client?.instanceId) leaks.push("persistent identifier")
        relay.send(raw)
      })
      relay.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "result" && frame.op === "controllers.watch" && defer) pending.push(() => viewer.send(raw))
        else viewer.send(raw)
      })
    })
    const { host, close } = await computer(page, phone)
    try {
      host.relay.setPublicUrl("https://relay.example.invalid/")
      await page.getByRole("button", { name: "Device", exact: true }).first().click()
      const panel = page.locator(phone ? '[data-sm-page="devices"]' : '[data-settings-page="devices"]')
      const controllers = panel.locator("[data-remote-controller]")
      await expect(controllers).toHaveCount(1)
      expect(leaks).toEqual([])
      const peer = await host.connect()
      await expect(controllers).toHaveCount(2)
      await expect(controllers.first()).toContainText("This device")
      const section = panel.locator("[data-remote-controllers-summary]")
      const refresh = section.getByRole("button", { name: /^Refresh/ })
      defer = true
      await refresh.click()
      await expect.poll(() => pending.length).toBe(1)
      await expect(refresh).toBeDisabled()
      pending.shift()!()
      defer = false
      await expect(refresh).toBeEnabled()
      await panel.getByText("Add controller device", { exact: true }).first().click()
      const qr = panel.locator("[data-controller-qr-panel]")
      const image = qr.getByRole("img", { name: "Add controller device QR code" })
      await expect(image).toBeVisible()
      const address = qrToSvgDataUrl("https://relay.example.invalid/")
      expect(await image.getAttribute("src") === address).toBe(true)
      await qr.getByText("One-scan join", { exact: true }).click()
      await expect.poll(async () => await image.getAttribute("src") !== address).toBe(true)
      host.relay.setPublicUrl("https://new.example.invalid/")
      const second = qrToSvgDataUrl("https://new.example.invalid/")
      await expect.poll(async () => await image.getAttribute("src") === second).toBe(true)
      await qr.getByText("App deep link", { exact: true }).click()
      const includeToken = qr.getByRole("checkbox", { name: "Include viewer token in the app link" })
      await expect(includeToken).not.toBeChecked()
      const appCode = (viewerToken?: string) => qrToSvgDataUrl(buildControllerJoinPayload(
        "https://new.example.invalid/", { mode: "app", viewerToken, serverName: host.relay.cfg.serverName }))
      expect(await image.getAttribute("src") === appCode()).toBe(true)
      await includeToken.check()
      expect(await image.getAttribute("src") === appCode(host.relay.cfg.viewerToken)).toBe(true)
      await qr.getByRole("button", { name: "Close QR panel" }).click()
      await expect(image).toHaveCount(0)
      await panel.getByText("Add controller device", { exact: true }).first().click()
      await expect.poll(async () => await image.getAttribute("src") === second).toBe(true)
      await qr.getByRole("button", { name: "Close QR panel" }).click()
      peer.socket.terminate()
      await expect(controllers).toHaveCount(1)
      const current = frames.filter(frame => frame.type === "query").at(-1)
      expect(current).toBeDefined()
      if (phone) await page.getByRole("button", { name: /Back/, exact: false }).first().click()
      else await page.getByRole("button", { name: "Data & privacy", exact: true }).click()
      await expect.poll(() => frames.some(row => row.type === "cancel" && row.id === current?.id)).toBe(true)
    } finally { await close() }
  })
}
