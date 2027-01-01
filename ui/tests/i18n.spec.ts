import { viewerHello } from "./personalFrames"
import { test, expect, type Page } from "@playwright/test"

const SETTINGS = "pi_remote_pi_settings_v2"
// Intentional zh-CN fixtures (ASCII-escaped) to test runtime language switching and untranslated wire serverName.
const SERVER_NAME_ZH = "\u6211\u7684\u670d\u52a1\u5668"
const ZH_SETTINGS = "\u8bbe\u7f6e"
const ZH_GENERAL = "\u901a\u7528"
const ZH_STARTUP = "\u542f\u52a8\u4e0e\u5bfc\u822a"
const ZH_LANG_LABEL = "\u754c\u9762\u8bed\u8a00"
const ZH_CONNECT_HEADING = "\u8fde\u63a5 Pi-Remote"
const LANGUAGE_NAMES = { en: "English", "zh-CN": "\u7b80\u4f53\u4e2d\u6587" }

async function relayFixture(page: Page) {
  await page.routeWebSocket(/ws:\/\/.*/, (socket) => {
    socket.onMessage((data) => {
      const frame = JSON.parse(String(data))
      if (frame.type === "auth") socket.send(JSON.stringify({
        ...viewerHello,
        caps: ["err.v5", "sync.v3", "device.token", "room.label"],
        rooms: [], devices: [], serverName: SERVER_NAME_ZH, boot: "i18n-test",
      }))
    })
  })
}

async function openSettings(page: Page, layout: "desktop" | "phone", language: "en" | "zh-CN" = "en") {
  await page.getByRole("button", { name: language === "en" ? "Settings" : ZH_SETTINGS, exact: true }).click()
  if (layout === "phone") await page.getByRole("button", { name: language === "en" ? "General" : ZH_GENERAL, exact: true }).click()
  const general = page.locator(layout === "phone" ? '[data-sm-page="general"]' : '[data-settings-page="general"]')
  await expect(general).toBeVisible()
  if (layout === "phone") {
    // Clicking during the slide-in can scroll the page and dismiss the newly opened menu.
    await general.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished))
    })
  }
}

async function changeSettingsLanguage(page: Page, layout: "desktop" | "phone", from: "en" | "zh-CN", to: "en" | "zh-CN") {
  const name = from === "en" ? "Interface language" : ZH_LANG_LABEL
  if (layout === "desktop") {
    const picker = page.getByRole("combobox", { name, exact: true })
    await expect(picker).toHaveValue(from)
    await picker.selectOption(to)
    return
  }
  await page.getByRole("button", { name, exact: true }).click()
  const menu = page.getByRole("listbox", { name, exact: true })
  await expect(menu.getByRole("option", { name: LANGUAGE_NAMES[from], exact: true, selected: true })).toBeVisible()
  await menu.getByRole("option", { name: LANGUAGE_NAMES[to], exact: true }).click()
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
    await changeSettingsLanguage(page, layout, "en", "zh-CN")
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    await page.reload()
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).prefs.language, SETTINGS)).toBe("zh-CN")
    await openSettings(page, layout, "zh-CN")
    await expect(page.getByText(ZH_STARTUP, { exact: true })).toBeVisible()
    await changeSettingsLanguage(page, layout, "zh-CN", "en")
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

test.describe("Chinese browser without an interface language preference", () => {
  test.use({ locale: "zh-CN" })
  for (const layout of ["desktop", "phone"] as const) {
    test(`${layout}: starts in English, remembers Chinese and returns to English after reset`, async ({ page }) => {
      await page.setViewportSize(layout === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 960 })
      await page.goto("/")
      expect(await page.evaluate(() => navigator.language)).toBe("zh-CN")
      const heading = page.getByRole("heading", { name: "Connect to Pi-Remote", exact: true })
      await expect(heading).toBeVisible()
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      await page.getByLabel("Interface language", { exact: true }).selectOption("zh-CN")
      await expect(page.getByRole("heading", { name: ZH_CONNECT_HEADING, exact: true })).toBeVisible()
      await page.reload()
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
      expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).prefs.language, SETTINGS)).toBe("zh-CN")
      await page.evaluate(key => localStorage.removeItem(key), SETTINGS)
      await page.reload()
      await expect(heading).toBeVisible()
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      await expect(page.getByLabel("Interface language", { exact: true })).toHaveValue("en")
    })

    test(`${layout}: settings language control reflects saved zh-CN and allows switching to English`, async ({ page }) => {
      await page.setViewportSize(layout === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 960 })
      await page.addInitScript(key => {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { language: "zh-CN" } }))
      }, SETTINGS)
      await relayFixture(page)
      await page.goto("/")
      await page.getByLabel("\u67e5\u770b\u7aef token", { exact: true }).fill("test-viewer")
      await page.getByRole("button", { name: "\u8fde\u63a5", exact: true }).click()
      await openSettings(page, layout, "zh-CN")
      if (layout === "desktop") {
        const select = page.getByLabel(ZH_LANG_LABEL, { exact: true })
        await expect(select).toHaveValue("zh-CN")
        await Promise.all([page.waitForEvent("load"), select.selectOption("en")])
      } else {
        const picker = page.getByRole("button", { name: ZH_LANG_LABEL, exact: true })
        await expect(picker).toContainText(LANGUAGE_NAMES["zh-CN"])
        await picker.click()
        await Promise.all([
          page.waitForEvent("load"),
          page.getByRole("listbox", { name: ZH_LANG_LABEL, exact: true }).getByRole("option", { name: "English" }).click(),
        ])
      }
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).prefs.language, SETTINGS)).toBe("en")
    })
  }
})

test.describe("Traditional Chinese browser", () => {
  test.use({ locale: "zh-TW" })
  test("a new installation uses English on first launch", async ({ page }) => {
    await page.goto("/")
    expect(await page.evaluate(() => navigator.language)).toBe("zh-TW")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.getByRole("heading", { name: "Connect to Pi-Remote", exact: true })).toBeVisible()
    await expect(page.getByLabel("Interface language", { exact: true })).toHaveValue("en")
  })
})

test.describe("Unsupported browser language falls back to English", () => {
  test.use({ locale: "de-DE" })
  test("de-DE falls back to en on first launch", async ({ page }) => {
    await page.goto("/")
    expect(await page.evaluate(() => navigator.language)).toBe("de-DE")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.getByRole("heading", { name: "Connect to Pi-Remote", exact: true })).toBeVisible()
    await expect(page.getByLabel("Interface language", { exact: true })).toHaveValue("en")
  })

  test("secondary system languages do not silently change the active interface", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "languages", { get: () => ["de-DE", "fr-FR"], configurable: true })
    })
    await page.goto("/")
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    await expect(page.getByRole("heading", { name: "Connect to Pi-Remote", exact: true })).toBeVisible()
    await expect(page.getByLabel("Interface language", { exact: true })).toHaveValue("en")
  })
})

test("phone language menu tolerates a pending scroll and dismisses when its trigger moves", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 620 })
  await relayFixture(page)
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await openSettings(page, "phone")
  const picker = page.getByRole("button", { name: "Interface language", exact: true })
  const menu = page.getByRole("listbox", { name: "Interface language", exact: true })
  await picker.click()
  await expect(menu).toBeVisible()
  // A scroll queued while the browser revealed the focused button may arrive
  // after the dropdown opened, without changing the position of the button.
  await picker.evaluate(button => button.closest(".sm-main")!.dispatchEvent(new Event("scroll")))
  await expect(menu.getByRole("option", { name: "English", selected: true })).toBeVisible()
  await picker.evaluate(button => {
    const main = button.closest(".sm-main")!
    main.scrollTop += main.scrollTop ? -20 : 20
  })
  await expect(menu).toBeHidden()
  await picker.click()
  await Promise.all([
    page.waitForEvent("load"),
    menu.getByRole("option", { name: LANGUAGE_NAMES["zh-CN"] }).click(),
  ])
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
})

test.describe("Independent dictation and interface languages", () => {
  test.use({ locale: "zh-CN" })
  for (const layout of ["desktop", "phone"] as const) {
    test(layout + " keeps the selected recognition language through an interface switch", async ({ page }) => {
      await page.setViewportSize(layout === "phone" ? { width: 390, height: 844 } : { width: 1440, height: 960 })
      await relayFixture(page)
      await page.goto("/")
      await page.getByLabel("Viewer token", { exact: true }).fill("synthetic")
      await page.getByRole("button", { name: "Connect", exact: true }).click()
      await openSettings(page, layout)
      await page.evaluate(() => Reflect.set(window, "samePage", true))
      const label = "Dictation language"
      if (layout === "desktop") {
        const picker = page.getByRole("combobox", { name: label })
        await expect(picker).toHaveValue("auto")
        await picker.selectOption("ja")
        await expect(picker).toHaveValue("ja")
      } else {
        const picker = page.getByRole("button", { name: label, exact: true })
        await expect(picker).toContainText("System default")
        await picker.scrollIntoViewIfNeeded()
        await picker.click()
        const menu = page.getByRole("listbox", { name: label, exact: true })
        await menu.getByRole("option", { name: "\u65e5\u672c\u8a9e", exact: true }).click()
        await expect(picker).toContainText("\u65e5\u672c\u8a9e")
      }
      const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key) || "{}").prefs, SETTINGS)
      await expect.poll(saved).toMatchObject({ dictationLanguage: "ja", language: "en" })
      expect(await page.evaluate(() => Reflect.get(window, "samePage"))).toBe(true)
      await expect(page.locator("html")).toHaveAttribute("lang", "en")
      await changeSettingsLanguage(page, layout, "en", "zh-CN")
      await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN")
      await openSettings(page, layout, "zh-CN")
      await expect.poll(saved).toMatchObject({ dictationLanguage: "ja", language: "zh-CN" })
      const translated = "\u542c\u5199\u8bed\u8a00"
      if (layout === "desktop") await expect(page.getByRole("combobox", { name: translated })).toHaveValue("ja")
      else await expect(page.getByRole("button", { name: translated })).toContainText("\u65e5\u672c\u8a9e")
    })
  }
})
