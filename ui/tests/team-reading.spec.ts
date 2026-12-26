import { expect, test, type Page } from "@playwright/test"
import { resolve } from "node:path"
import { build } from "vite"
import tailwind from "@tailwindcss/vite"

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const reads = (page: Page) => page.evaluate(() => Reflect.get(window, "reads") as string[])
const files = new Map<string, string | Buffer>()
test.beforeAll(async () => {
  // Keep the fixture out of production builds. Serve its bundle from memory
  // with no dev server or backend, using the product layout and theme.
  const root = resolve(import.meta.dirname, "..")
  const bundle = await build({
    root, configFile: false, publicDir: false, logLevel: "error", plugins: [tailwind()],
    resolve: { alias: { "@": resolve(root, "src") } },
    build: { write: false, minify: false, target: "esnext", rolldownOptions: {
      input: resolve(root, "tests/team-reading.fixture.tsx"),
      // No code fences in this fixture. Skip the lazy syntax grammars.
      external: ["shiki"],
      output: { entryFileNames: "main.js", assetFileNames: "[name][extname]" },
    } },
  })
  if (!("output" in bundle)) throw new Error("Expected the frontend fixture bundle")
  for (const file of bundle.output) {
    files.set("/" + file.fileName, file.type === "chunk" ? file.code : Buffer.from(file.source))
  }
})
test.afterAll(() => files.clear())
test.beforeEach(async ({ page }) => {
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/") return route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <link rel="stylesheet" href="/team-reading.css"><div id="root"></div><script src="/main.js" type="module"></script>` })
    const body = files.get(path)
    if (!body) return route.abort()
    const contentType = path.endsWith(".js") ? "text/javascript" : path.endsWith(".css") ? "text/css" : "font/woff2"
    return route.fulfill({ body, contentType })
  })
  await page.goto("http://127.0.0.1/")
})
async function find(page: Page) {
  await button(page, "Search messages").click()
  const input = page.getByRole("searchbox", { name: "Search messages" })
  await input.fill("release 计划")
  await input.press("Enter")
  await button(page, "Search earlier messages").click()
  await expect(button(page, "Newer")).toBeVisible()
  return input
}

for (const width of [320, 1366]) test.describe("Reading at " + width, () => {
  const phone = width === 320
  test.use({ viewport: { width, height: phone ? 568 : 768 }, hasTouch: phone, isMobile: phone })
  test("returning from a long source keeps the exact result and opens another without searching again", async ({ page }) => {
    const draft = page.getByRole("textbox", { name: "Message", exact: true })
    await draft.fill("Unsent draft · 未发送的草稿")
    const input = await find(page)
    const hit = page.getByRole("button", { name: /Release 计划 20/ })
    const back = button(page, "Search results")
    const list = page.getByRole("region", { name: "Conversation" })
    const match = list.locator("mark")
    await hit.scrollIntoViewIfNeeded()
    const y = (await hit.boundingBox())!.y
    await hit.press("Enter")
    await expect(back).toBeFocused()
    await expect(match).toBeInViewport()
    await expect(match).toHaveText("Release 计划")
    await button(page, "Expand").click()
    await expect(match).toBeInViewport()
    expect(await list.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    if (phone) await back.tap()
    else await back.press("Enter")
    await expect(hit).toBeFocused()
    await expect(hit).toHaveAttribute("aria-current", "true")
    await expect(input).toHaveValue("release 计划")
    expect(Math.abs((await hit.boundingBox())!.y - y)).toBeLessThan(3)
    await expect(button(page, "Newer")).toBeEnabled()
    await page.getByRole("button", { name: /Release 计划 18/ }).click()
    await expect(list.locator(".pt-found")).toContainText("Release 计划 18")
    expect(await reads(page)).toEqual(["find 60", "find 36", "open 20", "open 18"])
    await expect(draft).toHaveValue("Unsent draft · 未发送的草稿")
    await button(page, "Show formatted message").click()
    await expect(back).toHaveCount(0)
    await button(page, "Search messages").click()
    await expect(input).toHaveValue("")
  })
})

test("closing search, returning to live messages, switching sessions and changing projects release previous results", async ({ page }) => {
  for (const leave of ["Close", "Jump to latest", "Project notes", "Switch project"]) {
    const input = await find(page)
    await page.getByRole("button", { name: /Release 计划 18/ }).click()
    const back = button(page, "Search results")
    await expect(back).toBeVisible()
    if (leave === "Close") await back.click()
    await button(page, leave).click()
    if (leave === "Project notes") {
      await expect(back).toHaveCount(0)
      await button(page, "发布计划").click()
    }
    await expect(back).toHaveCount(0)
    await button(page, "Search messages").click()
    await expect(input).toHaveValue("")
    await expect(page.locator(".pt-search-hit")).toHaveCount(0)
    await button(page, "Close").click()
  }
})

test("the keyboard returns to the opener or the reading area when a control disappears", async ({ page }) => {
  const trigger = button(page, "Search messages")
  const list = page.getByRole("region", { name: "Conversation" })
  await trigger.press("Enter")
  await expect(page.getByRole("dialog")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await find(page)
  await page.getByRole("button", { name: /Release 计划 18/ }).press("Enter")
  await button(page, "Search results").press("Enter")
  await page.keyboard.press("Escape")
  await expect(list).toBeFocused()
  await button(page, "Show formatted message").press("Enter")
  await expect(list).toBeFocused()
  await button(page, "Jump to latest").press("Enter")
  await expect(list).toBeFocused()
  await expect(list.getByText("Release 计划 60", { exact: true })).toBeInViewport()
})

test.describe("turning a phone sideways", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  test("the source and the selected search result stay clear of sticky controls", async ({ page }) => {
    await find(page)
    const hit = page.getByRole("button", { name: /Release 计划 20/ })
    await hit.tap()
    const source = page.locator(".pt-found mark")
    await expect(source).toBeInViewport()
    await page.setViewportSize({ width: 600, height: 320 })
    const exposed = (mark: Element) => {
      const box = mark.getClientRects()[0]
      return !!box && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === mark
    }
    await expect.poll(() => source.evaluate(exposed)).toBe(true)
    await button(page, "Search results").tap()
    await expect(hit).toBeFocused()
    await expect(button(page, "Close")).toBeInViewport()
    await expect.poll(() => hit.locator("mark").evaluate(exposed)).toBe(true)
    await hit.tap()
    await expect.poll(() => source.evaluate(exposed)).toBe(true)
    await button(page, "Switch project").tap()
    await expect(page.locator(".pt-chat-title")).toContainText("回顾 · Retrospective")
    await expect(button(page, "Search results")).toHaveCount(0)
    await button(page, "Search messages").tap()
    await expect(page.getByRole("dialog").getByRole("searchbox")).toHaveValue("")
    expect(await reads(page)).toEqual(["find 60", "find 36", "open 20", "open 20"])
  })
})
