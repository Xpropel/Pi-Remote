import { test, expect, type Page } from "@playwright/test"

const notes = "复审结论.md"
const table = "13-审查发现与修复验收.csv"
const other = "79-剩余22字段触发与保护条件.csv"
const reply = [
  notes + "、" + table + "、" + other + "。",
  "See `src/main.ts:2-3` and [**Results**](reports/final.CSV#L2).",
  "[`README.md`](./README.md) and [a note](file:///project/notes.md#L3).",
  "Node.js, React.tsx, v2.4.0 and [`remote.csv`](https://example.net/remote.csv).",
  "```txt\nnot-clickable.csv\n```",
].join("\n\n")

async function personal(page: Page, native: boolean) {
  const reads: string[] = []
  await page.addInitScript(native => {
    if (native) {
      Object.defineProperty(window, "androidBridge", { value: { postMessage() {} } })
      localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    }
    sessionStorage.setItem("pi_room", "review")
  }, native)
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (body: object) => ws.send(JSON.stringify(body))
    ws.onMessage(raw => {
      const { type, id, room, command, args } = JSON.parse(String(raw))
      if (type === "auth") {
        send({
          type: "auth_result", ok: true, proto: 4, accountId: "admin", caps: ["err.v4", "sync.v3", "device.token", "room.label"],
          devices: [{ id: "pc", name: "Workstation", online: true, platform: "linux" }],
          rooms: [{ id: "review", deviceId: "pc", label: "Review", cwd: "/project", online: true, busy: false }],
        })
      } else if (type === "get_sessions") {
        send({ type: "session_list", id, deviceId: "pc", sessions: [] })
      } else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({ type: "snapshot", room, rev: "first", seq: 0, busy: false, messages: [
          { role: "user", content: "Show the review files", timestamp: Date.now() - 2000 },
          { role: "assistant", content: reply, timestamp: Date.now() },
        ] })
      } else if (type === "command" && command === "get_file") {
        reads.push(args.path)
        send({ type: "ack", id, ok: true, data: {
          name: args.path.split("/").pop(), data: "Title\nVerified content\nLast line", mimeType: "text/plain",
          encoding: "utf8", truncated: false, size: 32,
        } })
      } else if (type === "command") {
        send({ type: "ack", id, ok: true, data: { settings: {}, available: [] } })
      } else if (type === "ping") send({ type: "pong" })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("local-test")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await page.locator('[data-pi-row-key="review"]').first().click()
  await expect(page.getByText("Show the review files", { exact: true })).toBeAttached()
  return reads
}

for (const layout of ["desktop", "Android"] as const) {
  test(layout + " file references have type-specific icons and preserve the selected path", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 360, height: 800 } : { width: 1440, height: 900 })
    const reads = await personal(page, phone)
    const refs = page.locator("[data-pi-citation-pill]")
    await expect(refs).toHaveCount(7)
    expect(await refs.locator("[data-slot=file-type-icon]").evaluateAll(icons => icons.map(icon => icon.getAttribute("data-kind"))))
      .toEqual(["markdown","spreadsheet","spreadsheet","ts","spreadsheet","markdown","markdown"])
    await expect(page.locator("a a")).toHaveCount(0)
    await expect(page.locator("pre [data-pi-citation-pill]")).toHaveCount(0)
    await expect(page.locator("a[href^=file]")).toHaveCount(0)
    for (const name of [notes, table, other]) {
      await expect(page.getByRole("link", { name, exact: true })).toBeVisible()
    }
    expect(await refs.evaluateAll(items => items.every(item => {
      const box = item.getBoundingClientRect()
      const icon = item.firstElementChild!.getBoundingClientRect()
      return icon.width >= 12 && icon.left < box.left + 5 && box.right <= innerWidth + 1
    }))).toBe(true)
    // Punctuation stays visually attached on narrow lines but is not
    // included in the accessible label or the target sent to the server.
    for (const index of [0, 1, 2]) {
      expect(await refs.nth(index).evaluate(el => {
        const punctuation = el.parentElement!.lastChild!
        const range = document.createRange()
        range.selectNodeContents(punctuation)
        const tail = range.getBoundingClientRect()
        const link = el.getBoundingClientRect()
        return punctuation.nodeType === Node.TEXT_NODE && tail.left >= link.right - 1 &&
          tail.top < link.bottom && tail.bottom > link.top
      })).toBe(true)
    }
    expect(reads).toEqual([])
    if (phone) {
      await refs.nth(1).locator("[data-slot=file-type-icon]").click()
      await expect.poll(() => reads.at(-1)).toBe(table)
      await expect(page.locator('[data-pi-part="file-pane"]')).toContainText("Verified content")
    } else {
      for (const [index, path] of [notes, table, other, "src/main.ts", "reports/final.CSV", "./README.md", "/project/notes.md"].entries()) {
        const ref = refs.nth(index)
        if (index === 3) await ref.press("Enter")
        else await ref.click()
        await expect.poll(() => reads.at(-1)).toBe(path)
        await expect(page.locator('[data-pi-part="file-pane"]')).toContainText("Verified content")
        if (index === 3) await expect(page.locator('[data-pi-line="2"][data-highlighted="true"]')).toHaveCount(1)
      }
    }
  })
}
