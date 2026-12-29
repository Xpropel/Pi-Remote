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
      // Plain text and built-in grammars need no lazy Shiki downloads.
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
  await page.locator(".pt-transcript article").first().waitFor()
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

  test("opening the latest search hit pauses following until the reader returns to the tail", async ({ page }) => {
    const list = page.getByRole("region", { name: "Conversation" })
    const latest = button(page, "Jump to latest")
    const back = button(page, "Search results")
    await button(page, "Search messages").click()
    const input = page.getByRole("searchbox", { name: "Search messages" })
    await input.fill("Release 计划")
    await input.press("Enter")
    const first = page.locator(".pt-search-hit").first()
    await first.click()
    await expect(back).toBeFocused()
    const mark = list.locator(".pt-found mark")
    await expect(mark).toBeInViewport()
    await frames(page)
    const top = (await mark.boundingBox())!.y
    // This hit is so close to the bottom that the transcript cannot place
    // it at the usual reading position until another reply starts.
    await page.evaluate(async () => {
      for (let i = 1; i <= 6; i++) {
        Reflect.get(window, "appendReply")("Draft 计划 ".repeat(140) + "\n\nBatch " + i + "\n\n")
        await new Promise(requestAnimationFrame)
      }
    })
    await expect(list).toContainText("Batch 6")
    await frames(page)
    await expect(mark).toBeInViewport()
    expect(Math.abs((await mark.boundingBox())!.y - top)).toBeLessThan(3)
    await expect(latest).toBeInViewport()
    if (phone) await latest.tap()
    else {
      await back.press("Enter")
      await expect(first).toBeFocused()
      await page.keyboard.press("Escape")
      await expect(list).toBeFocused()
      await page.keyboard.press("End")
    }
    await expect(latest).toHaveCount(0)
    await append(page, "More details. ".repeat(120) + "\n\nTail after resuming")
    await expect(list.getByText("Tail after resuming", { exact: true })).toBeInViewport()
    expect(await reads(page)).toEqual(["find 60", "open 60"])
  })

  test("reading expanded live code survives further rows, the closing fence and the final answer", async ({ page }) => {
    const rows = Array.from({ length: 128 }, (_, i) => "Release notes  " + "Review " + i + " 交付 🚀 " + "value ".repeat(26) + "end")
    const code = rows.join("\n")
    const start = "Example\n\n~~~text\n" + code
    const added = "\nExtra code line"
    const end = "\n~~~\n\nFinished review"
    const pane = page.locator('[data-pi-part="code-block"]')
    const content = pane.locator("code")
    // Observe the text passed to Copy without touching the system clipboard.
    await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
      value: { writeText: async (text: string) => { Reflect.set(window, "copied", text) } },
    }))
    const copied = (expected: string) => page.evaluate(text => Reflect.get(window, "copied") === text, expected)
    await append(page, start)
    await expect(content).toHaveText(rows.slice(0, 13).join("\n"))
    await button(page, "Copy code").click()
    await expect.poll(() => copied(code)).toBe(true)
    await button(page, "Expand code").click()
    await expect(content).toContainText("Review 127")
    await content.evaluate(el => {
      const text = el.firstChild as Text
      const start = text.data.indexOf("Review 67")
      const selection = getSelection()!
      selection.setBaseAndExtent(text, start + "Review 67".length, text, start)
      el.parentElement!.scrollLeft = 110
      const list = el.closest(".pt-transcript")!
      list.scrollTop += selection.getRangeAt(0).getBoundingClientRect().top - list.getBoundingClientRect().top - 90
    })
    const read = () => content.evaluate(el => {
      const selection = getSelection()!
      const rect = selection.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null
      return { text: selection.toString(), backwards: selection.anchorOffset > selection.focusOffset,
        left: el.parentElement!.scrollLeft, y: rect?.y, visible: !!rect && el.contains(document.elementFromPoint(rect.x + 4, rect.y + 5)) }
    })
    await frames(page)
    const selected = await read()
    expect(selected).toMatchObject({ text: "Review 67", backwards: true, left: 110, visible: true })
    const stillReading = async () => {
      const current = await read()
      expect(current).toMatchObject({ text: "Review 67", backwards: true, left: 110, visible: true })
      expect(Math.abs(current.y! - selected.y!)).toBeLessThan(3)
    }
    await append(page, added)
    await expect(content).toContainText("Extra code line")
    await stillReading()
    if (phone) {
      await append(page, end)
      await expect(page.locator(".pt-transcript")).toContainText("Finished review")
      await stillReading()
    }
    // A result can also arrive directly, before the last preview fragment.
    await page.evaluate(body => Reflect.get(window, "finishReply")(body), start + added + end + " · Final")
    await expect(page.locator(".pt-transcript")).toContainText("Finished review · Final")
    await expect(button(page, "Collapse code")).toBeVisible()
    await stillReading()
    await button(page, "Copy code").click()
    await expect.poll(() => copied(code + added)).toBe(true)
  })

  test("usage keeps chosen UTC days across periods and respects explicit collapse", async ({ page }) => {
    if (phone) await button(page, "List").tap()
    await button(page, "Usage").click()
    const popup = page.getByRole("dialog")
    const totals = popup.getByText("Daily totals", { exact: true })
    const rows = popup.locator(".pt-usage-day")
    const jan = rows.filter({ has: page.locator('time[datetime="2027-01-01T00:00:00.000Z"]') })
    const dec = rows.filter({ has: page.locator('time[datetime="2026-12-04T00:00:00.000Z"]') })
    await totals.click()
    await jan.locator("summary").click()
    await expect(jan.locator("dd")).toHaveText(["1", "90", "8", "2"])
    await button(page, "30 days").click()
    await expect(rows).toHaveCount(30)
    await expect(jan.locator("dd")).toHaveCount(4)
    await jan.locator("summary").click()
    await expect(jan.locator("dd")).toHaveCount(0)
    await dec.locator("summary").click()
    await expect(dec.locator("dd")).toHaveCount(4)
    await button(page, "7 days").click()
    await expect(rows).toHaveCount(7)
    await expect(dec).toHaveCount(0)
    await expect(jan.locator("dd")).toHaveCount(0)
    await button(page, "30 days").click()
    await expect(dec.locator("dd")).toHaveCount(4)
    await expect(jan.locator("dd")).toHaveCount(0)
    await totals.click()
    await expect(rows).toHaveCount(0)
    await button(page, "7 days").click()
    await expect(popup).toContainText("Dec 27, 2026")
    await expect(rows).toHaveCount(0)
    expect((await taskReads(page)).filter(key => key === "usage")).toHaveLength(5)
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

test("searching again reveals new hits even when both searches check the same number of messages", async ({ page }) => {
  await button(page, "Search messages").click()
  const input = page.getByRole("searchbox", { name: "Search messages" })
  await input.fill("计划")
  await input.press("Enter")
  const hits = page.locator(".pt-search-hit")
  await expect(hits.first()).toContainText("Release 计划 60")
  await hits.last().scrollIntoViewIfNeeded()
  await expect(hits.first()).not.toBeInViewport()
  await page.evaluate(() => Reflect.get(window, "finishReply")("新增计划"))
  await button(page, "Search again").click()
  await expect(hits.first()).toContainText("新增计划")
  await expect(hits.first()).toBeInViewport()
  expect(await reads(page)).toEqual(["find 60", "find 61"])
})

test("keyboard paging can open the first result on both fetched and cached pages", async ({ page }) => {
  await button(page, "Search messages").press("Enter")
  const input = page.getByRole("searchbox", { name: "Search messages" })
  await input.fill("Release 计划")
  await input.press("Enter")
  const first = page.locator(".pt-search-hit").first()
  await expect(first).toContainText("Release 计划 60")
  const older = button(page, "Search earlier messages"), newer = button(page, "Newer")
  for (const [control, seq] of [[older, 36], [older, 12], [newer, 36], [newer, 60]] as const) {
    await control.press("Enter")
    await expect(first).toContainText("Release 计划 " + seq)
    await expect(first).toBeFocused()
  }
  await page.keyboard.press("Enter")
  await expect(page.locator(".pt-found")).toContainText("Release 计划 60")
  expect(await reads(page)).toEqual(["find 60", "find 36", "find 12", "open 60"])
})

test("confirming an IME candidate leaves the message as a draft until the next Enter", async ({ page }) => {
  const input = page.getByRole("textbox", { name: "Message", exact: true })
  await input.fill("明天发版")
  const counts = await input.evaluate(el => {
    let submitted = 0
    el.closest("form")!.addEventListener("submit", event => {
      event.preventDefault()
      event.stopPropagation()
      submitted++
    })
    const enter = (keyCode: number, isComposing: boolean) => {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode, isComposing, bubbles: true, cancelable: true }))
      return submitted
    }
    return [enter(13, true), enter(229, false), enter(13, false)]
  })
  expect(counts).toEqual([0, 0, 1])
  await input.press("Shift+Enter")
  await expect(input).toHaveValue("明天发版\n")
})

test("IME Enter stays with the filter and does not start a message search", async ({ page }) => {
  const confirm = (el: Element) => {
    const native = el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter", keyCode: 229, isComposing: false, bubbles: true, cancelable: true,
    }))
    // Simulate implicit submission before keyup. Synthetic keys have no browser default action.
    el.closest("form")?.requestSubmit()
    el.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }))
    return native
  }
  const sessions = page.getByRole("searchbox", { name: "Search sessions" })
  await sessions.fill("计划")
  expect(await sessions.evaluate(confirm)).toBe(true)
  await button(page, "Search messages").click()
  const input = page.getByRole("searchbox", { name: "Search messages" })
  await input.fill("计划")
  expect(await input.evaluate(confirm)).toBe(true)
  expect(await reads(page)).toEqual([])
  await input.press("Enter")
  await expect(page.locator(".pt-search-hit").first()).toBeVisible()
  expect(await reads(page)).toEqual(["find 60"])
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
  await trigger.press("Enter")
  await button(page, "Close").click()
  await append(page, "More details. ".repeat(160) + "\n\nStill following")
  await expect(list.getByText("Still following", { exact: true })).toBeInViewport()
  await expect(button(page, "Jump to latest")).toHaveCount(0)
})

test.describe("turning a phone sideways", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  const exposed = (mark: Element) => {
    const box = mark.getClientRects()[0]
    return !!box && document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === mark
  }
  test("a delayed page does not scroll a refocused search box out of view", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 240 })
    await button(page, "Search messages").tap()
    const input = page.getByRole("searchbox", { name: "Search messages" })
    await input.fill("Release 计划")
    await input.press("Enter")
    await page.evaluate(() => Reflect.get(window, "pausePaging")())
    try {
      await button(page, "Search earlier messages").press("Enter")
      await expect(button(page, "Cancel search")).toBeVisible()
      await input.tap()
    } finally {
      await page.evaluate(() => Reflect.get(window, "resumePaging")())
    }
    await expect(button(page, "Newer")).toBeVisible()
    await frames(page)
    await expect(input).toBeFocused()
    await expect(input).toBeInViewport({ ratio: 1 })
    expect(await reads(page)).toEqual(["find 60", "find 36"])
  })

  test("long snippets reveal the matching text above clipping and below the sticky title", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 520 })
    await button(page, "List").tap()
    const bodies = Array.from({ length: 38 }, (_, i) => "项目进展".repeat(21) + "Next " + i + "状态更新".repeat(21))
    await page.evaluate(replies => Reflect.get(window, "installReplies")(replies), bodies)
    await button(page, "发布计划").tap()
    await button(page, "Search messages").tap()
    const input = page.getByRole("searchbox", { name: "Search messages" })
    await input.fill("Next")
    // The keyboard covers the layout viewport. It closes after submitting,
    // switching the scroll container while the same results are mounted.
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Object.defineProperty(viewport, "height", { configurable: true, value: 245 })
      Object.defineProperty(viewport, "offsetTop", { configurable: true, value: 18 })
      viewport.dispatchEvent(new Event("resize"))
    })
    await expect(page.locator("[data-pi-keyboard]")).toBeVisible()
    await input.press("Enter")
    await expect(page.locator("[data-pi-keyboard]")).toHaveCount(0)
    await page.evaluate(() => {
      const viewport = window.visualViewport!
      Reflect.deleteProperty(viewport, "height")
      Reflect.deleteProperty(viewport, "offsetTop")
      viewport.dispatchEvent(new Event("resize"))
    })
    const first = page.locator(".pt-search-hit").first()
    const match = first.locator("mark")
    await expect(first).toContainText("Next 37")
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    await match.tap()
    await button(page, "Search results").tap()
    await expect(first).toBeFocused()
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    await page.setViewportSize({ width: 400, height: 200 })
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    await button(page, "Search earlier messages").tap()
    await expect(first).toContainText("Next 25")
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    await expect(button(page, "Close")).toBeInViewport()
    await button(page, "Newer").tap()
    await expect(first).toContainText("Next 37")
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    await page.setViewportSize({ width: 320, height: 520 })
    await expect.poll(() => match.evaluate(exposed)).toBe(true)
    const list = page.locator(".pt-find-results")
    const area = (await list.boundingBox())!
    await page.mouse.move(area.x + area.width / 2, area.y + area.height / 2)
    await page.mouse.wheel(0, 500)
    await expect(first).not.toBeInViewport()
    await page.setViewportSize({ width: 320, height: 560 })
    await frames(page)
    await expect(first).not.toBeInViewport()
    expect(await reads(page)).toEqual(["find 76", "open 76", "find 52"])
  })

  test("paging in either direction reveals the first hit inside the scrollable dialog", async ({ page }) => {
    await page.setViewportSize({ width: 600, height: 320 })
    await find(page)
    const first = page.locator(".pt-search-hit").first()
    await expect(first).toContainText("Release 计划 36")
    await expect(first).toBeInViewport()
    await button(page, "Newer").tap()
    await expect(first).toContainText("Release 计划 60")
    await expect(first).toBeInViewport()
    expect(await reads(page)).toEqual(["find 60", "find 36"])
  })

  test("the source and the selected search result stay clear of sticky controls", async ({ page }) => {
    await find(page)
    const hit = page.getByRole("button", { name: /Release 计划 20/ })
    await hit.tap()
    const source = page.locator(".pt-found mark")
    await expect(source).toBeInViewport()
    await page.setViewportSize({ width: 600, height: 320 })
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

const addTasks = (page: Page, count: number) => page.evaluate(n => Reflect.get(window, "addTasks")(n), count)
const taskReads = (page: Page) => page.evaluate(() => Reflect.get(window, "taskReads") as string[])
test.describe("task history and usage on a small phone", () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, timezoneId: "Pacific/Honolulu" })
  test("short lists filter locally and a long request keeps its place when filtering across pages", async ({ page }) => {
    await button(page, "Tasks 82").tap()
    const status = page.getByRole("combobox", { name: "Status" })
    const cards = page.locator(".pt-task")
    await status.selectOption("approval")
    await expect(page.getByRole("status")).toHaveText("No matching results")
    await status.selectOption("running")
    await expect(cards).toHaveCount(1)
    await expect(cards).toContainText("Running")
    const search = page.getByRole("searchbox", { name: "Search session titles" })
    await search.fill("release 101")
    await search.press("Enter")
    await expect(page.getByRole("status")).toHaveText("No matching results")
    await button(page, "Clear search").tap()
    await expect(cards).toContainText("Running")
    expect(await taskReads(page)).toEqual(["summary", "active"])
    await button(page, "History 80").tap()
    await expect(cards).toHaveCount(40)
    await status.selectOption("failed")
    await expect(page.getByRole("status")).toHaveText("40 results")
    await expect(cards).toHaveCount(40)
    expect(await taskReads(page)).toEqual(["summary", "active", "history", "history"])
    const show = button(page, "View full request")
    await show.evaluate(node => node.scrollIntoView({ block: "center" }))
    const y = (await show.boundingBox())!.y
    await show.press("Enter")
    const hide = button(page, "Hide full request")
    await expect(hide).toBeFocused()
    await expect(page.locator(".pt-task p[data-full]")).toContainText("完整的任务说明")
    await addTasks(page, 5)
    await expect(button(page, "History 85")).toBeVisible()
    await hide.press("Enter")
    await expect(show).toBeFocused()
    expect(Math.abs((await show.boundingBox())!.y - y)).toBeLessThan(3)
    await expect(status).toHaveValue("failed")
    await button(page, "Older").tap()
    await expect(button(page, "Newer")).toBeVisible()
    await expect(page.locator(".pt-task-list")).toBeFocused()
    await expect(status).toHaveValue("failed")
    await expect(cards).toHaveCount(2)
    await expect(page.getByRole("status")).toHaveText("42 results")
    expect((await taskReads(page)).filter(key => key === "taskPrompt")).toHaveLength(1)
  })

  test("a UTC report keeps exact microdollars and expands daily token counts on demand", async ({ page }) => {
    await button(page, "List").tap()
    await button(page, "Usage").tap()
    const report = page.getByRole("dialog")
    await button(page, "30 days").tap()
    await expect(report.locator(".pt-usage-totals dd").last()).toHaveText(/USD\s*9,007,199,254\.740991/)
    await expect(report.locator("time").last()).toHaveAttribute("datetime", "2027-01-02T00:05:00.000Z")
    await expect(report).toContainText("Dec 4, 2026")
    await expect(report).toContainText("Jan 2, 2027")
    const days = report.locator(".pt-usage-day")
    await expect(days).toHaveCount(0)
    await report.getByText("Daily totals", { exact: true }).tap()
    await expect(days).toHaveCount(30)
    await expect(days.nth(1)).toContainText(/USD\s*0\.000001/)
    await expect(days.nth(2)).toContainText("Estimated cost · Unavailable")
    await expect(days.nth(3)).toContainText("Reported tokens · Unavailable")
    await expect(days.nth(3).locator("summary")).toHaveCount(0)
    await days.nth(1).getByText("Usage details").tap()
    await expect(days.nth(1).locator("dd")).toHaveText(["1", "90", "8", "2"])
    await addTasks(page, 2)
    await expect(days.nth(1).locator("dd")).toHaveCount(4)
    await days.last().scrollIntoViewIfNeeded()
    await expect(button(page, "Close")).toBeInViewport()
    expect(await report.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    expect((await taskReads(page)).filter(key => key === "usage")).toHaveLength(2)
    await button(page, "Refresh").tap()
    await expect(days.nth(1).locator("dd")).toHaveCount(4)
    expect((await taskReads(page)).filter(key => key === "usage")).toHaveLength(3)
  })
})

test.describe("localized reports", () => {
  test.use({
    locale: "fr-FR", viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, timezoneId: "Pacific/Auckland",
    storageState: { cookies: [], origins: [{ origin: "http://127.0.0.1", localStorage: [
      { name: "pi_remote_pi_settings_v2", value: JSON.stringify({ v: 1, prefs: { language: "fr" } }) },
    ] }] },
  })
  test("French filters and daily numbers fit without losing the decimal separator", async ({ page }) => {
    await button(page, "Tâches 82").tap()
    const filter = page.getByRole("combobox", { name: "État" })
    await filter.selectOption("running")
    await expect(page.locator(".pt-task")).toHaveCount(1)
    expect(await page.locator(".pt-task-list").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
    await button(page, "Historique 80").tap()
    await button(page, "Voir la demande complète").tap()
    await page.setViewportSize({ width: 320, height: 320 })
    const hide = button(page, "Masquer la demande complète")
    await expect(hide).toBeInViewport({ ratio: 1 })
    await hide.tap()
    await expect(button(page, "Voir la demande complète")).toBeFocused()
    await page.keyboard.press("Escape")
    await page.setViewportSize({ width: 320, height: 568 })
    await button(page, "List").tap()
    await button(page, "Utilisation").tap()
    await page.getByText("Totaux quotidiens", { exact: true }).tap()
    await expect(page.locator(".pt-usage-day").nth(1)).toContainText(/0,000001\s*USD/)
    expect(await page.getByRole("dialog").evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  })
})

test("a long live reply leaves the open report and task page at the reader’s position", async ({ page }) => {
  const stream = async (marker: string) => {
    await page.evaluate(async marker => {
      for (let i = 0; i < 10; i++) {
        Reflect.get(window, "appendReply")(("发布计划 · Review the delivery details.\n\n").repeat(120) + (i === 9 ? marker : ""))
        await new Promise(requestAnimationFrame)
      }
    }, marker)
    await expect(page.locator(".pt-transcript")).toContainText(marker)
  }
  await button(page, "Usage").click()
  await page.getByText("Daily totals", { exact: true }).click()
  const day = page.locator(".pt-usage-day").nth(3)
  await day.scrollIntoViewIfNeeded()
  const y = (await day.boundingBox())!.y
  await stream("first batch")
  expect(Math.abs((await day.boundingBox())!.y - y)).toBeLessThan(3)
  await button(page, "Close").click()
  await button(page, "Tasks 82").click()
  await button(page, "History 80").click()
  const task = button(page, "View full request")
  await task.scrollIntoViewIfNeeded()
  const top = (await task.boundingBox())!.y
  await stream("second batch")
  expect(Math.abs((await task.boundingBox())!.y - top)).toBeLessThan(3)
  expect(await taskReads(page)).toEqual(["summary", "usage", "active", "history"])
})

const header = "| Item | Team | Forecast | Status |\n| --- | --- | --- | --- |\n"
const table = (count: number, name: string) => header + Array.from({ length: count }, (_, i) =>
  "| " + name + " | 第 " + i + " 组 | " + (1200 + i) + " | Ready |\n").join("")
const append = (page: Page, text: string) => page.evaluate(chunk => Reflect.get(window, "appendReply")(chunk), text)
const frames = (page: Page) => page.evaluate(async () => {
  for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame)
})

test("a long plain list keeps its numbering, selection and position as later items arrive", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 720 })
  const text = Array.from({ length: 120 }, (_, i) => (i + 7) + ". 发布计划 " + i + " · Review the release notes.").join("\n")
  await append(page, text)
  const list = page.locator(".pt-transcript ol")
  await expect(list).toHaveCount(1)
  await expect(list).toHaveAttribute("start", "7")
  const rows = list.getByRole("listitem")
  await expect(rows).toHaveCount(120)
  const item = rows.nth(20)
  const original = await item.elementHandle()
  await item.evaluate(el => {
    el.scrollIntoView({ block: "center" })
    getSelection()!.setBaseAndExtent(el.firstChild!, "发布计划 20".length, el.firstChild!, 0)
  })
  await frames(page)
  const top = (await item.boundingBox())!.y
  const stillReading = async () => {
    await frames(page)
    await expect(item).toBeInViewport()
    expect(Math.abs((await item.boundingBox())!.y - top)).toBeLessThan(3)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("发布计划 20")
  }
  await append(page, "\n127. ")
  await stillReading()
  await expect(rows).toHaveCount(120)
  await append(page, "下一步")
  await expect(rows.last()).toHaveText("下一步")
  expect(await original.evaluate(el => el.isConnected)).toBe(true)
  await stillReading()
  const complete = text + "\n127. 下一步"
  await page.evaluate(body => Reflect.get(window, "finishReply")(body), complete)
  await expect(page.locator(".pt-transcript article[data-team-message] ol")).toHaveCount(1)
  await stillReading()
  await button(page, "Jump to latest").click()
  await append(page, "- Review the release notes\n".repeat(100))
  const bullets = page.locator(".pt-transcript ul")
  await expect(bullets.getByRole("listitem")).toHaveCount(100)
  await bullets.getByRole("listitem").last().evaluate(el => {
    getSelection()!.setBaseAndExtent(el.firstChild!, 0, el.firstChild!, 6)
  })
  await append(page, "- **Verified**")
  await expect(bullets.locator("li strong")).toHaveText("Verified")
  await expect(bullets.getByRole("listitem")).toHaveCount(101)
  expect(await page.evaluate(() => getSelection()?.toString())).toBe("Review")
})

test("a selection across rich list items survives a partial marker, new formatting and the final reply", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 760 })
  const text = Array.from({ length: 85 }, (_, i) =>
    (i + 9) + ". **发布计划 " + i + "** · Review _pending_ changes in `src/report.ts:14` this week.").join("\n")
  await append(page, text)
  const list = page.locator(".pt-transcript ol")
  const items = list.locator(":scope > li")
  await expect(items).toHaveCount(85)
  await expect(list).toHaveAttribute("start", "9")
  const item = items.nth(15)
  const original = await item.elementHandle()
  const selection = await item.evaluate(el => {
    el.scrollIntoView({ block: "center" })
    const first = el.querySelector("strong")!.firstChild!
    const second = el.nextElementSibling!.querySelector("strong")!.firstChild!
    getSelection()!.setBaseAndExtent(second, second.textContent!.length, first, 0)
    return getSelection()!.toString()
  })
  expect(selection).toContain("发布计划 15")
  expect(selection).toContain("发布计划 16")
  await frames(page)
  const top = (await item.boundingBox())!.y
  const check = async () => {
    await frames(page)
    await expect(list).toHaveCount(1)
    expect(Math.abs((await item.boundingBox())!.y - top)).toBeLessThan(3)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(selection)
    expect(await item.evaluate(el => el.nextElementSibling!.contains(getSelection()!.anchorNode))).toBe(true)
  }
  await append(page, "\n94. **")
  await check()
  await expect(items).toHaveCount(85)
  await append(page, "新增")
  await expect(items.last().locator("strong")).toHaveText("新增")
  await append(page, "** and ~~resolved~~")
  await expect(items.last().locator("del")).toHaveText("resolved")
  expect(await original.evaluate(el => el.isConnected)).toBe(true)
  await check()
  await page.evaluate(body => Reflect.get(window, "finishReply")(body), text + "\n94. **新增** and ~~resolved~~")
  await expect(page.locator(".pt-transcript article[data-team-message] ol > li")).toHaveCount(86)
  await check()
})

for (const fallback of [false, true]) test.describe(fallback ? "Older WebView composer" : "Native field sizing", () => {
  test.use({ viewport: { width: 600, height: 780 }, isMobile: true, hasTouch: true })

  test("a team draft follows width changes without losing its selection or exceeding the height cap", async ({ page }) => {
    if (fallback) {
      await page.addInitScript(() => {
        const supports = CSS.supports.bind(CSS)
        CSS.supports = (name: string, value?: string) => {
          if (name === "field-sizing") return false
          return value === undefined ? supports(name) : supports(name, value)
        }
      })
      await page.reload()
    }
    const draft = page.getByRole("textbox", { name: "Message", exact: true })
    const height = () => draft.evaluate(el => el.clientHeight)
    const single = await height()
    await draft.evaluate(el => {
      const read = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!.get!
      let reads = 0
      Object.defineProperty(el, "scrollHeight", { configurable: true, get() {
        reads++
        return read.call(el)
      } })
      Reflect.set(window, "editorReads", () => reads)
    })
    const text = "Review this version. ".repeat(5)
    await draft.fill(text)
    await draft.pressSequentially("Thank you")
    const reads = await page.evaluate(() => Reflect.get(window, "editorReads")() as number)
    if (!fallback) expect(reads).toBe(0)
    const wide = await height()
    expect(wide).toBeGreaterThan(single)
    await draft.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(8, 14))
    await page.setViewportSize({ width: 320, height: 780 })
    await expect.poll(height).toBeGreaterThan(wide)
    await expect(draft).toHaveValue(text + "Thank you")
    await expect(draft).toBeFocused()
    await page.keyboard.insertText("THIS")
    await expect(draft).toHaveValue(text.slice(0, 8) + "THIS" + text.slice(14) + "Thank you")
    await draft.fill("多行草稿\n".repeat(60))
    await expect.poll(height).toBeLessThanOrEqual(210)
    await expect(button(page, "Send")).toBeInViewport()
    await draft.fill("Short")
    await expect.poll(height).toBe(single)
  })
})

test.describe("streaming and reopening team reports", () => {
  test.use({ viewport: { width: 360, height: 740 }, isMobile: true, hasTouch: true })
  test("a formatted paragraph under the reader stays mounted when later sections arrive", async ({ page }) => {
    const list = page.locator(".pt-transcript")
    const section = (title: string) => "**" + title + "** " + "A paragraph for review. ".repeat(60) + "\n\n"
    await append(page, section("Intro") + section("One") + section("Two") + section("Keep this heading"))
    const title = list.getByText("Keep this heading", { exact: true })
    await title.evaluate(el => el.scrollIntoView({ block: "center" }))
    await expect(button(page, "Jump to latest")).toBeInViewport()
    await expect(title).toBeInViewport()
    const original = await title.elementHandle()
    const y = (await title.boundingBox())!.y
    await append(page, section("Later details"))
    await expect(list.getByText("Later details", { exact: true })).toBeAttached()
    await frames(page)
    expect(await original!.evaluate(el => el.isConnected)).toBe(true)
    expect(Math.abs((await title.boundingBox())!.y - y)).toBeLessThan(3)
    await button(page, "Jump to latest").tap()
    await expect.poll(() => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)
  })

  for (const scroll of [false, true]) test("a reflow before a committed reply respects " +
    (scroll ? "an unreported reader scroll" : "a clamped bottom"), async ({ page }) => {
    // Layout, the history refresh and scroll notifications can all land
    // within one paint. Hold those notifications until the reply arrives.
    await page.addInitScript(() => {
      const waiting = () => document.documentElement.hasAttribute("data-hold-scroll")
      document.addEventListener("scroll", event => {
        if (waiting() && event.target instanceof Element && event.target.matches(".pt-transcript")) event.stopPropagation()
      }, true)
      const NativeObserver = window.ResizeObserver
      window.ResizeObserver = class extends NativeObserver {
        constructor(callback: ResizeObserverCallback) {
          super((entries, observer) => { if (!waiting()) callback(entries, observer) })
        }
      }
    })
    await page.reload()
    const list = page.locator(".pt-transcript")
    const thread = list.locator(".pt-thread")
    await thread.locator("article").last().waitFor()
    await thread.evaluate(node => {
      node.style.paddingBottom = "260px"
      const root = node.parentElement!
      root.scrollTop = root.scrollHeight
    })
    await frames(page)
    const initial = await list.evaluate(el => el.scrollTop)
    const moved = await list.evaluate((el, deliberate) => {
      document.documentElement.setAttribute("data-hold-scroll", "")
      el.querySelector<HTMLElement>(".pt-thread")!.style.paddingBottom = "10px"
      if (deliberate) el.scrollTop -= 210
      const y = el.scrollTop
      Reflect.get(window, "finishReply")("Extra lines for the reader.\n\n".repeat(48) + "Final paragraph")
      return y
    }, scroll)
    expect(initial - moved).toBeGreaterThan(200)
    await list.getByText("Final paragraph", { exact: true }).waitFor({ state: "attached" })
    await frames(page)
    await list.evaluate(el => {
      document.documentElement.removeAttribute("data-hold-scroll")
      el.dispatchEvent(new Event("scroll"))
    })
    await frames(page)
    if (scroll) {
      await expect(button(page, "Jump to latest")).toBeInViewport()
      expect(Math.abs(await list.evaluate(el => el.scrollTop) - moved)).toBeLessThan(3)
    } else {
      await expect(button(page, "Jump to latest")).toHaveCount(0)
      expect(await list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)
    }
  })

  test("typing through long paragraph reflow keeps the tail pinned until the reader moves away", async ({ page }) => {
    const list = page.locator(".pt-transcript")
    const draft = page.getByRole("textbox", { name: "Message", exact: true })
    const step = (i: number) => "### 第 " + i + " 步\n\n**Release " + i +
      "** Confirm the dates and check with operations. 今天更新后请确认。\n\n"
    await append(page, Array.from({ length: 860 }, (_, i) => step(i)).join(""))
    await expect(list.getByRole("heading", { name: "第 859 步" })).toBeInViewport()
    await draft.focus()
    const progress = page.evaluate(async chunks => {
      for (const chunk of chunks) {
        await new Promise(requestAnimationFrame)
        Reflect.get(window, "appendReply")(chunk)
        await new Promise(requestAnimationFrame)
      }
    }, Array.from({ length: 30 }, (_, i) => step(860 + i)))
    await draft.pressSequentially("Confirm plans", { delay: 20 })
    await progress
    await frames(page)
    await expect(draft).toHaveValue("Confirm plans")
    expect(await list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(3)
    const earlier = list.getByText("Question 43", { exact: true })
    await earlier.evaluate(node => node.scrollIntoView({ block: "center" }))
    await frames(page)
    await expect(button(page, "Jump to latest")).toBeInViewport()
    const y = (await earlier.boundingBox())!.y
    await append(page, step(890))
    await frames(page)
    expect(Math.abs((await earlier.boundingBox())!.y - y)).toBeLessThan(3)
    await button(page, "Jump to latest").tap()
    await expect(list.getByRole("heading", { name: "第 890 步" })).toBeInViewport()
  })

  test("a split table row preserves the selected cells, horizontal position and draft until the canonical reply arrives", async ({ page }) => {
    const prefix = "### Delivery\n\n" + table(120, "Project")
    const draft = page.getByRole("textbox", { name: "Message", exact: true })
    await draft.fill("Keep this draft")
    await append(page, prefix)
    const panel = page.locator('.pt-transcript [data-pi-part="table"]')
    const rows = panel.locator("tbody tr")
    await expect(rows).toHaveCount(120)
    await panel.evaluate(node => {
      node.scrollLeft = 68
      const range = document.createRange()
      range.selectNodeContents(node.querySelector("tbody tr:last-child td")!)
      getSelection()!.removeAllRanges()
      getSelection()!.addRange(range)
    })
    await append(page, "|")
    await frames(page)
    await expect(rows).toHaveCount(120)
    await append(page, " 新项目 | B")
    await expect(rows.last().locator("td")).toHaveText(["新项目", "B", "", ""])
    await append(page, "eta | 1024 | Done |\n")
    await expect(rows.last().locator("td")).toHaveText(["新项目", "Beta", "1024", "Done"])
    expect(await panel.evaluate(node => [node.scrollLeft, getSelection()?.toString()])).toEqual([68, "Project"])
    await expect(draft).toHaveValue("Keep this draft")
    await page.evaluate(body => Reflect.get(window, "finishReply")(body), prefix + "| Confirmed | Beta | 1024 | **Verified** |\n")
    await expect(rows.last().locator("strong")).toHaveText("Verified")
    await expect(rows).toHaveCount(121)
    await expect(draft).toHaveValue("Keep this draft")
  })

  test("table-shaped text inside a code fence remains exact even when the last row is incomplete", async ({ page }) => {
    const body = table(100, "Project") + "| Incomplete | 处理"
    await append(page, "~~~text\n" + body)
    await button(page, "Expand code").click()
    const code = page.locator('.pt-transcript [data-pi-part="code-block"] code')
    expect(await code.textContent()).toBe(body)
    await expect(page.locator(".pt-transcript table")).toHaveCount(0)
  })

  test("code choices stay with their fence and task as older and newer messages arrive", async ({ page }) => {
    const section = (name: string) => "~~~text\n" + Array.from({ length: 32 }, (_, i) => name + " " + i).join("\n")
    const initial = section("First") + "\n~~~\n\nAnother example\n\n" + section("Second")
    await append(page, initial)
    const panes = page.locator('[data-pi-part="code-block"]')
    const first = panes.nth(0), second = panes.nth(1)
    await first.getByRole("button", { name: "Expand code" }).tap()
    await first.getByRole("button", { name: "Collapse code" }).tap()
    await second.getByRole("button", { name: "Expand code" }).tap()
    await page.evaluate(body => Reflect.get(window, "finishReply")(body), initial + "\n~~~\n\nDone")
    await expect(page.locator(".pt-transcript")).toContainText("Done")
    await expect(first).not.toContainText("First 31")
    await expect(second).toContainText("Second 31")
    await button(page, "Earlier messages").tap()
    await expect(page.locator('.pt-thread article[data-team-message="1"]')).toHaveCount(1)
    await append(page, initial)
    await expect(panes).toHaveCount(4)
    await expect(second).toContainText("Second 31")
    await expect(panes.last()).not.toContainText("Second 31")
    const previous = second.locator("code")
    await previous.evaluate(el => {
      const text = el.firstChild as Text
      getSelection()!.setBaseAndExtent(text, 0, text, 8)
    })
    await append(page, "\n~~~\n\nNext answer")
    await expect(page.locator(".pt-transcript")).toContainText("Next answer")
    expect(await previous.evaluate(el => {
      const selection = getSelection()!
      return el.contains(selection.anchorNode) && selection.toString() === "Second 0"
    })).toBe(true)
    const draft = page.getByRole("textbox", { name: "Message", exact: true })
    await draft.fill("Keep this draft")
    await draft.evaluate(el => (el as HTMLTextAreaElement).setSelectionRange(5, 9))
    await append(page, " continues")
    await expect(page.locator(".pt-transcript")).toContainText("Next answer continues")
    await expect(draft).toBeFocused()
    expect(await draft.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([5, 9])
    await button(page, "List").tap()
    await button(page, "Project notes").tap()
    await expect(panes).toHaveCount(0)
    await button(page, "List").tap()
    await button(page, "发布计划").tap()
    await expect(panes).toHaveCount(4)
    await expect(button(page, "Expand code")).toHaveCount(4)
  })

  test("selecting short live code pauses following without reselecting a corrected answer", async ({ page }) => {
    const initial = "~~~text\nWritten answer\nReady for review"
    await append(page, initial)
    const code = page.locator(".pt-transcript code")
    await expect(code).toContainText("Ready")
    const select = () => code.evaluate(el => {
      const text = el.firstChild as Text
      const offset = text.data.indexOf("Ready")
      getSelection()!.setBaseAndExtent(text, offset, text, offset + 5)
    })
    const latest = button(page, "Jump to latest")
    await select()
    await expect(latest).toBeVisible()
    await latest.tap()
    await expect(latest).toHaveCount(0)
    await select()
    await expect(latest).toBeVisible()
    const top = (await code.boundingBox())!.y
    await append(page, "\n~~~\n\n" + "More detail. ".repeat(220))
    await expect(page.locator(".pt-transcript")).toContainText("More detail.")
    await frames(page)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Ready")
    expect(Math.abs((await code.boundingBox())!.y - top)).toBeLessThan(3)
    await page.evaluate(() => Reflect.get(window, "finishReply")("~~~text\nWritten answer\nFixed for review\n~~~"))
    await expect(code).toContainText("Fixed")
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("")
  })

  test("offscreen reports stay searchable, preserve selection and keep page boundaries while scrolling", async ({ page }) => {
    await button(page, "List").tap()
    const bodies = Array.from({ length: 100 }, (_, i) => table(34, "Report " + (2 * i + 2)))
    bodies[84] = "~~~text\n" + table(34, "Codes") + "~~~"
    await page.evaluate(replies => Reflect.get(window, "installReplies")(replies), bodies)
    await button(page, "发布计划").tap()
    const list = page.locator(".pt-transcript")
    await expect(list.locator("article")).toHaveCount(40)
    await expect(button(page, "Copy code")).toHaveCount(1)
    const selected = list.locator('article[data-team-message="164"]')
    const source = selected.locator(".pi-reply-source")
    await expect(source).toContainText("Report 164")
    expect(await list.locator("table").count()).toBeLessThan(8)
    expect(await page.evaluate(() => {
      if (!Reflect.get(window, "find").call(window, "Report 164", true, false, true)) return false
      getSelection()?.anchorNode?.parentElement?.scrollIntoView({ block: "center" })
      return true
    })).toBe(true)
    await frames(page)
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("Report 164")
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(selected.locator("tbody tr")).toHaveCount(34)
    const scroller = selected.locator('[data-pi-part="table"]')
    await scroller.evaluate(node => { node.scrollLeft = 68 })
    await button(page, "Jump to latest").click()
    await frames(page)
    await scroller.scrollIntoViewIfNeeded()
    await frames(page)
    expect(await scroller.evaluate(node => node.scrollLeft)).toBe(68)
    for (let n = 0; n < 4; n++) {
      await list.evaluate(node => { node.scrollTop = 0 })
      await frames(page)
      const first = list.locator("article").first()
      const id = await first.getAttribute("data-team-message")
      const y = (await first.boundingBox())!.y
      await button(page, "Earlier messages").tap()
      await expect(first).not.toHaveAttribute("data-team-message", id!)
      await frames(page)
      const stayed = list.locator('article[data-team-message="' + id + '"]')
      expect(Math.abs((await stayed.boundingBox())!.y - y)).toBeLessThan(3)
    }
    expect(await list.locator("table").count()).toBeLessThan(30)
    expect(await page.evaluate(() => Reflect.get(window, "historyReads"))).toEqual(["plans", "plans", ...Array(4).fill("earlier")])
    await button(page, "Search messages").tap()
    const input = page.getByRole("searchbox", { name: "Search messages" })
    await input.fill("Report 164")
    await input.press("Enter")
    await page.locator(".pt-search-hit").tap()
    await expect(selected.locator("mark")).toBeInViewport()
    await button(page, "Show formatted message").tap()
    await expect(selected.locator("tbody tr").first()).toBeInViewport()
  })
})

for (const width of [360, 1366]) test("Tab finds the first horizontally scrollable report at width " + width, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 })
  await button(page, "List").click()
  await page.evaluate(body => Reflect.get(window, "installReplies")(Array(20).fill(body)), table(34, "Report"))
  await button(page, "发布计划").click()
  const list = page.locator(".pt-transcript")
  await expect(list.locator("article")).toHaveCount(40)
  await list.focus()
  await page.keyboard.press("Tab")
  if (width === 360) {
    const first = list.locator('article[data-team-message="2"] [data-pi-part="table"]')
    await expect(first).toBeFocused()
    await page.keyboard.press("ArrowRight")
    await expect.poll(() => first.evaluate(node => node.scrollLeft)).toBeGreaterThan(0)
  } else {
    await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeFocused()
  }
})
