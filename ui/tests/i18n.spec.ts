import { test, expect, type Page } from "@playwright/test"

const SETTINGS = "pi_remote_pi_settings_v2"
// Intentional zh-CN fixtures (ASCII-escaped) to test runtime language switching and untranslated wire serverName.
const SERVER_NAME_ZH = "\u6211\u7684\u670d\u52a1\u5668"
const ZH_SETTINGS = "\u8bbe\u7f6e"
const ZH_GENERAL = "\u901a\u7528"
const ZH_STARTUP = "\u542f\u52a8\u4e0e\u5bfc\u822a"
const ZH_LANG_LABEL = "\u754c\u9762\u8bed\u8a00"
const ZH_CONNECT_HEADING = "\u8fde\u63a5 Pi-Remote"

async function relayFixture(page: Page) {
  await page.routeWebSocket(/ws:\/\/.*/, (socket) => {
    socket.onMessage((data) => {
      const frame = JSON.parse(String(data))
      if (frame.type === "auth") socket.send(JSON.stringify({
        type: "auth_result", ok: true, proto: 4, accountId: "admin",
        caps: ["err.v4", "sync.v3", "device.token", "room.label"],
        rooms: [], devices: [], serverName: SERVER_NAME_ZH, boot: "i18n-test",
      }))
    })
  })
}

async function openSettings(page: Page, layout: "desktop" | "phone", language: "en" | "zh-CN" = "en") {
  await page.getByRole("button", { name: language === "en" ? "Settings" : ZH_SETTINGS, exact: true }).click()
  if (layout === "phone") await page.getByRole("button", { name: language === "en" ? "General" : ZH_GENERAL, exact: true }).click()
  await expect(page.locator('[data-settings-page="general"], [data-sm-page="general"]')).toBeVisible()
}

for (const layout of ["desktop", "phone"] as const) {
  test(`${layout}: English login and persistent settings language selector`, async ({ page }) => {
    await page.setViewportSize(layout === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 960 })
    await relayFixture(page)
    await page.goto("/")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.getByRole("heading", { name: "Connect to Pi-Remote" })).toBeVisible()
    await expect(page.getByLabel("Interface language", { exact: true })).toHaveValue("en")
    await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer-not-a-real-credential")
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
    // This name arrived over the wire and must never be translated.
    if (layout === "desktop") {
      await expect(page.getByText(SERVER_NAME_ZH, { exact: true }).first()).toHaveText(SERVER_NAME_ZH)
    }
    await openSettings(page, layout)
    await expect(page.getByText(new RegExp(SERVER_NAME_ZH)).first()).toContainText(SERVER_NAME_ZH)
    await expect(page.getByText("Startup and navigation", { exact: true })).toBeVisible()
    const picker = page.getByRole("combobox", { name: "Interface language", exact: true })
    await expect(picker).toHaveValue("en")
    await picker.selectOption("zh-CN")
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    await page.reload()
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).prefs.language, SETTINGS)).toBe("zh-CN")
    await openSettings(page, layout, "zh-CN")
    await expect(page.getByText(ZH_STARTUP, { exact: true })).toBeVisible()
    await page.getByRole("combobox", { name: ZH_LANG_LABEL, exact: true }).selectOption("en")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await openSettings(page, layout)
    await expect(page.getByText("Startup and navigation", { exact: true })).toBeVisible()
    await page.screenshot({ path: `node_modules/.tmp/i18n-results/settings-${layout}-en.png`, fullPage: true })
  })

  test(`${layout}: login language picker works before authentication`, async ({ page }) => {
    await page.setViewportSize(layout === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 960 })
    await page.goto("/")
    await page.getByRole("combobox", { name: "Interface language", exact: true }).selectOption("zh-CN")
    await expect(page.getByRole("heading", { name: ZH_CONNECT_HEADING, exact: true })).toBeVisible()
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    await page.getByRole("combobox", { name: ZH_LANG_LABEL, exact: true }).selectOption("en")
    await expect(page.getByRole("heading", { name: "Connect to Pi-Remote", exact: true })).toBeVisible()
    await page.screenshot({ path: `node_modules/.tmp/i18n-results/login-${layout}-en.png`, fullPage: true })
  })
}
