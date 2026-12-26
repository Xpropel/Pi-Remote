import { expect, test, type Page } from "@playwright/test"
import { randomBytes, randomUUID } from "node:crypto"
import { createIdentityBackup } from "../src/pi/settings/pages/identityBackup"
import { openDataRelay } from "../../test/helpers/data-relay.mjs"

async function register(page: Page, relay: Awaited<ReturnType<typeof openDataRelay>>["relay"], admin: string) {
  const requests: string[] = []
  const received: string[] = []
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
    const server = client.connectToServer()
    client.onMessage(raw => {
      const { type } = JSON.parse(String(raw))
      if (["ack_report", "content_key_request", "content_key_grant", "viewer_register"].includes(type)) requests.push(type)
      server.send(raw)
    })
    server.onMessage(raw => {
      const { type } = JSON.parse(String(raw))
      if (["content_key_request", "content_key_grant"].includes(type)) received.push(type)
      client.send(raw)
    })
  })
  const home = "http://127.0.0.1:" + relay.viewerPort + "/"
  await page.goto(home)
  await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const open = async () => {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await page.getByRole("button", { name: "Device", exact: true }).click()
  }
  await open()
  await page.getByRole("button", { name: "Enable viewer identity", exact: true }).click()
  await page.locator("[data-pi-registration] input").fill(admin)
  await page.getByRole("checkbox", { name: /I understand the risk/ }).check()
  await page.getByRole("button", { name: "Confirm enable", exact: true }).click()
  await expect.poll(() => requests.filter(t => t === "content_key_request").length).toBe(1)
  await expect(page.getByText(/waiting for the account content key/).first()).toBeVisible()
  return { requests, received, open }
}

async function restoreBackup(page: Page) {
  // Generate in memory only. The real browser import path must report
  // the recovered key before an existing waiter can receive a grant.
  const passphrase = randomUUID()
  const pkg = await createIdentityBackup({ ack: randomBytes(32), passphrase })
  await page.getByRole("button", { name: "Import backup", exact: true }).click()
  const picker = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "Choose backup file", exact: true }).click()
  await (await picker).setFiles({ name: "test-backup.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(pkg)) })
  await page.getByLabel("Backup password", { exact: true }).fill(passphrase)
  await page.getByRole("button", { name: "Import and restore content key", exact: true }).click()
  await expect(page.getByRole("button", { name: "Export backup", exact: true })).toBeVisible()
}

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
