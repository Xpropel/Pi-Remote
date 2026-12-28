import { test, expect, type Page } from "@playwright/test"
import { browserFixture } from "./browserFixture"

browserFixture("input.fixture.tsx")

for (const observer of [true, false]) {
  test("multiline drafts skip the width probe and return to one line with " + (observer ? "ResizeObserver" : "manual sizing"), async ({ page }) => {
    if (!observer) await page.addInitScript(() => { Reflect.deleteProperty(window, "ResizeObserver") })
    await page.goto("http://127.0.0.1/?composer")
    const box = page.locator("[data-slot=pi-follow-up-composer]")
    const input = box.locator("textarea")
    const probe = box.locator("[data-slot=pi-composer-measure]")
    const draft = "检查本次改动".repeat(1000)
    await input.fill(draft + "\n")
    await expect(box).toHaveAttribute("data-layered", "true")
    await expect(probe).toHaveText("")
    const changes = await box.evaluateHandle(el => {
      let count = 0
      const observer = new MutationObserver(records => { count += records.length })
      observer.observe(el, { attributes: true, attributeFilter: ["data-layered"] })
      return () => { observer.disconnect(); return count }
    })
    await page.keyboard.insertText("下一行")
    await expect(probe).toHaveText("")
    await input.fill(draft + "\n")
    await input.press("Backspace")
    await expect(input).toHaveValue(draft)
    await expect(probe).toHaveText(draft)
    await expect(box).toHaveAttribute("data-layered", "true")
    expect(await changes.evaluate(read => read())).toBe(0)
    await changes.dispose()
    await input.fill("短句\n")
    await input.press("Backspace")
    await expect(box).toHaveAttribute("data-layered", "false")
    await expect(input).toHaveValue("短句")
    await expect(input).toBeFocused()
  })

  test("composition keeps the same textarea, focus and caret with " + (observer ? "ResizeObserver" : "manual sizing"), async ({ page }) => {
    await page.addInitScript(available => {
      if (!available) {
        Reflect.deleteProperty(window, "ResizeObserver")
        return
      }
      const probes = { attaches: 0 }
      Object.assign(window, { probes })
      window.ResizeObserver = class extends ResizeObserver {
        observe(target: Element, options?: ResizeObserverOptions) {
          if (target.matches("[data-slot=pi-composer-measure]")) probes.attaches++
          super.observe(target, options)
        }
      }
    }, observer)
    await page.goto("http://127.0.0.1/?composer")
    const box = page.locator("[data-slot=pi-follow-up-composer]")
    const input = box.locator("textarea")
    await input.fill("Short")
    await expect(box).toHaveAttribute("data-layered", "false")
    const attached = await page.evaluate(() => Reflect.get(window, "probes")?.attaches)
    const node = await input.elementHandle()
    await input.fill("长文本".repeat(50))
    await expect(box).toHaveAttribute("data-layered", "true")
    await input.dispatchEvent("compositionstart")
    await input.fill("你好")
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await expect(box).toHaveAttribute("data-layered", "true")
    await input.dispatchEvent("compositionend")
    await expect(box).toHaveAttribute("data-layered", "false")
    await expect(input).toBeFocused()
    expect(await node!.evaluate(el => (el as HTMLTextAreaElement).selectionStart)).toBe(2)
    expect(await input.evaluate((el, original) => el === original, node)).toBe(true)
    if (observer) {
      expect(attached).toBeGreaterThan(0)
      expect(await page.evaluate(() => Reflect.get(window, "probes").attaches)).toBe(attached)
    }
  })
}

test("the desktop model popup clears its search only after closing", async ({ page }) => {
  await page.goto("http://127.0.0.1/?composer")
  const menu = page.locator('[data-cw-id="pi-composer-model"]')
  await menu.click()
  const search = page.getByLabel("Search models", { exact: true })
  await search.fill("Alternate")
  await expect(search).toHaveValue("Alternate")
  await page.keyboard.press("Escape")
  await expect(search).toHaveCount(0)
  await menu.click()
  await expect(search).toHaveValue("")
})

test("schedule checks use click time and retry the exact submitted expiry", async ({ page }) => {
  const initial = Date.parse("2026-11-03T15:00:00Z")
  await page.clock.setFixedTime(initial)
  await page.goto("http://127.0.0.1/?schedule")
  await page.getByLabel("Scheduled message content").fill("Check build")
  const submit = page.getByRole("button", { name: "Create schedule" })
  await page.clock.setFixedTime(initial + 11 * 60_000)
  await submit.click()
  await expect(page.getByText("Select a time in the future")).toBeVisible()
  expect(await page.evaluate(() => Reflect.get(window, "attempts").length)).toBe(0)
  await page.getByText("At intervals", { exact: true }).click()
  await page.getByLabel("Expiration hours").fill("2")
  await submit.click()
  await expect(page.getByText("Reply lost")).toBeVisible()
  await page.clock.setFixedTime(initial + 14 * 60_000)
  await submit.click()
  await expect(page.getByText("Saved", { exact: true })).toBeVisible()
  const attempts = await page.evaluate(() => Reflect.get(window, "attempts"))
  expect(attempts).toHaveLength(2)
  expect(attempts[0].expireAt).toBe(initial + 131 * 60_000)
  expect(attempts[1]).toEqual(attempts[0])
})

test.describe("one-time schedules on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })

  async function openSchedule(page: Page, initial = "Asia/Tokyo") {
    const clock = await page.context().newCDPSession(page)
    const zone = (timezoneId: string) => clock.send("Emulation.setTimezoneOverride", { timezoneId })
    await zone(initial)
    await page.goto("http://127.0.0.1/?schedule")
    return {
      zone,
      message: page.getByLabel("Scheduled message content"),
      time: page.getByLabel("Scheduled time"),
      offset: page.getByLabel("UTC offset"),
      submit: page.getByRole("button", { name: "Create schedule" }),
    }
  }

  test("an unconfirmed schedule keeps its original instant and request across a repeated hour and midnight", async ({ page }) => {
    const { zone, message, time, offset, submit } = await openSchedule(page)
    const due = Date.parse("2099-11-01T06:30:00Z")
    await message.fill("Check report")
    await time.fill("2099-11-01T15:30")
    await submit.tap()
    await expect(page.getByRole("alert")).toHaveText("Reply lost")
    await zone("America/New_York")
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(time).toHaveValue("2099-11-01T01:30")
    await expect(offset).toHaveValue(String(due))
    await page.evaluate(() => window.dispatchEvent(new Event("pagehide")))
    await zone("Pacific/Honolulu")
    await page.evaluate(() => window.dispatchEvent(new Event("pageshow")))
    await expect(time).toHaveValue("2099-10-31T20:30")
    await expect(page.getByText("Pacific/Honolulu · UTC-10:00")).toBeVisible()
    await expect(offset).toHaveCount(0)
    await message.fill("Check report ")
    await submit.tap()
    await expect(page.getByText("Saved", { exact: true })).toBeVisible()
    expect(await page.evaluate(() => {
      const [first, retry] = Reflect.get(window, "attempts")
      return { same: first === retry, at: retry.at, expires: retry.expireAt }
    })).toEqual({ same: true, at: due, expires: due + 15 * 60_000 + 1 })
  })

  test("a silent time zone change requires review before scheduling at a different instant", async ({ page }) => {
    const { zone, message, time, submit } = await openSchedule(page, "America/Los_Angeles")
    await message.fill("Check report")
    await time.fill("2099-07-04T11:52")
    await zone("Asia/Tokyo")
    await message.fill("Check report today")
    await submit.tap()
    await expect(page.getByRole("alert")).toHaveText("Your time zone changed. Review the scheduled time and try again.")
    await expect(page.getByText("Asia/Tokyo · UTC+09:00")).toBeVisible()
    await expect(time).toHaveValue("2099-07-04T11:52")
    expect(await page.evaluate(() => Reflect.get(window, "attempts"))).toHaveLength(0)
    await submit.tap()
    await expect(page.getByRole("alert")).toHaveText("Reply lost")
    expect(await page.evaluate(() => Reflect.get(window, "attempts")[0].at)).toBe(Date.parse("2099-07-04T02:52Z"))
  })

  test("an unsent schedule follows local time and keeps explicit offset edits separate from retries", async ({ page }) => {
    const { zone, message, time, offset, submit } = await openSchedule(page)
    await message.fill("Review delivery")
    await time.fill("2099-03-08T02:30")
    await zone("America/New_York")
    await page.evaluate(() => window.dispatchEvent(new Event("focus")))
    await expect(page.getByText("America/New_York")).toBeVisible()
    await expect(time).toHaveValue("2099-03-08T02:30")
    await submit.tap()
    await expect(page.getByRole("alert")).toContainText("does not exist")
    await time.fill("2099-11-01T01:30")
    await submit.tap()
    await expect(page.getByRole("alert")).toContainText("occurs twice")
    const first = Date.parse("2099-11-01T05:30Z")
    const second = Date.parse("2099-11-01T06:30Z")
    await offset.selectOption(String(first))
    await zone("America/Toronto")
    await submit.tap()
    await expect(page.getByRole("alert")).toHaveText("Reply lost")
    await offset.selectOption(String(second))
    await submit.tap()
    await expect(page.getByText("Saved", { exact: true })).toBeVisible()
    const attempts = await page.evaluate(() => Reflect.get(window, "attempts") as { at: number }[])
    expect(attempts.map(item => item.at)).toEqual([first, second])
  })
})

for (const change of ["Login", "Room", "Device"]) {
  test("queue editor never shows or saves another draft on " + change, async ({ page }) => {
    await page.goto("http://127.0.0.1/?queue")
    const press = (name: string) => page.getByRole("button", { name, exact: true }).click()
    await press("Edit")
    await page.getByRole("textbox").fill("private draft")
    await page.evaluate(() => { Reflect.get(window, "editFrames").length = 0 })
    await press(change)
    await press("Save")
    await expect(page.locator("#phase")).toHaveText("idle")
    expect(await page.evaluate(() => Reflect.get(window, "writes"))).toEqual([])
    expect(await page.evaluate(() => Reflect.get(window, "editFrames"))).not.toEqual([])
    expect(await page.evaluate(() => Reflect.get(window, "editFrames").join(" "))).not.toContain("private draft")
    await press(change)
    await expect(page.getByRole("textbox")).toHaveCount(0)
    expect(await page.evaluate(() => Reflect.get(window, "notices"))).toEqual([])
  })
}

for (const reason of ["sent", "gone"]) {
  test("queue editor closes before a " + reason + " row is painted and notifies only once", async ({ page }) => {
    await page.goto("http://127.0.0.1/?queue")
    const press = (name: string) => page.getByRole("button", { name, exact: true }).click()
    await press("Edit")
    await page.getByRole("textbox").fill("draft")
    await press(reason)
    await expect(page.locator("#phase")).toHaveText("idle")
    await press("ready")
    await expect(page.getByRole("textbox")).toHaveCount(0)
    const frames = await page.evaluate(() => Reflect.get(window, "editFrames") as string[])
    expect(frames.filter(value => value.includes("|" + reason + "|"))).toEqual(["1|a|device1|" + reason + "|-"])
    const notices = await page.evaluate(() => Reflect.get(window, "notices"))
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain(reason === "sent" ? "already been sent" : "no longer in the queue")
  })
}

test("queue conflict retries and canceled full-text reads stay scoped to a particular edit", async ({ page }) => {
  await page.goto("http://127.0.0.1/?queue")
  const press = (name: string) => page.getByRole("button", { name, exact: true }).click()
  const input = page.getByRole("textbox")
  await press("short")
  await press("Edit")
  await press("Cancel")
  await press("Edit")
  await press("Reply")
  await expect(page.locator("#phase")).toHaveText("loading")
  await press("Reply")
  await expect(input).toHaveValue("fresh")
  await input.fill("mine")
  await press("conflict")
  await press("Save")
  await expect(page.locator("#conflict")).toHaveText("conflict")
  await press("Use mine")
  await press("Login")
  await press("Reply")
  await expect(page.locator("#phase")).toHaveText("idle")
  await press("Edit")
  await input.fill("new draft")
  await press("Save")
  await expect(page.locator("#conflict")).toHaveText("conflict")
  await press("Use mine")
  await press("Reply")
  await expect(page.locator("#phase")).toHaveText("idle")
  expect(await page.evaluate(() => Reflect.get(window, "writes"))).toEqual([
    ["a", "same", "mine", "latest"], ["a", "same", "new draft", "a"], ["a", "same", "new draft", "latest"],
  ])
})
