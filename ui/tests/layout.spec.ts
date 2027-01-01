import { test, expect } from "@playwright/test"
import { browserFixture } from "./browserFixture"

browserFixture("layout.fixture.tsx")

for (const action of ["exit", "collapse", "blur", "cancel"]) {
  test("sidebar resize releases listeners and prior styles on " + action, async ({ page }) => {
    await page.goto("http://127.0.0.1/?sidebar")
    await page.evaluate(() => { Object.assign(document.body.style, { cursor: "help", userSelect: "text" }) })
    const separator = page.getByRole("separator")
    const box = (await separator.boundingBox())!
    await page.mouse.move(box.x + 1, box.y + 1)
    await page.mouse.down()
    await expect(separator).toHaveAttribute("data-dragging", "")
    await page.mouse.move(box.x + 41, box.y + 1)
    await expect(separator).toHaveAttribute("aria-valuenow", "310")
    await page.evaluate(action => {
      if (action === "blur") window.dispatchEvent(new Event("blur"))
      else if (action === "cancel") window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }))
      else document.getElementById(action)!.click()
    }, action)
    await expect(page.locator("[data-dragging]")).toHaveCount(0)
    expect(await page.evaluate(() => [document.body.style.cursor, document.body.style.userSelect])).toEqual(["help", "text"])
    await page.mouse.move(box.x + 60, box.y + 1)
    await page.mouse.up()
    expect(await page.evaluate(() => Reflect.get(window, "widths"))).toEqual([310])
  })
}

test("resize ignores foreign pointers and deduplicates repeated edge widths", async ({ page }) => {
  await page.goto("http://127.0.0.1/?sidebar")
  const handle = page.getByRole("separator")
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + 1, box.y + 1)
  await page.mouse.down()
  await page.evaluate(() => {
    window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 99, clientX: 20 }))
    window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 99 }))
  })
  await page.mouse.move(box.x + 201, box.y + 1)
  await page.mouse.move(box.x + 211, box.y + 1)
  await page.mouse.move(box.x + 51, box.y + 1)
  await page.mouse.up()
  await expect(handle).toHaveAttribute("aria-valuenow", "320")
  expect(await page.evaluate(() => Reflect.get(window, "widths"))).toEqual([360, 320])
  await handle.press("Home")
  await expect(handle).toHaveAttribute("aria-valuenow", "220")
  await handle.press("End")
  await expect(handle).toHaveAttribute("aria-valuenow", "360")
})

for (const mode of ["list", "drawer"]) {
  test(mode + " device menu opens from the keyboard and navigates choices without switching early", async ({ page }) => {
    await page.goto("http://127.0.0.1/?" + mode)
    const trigger = page.getByRole("button", { name: /Switch device/ })
    const desk = page.getByRole("menuitemradio", { name: /Desk/ })
    const office = page.getByRole("menuitemradio", { name: /Office/ })
    await trigger.press("ArrowUp")
    await expect(office).toBeFocused()
    await page.keyboard.press("ArrowDown")
    await expect(desk).toBeFocused()
    await page.keyboard.press("ArrowUp")
    await expect(office).toBeFocused()
    await page.keyboard.press("Home")
    await expect(desk).toBeFocused()
    await page.keyboard.press("End")
    await expect(office).toBeFocused()
    await expect(desk).toBeChecked()
    await expect(trigger).toHaveAccessibleName(/Desk/)
    await page.keyboard.press("Enter")
    await expect(trigger).toHaveAccessibleName(/Office/)
    await expect(trigger).toBeFocused()
    await page.keyboard.press("Space")
    await expect(office).toBeFocused()
    await expect(office).toBeChecked()
    await page.keyboard.press("Escape")
    await expect(trigger).toBeFocused()
    await trigger.press("ArrowDown")
    await expect(desk).toBeFocused()
    await page.keyboard.press("End")
    await page.keyboard.press("Tab")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(page.getByRole("button", { name: mode === "drawer" ? "New session" : "More", exact: true })).toBeFocused()
    if (mode === "drawer") await expect(page.getByRole("dialog", { name: "Sidebar" })).toBeVisible()
  })

  test(mode + " closes the device menu with Escape and returns focus to the trigger", async ({ page }) => {
    await page.goto("http://127.0.0.1/?" + mode)
    const trigger = page.getByRole("button", { name: /Switch device/ })
    await trigger.click()
    await expect(trigger).toHaveAttribute("aria-expanded", "true")
    await page.keyboard.press("Tab")
    await page.keyboard.press("Escape")
    await expect(trigger).toHaveAttribute("aria-expanded", "false")
    await expect(trigger).toBeFocused()
    await trigger.click()
    if (mode === "drawer") await page.getByRole("button", { name: "Close sidebar" }).click()
    else await page.locator("#exit").click()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "dismissals"))).toEqual([true, false, true, false])
    if (mode === "drawer") await expect(page.getByRole("dialog")).toHaveCount(0)
  })
}

test("a phone updates its viewport dimensions even when no input is focused", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("http://127.0.0.1/?viewport")
  const view = page.locator("#viewport")
  await expect(view).toHaveText("390-844-false-false-false")
  await page.setViewportSize({ width: 406, height: 610 })
  await expect(view).toHaveText("406-610-false-true-false")
  await page.setViewportSize({ width: 690, height: 390 })
  await expect(view).toHaveText("690-390-false-true-true")
})

test("an auto-focused field tracks the keyboard without mistaking pinch zoom for input", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("http://127.0.0.1/?viewport-auto")
  const view = page.locator("#viewport")
  await expect(page.getByLabel("Title")).toBeFocused()
  const scale = (value: number) => page.evaluate(value => {
    const viewport = window.visualViewport!
    Object.defineProperties(viewport, {
      scale: { value, configurable: true },
      height: { value: 422, configurable: true },
    })
    viewport.dispatchEvent(new Event("resize"))
    return new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  }, value)
  await scale(2)
  await expect(view).toHaveText("390-844-false-false-false")
  await scale(1)
  await expect(view).toHaveText("390-422-true-true-true")
  await page.locator("#exit").click()
  await expect(view).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => document.documentElement.style.getPropertyValue("--app-height"))).toBe("")
})

test("Android resize keeps the keyboard open across fields and releases it after dismissal", async ({ page }) => {
  await page.clock.install()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto("http://127.0.0.1/?viewport")
  const view = page.locator("#viewport")
  await page.getByLabel("Title").fill("New title")
  // Android's adjustResize shrinks the layout and visual viewports together.
  await page.setViewportSize({ width: 390, height: 466 })
  await expect(view).toHaveText("390-466-true-true-true")
  await page.getByLabel("Body").fill("Draft")
  await page.clock.runFor(250)
  await expect(view).toHaveText("390-466-true-true-true")
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(view).toHaveText("390-844-false-false-false")
  await expect(page.getByLabel("Body")).toBeFocused()
  await expect(page.getByLabel("Title")).toHaveValue("New title")
})

test("layout hysteresis survives a return into the same width band", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 850 })
  await page.goto("http://127.0.0.1/?metrics")
  for (const [width, expected] of [
    [640, "compact"], [712, "compact"], [716, "tablet-compact"], [700, "tablet-compact"], [683, "compact"],
    [1041, "tablet-regular"], [1012, "tablet-regular"], [1007, "tablet-compact"],
  ] as const) {
    await page.setViewportSize({ width, height: 850 })
    await expect(page.locator("#metrics")).toHaveText(width + "-" + expected)
  }
})

test("the dual-pane drawer never reopens on a round trip through another room, login or layout", async ({ page }) => {
  await page.goto("http://127.0.0.1/?dual")
  const drawer = page.getByRole("button", { name: "Drawer" })
  for (const context of ["layout", "room", "account"]) {
    await drawer.click()
    await expect(drawer).toHaveAttribute("aria-expanded", "true")
    for (let n = 0; n < 2; n++) {
      await page.getByText("Change " + context).click()
      await expect(drawer).toHaveAttribute("aria-expanded", "false")
    }
  }
})

test("settings scroll and Escape cancel a tooltip even before its hover delay", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?settings")
  const label = page.getByText("Details", { exact: true })
  const tooltip = page.getByRole("tooltip")
  for (const cancel of ["scroll", "escape", "show"]) {
    await label.dispatchEvent("mouseover")
    await page.clock.runFor(1400)
    await expect(tooltip).toHaveCount(0)
    if (cancel === "scroll") await page.evaluate(() => window.dispatchEvent(new Event("scroll")))
    if (cancel === "escape") await page.keyboard.press("Escape")
    await page.clock.runFor(200)
    if (cancel === "show") {
      await expect(tooltip).toHaveText("More information")
      await page.keyboard.press("Escape")
    }
    await expect(tooltip).toHaveCount(0)
    await label.dispatchEvent("mouseout")
  }
})

test("color picker restores keyboard focus and discards its menu when access changes", async ({ page }) => {
  await page.goto("http://127.0.0.1/?settings")
  const trigger = page.getByRole("button", { name: "Accent" })
  const menu = page.getByRole("radiogroup")
  await trigger.press("Enter")
  await expect(page.getByRole("radio", { name: "Blue" })).toBeFocused()
  await page.keyboard.press("ArrowRight")
  const green = page.getByRole("radio", { name: "Green" })
  await expect(green).toBeChecked()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await expect(menu).toHaveCount(0)
  await trigger.press("Space")
  await expect(green).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(trigger).toBeFocused()
  await trigger.click()
  const change = page.getByText("Change access")
  await change.evaluate((el: HTMLButtonElement) => el.click())
  await expect(trigger).toBeDisabled()
  await expect(menu).toHaveCount(0)
  await change.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await trigger.press("Enter")
  await page.keyboard.press("Tab")
  await expect(page.getByText("Next", { exact: true })).toBeFocused()
  await expect(menu).toHaveCount(0)
})

test("kit exports retain suggestion sets, status markers, selection, icons and inline syntax marks", async ({ page }) => {
  await page.goto("http://127.0.0.1/?kit")
  const rows = page.locator('[data-slot="suggestion-pills"]')
  await expect(rows).toHaveCount(2)
  await expect(rows.first()).toContainText("Set up Agent Demos")
  await expect(rows.last()).toContainText("Multitask")
  const start = page.getByRole("button", { name: "Start" })
  const review = page.getByRole("button", { name: "Review" })
  await expect(start).toHaveAttribute("data-selected", "")
  await review.click()
  await expect(review).toHaveAttribute("data-selected", "")
  await expect(start).not.toHaveAttribute("data-selected", "")
  await expect(page.locator("#markers [data-marker]")).toHaveCount(10)
  await expect(page.locator("#plane svg")).toHaveAttribute("width", "16")
  await expect(page.locator("#plane svg")).toHaveAttribute("stroke-width", "1.5")
  for (const id of ["#tokens", "#lines"]) {
    await expect(page.locator(id)).toHaveText("const sum = 1")
    await expect(page.locator(id + ' [data-slot="diff-word"]')).toHaveText("sum")
  }
})

test("platform icons keep their DOM identity across unrelated shell updates", async ({ page }) => {
  await page.goto("http://127.0.0.1/?kit")
  const shapes = () => page.locator("svg[data-pi-platform]").evaluateAll(nodes => nodes.map(node => node.innerHTML))
  const icons = page.locator("svg[data-pi-platform]")
  await expect(icons).toHaveCount(6)
  const [mac, os, alias, linux, windows, other] = await shapes()
  expect(mac).toEqual(os)
  expect(mac).toEqual(alias)
  expect(other).toEqual(windows)
  expect(new Set([mac, linux, windows]).size).toBe(3)
  const original = await icons.elementHandles()
  await page.getByText("Update 0").click()
  await expect(page.getByText("Update 1")).toBeVisible()
  expect(await icons.evaluateAll((nodes, prev) => nodes.every((node, i) => node === prev[i]), original)).toBe(true)
})

test("only an open session info card queries the current branch", async ({ page }) => {
  const calls = () => page.evaluate(() => Reflect.get(window, "branchQueries"))
  await page.goto("http://127.0.0.1/?head")
  const title = page.locator('[data-slot="titlebar-title"]')
  await expect(title).toHaveText("Workspace")
  await page.getByText("Finish turn 1").click()
  await expect(page.getByText("Finish turn 2")).toBeVisible()
  expect(await calls()).toEqual([])
  await title.hover()
  await expect(page.getByText("stable-1", { exact: true })).toBeVisible()
  await page.getByText("Finish turn 2").evaluate((el: HTMLButtonElement) => el.click())
  await expect(page.getByText("stable-2", { exact: true })).toBeVisible()
  await page.mouse.move(1000, 700)
  await expect(page.locator('[data-slot="titlebar-hover-card"]')).toHaveCount(0)
  await page.getByText("Finish turn 3").click()
  await expect(page.getByText("Finish turn 4")).toBeVisible()
  expect(await calls()).toEqual(["get_git_branch", "get_git_branch"])
})

for (const mode of ["probe", "preset"]) {
  test(mode + " measures the safe area once and keeps the observer through theme changes", async ({ page }) => {
    await page.addInitScript(() => {
      const counts = { attached: 0, detached: 0 }
      Object.assign(window, { counts })
      window.ResizeObserver = class extends ResizeObserver {
        private probe = false
        override observe(element: Element, options?: ResizeObserverOptions) {
          if (element.hasAttribute("data-pi-safe-probe")) {
            this.probe = true
            counts.attached++
          }
          super.observe(element, options)
        }
        override disconnect() {
          if (this.probe) counts.detached++
          super.disconnect()
        }
      }
    })
    await page.goto("http://127.0.0.1/?" + mode)
    const probe = page.locator("[data-pi-safe-probe]")
    await expect(probe).toHaveCount(1)
    await probe.evaluate(el => { el.style.height = "42px" })
    await expect(page.locator("#frame")).toHaveText("product-42-240")
    await page.getByRole("button", { name: "Theme" }).click()
    await expect(page.locator("html")).toHaveAttribute("data-pi-theme", "dark")
    const counts = () => page.evaluate(() => Reflect.get(window, "counts"))
    expect(await counts()).toEqual({ attached: 1, detached: 0 })
    await page.evaluate(() => document.getElementById("exit")!.click())
    await expect(probe).toHaveCount(0)
    expect(await counts()).toEqual({ attached: 1, detached: 1 })
  })
}

test("safe area follows rotation when ResizeObserver is unavailable", async ({ page }) => {
  await page.addInitScript(() => { Reflect.deleteProperty(window, "ResizeObserver") })
  await page.goto("http://127.0.0.1/?probe")
  await page.locator("[data-pi-safe-probe]").evaluate(el => {
    el.style.height = "36px"
    window.dispatchEvent(new Event("resize"))
  })
  await expect(page.locator("#frame")).toHaveText("product-36-240")
})

test("tabletop shortcuts preserve terminal control sequences and slash commands", async ({ page }) => {
  await page.goto("http://127.0.0.1/?dock")
  for (const key of ["esc", "tab", "ctrl-c", "up", "down", "left", "right", "enter"]) {
    await page.locator(`[data-pi-tabletop-key="${key}"]`).click()
  }
  for (const command of ["/status", "/compact", "/diff", "/model"]) {
    await page.getByRole("button", { name: command }).click()
  }
  expect(await page.evaluate(() => Reflect.get(window, "shortcuts"))).toEqual([
    "esc=\u001b", "tab=\t", "ctrl-c=\u0003", "up=\u001b[A", "down=\u001b[B", "left=\u001b[D",
    "right=\u001b[C", "enter=\r", "/status", "/compact", "/diff", "/model",
  ])
})

for (const platform of ["phone", "desktop"]) {
  test(platform + " settings preserve navigation and respect explicit or linked destinations on remount", async ({ page }) => {
    const phone = platform === "phone"
    if (phone) await page.setViewportSize({ width: 390, height: 844 })
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    await page.goto("http://127.0.0.1/?settings-" + platform)
    const shell = page.locator("[data-pi-settings]")
    const active = (name: string) => expect(shell).toHaveAttribute("data-pi-settings-page", name)
    await active(phone ? "index" : "general")
    const target = phone ? "interaction" : "notifications"
    if (phone) await shell.getByRole("button", { name: /Interaction/ }).click()
    else await shell.locator('[data-settings-page-id="notifications"]').click()
    await active(target)
    for (const [action, destination] of [
      ["default", target], ["controlled", "shortcuts"], ["initial", "appearance"],
      ["default", target], ["link", "privacy"], ["default", "privacy"],
    ]) {
      // The host remounts the modal. Its own controls are behind the active overlay.
      await page.evaluate(id => document.getElementById(id)!.click(), action)
      await active(destination)
    }
    expect(errors).toEqual([])
  })
}

test("missing folders update every picker and expire without touching a different login", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?folders")
  const queries = () => page.evaluate(() => Reflect.get(window, "folderQueries") as string[])
  const reply = (id: number, error?: string) => page.evaluate(({ id, error }) => Reflect.get(window, "replyFolder")(id, error), { id, error })
  const selected = page.locator("#chosen")
  const mirror = page.locator("#mirror")
  await expect.poll(queries).toEqual(["pc:/home/one:0"])
  await page.getByText("New login").evaluate((el: HTMLElement) => el.click())
  await expect.poll(queries).toEqual(["pc:/home/one:0", "pc:/home/one:1"])
  await reply(0, "fs_not_found")
  await expect(selected).toHaveText("/home/one-0")
  await reply(1, "fs_not_found")
  await expect(selected).toHaveText("/home/two-1")
  await expect(mirror).toHaveText("/home/two-1")
  await expect.poll(queries).toHaveLength(3)
  await reply(2, "permission_denied")
  await page.clock.runFor(29_999)
  await expect(selected).toHaveText("/home/two-1")
  await page.clock.runFor(1)
  await expect(selected).toHaveText("/home/one-0")
  await expect(mirror).toHaveText("/home/one-0")
  await expect.poll(queries).toHaveLength(4)
  await reply(3)
  await page.clock.runFor(120_001)
  await expect.poll(queries).toHaveLength(5)
  await reply(4)
  await page.getByText("Close", { exact: true }).evaluate((el: HTMLElement) => el.click())
  await expect(selected).toHaveCount(0)
  await page.clock.runFor(180_000)
  expect(await queries()).toEqual(["pc:/home/one:0", "pc:/home/one:1", "pc:/home/two:2", "pc:/home/one:3", "pc:/home/one:4"])
})

test("phone history can retry the same unacknowledged link after going back", async ({ page }) => {
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  const visited = () => page.evaluate(() => Reflect.get(window, "visited"))
  const route = page.locator("#route")
  await expect.poll(visited).toEqual(["1:target"])
  await expect(route).toHaveText("chat-target")
  await page.getByText("Refresh 0").click()
  expect(await visited()).toEqual(["1:target"])
  await page.goBack()
  await expect(route).toHaveText("list-none")
  await page.goForward()
  await expect(route).toHaveText("chat-target")
  await expect.poll(visited).toEqual(["1:target", "1:target"])
  await page.getByText("Arrive").click()
  await expect(route).toHaveText("chat-none")
  await page.getByText("Settings").click()
  await expect(route).toHaveText("settings-none")
  await page.goBack()
  await expect(route).toHaveText("chat-none")
  await page.goBack()
  await expect(route).toHaveText("list-none")
  expect(new URL(page.url()).hash).toBe("#keep")
})

test("a quick phone return through Pending cannot lose the chat URL during the transition lock", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?nav#keep")
  const click = (name: string) => page.getByText(name, { exact: true }).evaluate((el: HTMLElement) => el.click())
  const route = page.locator("#route")
  const session = () => new URL(page.url()).searchParams.get("session")
  await click("Select target")
  await expect.poll(session).toBe("target")
  await page.goBack()
  await expect(route).toHaveText("list-none")
  await click("Pending")
  await expect(route).toHaveText("inbox-none")
  await click("Open pending")
  await expect(route).toHaveText("chat-none")
  await expect.poll(() => page.evaluate(() => !!history.state?.__piMobileLayer)).toBe(false)
  await page.clock.runFor(1000)
  await expect.poll(session).toBe("target")
  await page.goBack()
  await expect(route).toHaveText("list-none")
  expect(new URL(page.url()).hash).toBe("#keep")
})

test("activity in another room cannot postpone a missing phone link indefinitely", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.goto("http://127.0.0.1/?nav&device=desk&session=missing")
  const opening = page.locator("#opening")
  await expect(opening).toHaveText("loading")
  for (let i = 0; i < 5; i++) {
    await page.clock.runFor(950)
    await page.getByText("Refresh " + i).evaluate((el: HTMLElement) => el.click())
    await expect(opening).toHaveText("loading")
  }
  await page.clock.runFor(300)
  await expect(opening).toHaveText("unavailable")
  await page.goBack()
  await expect(opening).toHaveText("closed")
  await page.goForward()
  await expect(opening).toHaveText("loading")
  expect(await page.evaluate(() => Reflect.get(window, "visited"))).toEqual([])
})

test("phone revocation clears the old deep link without attempting it under a new grant", async ({ page }) => {
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  const visited = () => page.evaluate(() => Reflect.get(window, "visited"))
  await expect.poll(visited).toEqual(["1:target"])
  await page.getByText("Revoke").click()
  await expect(page.locator("#route")).toHaveText("list-none")
  await page.getByText("Refresh 0").click()
  const url = new URL(page.url())
  expect(url.searchParams.has("session")).toBe(false)
  expect(url.searchParams.has("device")).toBe(false)
  expect(url.hash).toBe("#keep")
  expect(await visited()).toEqual(["1:target"])
})

test("phone Back cannot reopen a link beneath a sheet after revocation", async ({ page }) => {
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  const visited = () => page.evaluate(() => Reflect.get(window, "visited"))
  const route = page.locator("#route")
  await expect.poll(visited).toEqual(["1:target"])
  await page.getByText("Sheet", { exact: true }).click()
  await expect(page.locator("#layers")).toHaveText("false-false-true")
  await page.getByText("Revoke").click()
  await expect(route).toHaveText("list-none")
  await page.goBack()
  await expect(route).toHaveText("list-none")
  expect(new URL(page.url()).searchParams.has("session")).toBe(false)
  expect(await visited()).toEqual(["1:target"])
  await page.getByText("Select target").click()
  await expect(route).toHaveText("chat-none")
  await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe("target")
  await page.goBack()
  await expect(route).toHaveText("list-none")
  await page.goForward()
  await expect(route).toHaveText("chat-none")
  expect(new URL(page.url()).hash).toBe("#keep")
})

test("phone drops its history listener if unmounted while a stale overlay is being removed", async ({ page }) => {
  await page.addInitScript(() => {
    history.replaceState({ __piMobileLayer: true }, "", location.href)
    history.back = () => {}
    const handlers = new Set<EventListenerOrEventListenerObject>()
    const add = window.addEventListener.bind(window)
    const remove = window.removeEventListener.bind(window)
    window.addEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (type === "popstate") handlers.add(listener)
      add(type, listener, options)
    }
    window.removeEventListener = (type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
      if (type === "popstate") handlers.delete(listener)
      remove(type, listener, options)
    }
    Object.assign(window, { handlers })
  })
  await page.goto("http://127.0.0.1/?nav")
  await expect(page.locator("#route")).toHaveText("list-none")
  expect(await page.evaluate(() => Reflect.get(window, "handlers").size)).toBeGreaterThan(0)
  await page.locator("#exit").click()
  await expect(page.locator("#route")).toHaveCount(0)
  expect(await page.evaluate(() => Reflect.get(window, "handlers").size)).toBe(0)
})

test("a user can explicitly reopen the previous phone address after a new grant", async ({ page }) => {
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  const route = page.locator("#route")
  await expect(route).toHaveText("chat-target")
  await page.getByText("Revoke").click()
  await expect(route).toHaveText("list-none")
  await page.getByText("Select target").click()
  await expect(route).toHaveText("chat-none")
  await expect.poll(() => new URL(page.url()).searchParams.get("session")).toBe("target")
  expect(new URL(page.url()).hash).toBe("#keep")
})

test("phone overlay history pops sheets, palette or search before leaving the conversation", async ({ page }) => {
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  const route = page.locator("#route")
  await expect(route).toHaveText("chat-target")
  await page.getByText("Arrive").click()
  await expect(route).toHaveText("chat-none")
  // Opening the palette replaces search. Neither should own an extra entry.
  for (const [name, active] of [
    ["Search", "true-false-false"], ["Palette", "false-true-false"], ["Sheet", "false-true-true"],
  ]) {
    await page.getByRole("button", { name, exact: true }).click()
    await expect(page.locator("#layers")).toHaveText(active)
  }
  for (const state of ["false-true-false", "false-false-false"]) {
    await page.goBack()
    await expect(page.locator("#layers")).toHaveText(state)
    await expect(route).toHaveText("chat-none")
  }
  await page.getByRole("button", { name: "Search", exact: true }).click()
  await expect(page.locator("#layers")).toHaveText("true-false-false")
  await page.goBack()
  await expect(page.locator("#layers")).toHaveText("false-false-false")
  await expect(route).toHaveText("chat-none")
  await page.goBack()
  await expect(route).toHaveText("list-none")
})

test("phone history abandons a stale overlay restoration when access changes mid-traversal", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-01T00:00:00Z") })
  await page.clock.pauseAt(new Date("2026-11-01T00:01:00Z"))
  await page.addInitScript(() => {
    history.replaceState({ __piMobile: "conversation", __piMobileLayer: true }, "", location.href)
    history.back = () => {}
  })
  await page.goto("http://127.0.0.1/?nav&device=desk&session=target#keep")
  await expect(page.locator("#route")).toHaveText("list-none")
  await page.getByText("Revoke").evaluate((el: HTMLElement) => el.click())
  await page.clock.runFor(1_000)
  await expect(page.locator("#route")).toHaveText("list-none")
  expect(new URL(page.url()).searchParams.has("session")).toBe(false)
  expect(await page.evaluate(() => Reflect.get(window, "visited"))).toEqual([])
})
