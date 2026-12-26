import { readFileSync } from "node:fs"
import { openKeyedRoom } from "./keyedRoom"

import { expect, test, type Page } from "@playwright/test"
import { computer } from "./profileComputer"

async function cacheFixture(page: Page) {
  const peer = await page.context().newPage()
  await peer.route("**/other-editor", route => route.fulfill({ contentType: "text/html", body: "<title>Other draft</title>" }))
  await peer.goto(new URL("/other-editor", page.url()).href)
  await peer.evaluate(() => {
    const at = Date.now()
    const drafts = {
      [JSON.stringify(["copied", "desk", "user-a", "one"])]: { text: "Keep desktop", at },
      [JSON.stringify(["copied", "other", "user-a", "one"])]: { text: "Keep laptop", at },
      [JSON.stringify(["copied", "desk", "user-b", "two"])]: { text: "Keep account", at },
    }
    localStorage.setItem("pi_remote_drafts_v1", JSON.stringify(drafts))
    localStorage.setItem("pi_remote_slash_usage_v1", JSON.stringify({ help: { at, count: 2 } }))
    return caches.open("another-app-pi-remote-data").then(() => {})
  })
  await page.bringToFront()
  await page.evaluate(() => {
    const room = JSON.stringify(["copied", "desk", "user-a", "one"])
    const at = Date.now()
    sessionStorage.setItem("pi_remote_tab_drafts_v1", JSON.stringify({ [room]: { text: "Keep conflict", at } }))
    sessionStorage.setItem("pi_remote_draft_images_v1", JSON.stringify([{
      room, at, images: [{ mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVQYV2NgYAAAAAMAASsJTYQAAAAASUVORK5CYII=" }],
    }]))
  })
  return peer
}

for (const phone of [false, true]) for (const route of ["Data & privacy", "About"] as const) {
  test((phone ? "phone " : "desktop ") + route + " clears counts without erasing unsent work in any account", async ({ page }) => {
    const { close } = await computer(page, phone)
    const peer = await cacheFixture(page)
    try {
      await page.getByRole("button", { name: route, exact: true }).click()
      const body = page.locator(phone ? "[data-sm-page]" : "[data-settings-page]")
      const button = body.getByRole("button", { name: /^(Clear cache|Clear|Clear counts|Clear local cache.*)$/ }).first()
      await button.click()
      if (phone && route === "About") await body.getByRole("button", { name: "Click clear again" }).click()
      await expect.poll(() => peer.evaluate(() => localStorage.getItem("pi_remote_slash_usage_v1"))).toBeNull()
      const state = await page.evaluate(async () => ({
        text: Object.keys(JSON.parse(localStorage.getItem("pi_remote_drafts_v1") ?? "{}")).length,
        conflict: sessionStorage.getItem("pi_remote_tab_drafts_v1")?.includes("Keep conflict") ?? false,
        image: sessionStorage.getItem("pi_remote_draft_images_v1")?.includes("image/png") ?? false,
        otherApp: await caches.has("another-app-pi-remote-data"),
      }))
      expect(state).toEqual({ text: 3, conflict: true, image: true, otherApp: true })
      expect(await peer.evaluate(() => localStorage.getItem("pi_remote_drafts_v1")?.includes("Keep laptop"))).toBe(true)
    } finally {
      await peer.close()
      await close()
    }
  })
}

async function privacyPage(page: Page, phone: boolean) {
  await page.getByRole("button", { name: "Data & privacy", exact: true }).click()
  const body = page.locator(phone ? '[data-sm-page="privacy"]' : '[data-settings-page="privacy"]')
  await expect(body).toBeVisible()
  return body
}

async function chooseSettings(page: Page, json: string) {
  const picker = page.waitForEvent("filechooser")
  await page.getByRole("button", { name: "Import settings", exact: true }).click()
  await (await picker).setFiles({ name: "preferences.json", mimeType: "application/json", buffer: Buffer.from(json) })
}

const settingsKey = "pi_remote_pi_settings_v2"

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " previews a portable settings diff and can import its own JSON", async ({ page }) => {
    await page.addInitScript(key => {
      localStorage.setItem(key, JSON.stringify({ v: 1, prefs: {
        privacyMode: true, sendKey: "ctrl-enter", syncDeleteSession: false, approvalUnlockHighRisk: false, language: "en",
      } }))
    }, settingsKey)
    const { close } = await computer(page, phone)
    try {
      if (phone) await page.setViewportSize({ width: 320, height: 760 })
      const body = await privacyPage(page, phone)
      await expect(body.locator("[data-message-storage]")).toHaveAttribute("data-message-storage", "memory")
      const panel = body.locator("[data-privacy-transfer]")
      const snapshot = () => page.evaluate(key => {
        const { density, privacyMode, sendKey, syncDeleteSession, approvalUnlockHighRisk } = JSON.parse(localStorage.getItem(key)!).prefs
        return { density, privacyMode, sendKey, syncDeleteSession, approvalUnlockHighRisk }
      }, settingsKey)
      const initial = await snapshot()
      const partial = JSON.stringify({ density: "relaxed", syncDeleteSession: true, approvalUnlockHighRisk: true })
      await chooseSettings(page, partial)
      await expect(panel).toContainText("Interface density")
      await expect(panel).toContainText("Some fields were skipped")
      expect(await snapshot()).toEqual(initial)
      await panel.getByRole("button", { name: "Cancel" }).click()
      expect(await snapshot()).toEqual(initial)

      await chooseSettings(page, partial)
      await panel.getByRole("button", { name: "Apply settings" }).click()
      await expect(panel).toHaveCount(0)
      expect(await snapshot()).toEqual({ ...initial, density: "relaxed" })

      await body.getByRole("button", { name: "Export my data" }).click()
      await expect(panel).toContainText("This file is not encrypted")
      const save = panel.getByRole("button", { name: "Download selected data" })
      await expect(save).toBeDisabled()
      await panel.getByLabel("Local settings", { exact: true }).check()
      const pending = page.waitForEvent("download")
      await save.click()
      const file = readFileSync(await (await pending).path(), "utf8")
      const exported = JSON.parse(file)
      expect(exported.settings.density).toBe("relaxed")
      expect(exported.settings).not.toHaveProperty("approvalUnlockHighRisk")
      expect(exported.settings).not.toHaveProperty("syncDeleteSession")
      expect(exported).not.toHaveProperty("session")
      expect(exported).not.toHaveProperty("sessionIndex")
      await chooseSettings(page, JSON.stringify({ density: "compact" }))
      await panel.getByRole("button", { name: "Apply settings" }).click()
      await chooseSettings(page, file)
      await expect(panel).toContainText("Relaxed")
      expect((await snapshot()).density).toBe("compact")
      await panel.getByRole("button", { name: "Apply settings" }).click()
      await expect(panel).toHaveCount(0)
      expect(await snapshot()).toEqual({ ...initial, density: "relaxed" })
    } finally {
      await close()
    }
  })
}

test("an edit in another tab retires the reviewed import instead of silently replacing it", async ({ page }) => {
  const { close } = await computer(page, false)
  const peer = await page.context().newPage()
  try {
    const body = await privacyPage(page, false)
    const review = body.locator("[data-privacy-transfer=import]")
    await chooseSettings(page, JSON.stringify({ density: "relaxed" }))
    await expect(review).toContainText("Interface density")
    await peer.route("**/other-editor", route => route.fulfill({ contentType: "text/html", body: "<title>Settings</title>" }))
    await peer.goto(new URL("/other-editor", page.url()).href)
    await peer.evaluate(key => {
      localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { density: "standard", privacyMode: true } }))
    }, settingsKey)
    await expect(review.getByRole("alert")).toContainText("Preferences changed during review")
    await expect(review.getByRole("button", { name: "Apply settings" })).toHaveCount(0)
    expect(await peer.evaluate(key => JSON.parse(localStorage.getItem(key)!).prefs.density, settingsKey)).toBe("standard")
  } finally {
    await peer.close()
    await close()
  }
})

test("protected exports need explicit text selection and stop after access changes or switching servers", async ({ page }) => {
  const { host, room, roomKey, show, close, sealAckText, control, viewer, relay } = await openKeyedRoom(page)
  const downloads: string[] = []
  let reads = 0
  page.on("download", file => downloads.push(file.suggestedFilename()))
  host.ws.on("message", (raw: Buffer) => {
    const msg = JSON.parse(String(raw))
    if (msg.type === "command" && msg.command === "export_session") reads++
  })
  try {
    await show()
    await expect(page.locator('[data-cw-id="pi-composer-input"]:visible').first()).toBeVisible()
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    const body = await privacyPage(page, false)
    await expect(body.locator("[data-message-storage]")).toHaveAttribute("data-message-storage", "disk")
    await expect(body.locator("[data-message-protection]")).toHaveAttribute("data-message-protection", "sealed")
    const review = body.locator("[data-privacy-transfer=export]")
    const open = body.getByRole("button", { name: "Export my data", exact: true })
    const save = review.getByRole("button", { name: "Download selected data", exact: true })
    await open.click()
    await expect(review.getByRole("checkbox", { checked: true })).toHaveCount(0)
    await review.getByLabel("Session list", { exact: true }).check()
    const indexSaved = page.waitForEvent("download")
    await save.click()
    const index = JSON.parse(readFileSync(await (await indexSaved).path(), "utf8"))
    expect(index.sessionIndex).toHaveLength(1)
    expect(index.sessionIndex[0]).toMatchObject({ title: "Notebook", deviceId: "laptop" })
    expect(index).not.toHaveProperty("session")
    expect(index).not.toHaveProperty("settings")
    expect(reads).toBe(0)

    const request = async () => {
      await open.click()
      await review.getByLabel("Current session text", { exact: true }).check()
      await save.click()
      const result = await host.type("command", (frame: { command: string }) => frame.command === "export_session", 6000)
      expect(result.args.enc).toBe(1)
      expect(result.args).not.toHaveProperty("maxChars")
      const { binding } = result.args
      return (text: string) => {
        const data = { text, format: "text", truncated: false, chars: text.length }
        const ct = sealAckText(roomKey, JSON.stringify({ type: "room.result", command: "export_session", binding, room, data }))
        host.send({ type: "command_result", room, id: result.id, ok: true, data: { enc: 1, binding, ct } })
      }
    }
    const first = await request()
    const { viewerId } = viewer
    const { signPub, boxPub } = relay.index.getViewerRow("admin", viewerId)
    control.send({ type: "viewer_register", viewerId, signPub, boxPub, id: "role", adminToken: relay.cfg.adminToken, admin: false })
    await expect.poll(() => viewer.access.at(-1)).toBe(false)
    first("Do not download after role change")
    await expect(review).toHaveCount(0)
    const second = await request()
    const contentSaved = page.waitForEvent("download")
    second("Explicitly included synthetic branch")
    const content = JSON.parse(readFileSync(await (await contentSaved).path(), "utf8"))
    expect(content.session.text).toBe("Explicitly included synthetic branch")
    expect(content).not.toHaveProperty("sessionIndex")
    expect(content).not.toHaveProperty("settings")
    expect(downloads).toHaveLength(2)

    const third = await request()
    await page.getByRole("button", { name: "General", exact: true }).click()
    await page.getByRole("button", { name: "Switch server", exact: true }).click()
    await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
    third("Do not download after sign-out")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    expect(downloads).toHaveLength(2)
    expect(reads).toBe(3)
  } finally {
    await close()
  }
})
