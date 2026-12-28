import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"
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

async function personal(
  page: Page,
  native: boolean,
  content: string | Record<string, unknown>[] = reply,
  options: { url?: string; file?: string; truncated?: boolean } = {},
) {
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
      const frame = JSON.parse(String(raw))
      const { type, id, room, command, args } = frame
      if (type === "auth") {
        send({
          ...viewerHello, caps: ["err.v5", "sync.v3", "device.token", "room.label"],
          devices: [{ ...historyGrant, id: "pc", name: "Workstation", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: "review", accountId: "admin", deviceId: "pc", label: "Review", cwd: "/project", online: true, busy: false }],
        })
      } else if (type === "query") {
        send(emptyData(frame))
      } else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({ type: "snapshot", room, rev: "first", seq: 0, busy: false, messages: [
          { role: "user", content: "Show the review files", timestamp: Date.now() - 2000 },
          ...(Array.isArray(content) ? content : [{ role: "assistant", content, timestamp: Date.now() }]),
        ] })
      } else if (type === "command" && command === "export_session") {
        send({ type: "ack", id, ok: true, data: {
          text: options.file, truncated: !!options.truncated, chars: options.truncated ? 800000 : options.file?.length,
        } })
      } else if (type === "command" && command === "get_file") {
        expect(frame).toMatchObject({
          expectedDeviceId: "pc", expectedAccountId: "admin", expectedClearedAt: 0, expectedAccessRevision: historyGrant.accessRevision,
          args: { sessionId: "review", cwd: "/project" },
        })
        reads.push(args.path)
        send({ type: "ack", id, ok: true, data: {
          name: args.path.split("/").pop(), data: options.file ?? "Title\nVerified content\nLast line", mimeType: "text/plain",
          encoding: "utf8", truncated: !!options.truncated, size: options.truncated ? 9 * 1024 * 1024 : options.file?.length ?? 32,
        } })
      } else if (type === "command") {
        send({ type: "ack", id, ok: true, data: { settings: {}, available: [] } })
      } else if (type === "ping") send({ type: "pong" })
    })
  })
  await page.goto(options.url ?? "/")
  await page.getByLabel("Viewer token", { exact: true }).fill("local-test")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await page.locator('[data-pi-row-key="review"]').first().click()
  await expect(page.getByText("Show the review files", { exact: true })).toBeAttached()
  return reads
}

for (const layout of ["desktop", "Android"] as const) {
  test(layout + " labels excerpts and keeps incomplete commands and citations inert", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 320, height: 720 } : { width: 1440, height: 900 })
    const reads = await personal(page, phone, [
      { role: "user", truncated: true, content: "Beginning\n…\nEnd" },
      { role: "assistant", truncated: true, content: [
        { type: "text", text: "[Missing … context](private.md)" },
        { type: "toolCall", id: "slot", name: "read", arguments: {}, truncated: true },
      ] },
      { role: "toolResult", toolCallId: "slot", toolName: "read", content: "Some output\n…\nThe end", truncated: true },
      { role: "assistant", content: "After the excerpt" },
      { role: "bashExecution", truncated: true, command: "Incomplete … command", output: "Some lines" },
      { role: "user", content: "Later question" },
      { role: "assistant", content: "Later reply" },
    ].map((item, i) => ({ ...item, timestamp: Date.now() + i })))
    const notes = page.locator('[data-pi-part="partial-message"]')
    await expect(notes).toHaveCount(3)
    await expect(notes.first()).toContainText("Open the original in Pi on your computer")
    await expect(page.getByText("[Missing … context](private.md)", { exact: true })).toBeAttached()
    await expect(page.locator("[data-pi-citation-pill]")).toHaveCount(0)
    await expect(page.locator('[data-pi-part="terminal-card"]')).toHaveCount(0)
    const copy = '[data-cw-id="pi-reply-copy"]'
    const turn = page.locator('[data-pi-part="turn"]')
    await expect(turn.filter({ hasText: "After the excerpt" }).locator(copy)).toBeHidden()
    await expect(turn.filter({ hasText: "Later reply" }).locator(copy)).toBeVisible()
    const tool = page.locator('[data-pi-part="partial-tool"]')
    await expect(tool).toHaveCount(1)
    await tool.getByRole("button", { name: /Partial tool details/ }).click()
    await expect(tool).toContainText("The end")
    expect(reads).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  })

  test(layout + " supports cross-node find, exact selection and unwrapped minified code", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 320, height: 700 } : { width: 1440, height: 900 })
    const text = "前".repeat(1024) + "，唯一目标" + "汉字。保留原文💬👩🏻‍💻".repeat(720)
    const line = "const report = check(cache.latest(), nextValue)".repeat(1600)
    await personal(page, phone, [text, "```js\n" + line + "\n```"].join("\n\n"))
    const code = page.locator('[data-pi-part="code-block"] code')
    await expect(code).toHaveText(line)
    expect(await code.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
    const para = page.locator("p").filter({ hasText: "唯一目标" })
    await expect(para).toHaveCount(1)
    const result = await para.evaluate((el, text) => {
      const selection = getSelection()!
      selection.selectAllChildren(el)
      const exact = selection.toString() === text && el.textContent === text
      selection.removeAllRanges()
      const found = "find" in window && typeof window.find === "function" && window.find("前，唯一目标", true, false, true)
      return { exact, found, selected: selection.toString(), fits: document.documentElement.scrollWidth <= innerWidth }
    }, text)
    expect(result).toEqual({ exact: true, found: true, selected: "前，唯一目标", fits: true })
  })

  test(layout + " keeps long tables accessible and opens a file from the correct earlier turn", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 360, height: 800 } : { width: 1440, height: 900 })
    const remote: string[] = []
    await page.route("https://example.invalid/**", route => {
      remote.push("unexpected image request")
      return route.abort()
    })
    const rows = Array.from({ length: 288 }, (_, i) =>
      "| " + i + " | " + (i === 272 ? "index.ts" : "更新完成") + " | Report | 25.67 |")
    const table = ["| Revision | Result | Entry | Cost |", "| --- | --- | --- | --- |", ...rows].join("\n")
    const content = "# Previous review\n\n" + table + "\n\n![Review diagram](https://example.invalid/review.png)"
    const ref = (dir: string) => [
      { role: "assistant", content: [{ type: "toolCall", id: dir, name: "read", arguments: { path: dir + "/index.ts" } }] },
      { role: "toolResult", toolCallId: dir, toolName: "read", content: [{ type: "text", text: dir }] },
    ]
    const reads = await personal(page, phone, [
      ...ref("alpha"), { role: "assistant", content },
      { role: "user", content: "Inspect a different file" },
      ...ref("beta"), { role: "assistant", content: "Review done." },
    ].map((item, i) => ({ ...item, timestamp: Date.now() + i })))
    const report = page.getByRole("table")
    await expect(report).toHaveCount(1)
    await expect(report.getByRole("columnheader")).toHaveText(["Revision", "Result", "Entry", "Cost"])
    await expect(report.locator("tbody tr")).toHaveCount(rows.length)
    await expect(report.locator("tbody tr").last()).toContainText("287")
    await expect(page.getByText("Review diagram", { exact: true })).toBeAttached()
    expect(remote).toEqual([])
    expect(reads).toEqual([])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    const file = report.getByRole("link", { name: "index.ts", exact: true })
    await file.focus()
    await file.press("Enter")
    await expect.poll(() => reads).toEqual(["alpha/index.ts"])
  })

  for (const ambiguous of [false, true]) {
    test(layout + " file links stay with their source turn" + (ambiguous ? " and offer a choice for duplicate paths" : ""), async ({ page }) => {
      const phone = layout === "Android"
      await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 })
      const read = (dir: string) => [
        { role: "assistant", content: [{ type: "toolCall", id: dir, name: "read", arguments: { path: dir + "/index.ts" } }] },
        { role: "toolResult", toolCallId: dir, toolName: "read", content: [{ type: "text", text: dir }] },
      ]
      const reads = await personal(page, phone, [
        ...read("alpha"), ...(ambiguous ? read("gamma") : []),
        { role: "assistant", content: "First `index.ts:2-3`" },
        { role: "user", content: "Second project" },
        ...read("beta"), { role: "assistant", content: "Second `index.ts:4`" },
      ].map((item, i) => ({ ...item, timestamp: Date.now() + i })))
      await page.locator('[data-pi-citation-pill][title="index.ts:2-3"]').click()
      if (ambiguous) {
        const picker = page.getByRole("dialog")
        await expect(picker).toContainText("gamma/index.ts")
        await expect(picker).not.toContainText("beta/index.ts")
        expect(reads).toEqual([])
        await picker.getByRole("button", { name: /alpha\/index\.ts/ }).click()
      }
      await expect.poll(() => reads.at(-1)).toBe("alpha/index.ts")
    })
  }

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

  test(layout + " file names, type icons and line badges stay centered in mixed-language prose", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 })
    const content = [
      "入口在 `index.ts:2-3`，",
      "图表脚本是 `chart.py`。",
      "配置见 **settings.json**",
      "结构见 [表结构](schema.sql)。",
      "See report.csv for details.",
      "结论见 复审结论.md。",
    ].join("\n\n")
    await personal(page, phone, content)
    const links = page.locator("[data-pi-citation-pill]")
    await expect(links).toHaveCount(6)
    await expect(links.locator(".pi-citation-line")).toHaveCount(1)
    await page.evaluate(() => document.fonts.ready)
    const measurements = await links.evaluateAll(items => {
      const center = (rect: DOMRect) => (rect.top + rect.bottom) / 2
      const textCenter = (element: Element) => {
        const range = document.createRange()
        range.selectNodeContents(document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!)
        return center(range.getBoundingClientRect())
      }
      return items.map(link => {
        const prose = textCenter(link.closest("p")!)
        const parts = [textCenter(link.children[1]), ...[...link.children].map(el => center(el.getBoundingClientRect()))]
        return { name: link.getAttribute("title"), offset: Math.max(...parts.map(y => Math.abs(y - prose))) }
      })
    })
    for (const { name, offset } of measurements) {
      // Allow for a fractional font size and platform font rounding.
      expect(offset, name || layout).toBeLessThanOrEqual(1)
    }
  })

  test(layout + " wraps trailing CJK punctuation with inline code, link, bold, and bare citations without false positives", async ({ page }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1440, height: 900 })
    const content = [
      "入口在 `index.ts:2-3`，图表脚本是 `chart.py`。",
      "结构见 [表结构](schema.sql)。配置见 **settings.json**，",
      "也可参考（见 `app.py:12`）和 README.md、config.ts。",
      "以及 复审结论.md）和 ./Dockerfile。",
      "普通代码 `foo()`，[外链](https://example.com)。[`remote.csv`](https://example.net/remote.csv)，",
      "Non-files: Node.js, React.tsx, Next.js, Solid.js, HTMX.js, Lodash.js, Auth.js, PDF.js, bun.sh, esm.sh, console.log, res.json, process.env, import.meta.env, 9 a.m., 5 p.m., A.C, B.R, C.H, v2.4.0, v1.2.c, docs.example.com/guide.md, raw.githubusercontent.com/org/repo/main/README.md, 127.0.0.1:8080/app.js, www.example.rs, https://example.com/a.md, user@example.md.",
    ].join("\n\n")
    await personal(page, phone, content)
    await page.evaluate(() => document.fonts.ready)

    // Only the 9 real citations become pills; none of the prose words, libraries, domains, emails, URLs, or code expressions do.
    const refs = page.locator("[data-pi-citation-pill]")
    await expect(refs).toHaveCount(9)
    expect(await refs.evaluateAll(items => items.map(item => item.getAttribute("title")))).toEqual([
      "index.ts:2-3",
      "chart.py",
      "schema.sql",
      "settings.json",
      "app.py:12",
      "README.md",
      "config.ts",
      "复审结论.md",
      "./Dockerfile",
    ])

    // No internal react-markdown `node` prop leaks into the rendered DOM.
    await expect(page.locator('[data-pi-part="prose"] [node]')).toHaveCount(0)

    // Non-citation inline code and external links are not wrapped in .pi-citation-tail.
    await expect(page.locator(".pi-citation-tail").filter({ hasText: "foo()" })).toHaveCount(0)
    await expect(page.locator(".pi-citation-tail").filter({ hasText: "外链" })).toHaveCount(0)
    await expect(page.locator(".pi-citation-tail").filter({ hasText: "remote.csv" })).toHaveCount(0)

    // Every citation followed by Chinese punctuation is wrapped in .pi-citation-tail, stays on the same line, and stays centered.
    const tails = await refs.evaluateAll(items => {
      const center = (rect: DOMRect) => (rect.top + rect.bottom) / 2
      return items.map(link => {
        const wrapper = link.closest(".pi-citation-tail")
        if (!wrapper) return { title: link.getAttribute("title"), wrapped: false }
        const style = getComputedStyle(wrapper)
        const punct = wrapper.lastChild!
        const range = document.createRange()
        range.selectNodeContents(punct)
        const tail = range.getBoundingClientRect()
        const box = link.getBoundingClientRect()
        return {
          title: link.getAttribute("title"),
          wrapped: true,
          display: style.display,
          whiteSpace: style.whiteSpace,
          punctText: punct.textContent,
          attached: punct.nodeType === Node.TEXT_NODE && tail.left >= box.right - 1 && tail.top < box.bottom && tail.bottom > box.top,
          offset: Math.abs(center(tail) - center(box)),
        }
      })
    })
    expect(tails).toHaveLength(9)
    for (const item of tails) {
      expect(item.wrapped, item.title || layout).toBe(true)
      expect(item.display, item.title || layout).toBe("inline-flex")
      expect(item.whiteSpace, item.title || layout).toBe("nowrap")
      expect(item.attached, `${item.title} (${item.punctText})`).toBe(true)
      expect(item.offset, `${item.title} (${item.punctText})`).toBeLessThanOrEqual(1.5)
    }
  })
}

test("the deployed script policy highlights a Python example on demand without moving or replacing selected code", async ({ page }) => {
  const { openDataRelay } = await import("../../test/helpers/data-relay.mjs")
  const relay = await openDataRelay({ webRoot: resolve("../web") })
  const origin = "http://127.0.0.1:" + relay.relay.viewerPort
  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin })
    const starts: string[] = [], closed: string[] = [], errors: string[] = []
    page.on("worker", worker => {
      starts.push(worker.url())
      worker.on("close", () => closed.push(worker.url()))
    })
    page.on("console", message => {
      if (message.type() === "error" && /Content Security Policy|wasm-eval/i.test(message.text())) errors.push("blocked")
    })
    const lines = Array.from({ length: 21 }, (_, i) => "value_" + i + " = '<span data-display-only>" + i + "</span>'")
    const sample = ["\x60\x60\x60python", ...lines, "\x60\x60\x60"].join("\n")
    const earlier = Array.from({ length: 48 }, (_, n) => ({
      role: n % 2 ? "user" : "assistant", timestamp: Date.now() - 50_000 + n * 1000,
      content: n === 0 ? sample : "Review " + n + " " + "Details and follow-up. ".repeat(5),
    }))
    await personal(page, false, earlier, { url: origin + "/" })
    const code = page.locator('[data-pi-part="code-block"] code')
    await expect(code).toHaveCount(1)
    expect(starts).toHaveLength(0)
    const before = await code.evaluate(async el => {
      await document.fonts.ready
      const selection = getSelection()!
      const range = document.createRange()
      range.setStart(el.firstChild!, 0)
      range.setEnd(el.firstChild!, "value_0".length)
      selection.removeAllRanges()
      selection.addRange(range)
      el.scrollIntoView({ block: "center" })
      await new Promise(requestAnimationFrame)
      return { top: el.getBoundingClientRect().top, height: el.getBoundingClientRect().height, text: el.textContent }
    })
    await expect.poll(() => starts.length).toBe(1)
    expect(new URL(starts[0]).origin).toBe(origin)
    await expect(code.locator("span")).toHaveCount(0)
    await page.keyboard.press("Control+c")
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("value_0")
    await page.evaluate(() => getSelection()?.removeAllRanges())
    await expect(code).toHaveAttribute("data-highlight", "shiki")
    expect(await code.evaluate(el => ({
      top: el.getBoundingClientRect().top, height: el.getBoundingClientRect().height, text: el.textContent,
    }))).toEqual(before)
    await expect(page.locator("[data-display-only]")).toHaveCount(0)
    await page.getByRole("button", { name: "Copy code" }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(lines.join("\n"))
    expect(errors).toEqual([])
    const visible = (value: boolean) => page.evaluate(shown => {
      Object.defineProperty(document, "hidden", { configurable: true, value: !shown })
      document.dispatchEvent(new Event("visibilitychange"))
    }, value)
    await visible(false)
    await expect.poll(() => closed.length).toBe(1)
    expect(await code.textContent()).toBe(before.text)
    await visible(true)
    await expect(code).toHaveAttribute("data-highlight", "shiki")
    expect(starts).toHaveLength(2)
  } finally {
    await relay.close()
  }
})

test("an unavailable module worker and a minified code block leave the original example selectable", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    Reflect.set(window, "workerAttempts", 0)
    window.Worker = new Proxy(window.Worker, {
      construct() {
        Reflect.set(window, "workerAttempts", Reflect.get(window, "workerAttempts") + 1)
        throw new DOMException("Module workers are unavailable", "NotSupportedError")
      },
    })
  })
  const python = "print('Example from the computer')"
  const long = "const x = 42; ".repeat(2110)
  await personal(page, false, [python, python + "\nprint(2)", long].map((text, i) => ({
    role: "assistant", timestamp: Date.now() + i, content: "\x60\x60\x60" + (i === 2 ? "js" : "python") + "\n" + text + "\n\x60\x60\x60",
  })))
  const code = page.locator('[data-pi-part="code-block"] code')
  await expect(code).toHaveCount(3)
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "workerAttempts"))).toBe(1)
  await expect(code.locator("span")).toHaveCount(0)
  expect(await code.first().textContent()).toBe(python)
  expect(await code.last().evaluate(node => {
    const selection = getSelection()!
    selection.selectAllChildren(node)
    return selection.toString()
  })).toBe(long)
})

test("a grammar finishing while a file line is selected keeps its text and scroll position", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (...args) {
      this.addEventListener("message", () => Reflect.set(window, "highlightDone", true), { once: true })
      Reflect.set(window, "releaseHighlight", () => {
        Reflect.deleteProperty(window, "releaseHighlight")
        Reflect.apply(post, this, args)
      })
    }
  })
  const lines = Array.from({ length: 160 }, (_, index) => "subtotal_" + index + " = " + index + " + 1")
  await personal(page, false, "See \x60example.py:68\x60 for details.", { file: lines.join("\n") })
  await page.locator('[data-pi-citation-pill][title="example.py:68"]').click()
  const panel = page.locator('[data-pi-part="code-view"]')
  const row = panel.locator('[data-pi-line="68"]')
  await expect(row).toBeInViewport()
  await expect(row).toHaveAttribute("data-highlighted", "true")
  await page.waitForFunction(() => !!Reflect.get(window, "releaseHighlight"))
  const y = await row.evaluate(node => {
    getSelection()!.selectAllChildren(node.lastElementChild!)
    Reflect.get(window, "releaseHighlight")()
    return node.getBoundingClientRect().top
  })
  await page.waitForFunction(() => Reflect.get(window, "highlightDone"))
  await row.evaluate(async () => {
    await new Promise(requestAnimationFrame)
    await new Promise(requestAnimationFrame)
  })
  await page.keyboard.press("Control+c")
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(lines[67])
  await page.evaluate(() => getSelection()?.removeAllRanges())
  await expect(panel).toHaveAttribute("data-highlight", "shiki")
  expect((await row.boundingBox())!.y).toBe(y)
  await expect(row.locator(":scope > span").last()).toHaveText(lines[67])
})

for (const layout of ["desktop", "Android"] as const) {
  test(layout + " jumps to a deep file citation and can find and copy earlier wrapped lines, including blank rows", async ({ page, context }) => {
    const phone = layout === "Android"
    await page.setViewportSize(phone ? { width: 320, height: 720 } : { width: 1440, height: 900 })
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    const lines = Array.from({ length: 2048 }, (_, i) => (i + 1) % 43 === 0 ? "" :
      "  const entry_" + String(i + 1).padStart(5, "0") + " = inspect(total[" + i + "]); // 复核小计与税率")
    if (!phone) lines[709] += "  // " + "Wide desktop row. ".repeat(120)
    await personal(page, phone, "Check \x60ledger.js:1700-1702\x60 first.", { file: lines.join("\r\n") })
    await page.locator("[data-pi-citation-pill]").last().click()
    const panel = page.locator('[data-pi-part="code-view"]')
    const hit = panel.locator('[data-pi-line="1700"]')
    // The full desktop row can be much wider than the viewport. Check
    // the line number and the first visible portion of the actual text.
    await expect(hit.locator(':scope > span[aria-hidden]')).toBeInViewport({ ratio: 0.5 })
    expect(await hit.evaluate(row => {
      const box = row.lastElementChild!.getBoundingClientRect()
      return row.contains(document.elementFromPoint(box.left + 5, box.top + 10))
    })).toBe(true)
    await expect(panel.locator("[data-highlighted=true]")).toHaveCount(3)
    if (!phone) {
      // The widest desktop line is initially off screen. Jumping past it
      // must leave the horizontal scrollbar available immediately.
      expect(await panel.evaluate(el => el.scrollWidth / el.clientWidth)).toBeGreaterThan(3)
    }
    const found = await panel.evaluate(async element => {
      const selection = getSelection()!
      selection.removeAllRanges()
      if (!("find" in window) || typeof window.find !== "function" || !window.find("entry_00181")) return false
      const row = element.querySelector<HTMLElement>('[data-pi-line="181"]')!
      if (!row.contains(selection.anchorNode)) return false
      row.scrollIntoView({ block: "center" })
      for (let frame = 0; frame < 8; frame++) await new Promise(requestAnimationFrame)
      const box = row.getBoundingClientRect()
      return selection.toString() === "entry_00181" && row.contains(document.elementFromPoint(box.left + 100, box.top + 10))
    })
    expect(found).toBe(true)
    // Copy a range extending well beyond the visible lines. Line numbers,
    // wrapping and section boundaries must not change the source.
    await panel.evaluate(element => {
      const start = element.querySelector('[data-pi-line="181"]')!.lastElementChild!
      const end = element.querySelector('[data-pi-line="422"]')!.lastElementChild!
      getSelection()!.setBaseAndExtent(start, 0, end, end.childNodes.length)
    })
    await page.keyboard.press("Control+c")
    await expect.poll(() => page.evaluate(async expected => (await navigator.clipboard.readText()) === expected,
      lines.slice(180, 422).join("\n"))).toBe(true)
  })
}

test("large file previews keep the full text searchable and wrapped lines numbered after resizing", async ({ page, context }) => {
  await page.setViewportSize({ width: 320, height: 720 })
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const code = (n: number) => "entry_" + String(n).padStart(5, "0")
  const lines = Array.from({ length: 15_000 }, (_, i) => i % 192 === 191 || i % 192 === 0 ? "" :
    "  const " + code(i + 1) + " = total[" + (i + 1) + "] + previous; // 复核本周计划")
  await personal(page, true, "Use \x60ledger.js:13910\x60 to verify the total.", { file: lines.join("\n") })
  await page.locator("[data-pi-citation-pill]").last().click()
  const panel = page.locator('[data-pi-part="code-view"]')
  await expect(panel.locator('[data-pi-line="13910"][data-highlighted=true]')).toBeInViewport()
  // The text is complete but the document does not need a row of DOM
  // elements for every line of a large log.
  expect(await panel.locator("*").count()).toBeLessThan(3000)
  const result = await panel.evaluate((root, expected) => {
    const selected = getSelection()!
    selected.removeAllRanges()
    if (!("find" in window) || typeof window.find !== "function" || !window.find(expected)) return false
    const owner = selected.anchorNode?.parentElement
    if (!owner || !root.contains(owner)) return false
    owner.scrollIntoView({ block: "start" })
    return selected.toString() === expected
  }, code(25))
  expect(result).toBe(true)
  for (const width of [320, 412]) {
    await page.setViewportSize({ width, height: 790 })
    await expect.poll(() => panel.evaluate(async (root, expected) => {
      const selection = getSelection()!
      if (selection.toString() !== expected) return false
      const range = selection.getRangeAt(0)
      const gutter = range.startContainer.parentElement?.previousElementSibling?.firstChild
      if (!gutter?.textContent) return false
      const offset = gutter.textContent.indexOf("\n25\n")
      if (offset < 0) return false
      const label = document.createRange()
      label.setStart(gutter, offset + 1)
      label.setEnd(gutter, offset + 3)
      return Math.abs(range.getBoundingClientRect().top - label.getBoundingClientRect().top) < 1 && root.contains(gutter)
    }, code(25))).toBe(true)
  }
  await panel.evaluate((root, [first, last]) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    let node: Node | null
    while ((node = walker.nextNode())) {
      const value = node.textContent || ""
      if (value.includes(first)) range.setStart(node, value.indexOf(first))
      if (value.includes(last)) {
        range.setEnd(node, value.indexOf(last) + last.length)
        getSelection()!.removeAllRanges()
        getSelection()!.addRange(range)
        return
      }
    }
    throw new Error("File text missing from selection")
  }, [code(181), code(770)])
  const selected = lines.slice(180, 770).join("\n")
  const expected = selected.slice(selected.indexOf(code(181)), selected.lastIndexOf(code(770)) + code(770).length)
  await page.keyboard.press("Control+c")
  await expect.poll(() => page.evaluate(async text => (await navigator.clipboard.readText()) === text, expected)).toBe(true)
})

for (const incomplete of [true, false]) {
  test("file downloads distinguish the original from a partial preview " + (incomplete ? "(excerpt)" : "(complete)"), async ({ page }) => {
    await page.setViewportSize({ width: 1380, height: 864 })
    const file = "第一行,📝\n第二行,ready\n"
    const reads = await personal(page, false, table, { file, truncated: incomplete })
    await page.locator("[data-pi-citation-pill]").first().click()
    const toolbar = page.locator('[data-pi-part="file-toolbar"]:visible')
    const save = toolbar.getByRole("button", { name: incomplete ? "Download preview only" : "Download file", exact: true })
    await expect(save).toBeEnabled()
    const result = page.waitForEvent("download")
    await save.click()
    const output = await result
    expect(output.suggestedFilename()).toBe((incomplete ? "preview-" : "") + table)
    expect(readFileSync(await output.path(), "utf8")).toBe(file)
    expect(reads).toEqual([table])
  })
}

test("Android waits for one native save of the preview, then allows an explicit retry", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const downloads: string[] = []
  page.on("download", file => downloads.push(file.suggestedFilename()))
  await page.addInitScript(() => {
    const files: object[] = []
    Object.assign(window, { files, Capacitor: {
      PluginHeaders: [{ name: "PiFileSaver", methods: [{ name: "saveFile", rtype: "promise" }] }],
      async nativePromise(plugin: string, method: string, file: object) {
        if (plugin !== "PiFileSaver" || method !== "saveFile") return {}
        files.push(file)
        return new Promise(resolve => Reflect.set(window, "endFile", resolve))
      },
    } })
  })
  const data = "文件开头\n👍"
  const reads = await personal(page, true, table, { file: data, truncated: true })
  await page.locator("[data-pi-citation-pill]").first().click()
  const save = page.getByRole("button", { name: "Download preview only", exact: true })
  await save.click()
  await expect(save).toBeDisabled()
  const files = () => page.evaluate(() => Reflect.get(window, "files") as object[])
  await expect.poll(files).toEqual([{ name: "preview-" + table, data, encoding: "utf8", mimeType: "text/plain" }])
  await save.evaluate(el => (el as HTMLButtonElement).click())
  await page.evaluate(() => Reflect.get(window, "endFile")({ saved: false }))
  await expect(save).toBeEnabled()
  expect(await files()).toHaveLength(1)
  await save.click()
  await expect.poll(async () => (await files()).length).toBe(2)
  await page.evaluate(() => Reflect.get(window, "endFile")({ saved: true, relativePath: "Download/Pi-Remote/preview-sample.csv" }))
  await expect(save).toBeEnabled()
  await expect(page.getByText(/Saved to Downloads: .*preview-sample\.csv/).first()).toBeVisible()
  expect(reads).toEqual([table])
  expect(downloads).toEqual([])
})

for (const truncated of [true, false]) {
  test("live session download keeps the reviewed text and its completeness " + (truncated ? "(excerpt)" : "(complete)"), async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 870 })
    const file = "Customer notes\n整理后的要点 📄\n"
    await personal(page, false, "Ready", { file, truncated })
    await page.locator('[data-pi-row-key="review"]:visible').first().click({ button: "right" })
    await page.locator('[data-pi-menu-item="export"]:visible').first().click()
    const dialog = page.locator('[data-slot="pi-export-dialog"]:visible')
    await expect(dialog).toContainText("Customer notes")
    if (truncated) await expect(dialog).toContainText("Export truncated")
    else await expect(dialog).not.toContainText("Export truncated")
    const download = page.waitForEvent("download")
    await page.getByRole("button", { name: /Download \.txt/ }).click()
    const saved = await download
    expect(saved.suggestedFilename()).toBe(truncated ? "preview-session.txt" : "session.txt")
    expect(readFileSync(await saved.path(), "utf8")).toBe(file)
  })
}
