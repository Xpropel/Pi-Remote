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
