import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { expect, test, type Page } from "@playwright/test"

const header = '[data-pi-topbar="phone-chat"]'
const body = '.pm-session-host [data-pi-phone-body]'
const scroller = body + ' > [data-pi-scroller]'

async function connectToList(page: Page, theme: "light" | "dark", native: boolean, mobileNav: "list" | "drawer" = "list") {
  await page.addInitScript(({ native, theme, mobileNav }) => {
    if (native) {
      Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    }
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme, mobileNav }))
    sessionStorage.setItem("pi_room", "weekly")
  }, { native, theme, mobileNav })
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, id, room } = frame
      if (type === "auth") {
        send({
          ...viewerHello, caps: ["err.v5", "sync.v3", "device.token"],
          devices: [{ ...historyGrant, id: "home", name: "Laptop", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: "weekly", busy: false, accountId: "admin", name: "Weekly report", label: "Weekly report", cwd: "/reports", online: true, deviceId: "home" }],
        })
      } else if (type === "query") {
        send(emptyData(frame))
      } else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({
          type: "snapshot", room, rev: "initial", seq: 0, busy: false,
          messages: Array.from({ length: 30 }, (_, n) => ({
            role: n % 2 ? "assistant" : "user", content: "Message " + n, timestamp: Date.now() - 60000 + n * 1000,
          })),
        })
      } else if (type === "command") {
        send({ type: "ack", room, id, ok: true, data: { settings: {}, available: [] } })
      } else if (type === "ping") send({ type: "pong" })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(page.locator('[data-pi-row-key="weekly"]').first()).toBeVisible()
}

async function openConversation(page: Page, theme: "light" | "dark", native: boolean) {
  await connectToList(page, theme, native)
  await page.locator('[data-pi-row-key="weekly"]').first().click()
  await expect(page.locator(header)).toBeVisible()
  await expect(page.getByText("Message 0", { exact: true })).toBeAttached()
  // Finish the horizontal page entrance before comparing the dock's bounds.
  await page.locator(".pm-session-host").evaluate(async el => {
    await Promise.all(el.getAnimations().map(animation => animation.finished))
  })
  await expect(page.locator("html")).toHaveAttribute("data-pi-platform", native ? "android" : "web")
}

test.use({ hasTouch: true, viewport: { width: 390, height: 844 } })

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
