import { test, expect, type Page } from "@playwright/test"
import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { browserFixture } from "./browserFixture"

browserFixture("vendor.fixture.tsx", { development: true })

const events = (page: Page) => page.evaluate(() => Reflect.get(window, "eventsSeen") as string[])
const act = (page: Page, name: string) => page.getByText(name, { exact: true }).evaluate((el: HTMLElement) => el.click())

test("component registry entries match their reviewed source", async () => {
  for (const file of ["beautifului/streaming-text", "beautifului/stream-text", "beautifului/tool-chips", "more/pk-file", "more/pk-image"]) {
    const root = join(import.meta.dirname, "../vendor")
    const registry = JSON.parse(await readFile(join(root, file + ".json"), "utf8"))
    const entry = registry.files[0]
    const source = join(root, file.split("/")[0], basename(entry.path))
    expect(entry.content).toBe(await readFile(source, "utf8"))
  }
})

test("tool callbacks run once per gesture under development StrictMode", async ({ page }) => {
  await page.goto("http://127.0.0.1/?tools")
  await page.getByRole("button", { name: /Solve/ }).click()
  await page.getByRole("button", { name: /Solve/ }).click()
  await page.getByText("Summary").click()
  expect(await events(page)).toEqual(["Solve true", "Solve false", "summary false"])
})

test("streamed text keeps code points intact, resets before paint and uses the current callback", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?stream")
  const text = page.locator("#text")
  await expect(text).toBeAttached()
  await page.clock.runFor(100)
  await expect(text).toHaveText("🌱")
  await act(page, "Change handler")
  await page.clock.runFor(200)
  await expect(text).toHaveText("🌱线索")
  expect((await events(page)).filter(item => item.startsWith("tick"))).toEqual(["tick before", "tick after", "tick after"])
  expect((await events(page)).filter(item => item.startsWith("done"))).toEqual(["done after"])
  await act(page, "Replace")
  await expect(text).toHaveText("")
  expect((await events(page)).at(-1)).toBe("first ")
  await page.clock.runFor(900)
  await expect(text).toHaveText("Fresh")
  expect((await events(page)).filter(item => item.startsWith("done"))).toHaveLength(2)
})

function drag(page: Page, type: string, text = false) {
  return page.evaluate(({ type, text }) => {
    const data = new DataTransfer()
    if (text) data.setData("text/plain", "draft")
    else for (const name of ["first.txt", "second.txt"]) data.items.add(new File(["hello"], name))
    return window.dispatchEvent(new DragEvent(type, { dataTransfer: data, cancelable: true }))
  }, { type, text })
}

test("a disabled uploader rejects drops and resets drag depth when re-enabled", async ({ page }) => {
  await page.goto("http://127.0.0.1/?upload")
  const overlay = page.getByText("Drop files")
  await expect(page.getByText("Choose")).toBeVisible()
  await drag(page, "dragenter")
  await expect(overlay).toBeVisible()
  await act(page, "Toggle")
  await expect(overlay).toHaveCount(0)
  await drag(page, "drop")
  expect(await events(page)).toEqual([])
  await expect(page.getByText("Choose")).toBeDisabled()
  await act(page, "Toggle")
  await expect(overlay).toHaveCount(0)
  expect(await drag(page, "dragenter", true)).toBe(true)
  await expect(overlay).toHaveCount(0)
  await drag(page, "dragleave")
  await drag(page, "dragenter")
  await drag(page, "dragleave")
  await expect(overlay).toHaveCount(0)
  await drag(page, "drop")
  expect(await events(page)).toEqual(["first.txt"])
})

test("byte preview URLs exist only while the corresponding bytes are displayed", async ({ page }) => {
  await page.addInitScript(() => {
    const urls = new Set<string>()
    let created = 0
    Object.assign(window, { urlCounts: () => [created, urls.size] })
    const make = URL.createObjectURL.bind(URL)
    const release = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = blob => { const url = make(blob); created++; urls.add(url); return url }
    URL.revokeObjectURL = url => { urls.delete(url); release(url) }
  })
  const counts = () => page.evaluate(() => Reflect.get(window, "urlCounts")())
  await page.goto("http://127.0.0.1/?image")
  const img = page.locator("img")
  await expect(img).toHaveAttribute("src", /^data:/)
  expect(await counts()).toEqual([0, 0])
  await act(page, "Bytes")
  await expect(img).toHaveAttribute("src", /^blob:/)
  expect((await events(page)).at(-1)).toBe("first blob")
  expect((await counts())[1]).toBe(1)
  await act(page, "Both")
  await expect(img).toHaveAttribute("src", /^data:/)
  expect((await counts())[1]).toBe(0)
  await act(page, "Bytes")
  await expect(img).toHaveAttribute("src", /^blob:/)
  await act(page, "Clear")
  await expect(img).toHaveCount(0)
  expect((await counts())[1]).toBe(0)
  await expect(page.getByRole("img", { name: "preview" })).toBeAttached()
})

test("the chat title bar still displays the title, sidebar action and unread count", async ({ page }) => {
  await page.goto("http://127.0.0.1/?chrome")
  await expect(page.getByText("Session", { exact: true })).toBeVisible()
  await expect(page.getByRole("button", { name: "Toggle sidebar" })).toBeVisible()
  await expect(page.locator("[data-slot=titlebar-badge]")).toHaveText("2")
})

test("streaming words expose actions only when ready and finish once per run", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?words")
  const words = page.locator("#words")
  const text = words.locator("p").first()
  await expect(text).toHaveText("")
  await expect.poll(() => events(page)).toEqual(["done first"])
  await act(page, "Start")
  await page.clock.runFor(55)
  await expect(text).toHaveText("One")
  await expect(words.getByRole("button")).toHaveCount(0)
  await words.locator("button").first().evaluate(el => el.focus())
  await expect(words.locator("button").first()).not.toBeFocused()
  await act(page, "Change")
  await page.clock.runFor(55)
  await expect(text).toHaveText("One Two")
  await expect(words.getByRole("button", { name: "10 sources" })).toBeVisible()
  expect(await events(page)).toEqual(["done first", "done last"])
  await act(page, "More")
  await page.clock.runFor(55)
  await expect(text).toHaveText("One Two Three")
  expect(await events(page)).toEqual(["done first", "done last", "done last"])
})
