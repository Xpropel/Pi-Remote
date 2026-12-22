import { expect, test, type Page } from "@playwright/test"

const header = '[data-pi-topbar="phone-chat"]'
const body = '.pm-session-host [data-pi-phone-body]'
const scroller = body + ' > [data-pi-scroller]'

async function openConversation(page: Page, theme: "light" | "dark", native: boolean) {
  await page.addInitScript(({ native, theme }) => {
    if (native) {
      Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    }
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme }))
    sessionStorage.setItem("pi_room", "weekly")
  }, { native, theme })
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const { type, id, room } = JSON.parse(String(raw))
      if (type === "auth") {
        send({
          type: "auth_result", ok: true, proto: 4, accountId: "admin", caps: ["err.v4", "sync.v3", "device.token"],
          devices: [{ id: "home", name: "Laptop", online: true, platform: "linux" }],
          rooms: [{ id: "weekly", name: "Weekly report", label: "Weekly report", cwd: "/reports", online: true, deviceId: "home" }],
        })
      } else if (type === "get_sessions") {
        send({ type: "session_list", id, deviceId: "home", sessions: [] })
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
    const opacity = () => page.locator(body).evaluate(el => Number(getComputedStyle(el, "::after").opacity))
    const scrollTo = (top: number) => list.evaluate((el, y) => { el.scrollTop = y }, top)
    await list.dispatchEvent("touchstart")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    const top = await page.locator(header).boundingBox()
    const first = page.getByText("Message 0", { exact: true })
    expect((await first.boundingBox())!.y).toBeGreaterThanOrEqual(top!.y + top!.height)
    const dock = await page.locator("[data-pi-dock]").boundingBox()
    await scrollTo(18)
    await expect.poll(opacity).toBeCloseTo(0.5, 1)
    await scrollTo(46)
    await expect.poll(opacity).toBe(1)
    expect((await first.boundingBox())!.y).toBeLessThan(top!.y + top!.height)
    expect(await page.locator(header).boundingBox()).toEqual(top)
    expect(await page.locator("[data-pi-dock]").boundingBox()).toEqual(dock)
    expect(await page.locator(body).evaluate(el => getComputedStyle(el, "::after").pointerEvents)).toBe("none")
    await scrollTo(0)
    await expect.poll(opacity).toBe(0)
    await page.locator("[data-pi-session-more]").click()
    await expect(page.getByRole("dialog").first()).toBeVisible()
  })
}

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
