import { expect, test, type Page } from "@playwright/test"
import { browserFixture } from "./browserFixture"
import { computer } from "./profileComputer"

test.use({ hasTouch: true })

/** Observe the browser's actual viewer connection. Retain only summary
 * counts and presence/match flags, never credentials or complete frames. */
function watchUsage(page: Page) {
  const sent: { conditional: boolean; matches: boolean; force: boolean }[] = []
  const received: { bytes: number; unchanged: boolean; matches: boolean; days: number; today?: string; tokens?: number }[] = []
  let version: string | undefined
  page.on("websocket", ws => {
    ws.on("framesent", ({ payload }) => {
      if (!payload.includes("usage.get")) return
      const frame = JSON.parse(String(payload))
      if (frame.type !== "query" || frame.op !== "usage.get") return
      const params = frame.params
      sent.push({
        conditional: "ifSnapshotId" in params,
        matches: !!version && version === params.ifSnapshotId,
        force: params.force === true,
      })
    })
    ws.on("framereceived", ({ payload }) => {
      if (!payload.includes("usage.get")) return
      const frame = JSON.parse(String(payload))
      if (frame.type !== "result" || frame.op !== "usage.get" || !frame.ok) return
      const { snapshot, snapshotId, unchanged } = frame.data
      const today = snapshot && new Date(snapshot.generatedAt + snapshot.timezone.offsetMinutes * 60_000).toISOString().slice(0, 10)
      received.push({
        bytes: Buffer.byteLength(payload), unchanged: unchanged === true,
        matches: !!version && version === snapshotId, days: snapshot?.days.length ?? 0, today,
        tokens: snapshot?.days.at(-1)?.tokens.total,
      })
      version = snapshotId
    })
  })
  return { sent, received }
}

function dayKey(anchor: string, days: number) {
  return new Date(Date.parse(anchor + "T00:00:00Z") + days * 86_400_000).toISOString().slice(0, 10)
}

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " reads a year on the viewer connection and follows the computer's calendar", async ({ page }) => {
    const { sent, received } = watchUsage(page)
    const { count, close, usageDays } = await computer(page, phone)
    try {
      await page.setViewportSize(phone ? { width: 320, height: 740 } : { width: 920, height: 820 })
      usageDays(Array.from({ length: 366 }, (_, index) => 1000 + 10 * index))
      const openUsage = page.getByRole("button", { name: "Usage activity", exact: true })
      await openUsage.click()
      const body = page.locator(phone ? '[data-sm-page="usage"]' : '[data-settings-page="usage"]')
      const calendar = body.getByRole("group", { name: "Daily Usage Heatmap" })
      await expect(calendar.locator("[data-usage-date]")).toHaveCount((phone ? 26 : 52) * 7)
      expect(sent).toEqual([{ conditional: false, matches: false, force: false }])
      expect(received).toHaveLength(1)
      expect(received[0]).toMatchObject({ days: 366, tokens: 1000, unchanged: false })
      const today = received[0].today!
      const cell = (offset: number) => calendar.locator(`[data-usage-date="${dayKey(today, offset)}"]`)
      await calendar.locator("..").scrollIntoViewIfNeeded()
      await expect(cell(0)).toBeInViewport()
      await expect(cell(0)).toHaveAttribute("aria-label", /Total tokens 1,000/)
      const weekday = (new Date(today + "T00:00:00Z").getUTCDay() + 6) % 7
      const monday = dayKey(today, -weekday)
      const detail = body.locator("[data-usage-detail]")
      if (phone) {
        await cell(-7).tap()
        await expect(detail).toHaveAttribute("data-usage-detail", dayKey(today, -7))
        await expect(detail).toContainText("1,070")
        await body.getByRole("button", { name: "Previous day" }).tap()
        await expect(detail).toContainText("1,080")
        await body.getByRole("button", { name: "Go to today" }).tap()
        await expect(detail).toHaveAttribute("data-usage-detail", today)
        await expect(body.getByRole("button", { name: "Next day" })).toBeDisabled()
        expect(await body.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      } else {
        await cell(0).focus()
        await page.keyboard.press("ArrowLeft")
        await expect(cell(-7)).toBeFocused()
        await expect(detail).toContainText("1,070")
        const step = weekday ? -1 : 1
        await page.keyboard.press(step === 1 ? "ArrowDown" : "ArrowUp")
        await expect(cell(-7 + step)).toBeFocused()
        await page.keyboard.press("End")
        await expect(cell(0)).toBeFocused()
        await expect(detail).toHaveAttribute("data-usage-detail", today)
        await page.keyboard.press("Escape")
        await expect(detail).toHaveCount(0)
        await expect(calendar).toBeVisible()
        const search = page.getByRole("searchbox", { name: "Search settings" })
        await search.fill("usage")
        await search.press("Escape")
        await expect(search).toHaveValue("")
        await expect(calendar).toBeVisible()
      }

      await body.getByText("Weekly", { exact: true }).first().click()
      const week = body.locator(`[data-usage-week="${monday}"]`)
      const total = (weekday + 1) * 1000 + weekday * (weekday + 1) * 5
      const label = (total / 1000).toFixed(1).replace(/\.0$/, "") + "K"
      await expect(week).toContainText(label)
      if (!phone) {
        await page.getByRole("button", { name: "General", exact: true }).click()
        await expect(body).toHaveCount(0)
        await openUsage.click()
        await expect(week).toContainText(label)
        await expect.poll(() => received.length).toBe(2)
        expect(sent[1]).toEqual({ conditional: true, matches: true, force: false })
        expect(received[1]).toMatchObject({ unchanged: true, matches: true, days: 0 })
        expect(received[1].bytes).toBeLessThan(received[0].bytes / 10)
        expect(count("usage_refresh")).toBe(1)

        usageDays([7900])
        await body.getByRole("button", { name: /^Refresh\b/ }).click()
        await expect.poll(() => received.length).toBe(3)
        expect(sent[2]).toEqual({ conditional: false, matches: false, force: true })
        expect(received[2]).toMatchObject({ unchanged: false, matches: false, days: 1, tokens: 7900 })
        await expect(week).toContainText("7.9K")
        expect(count("usage_refresh")).toBe(2)
      }
      console.log(JSON.stringify({ endpoint: "usage.get", phone, visibleWeek: label, sent, received }))
    } finally {
      await close()
    }
  })

  test((phone ? "phone" : "desktop") + " keeps sparse totals on the computer calendar after going offline", async ({ page }) => {
    const { received } = watchUsage(page)
    const { count, close, usageDays, host, deviceId } = await computer(page, phone)
    try {
      await page.setViewportSize(phone ? { width: 320, height: 740 } : { width: 920, height: 820 })
      usageDays([800, ...Array<null>(8).fill(null), 100, 100])
      await page.getByRole("button", { name: "Usage activity", exact: true }).click()
      const body = page.locator(phone ? '[data-sm-page="usage"]' : '[data-settings-page="usage"]')
      await expect(body.locator("[data-usage-date][data-today]")).toHaveCount(1)
      const today = received[0].today!
      expect(received[0].days).toBe(3)
      const stats = body.locator(".sm-stats, .settings-usage-stats")
      await expect(stats.getByText("Accumulating data", { exact: true })).toHaveCount(2)
      await expect(stats).not.toContainText("Compared with the previous 30 days")
      if (phone) {
        const labels = stats.locator(".sm-stat-label")
        await expect(labels).toHaveCount(4)
        expect(await labels.evaluateAll(items => items.filter(item => item.scrollWidth > item.clientWidth + 1)
          .map(item => item.textContent))).toEqual([])
      }

      // These two zones are exactly one calendar day apart. Choose the one
      // that disagrees with the computer, regardless of where the test runs.
      const sample = Date.now()
      const east = new Date(sample + 14 * 3_600_000).toISOString().slice(0, 10)
      const timezoneId = east === today ? "Pacific/Honolulu" : "Pacific/Kiritimati"
      const clock = await page.context().newCDPSession(page)
      await clock.send("Emulation.setTimezoneOverride", { timezoneId })
      const local = await page.evaluate(ms => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 10), sample)
      expect(local).not.toBe(today)

      const choose = (label: string) => body.getByText(label, { exact: true }).first().click()
      await choose("Total")
      const range = body.locator(".sm-cumulative-aside, .settings-usage-chart-note")
      const total = body.locator(".sm-cumulative-value, .settings-usage-chart-note")
      await expect(range).toContainText(dayKey(today, -10) + " to " + today)
      await expect(total).toContainText("1K")
      const curve = body.locator(".settings-usage-area-line")
      const spark = body.locator(".sm-stat-sparkline-line")
      const tokens = phone ? await spark.getAttribute("d") : null
      if (!phone) await expect(curve).toHaveAttribute("d", /L10\.00,32\.80 L90\.00,32\.80/)
      await choose("Message count")
      if (phone) {
        await expect(total).toHaveText("3")
        await expect(spark).toHaveAttribute("d", tokens!)
      } else await expect(total).toContainText("3 messages")
      expect(count("usage_refresh")).toBe(1)

      await choose("Token")
      usageDays([null, null, 900])
      const refresh = body.getByRole("button", { name: /^Refresh\b/ })
      await refresh.click()
      await expect(total).toContainText("900")
      const units = stats.locator(".sm-stat-unit, .settings-usage-stat-unit")
      await expect(units.filter({ hasText: /^message$/ })).toHaveCount(1)
      await expect(units.filter({ hasText: /^day$/ })).toHaveCount(1)
      const through = received[1].today!
      await expect(range).toContainText(dayKey(through, -2) + " to " + through)
      if (!phone) expect(await curve.evaluate(node => (node as SVGPathElement).getTotalLength())).toBe(100)
      host.relay.devices.get(deviceId).conn.close()
      await expect(body).toContainText("Device offline; showing last cached data")
      await expect(refresh).toBeDisabled()
      await choose("Message count")
      await expect(range).toContainText(dayKey(through, -2) + " to " + through)
      if (phone) await expect(total).toHaveText("1")
      else await expect(total).toContainText(/\bTotal 1\b/)
      expect(count("usage_refresh")).toBe(2)
    } finally { await close() }
  })
}

test("an empty scan and a day with messages but zero tokens stay distinct", async ({ page }) => {
  const { close, usageDays } = await computer(page, false)
  try {
    usageDays([])
    await page.getByRole("button", { name: "Usage activity", exact: true }).click()
    const body = page.locator('[data-settings-page="usage"]')
    await expect(body).toContainText("No usage activity yet")
    await expect(body.locator("[data-usage-date]")).toHaveCount(0)
    usageDays([0])
    await body.getByRole("button", { name: /^(Refresh|Retry)$/ }).click()
    const today = body.locator("[data-usage-date][data-today]")
    await expect(today).toHaveAttribute("aria-label", /Total tokens 0.*Messages sent 1/)
    await expect(body).not.toContainText("No usage activity yet")
  } finally {
    await close()
  }
})

test("the activity window can be full without a partial-scan warning or another scan on reopen", async ({ page }) => {
  const { sent, received } = watchUsage(page)
  const { count, close, usageDays } = await computer(page, false)
  try {
    usageDays(Array.from({ length: 401 }, () => 100))
    const openUsage = page.getByRole("button", { name: "Usage activity", exact: true })
    const body = page.locator('[data-settings-page="usage"]')
    await openUsage.click()
    await expect(body).toContainText("Earlier activity is outside this date range")
    await expect(body).not.toContainText("Scan truncated")
    await expect(body).not.toContainText("numbers may be lower bounds")
    expect(received[0]).toMatchObject({ days: 400, unchanged: false })
    await page.getByRole("button", { name: "General", exact: true }).click()
    await expect(body).toHaveCount(0)
    await openUsage.click()
    await expect.poll(() => received.length).toBe(2)
    expect(sent[1]).toEqual({ conditional: true, matches: true, force: false })
    expect(received[1]).toMatchObject({ days: 0, unchanged: true, matches: true })
    expect(count("usage_refresh")).toBe(1)
    await expect(body).toContainText("Earlier activity is outside this date range")
  } finally {
    await close()
  }
})

test.describe("Cumulative activity", () => {
  browserFixture("../src/pi/dev/usage/devPreview.tsx")
  test("the monthly comparison presents a percentage with the corresponding calendar range", async ({ page }) => {
    await page.goto("http://127.0.0.1/?fixture=longtail&view=cumulative&metric=messages&overrides=0")
    const note = page.locator(".pi-usage-cum .pi-usage-chart-note").last()
    await expect(note).toContainText("411")
    await expect(note).toContainText("127% of the monthly average")
    await expect(note).toContainText("2025-10 – 2026-09")
  })
})
