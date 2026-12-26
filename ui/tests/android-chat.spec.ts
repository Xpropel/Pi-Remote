import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"

const header = '[data-pi-topbar="phone-chat"]'
const body = '.pm-session-host [data-pi-phone-body]'
const scroller = body + ' > [data-pi-scroller]'

async function connectToList(
  page: Page,
  theme: "light" | "dark",
  native: boolean,
  mobileNav: "list" | "drawer" = "list",
  history?: ReturnType<typeof historyFixture>,
) {
  await page.addInitScript(({ native, theme, mobileNav }) => {
    if (native) {
      Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    }
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme, mobileNav }))
    sessionStorage.setItem("pi_room", "weekly")
  }, { native, theme, mobileNav })
  const sends: { message: string; cid: string }[] = []
  let connection!: WebSocketRoute
  let closed = false
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    if (closed) return
    connection = ws
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, id, room } = frame
      if (type === "auth") {
        send({
          ...viewerHello, caps: ["err.v5", "sync.v3", "device.token", "msg.cid"],
          devices: [{ ...historyGrant, id: "home", name: "Laptop", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: "weekly", busy: false, accountId: "admin", name: "Weekly report", label: "Weekly report", cwd: "/reports", online: true, deviceId: "home" }],
        })
      } else if (type === "query") {
        send(emptyData(frame))
      } else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({
          type: "snapshot", room, rev: "initial", seq: 0, busy: false,
          truncated: history?.truncated,
          messages: history?.snapshot() ?? Array.from({ length: 30 }, (_, n) => ({
            role: n % 2 ? "assistant" : "user", content: "Message " + n, timestamp: Date.now() - 60000 + n * 1000,
          })),
        })
      } else if (type === "command") {
        if (["prompt", "follow_up", "steer"].includes(frame.command)) {
          sends.push({ message: frame.args.message, cid: frame.args.cid })
          send({ type: "ack", room, id, ok: true, data: { disposition: "queued" } })
          return
        }
        const data = frame.command === "get_entries" && history ? history.read(frame.args) : { settings: {}, available: [] }
        send({ type: "ack", room, id, ok: true, data })
      } else if (type === "ping") send({ type: "pong" })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(page.locator('[data-pi-row-key="weekly"]').first()).toBeVisible()
  let seq = 0
  return {
    sends,
    close: () => { closed = true; return connection.close() },
    event: (event: object) => connection.send(JSON.stringify({ type: "room_event", room: "weekly", rev: "initial", seq: ++seq, event })),
  }
}

async function openConversation(page: Page, theme: "light" | "dark", native: boolean) {
  const host = await connectToList(page, theme, native)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.locator(header)).toBeVisible()
  await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
  // Finish the horizontal page entrance before comparing the dock's bounds.
  await page.locator(".pm-session-host").evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished))
  })
  await expect(page.locator("html")).toHaveAttribute("data-pi-platform", native ? "android" : "web")
  return host
}

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

test("Android reconnect keeps the notice below the controls", async ({ page }) => {
  const relay = await openConversation(page, "dark", true)
  const bar = page.locator(header)
  await expect(bar).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  const before = await bar.boundingBox()
  await relay.close()
  const status = page.locator(".pm-session-host [data-pi-status-line]")
  await expect(status).toBeVisible()
  await expect(bar).toHaveCSS("background-color", "rgb(17, 17, 17)")
  expect(await bar.boundingBox()).toEqual(before)
  const banner = await status.boundingBox()
  expect(banner!.y).toBeGreaterThanOrEqual(before!.y + before!.height)
  expect((await page.locator(scroller).boundingBox())!.y).toBeGreaterThanOrEqual(banner!.y + banner!.height)
})

for (const theme of ["dark", "light"] as const) {
  test("Android chat fades under fixed controls and clears at the first message in " + theme, async ({ page }) => {
    await openConversation(page, theme, true)
    const list = page.locator(scroller)
    const fadeStyle = () => page.locator(body).evaluate(el => {
      const s = getComputedStyle(el, "::after")
      return { opacity: Number(s.opacity), bg: s.backgroundColor, pointerEvents: s.pointerEvents }
    })
    const opacity = async () => (await fadeStyle()).opacity
    const scrollTo = (top: number) => list.evaluate((el, y) => { el.scrollTop = y }, top)
    await list.dispatchEvent("touchstart")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    expect((await fadeStyle()).bg).toBe(theme === "dark" ? "rgb(17, 17, 17)" : "rgb(245, 246, 248)")
    const pill = await page.locator(header + " .pm-topbar-heading").evaluate(el => {
      const s = getComputedStyle(el)
      return { borderRadius: s.borderRadius, bg: s.backgroundColor }
    })
    expect(pill.borderRadius).toBe("999px")
    expect(pill.bg).not.toBe("rgba(0, 0, 0, 0)")
    const top = await page.locator(header).boundingBox()
    const first = page.getByText("Message 0", { exact: true })
    expect((await first.boundingBox())!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    const dockEl = page.locator("[data-pi-dock]")
    const dock = await dockEl.boundingBox()
    expect(dock!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    expect(dock!.y + dock!.height).toBeLessThanOrEqual(844)
    await expect(dockEl.locator('[data-slot="pi-follow-up-composer"]')).toBeVisible()
    await scrollTo(18)
    await expect.poll(opacity).toBeCloseTo(0.5, 1)
    await scrollTo(36)
    await expect.poll(opacity).toBe(1)
    await scrollTo(46)
    await expect.poll(opacity).toBe(1)
    expect((await first.boundingBox())!.y).toBeLessThan(top!.y + top!.height)
    expect(await page.locator(header).boundingBox()).toEqual(top)
    expect(await dockEl.boundingBox()).toEqual(dock)
    expect((await fadeStyle()).pointerEvents).toBe("none")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    await page.locator("[data-pi-session-more]").click()
    const sessionDialog = page.getByRole("dialog").first()
    await expect(sessionDialog).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sessionDialog).toBeHidden()
  })
}

for (const native of [false, true]) {
  test((native ? "Android" : "mobile web") + " honors the saved drawer preference in a live chat", async ({ page }) => {
    await connectToList(page, "dark", native, "drawer")
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    const toggle = page.getByRole("button", { name: /Open sidebar/ })
    await toggle.click()
    const sidebar = page.getByRole("dialog", { name: "Sidebar" })
    await expect(sidebar).toBeVisible()
    await expect(sidebar.locator('[data-pi-row-key="weekly"]')).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(sidebar).toBeHidden()
    await expect(toggle).toBeVisible()
  })
}

test("Android long-press menu opens on the session list and closes with Escape", async ({ page }) => {
  await connectToList(page, "dark", true)
  const row = page.locator('[data-pi-row-key="weekly"]').first()
  await row.dispatchEvent("contextmenu")
  const card = page.locator('.pm-longpress-card[role="dialog"]')
  await expect(card).toBeVisible()
  await expect(card.getByRole("button", { name: "Pin", exact: true })).toBeVisible()
  await expect(card.getByRole("button", { name: "Archive", exact: true })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(card).toBeHidden()
})

test("the Android overlay does not change the mobile web conversation", async ({ page }) => {
  await openConversation(page, "light", false)
  const top = await page.locator(header).boundingBox()
  expect((await page.locator(scroller).boundingBox())!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
})

test("reduced motion keeps the Android fade inside the header without animating", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await openConversation(page, "dark", true)
  const top = await page.locator(header).boundingBox()
  for (const offset of [0, 100]) {
    await page.locator(scroller).evaluate((el, y) => { el.scrollTop = y }, offset)
    const mask = await page.locator(body).evaluate(el => {
      const style = getComputedStyle(el, "::after")
      return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage }
    })
    expect(mask.height).toBe(top!.height)
    expect(mask.opacity).toBe("1")
    expect(mask.animation).toBe("none")
    expect(mask.image).toContain("linear-gradient")
  }
})

test("in-app reduced motion attribute disables the scroll-linked Android fade", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await openConversation(page, "light", true)
  await page.locator("html").evaluate(el => el.setAttribute("data-pi-reduced-motion", "on"))
  const top = await page.locator(header).boundingBox()
  await page.locator(scroller).evaluate(el => { el.scrollTop = 0 })
  const mask = await page.locator(body).evaluate(el => {
    const style = getComputedStyle(el, "::after")
    return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage }
  })
  expect(mask.height).toBe(top!.height)
  expect(mask.opacity).toBe("1")
  expect(mask.animation).toBe("none")
  expect(mask.image).toContain("linear-gradient")
})

test("older WebView fallback keeps a static header fade and pill rounding without scroll-timeline or corner-shape", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" })
  await openConversation(page, "dark", true)
  const removed = await page.evaluate(() => {
    let supportsRulesRemoved = 0
    let cornerShapesRemoved = 0
    const walk = (container: CSSStyleSheet | CSSGroupingRule) => {
      const rules = container.cssRules
      for (let i = rules.length - 1; i >= 0; i--) {
        const rule = rules[i]
        if (rule instanceof CSSSupportsRule && rule.conditionText.includes("timeline-scope") && rule.conditionText.includes("animation-range")) {
          if (rule.cssText.includes("--pm-chat-scroll") && rule.cssText.includes("0px 36px")) {
            container.deleteRule(i)
            supportsRulesRemoved += 1
            continue
          }
        }
        if (rule instanceof CSSStyleRule && rule.selectorText.includes(".pm-topbar-heading") && rule.style.getPropertyValue("corner-shape")) {
          rule.style.removeProperty("corner-shape")
          cornerShapesRemoved += 1
        }
        if ("cssRules" in rule && rule instanceof CSSGroupingRule) walk(rule)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      walk(sheet)
    }
    return { supportsRulesRemoved, cornerShapesRemoved }
  })
  expect(removed.supportsRulesRemoved).toBeGreaterThanOrEqual(1)
  const pillRadius = await page.locator(header + " .pm-topbar-heading").evaluate(el => getComputedStyle(el).borderRadius)
  expect(pillRadius).toBe("999px")
  const top = await page.locator(header).boundingBox()
  for (const offset of [0, 18, 100]) {
    await page.locator(scroller).evaluate((el, y) => { el.scrollTop = y }, offset)
    const mask = await page.locator(body).evaluate(el => {
      const style = getComputedStyle(el, "::after")
      return { height: parseFloat(style.height), opacity: style.opacity, animation: style.animationName, image: style.maskImage, pointerEvents: style.pointerEvents }
    })
    expect(mask.height).toBe(top!.height)
    expect(mask.opacity).toBe("1")
    expect(mask.animation).toBe("none")
    expect(mask.image).toContain("linear-gradient")
    expect(mask.pointerEvents).toBe("none")
  }
})


for (const fallback of [false, true]) {
  test((fallback ? "WebView fallback" : "Native textarea sizing") + " keeps a draft, caret and bounded height across phone and desktop", async ({ page }) => {
    if (fallback) await page.addInitScript(() => {
      const supports = CSS.supports.bind(CSS)
      CSS.supports = (...args: [string, string]) => args[0] === "field-sizing" ? false : supports(...args)
    })
    await openConversation(page, "light", false)
    const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible').first()
    const height = () => editor.evaluate(node => node.getBoundingClientRect().height)
    const long = "Line of text ".repeat(8) + "\n" + "A long draft. ".repeat(120)
    await editor.fill("Short")
    const one = await height()
    await editor.fill("First\nSecond\nThird")
    await expect.poll(height).toBeGreaterThan(one * 2)
    await editor.fill(long)
    await expect.poll(height).toBe(132)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue(long)
    await page.setViewportSize({ width: 1390, height: 860 })
    await expect(page.locator("[data-pi-sidebar]:visible")).toBeVisible()
    await expect(editor).toHaveValue(long)
    await expect.poll(height).toBe(200)
    await editor.fill("x")
    await expect.poll(height).toBeLessThan(55)
    await editor.fill("A long single line ".repeat(16))
    await expect(page.locator('[data-slot="pi-composer-top"]:visible')).toBeVisible()
    await editor.press("End")
    await editor.press("Z")
    await expect(editor).toHaveValue("A long single line ".repeat(16) + "Z")
    await editor.fill("Brief")
    await expect(page.locator('[data-slot="pi-composer-top"]:visible')).toHaveCount(0)
    await expect(editor).toBeFocused()
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator(".pm-list-page:visible, .pm-session-host:visible").first()).toBeVisible()
    if (!(await editor.count())) await page.locator('[data-pi-row-key="weekly"]').first().click()
    await expect(editor).toHaveValue("Brief")
    await expect.poll(height).toBe(one)
  })
}

for (const native of [true, false]) {
  test((native ? "Android" : "Mobile web") + " can read, search and select earlier sections while a report streams", async ({ page }) => {
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.name))
    const { event } = await openConversation(page, "light", native)
    const list = page.locator(scroller)
    const reading = () => list.evaluate(async el => {
      // Allow the intersection observer to prepare the visible sections.
      for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame)
      const { top, bottom } = el.getBoundingClientRect()
      const headings = Array.from(el.querySelectorAll("h4"))
      const first = headings.find(node => {
        const rect = node.getBoundingClientRect()
        return rect.top > top + 82 && rect.bottom < bottom - 45
      })
      return {
        gap: el.scrollHeight - el.scrollTop - el.clientHeight,
        title: first?.textContent, y: first?.getBoundingClientRect().top,
        rendered: headings.length,
      }
    })
    const base = { role: "assistant", timestamp: Date.now(), content: [], provider: "local", model: "test" }
    const update = (fields: object) => event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
    event({ type: "agent_start" })
    event({ type: "message_start", message: base })
    update({ type: "text_start" })
    let content = ""
    const append = async (from: number, to: number) => {
      let delta = ""
      for (let i = from; i < to; i++) {
        const n = String(i).padStart(4, "0")
        delta += "### Report " + n + "\n\n**Details " + n + "** The current report was sent. 工作记录已保存。💬\n\n"
      }
      update({ type: "text_delta", delta })
      content += delta
      await expect(list.getByRole("heading", { name: "Report " + String(to - 1).padStart(4, "0") })).toHaveCount(1)
    }
    await append(0, 130)
    await expect.poll(async () => (await reading()).gap).toBeLessThan(3)
    await append(130, 670)
    const tail = await reading()
    expect(tail.gap).toBeLessThan(3)
    expect(tail.rendered).toBeLessThan(100)

    // Only one case has a touch event. Browser find, keyboard and assistive
    // scrolling must also be able to move away from the newest paragraph.
    if (!native) await list.dispatchEvent("touchstart")
    await list.evaluate(el => { el.scrollTop = el.scrollHeight * 0.72 })
    await expect(list.locator('[data-pi-stick="free"]')).toBeAttached()
    const anchor = await reading()
    expect(anchor.title).toBeTruthy()
    const input = page.locator('textarea[data-cw-id="pi-composer-input"]')
    await input.fill("Keep me")
    await append(670, 1050)
    const verifyPosition = async () => {
      const visible = await reading()
      expect(visible.title).toBe(anchor.title)
      expect(Math.abs(visible.y! - anchor.y!)).toBeLessThan(3)
    }
    await verifyPosition()
    content += "Report saved."
    update({ type: "text_end", content })
    event({ type: "message_end", message: { ...base, content: [{ type: "text", text: content }], stopReason: "stop" } })
    event({ type: "agent_end" })
    await expect(list.getByText("Report saved.", { exact: true })).toBeAttached()
    await verifyPosition()
    await expect(input).toHaveValue("Keep me")
    expect(await list.evaluate(el => {
      const all = Array.from(el.textContent!.matchAll(/Report (\d{4})/g), m => Number(m[1]))
      return all.length === 1050 && all.every((n, i) => n === i)
    })).toBe(true)

    const query = "Report 0090"
    expect(await page.evaluate(q => {
      const browser = window as Window & { find: (s: string, matchCase: boolean, backwards: boolean, wrap: boolean) => boolean }
      if (!browser.find(q, true, false, true)) return false
      getSelection()?.anchorNode?.parentElement?.scrollIntoView({ block: "center" })
      return true
    }, query)).toBe(true)
    await reading()
    expect(await page.evaluate(() => getSelection()?.toString())).toBe(query)
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(list.getByRole("heading", { name: query })).toHaveCount(1)
    await list.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect.poll(async () => (await reading()).gap).toBeLessThan(3)
    await expect(list.getByText("Report saved.", { exact: true })).toBeInViewport()
    expect(errors).toEqual([])
  })
}

for (const width of [390, 1440]) {
  test("a continuous reply stays pinned when earlier paragraphs change height at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const { event } = await connectToList(page, "light", width === 390)
    await page.locator('[data-pi-row-key="weekly"]').first().click()
    await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
    const list = page.locator('[data-pi-part="transcript"]:visible').first()
    await expect(list).toHaveAttribute("data-pi-stick", "bottom")
    const lostPin = await list.evaluateHandle(el => {
      let detached = false
      const observer = new MutationObserver(() => {
        if (el.getAttribute("data-pi-stick") === "free") detached = true
      })
      observer.observe(el, { attributes: true, attributeFilter: ["data-pi-stick"] })
      return () => { observer.disconnect(); return detached }
    })
    const base = { role: "assistant", timestamp: Date.now(), content: [], provider: "local", model: "test" }
    const update = (fields: object) => event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, ...fields } })
    event({ type: "agent_start" })
    event({ type: "message_start", message: base })
    update({ type: "text_start" })
    let content = ""
    for (let i = 0; i < 32; i++) {
      const delta = Array.from({ length: 24 }, (_, j) =>
        "**Line " + (i * 24 + j) + "**. This report covers the current project and its next steps. 工作进度已更新。\n\n").join("")
      content += delta
      update({ type: "text_delta", delta })
      // Synchronize to the actual render, not to the speed of the test server.
      await page.waitForFunction(n => document.body.textContent?.includes("Line " + n), i * 24 + 23)
    }
    content += "Ready to review."
    update({ type: "text_end", content })
    event({ type: "message_end", message: { ...base, content: [{ type: "text", text: content }], stopReason: "stop" } })
    event({ type: "agent_end" })
    await expect(list.getByText("Ready to review.", { exact: true })).toBeInViewport()
    expect(await lostPin.evaluate(read => read())).toBe(false)
    await lostPin.dispose()
    const numbers = await list.evaluate(el => Array.from(el.textContent!.matchAll(/Line (\d+)/g), m => Number(m[1])))
    expect(numbers).toHaveLength(768)
    expect(numbers.every((n, i) => n === i)).toBe(true)
  })
}

type HistoryRequest = {
  view: string
  sessionId: string
  limit: number
  beforeEntryId?: string
  head?: { kind: string; timestamp?: number; text: string }[]
}

function historyFixture(count: number, initial: number, options: { largeTools?: boolean; staleOnce?: boolean } = {}) {
  const calls: HistoryRequest[] = []
  const entries: { type: "message"; id: string; parentId: string | null; message: { timestamp: number } }[] = []
  const add = (item: object) => {
    const index = entries.length
    entries.push({
      id: "m" + index, parentId: entries.at(-1)?.id ?? null, type: "message",
      message: { ...item, timestamp: 1700000000000 + index * 1000 },
    })
  }
  for (let i = 0; i < count; i++) {
    add({ role: "user", content: "Record " + i })
    if (options.largeTools) {
      add({ role: "assistant", content: [
        { type: "text", text: "Note " + i },
        { type: "toolCall", name: "read", id: "read-" + i, arguments: { path: "note-" + i + ".md" } },
      ] })
      add({ role: "toolResult", toolName: "read", toolCallId: "read-" + i, content: "a".repeat(130 * 1024) })
    }
  }
  let subscriptions = 0
  return {
    calls,
    truncated: initial < count,
    subscriptions: () => subscriptions,
    snapshot: () => {
      subscriptions++
      return entries.slice(-initial * (options.largeTools ? 3 : 1)).map(e => e.message)
    },
    read(args: HistoryRequest) {
      calls.push(args)
      const stop = entries.findIndex(e => args.beforeEntryId ? e.id === args.beforeEntryId : e.message.timestamp === args.head?.[0].timestamp)
      if (stop < 0) return null
      const anchor = entries[stop]
      const start = Math.max(0, stop - args.limit)
      const rows = entries.slice(start, stop)
      return {
        view: "history", sessionId: "weekly", beforeEntryId: anchor.id, oldestEntryId: rows[0]?.id ?? null,
        anchorParentId: options.staleOnce && calls.length === 1 ? "different-parent" : anchor.parentId,
        entries: rows, limited: start > 0, reachedRoot: start === 0,
      }
    },
  }
}

async function readHistory(page: Page, history: ReturnType<typeof historyFixture>, latest: number) {
  const host = await connectToList(page, "light", true, "list", history)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  const list = page.locator(scroller)
  await expect(list.getByText("Record " + latest, { exact: true })).toBeAttached()
  await page.locator(".pm-session-host").evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished))
  })
  const move = async (tail = false) => {
    await list.dispatchEvent("touchstart")
    await list.evaluate((el, end) => { el.scrollTop = end ? el.scrollHeight : 0 }, tail)
  }
  const measure = () => list.evaluate(async el => {
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame)
    const rows = Array.from(el.querySelectorAll('[data-pi-part="user-turn"]'))
    const id = (row?: Element) => Number(row?.textContent?.match(/Record (\d+)/)?.[1])
    return {
      count: rows.length, first: id(rows[0]), last: id(rows.at(-1)),
      gap: el.scrollHeight - el.scrollTop - el.clientHeight,
    }
  })
  await move()
  const load = list.getByText("Load", { exact: true })
  return { list, move, measure, load, host }
}

test("earlier history keeps the reading position, uses local rows first, and only mounts one page", async ({ page }) => {
  const history = historyFixture(880, 500)
  const { list, move, measure, load } = await readHistory(page, history, 879)
  expect(await measure()).toMatchObject({ first: 580, last: 879, count: 300 })
  await expect(load).toHaveCount(0)
  await list.getByText("Show 200 earlier messages").click()
  await move()
  const before = await measure()
  expect(before.first).toBe(380)
  const anchor = list.getByText("Record 380", { exact: true })
  const y = (await anchor.boundingBox())!.y
  expect(history.calls).toEqual([])
  await load.click()
  await expect(list.getByText("Record 320", { exact: true })).toBeAttached()
  const older = await measure()
  expect(older.first).toBe(320)
  expect(Math.abs((await anchor.boundingBox())!.y - y)).toBeLessThan(3)
  expect(older.count).toBeLessThanOrEqual(336)
  expect(history.calls).toHaveLength(1)
  expect(history.calls[0]).toMatchObject({ view: "history", sessionId: "weekly", limit: 60 })
  expect(history.calls[0].head?.[0]).toEqual({ kind: "user", text: "Record 380", timestamp: 1700000380000 })
  await move()
  await load.click()
  await expect(list.getByText("Record 260", { exact: true })).toBeAttached()
  expect(history.calls[1]).toEqual({ view: "history", sessionId: "weekly", limit: 60, beforeEntryId: "m320" })
  await move(true)
  await list.getByText(/^Show \d+ newer messages/).click()
  expect((await measure()).last).toBe(879)
  await move()
  await list.getByText(/^Show \d+ earlier messages/).click()
  await page.getByRole("button", { name: "Scroll to bottom" }).first().click()
  const latest = await measure()
  expect(latest.last).toBe(879)
  expect(latest.gap).toBeLessThan(3)
  expect(history.calls).toHaveLength(2)
})

test("earlier history is recoverable after a complete snapshot evicts large tool results locally", async ({ page }) => {
  const history = historyFixture(36, 36, { largeTools: true })
  const { list, measure, load } = await readHistory(page, history, 35)
  expect((await measure()).first).toBeGreaterThan(0)
  await load.click()
  await expect(list.getByText("Reached the beginning of the session")).toBeVisible()
  expect(await measure()).toMatchObject({ first: 0, last: 35, count: 36 })
  expect(history.calls).toHaveLength(1)
})

test("a mismatched history page is discarded and a refresh requests a new snapshot without sending the draft", async ({ page }) => {
  const history = historyFixture(50, 25, { staleOnce: true })
  const { list, measure, load, host } = await readHistory(page, history, 49)
  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Keep this for later")
  const subscriptions = history.subscriptions()
  await load.click()
  await expect(list.getByText(/Earlier messages no longer match/)).toBeVisible()
  expect(await measure()).toMatchObject({ first: 25, count: 25 })
  await list.getByText("Refresh", { exact: true }).click()
  await expect.poll(history.subscriptions).toBeGreaterThan(subscriptions)
  await expect(load).toBeVisible()
  expect(history.calls).toHaveLength(1)
  await expect(editor).toHaveValue("Keep this for later")
  expect(host.sends).toEqual([])
  await load.click()
  await expect(list.getByText("Record 0", { exact: true })).toBeAttached()
  expect(await measure()).toMatchObject({ first: 0, last: 49, count: 50 })
  expect(history.calls).toHaveLength(2)
})

test("a send from an older page returns to the live turn while remote arrivals leave the reader in place", async ({ page }) => {
  const history = historyFixture(650, 650)
  const { list, measure, host } = await readHistory(page, history, 649)
  const transcript = list.locator('[data-pi-part="transcript"]')
  await list.getByText("Show 300 earlier messages").click()
  const before = await measure()
  expect(before.last).toBeLessThan(649)
  const reply = { role: "assistant", timestamp: 1700000649100, provider: "local", model: "test" }
  host.event({ type: "agent_start" })
  host.event({ type: "message_start", message: { ...reply, content: [] } })
  host.event({ type: "message_end", message: {
    ...reply, content: [{ type: "text", text: "Background reply" }], stopReason: "stop", durationMs: 2900,
  } })
  await expect(transcript).toHaveAttribute("data-pi-new-count", "1")
  expect(await measure()).toMatchObject({ first: before.first, last: before.last })
  await expect(list.getByText("Background reply")).toHaveCount(0)
  await expect(list.getByLabel("Working")).toHaveCount(0)
  await expect(list.getByRole("button", { name: "Regenerate" })).toHaveCount(0)

  const editor = page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
  await editor.fill("Keep working")
  await page.locator('[data-cw-id="pi-composer-send"]:visible').click()
  await expect.poll(() => host.sends.map(s => s.message)).toEqual(["Keep working"])
  await expect(list.getByText("Keep working", { exact: true })).toBeInViewport()
  await expect(list.getByText("Background reply", { exact: true })).toBeInViewport()
  await expect(transcript).toHaveAttribute("data-pi-new-count", "0")
  await expect(transcript).toHaveAttribute("data-pi-stick", "bottom")
  await expect(list.getByLabel("Working")).toBeInViewport()
  const priorTurn = list.locator('[data-pi-part="turn"]').filter({ hasText: "Background reply" })
  await expect(priorTurn.getByText(/Worked for/)).toHaveCount(0)
  host.event({ type: "remote_message_delivered", cid: host.sends[0].cid, at: Date.now() })
  host.event({ type: "agent_end" })
  await expect(priorTurn.getByText(/Worked for 3s/)).toBeInViewport()
  await expect(list.getByLabel("Working")).toHaveCount(0)
  expect((await measure()).gap).toBeLessThan(3)
  expect(history.calls).toHaveLength(0)
})
