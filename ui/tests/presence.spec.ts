import { test, expect, type Page } from "@playwright/test"
import { browserFixture } from "./browserFixture"

browserFixture("presence.fixture.tsx")

// Programmatic clicks avoid implicitly acknowledging a focused notification
// before exercising the setting or signal transition under test.
const act = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).evaluate((el: HTMLButtonElement) => el.click())
const ticks = (page: Page) => page.evaluate(() => Array.from(Reflect.get(window, "intervals").values()))
const frames = (page: Page) => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))

test("a closed command palette has no display timer", async ({ page }) => {
  await page.goto("http://127.0.0.1/?closed")
  await expect(page.getByText("Ready")).toBeVisible()
  await frames(page)
  expect(await ticks(page)).not.toContain(30_000)
})

test("live status expansion belongs to one visible room and stops ticking on idle", async ({ page }) => {
  await page.goto("http://127.0.0.1/?activity")
  const capsule = page.locator("[data-pi-live-capsule]")
  await act(page, "Desk")
  await expect.poll(() => ticks(page)).toContain(1000)
  await act(page, "Expand live status capsule")
  await expect(capsule).toHaveAttribute("data-pi-live-expanded", "true")
  await act(page, "Laptop")
  await expect(capsule).toHaveAttribute("data-pi-live-expanded", "false")
  await act(page, "Expand live status capsule")
  await act(page, "Idle")
  await expect(capsule).toHaveCount(0)
  await expect.poll(() => ticks(page)).not.toContain(1000)
  await act(page, "Laptop")
  await expect(capsule).toHaveAttribute("data-pi-live-expanded", "false")
})

test.describe("tab badges", () => {
  test.beforeEach(async ({ page }) => {
    await page.route("**/base.svg", route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }))
    await page.goto("http://127.0.0.1/?badge")
    await expect(page.getByText("Complete")).toBeVisible()
  })
  for (const action of ["Unmount", "Toggle notifications", "Toggle away"]) {
    test(action + " clears an already visible completion without replaying it", async ({ page }) => {
      await act(page, "Complete")
      await expect(page).toHaveTitle("● Studio")
      const icon = page.locator("#app-favicon")
      await expect(icon).toHaveAttribute("href", /^data:/)
      await act(page, action)
      await expect(page).toHaveTitle("Studio")
      await expect(icon).toHaveAttribute("href", "/base.svg")
      if (action !== "Unmount") {
        await act(page, action)
        await act(page, "Blur tab")
        await frames(page)
        await expect(page).toHaveTitle("Studio")
      }
    })
  }
  test("foreground interaction acknowledges once and preserves a replacement title", async ({ page }) => {
    await act(page, "Fail")
    await expect(page).toHaveTitle("! Studio")
    await page.evaluate(() => { document.title = "Updated" })
    await expect(page).toHaveTitle("! Updated")
    await page.keyboard.press("x")
    await expect(page).toHaveTitle("Updated")
    await act(page, "Blur tab")
    await frames(page)
    await expect(page).toHaveTitle("Updated")
  })
  test("away-only completions stay consumed after focus, waiting owns the title", async ({ page }) => {
    await act(page, "Toggle away")
    await act(page, "Complete")
    await act(page, "Blur tab")
    await frames(page)
    await expect(page).toHaveTitle("Studio")
    await act(page, "Fail")
    await expect(page).toHaveTitle("! Studio")
    await act(page, "Wait")
    await expect(page).toHaveTitle("? Studio")
    await act(page, "Focus tab")
    await act(page, "Stop waiting")
    await expect(page).toHaveTitle("Studio")
    await act(page, "Blur tab")
    await frames(page)
    await expect(page).toHaveTitle("Studio")
  })
})

test("switch reports never cross a room or login and a late inactive report cannot change preferences", async ({ page }) => {
  await page.goto("http://127.0.0.1/?switches")
  const view = page.locator("#switches")
  await act(page, "Enabled")
  await expect(view).toHaveText("1|a|device|true|true")
  await act(page, "Room")
  await expect(view).toHaveText("1|b|pending||")
  const snapshots = await page.evaluate(() => Reflect.get(window, "reports") as string[])
  expect(snapshots.filter(item => item.startsWith("1|b|"))).toEqual(["1|b|pending||"])
  await act(page, "Late from A")
  await expect(view).toHaveText("1|b|pending||")
  await act(page, "Disabled")
  await expect(view).toHaveText("1|b|device|false|false")
  await act(page, "Login")
  await expect(view).toHaveText("2|b|pending||")
  await act(page, "Enabled")
  await expect(view).toHaveText("2|b|device|true|true")
  await act(page, "Revoke")
  await expect(view).toHaveText("2|b|pending||")
})

test("one complete switch report broadcasts one consistent settings write, and duplicates are silent", async ({ page }) => {
  await page.goto("http://127.0.0.1/?switches")
  await act(page, "Enabled")
  await expect(page.locator("#switches")).toHaveText("1|a|device|true|true")
  const before = await page.evaluate(() => Reflect.get(window, "reports").length)
  await act(page, "Enabled")
  await frames(page)
  const saved = await page.evaluate(() => Reflect.get(window, "persisted"))
  expect(saved).toHaveLength(1)
  expect(saved[0]).toMatchObject({
    dialogRemoteAnswer: false, approvalGateEnabled: true, approvalGateTier: "list", askUserEnabled: false,
  })
  expect(await page.evaluate(() => Reflect.get(window, "reports").length)).toBe(before)
})
