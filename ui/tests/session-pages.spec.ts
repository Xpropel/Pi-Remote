import { createRequire } from "node:module"
import { expect, test, type Locator, type Page } from "@playwright/test"
import { openDataRelay, sessionRows } from "../../test/helpers/data-relay.mjs"

const load = createRequire(import.meta.url)
const { publisher } = load("../../test/helpers/catalog.cjs")

async function library(page: Page, titlePrefix = "", sealed = false, deviceName = "My device") {
  const { relay, connect, close } = await openDataRelay()
  try {
    const deviceId = "desk"
    const source = await connect([], "local")
    source.send({ type: "device_register", device: { sessionAccess: "all", id: deviceId, name: deviceName, requiresSealedContent: sealed, platform: "linux", projects: ["/work"] } })
    await expect.poll(() => relay.index.getDeviceRow("admin", deviceId)?.name).toBe(deviceName)
    const rows = sessionRows(259).map((row, i) => ({
      ...row, cwd: "/work", updatedAt: Date.now() - 10000 - i, name: titlePrefix + "Notebook " + i,
    }))
    const catalog = publisher(source, deviceId)
    await catalog.publish(rows, { full: true })
    await expect.poll(() => relay.index.listSessions("admin", deviceId).total).toBe(259)
    const login = async () => {
      await page.goto("http://127.0.0.1:" + relay.viewerPort + "/")
      await page.getByLabel("Viewer token", { exact: true }).fill(relay.cfg.viewerToken)
      await page.getByRole("button", { name: "Connect", exact: true }).click()
      await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 259")
    }
    const rename = async (i: number, name: string) => {
      await catalog.publish([{ ...rows[i], updatedAt: Date.now(), name }])
      await expect.poll(() => relay.index.getSession("admin", deviceId, rows[i].id)?.name).toBe(name)
    }
    return { login, rename, close, source, relay, connect }
  } catch (error) {
    await close()
    throw error
  }
}

/** Sweep the real scroll container in both directions. Logical indices
 * cover every result once, while a row's position remains stable between
 * adjacent viewports. A jump must render the visible rows in the next frame. */
async function visitRows(page: Page, selector: string, expected: number) {
  const scroll = page.locator(selector).first()
  await expect(scroll.locator('[data-session-index="0"]').first()).toHaveAttribute("aria-setsize", String(expected))
  const result = await scroll.evaluate(async el => {
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const ids = new Map<number, string>()
    const empty: number[] = []
    let duplicate = false, max = 0
    const height = el.scrollHeight
    const end = height - el.clientHeight
    const step = Math.max(1, Math.floor(el.clientHeight * .8))
    const positions = [0, end, end / 2, ...Array.from({ length: Math.ceil(end / step) }, (_, n) => n * step), end, 0]
    for (const top of positions) {
      el.scrollTop = top
      await frame()
      const rect = el.getBoundingClientRect()
      const covered = [0, 5, -5].some(y => document.elementFromPoint(rect.x + rect.width * .5, rect.top + rect.height * .55 + y)
        ?.closest("[data-session-index]"))
      if (!covered) empty.push(top)
      await frame()
      const nodes = el.querySelectorAll<HTMLElement>("[data-session-index]")
      max = Math.max(max, nodes.length)
      const positions = new Set<string>()
      for (const node of nodes) {
        const index = Number(node.getAttribute("aria-posinset"))
        const id = node.querySelector<HTMLElement>("[data-pi-row-key]")?.dataset.piRowKey ?? ""
        if (!id || positions.has(id) || (ids.has(index) && ids.get(index) !== id)) duplicate = true
        ids.set(index, id)
        positions.add(id)
      }
    }
    return { count: ids.size, distinct: new Set(ids.values()).size, duplicate, empty, max, drift: el.scrollHeight - height }
  })
  expect(result.empty).toEqual([])
  expect(result.max).toBeLessThan(90)
  expect(result.count).toBe(expected)
  expect(result.distinct).toBe(expected)
  expect(result.duplicate).toBe(false)
  expect(Math.abs(result.drift)).toBeLessThan(2)
}

test("a stale page and a lost roster delta recover across the real viewer and device sockets", async ({ page }) => {
  const host = await library(page)
  const more = page.locator("[data-load-older-sessions]:visible").first()
  let release: (() => void) | undefined
  let stale = 0, recoveries = 0, lost = 0, drop = false
  try {
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "query" && frame.op === "roster.get") recoveries++
        if (frame.type === "query" && frame.op === "sessions.list" && frame.params.cursor && !release) {
          release = () => server.send(raw)
          return
        }
        server.send(raw)
      })
      server.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "result" && frame.error?.code === "stale_cursor") stale++
        if (frame.type === "update" && frame.op === "roster" && frame.data.kind === "changes" && drop) {
          drop = false
          lost++
          return
        }
        client.send(raw)
      })
    })
    await host.login()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (await folder.isVisible()) await folder.click()
    await more.click()
    await expect.poll(() => !!release).toBe(true)
    await expect(more).toBeDisabled()
    await host.rename(258, "Moved while paging")
    release!()
    await expect.poll(() => stale).toBe(1)
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(more).toHaveCount(0)
    const keys = page.locator(".sb-scroll [data-pi-row-key]")
    await visitRows(page, ".sb-scroll", 259)
    await expect(keys.first()).toContainText("Moved while paging")
    drop = true
    await host.rename(257, "The dropped change")
    await expect.poll(() => lost).toBe(1)
    await host.rename(256, "The next change")
    await expect.poll(() => recoveries).toBe(1)
    await expect(keys.filter({ hasText: "The dropped change" })).toBeVisible()
    await expect(keys.filter({ hasText: "The next change" })).toBeVisible()
    await visitRows(page, ".sb-scroll", 259)
    expect(recoveries).toBe(1)
  } finally {
    await page.close()
    await host.close()
  }
})

test("mobile search keeps the query while loading the final page from a real device", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav: "list" })))
  const host = await library(page)
  try {
    await host.login()
    await page.getByRole("button", { name: "Search", exact: true }).click()
    const query = page.getByLabel("Search sessions", { exact: true })
    await query.fill("Notebook 258")
    const more = page.locator(".pm-search-results [data-load-older-sessions]")
    await expect(more).toContainText("100 / 259")
    await more.click()
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(query).toHaveValue("Notebook 258")
    await expect(more).toHaveCount(0)
    await expect(page.locator(".pm-search-row", { hasText: "Notebook 258" })).toHaveCount(1)
  } finally {
    await page.close()
    await host.close()
  }
})

test("preview retry reads the file without sending a prompt or starting Pi", async ({ page }) => {
  const host = await library(page)
  const writes: string[] = []
  host.source.socket.on("message", (raw: Buffer) => {
    const msg = JSON.parse(String(raw))
    if (msg.type === "command") {
      // Device connection and selection read settings and model lists.
      // A preview retry cannot issue any mutation, even under another name.
      if (!["get_state", "get_available_models", "get_commands", "get_prevent_sleep", "get_mcp_servers"].includes(msg.command)) {
        writes.push(msg.command)
      }
    } else if (["harness_start", "message"].includes(msg.type)) writes.push(msg.type)
  })
  try {
    await host.login()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (await folder.isVisible()) await folder.click()
    await page.locator('[data-pi-row-key="session-00000"]').first().click()
    const nextRead = () => host.source.next((msg: { type: string }) => msg.type === "session_preview")
    const read = await nextRead()
    const line = page.locator('[data-pi-part="stream-top"]')
    await expect(line).toContainText("Loading session preview")
    // The minimum protection mode belongs only to the read. Echo the
    // selection fields exactly as the computer does on a missing file.
    expect(read.requireSealed).toBe(false)
    host.source.send({ type: "session_preview_result", deviceId: read.deviceId, sessionId: read.sessionId,
      previewId: read.previewId, fileRevision: read.fileRevision, ok: false, code: "not_found" })
    await expect(line).toContainText("The device could not find this session file.")
    await line.getByRole("link", { name: "Retry preview" }).click()
    const retry = await nextRead()
    expect(retry.previewId).not.toBe(read.previewId)
    expect(retry.sessionId).toBe(read.sessionId)
    const archive = (previewId: string, text: string) => host.source.send({
      type: "session_archive", previewId, deviceId: retry.deviceId, fileRevision: retry.fileRevision,
      session: { id: retry.sessionId, messages: [{ id: "entry", role: "user", text }] },
    })
    archive(retry.previewId, "Current preview from the computer")
    archive(read.previewId, "Obsolete file result")
    await expect(page.getByText("Current preview from the computer", { exact: true })).toBeVisible()
    await expect(page.getByText("Obsolete file result", { exact: true })).toHaveCount(0)
    await expect(line.getByText("Retry preview")).toHaveCount(0)
    expect(writes).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

for (const mobile of [false, true]) {
  test((mobile ? "phone" : "desktop") + " can open the oldest title with one search and no intervening pages", async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 320, height: 720 })
    await page.addInitScript(() => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav: "list" })))
    const host = await library(page)
    const searches: string[] = []
    let pages = 0, starts = 0
    page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
      const frame = JSON.parse(String(payload))
      if (frame.type === "query" && frame.op === "sessions.list") pages++
      if (frame.type === "query" && frame.op === "sessions.search") searches.push(frame.params.query)
      if (frame.command === "harness_start" || frame.type === "message") starts++
    }))
    try {
      await host.login()
      const initial = pages
      await page.getByRole("button", { name: mobile ? "Search" : /Search sessions/ }).first().click()
      const query = page.getByLabel("Search sessions", { exact: true }).filter({ visible: true }).last()
      await query.fill("Notebook 258")
      expect(searches).toEqual([])
      const hit = page.locator(mobile ? ".pm-search-row" : ".sb-search-result", { hasText: "Notebook 258" })
      await expect(hit).toHaveCount(1)
      await expect(page.locator(".pi-older-finished")).toBeVisible()
      await expect(page.locator("[data-load-older-sessions]:visible").last()).toContainText("100 / 259")
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expect(searches).toEqual(["Notebook 258"])
      expect(pages).toBe(initial)
      if (mobile) await hit.click()
      else await query.press("Enter")
      const preview = await host.source.next((m: { type: string }) => m.type === "session_preview")
      expect(preview.sessionId).toBe("session-00258")
      host.source.send({ type: "session_archive", deviceId: "desk", previewId: preview.previewId, fileRevision: preview.fileRevision,
        session: { id: preview.sessionId, messages: [{ id: "entry", role: "user", text: "Preview of the oldest record" }] } })
      await expect(page.getByText("Preview of the oldest record", { exact: true })).toBeVisible()
      expect(starts).toBe(0)
    } finally {
      await page.close()
      await host.close()
    }
  })
}

test("changing a search discards a delayed match, and continuing a search does not extend the sidebar", async ({ page }) => {
  const host = await library(page)
  let release: (() => void) | undefined
  try {
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      server.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "result" && frame.op === "sessions.search" && !release) { release = () => client.send(raw); return }
        client.send(raw)
      })
    })
    await host.login()
    await page.getByRole("button", { name: /Search sessions/ }).first().click()
    const input = page.locator('input[aria-label="Search sessions"]:visible')
    const find = page.locator("[data-search-older-sessions]:visible")
    await input.fill("Notebook 258")
    await expect.poll(() => !!release).toBe(true)
    await input.fill("Notebook 1")
    await expect(find).toContainText("Continue searching")
    const hits = page.locator(".sb-search-result")
    await expect(hits).toHaveCount(51)
    release!()
    await find.click()
    await expect(hits).toHaveCount(91)
    await find.click()
    await expect(hits).toHaveCount(111)
    await expect(hits.filter({ hasText: "Notebook 258" })).toHaveCount(0)
    await input.fill("Notebook 258")
    await expect(hits).toHaveCount(0)
    await input.press("Escape")
    await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 259")
  } finally {
    await page.close()
    await host.close()
  }
})

async function addOffice(host: Awaited<ReturnType<typeof library>>) {
  const other = await host.connect([], "local")
  other.send({ type: "device_register", device: { sessionAccess: "all", id: "office", name: "Office", requiresSealedContent: false, platform: "linux", projects: ["/office"] } })
  const sessions = sessionRows(144).map((row, i) => ({
    ...row, cwd: "/office", id: "office-" + i, name: "Office " + i,
    firstMessage: i === 143 ? "Notebook 258 is in a preview" : "Other text",
  }))
  await publisher(other, "office").publish(sessions, { full: true })
  await expect.poll(() => host.relay.index.listSessions("admin", "office").total).toBe(144)
}

test("a previous device's pending search cannot populate a second device using the same query", async ({ page }) => {
  const host = await library(page, "Desk only · ")
  let release: (() => void) | undefined
  try {
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      server.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "result" && frame.op === "sessions.search" && frame.data?.deviceId === "desk") { release = () => client.send(raw); return }
        client.send(raw)
      })
    })
    await host.login()
    await addOffice(host)
    const search = async () => {
      await page.getByRole("button", { name: /Search sessions/ }).first().click()
      await page.locator('input[aria-label="Search sessions"]:visible').fill("Notebook 258")
    }
    await search()
    await expect.poll(() => !!release).toBe(true)
    await page.getByRole("button", { name: "Close search" }).click()
    await page.getByRole("button", { name: /Device:/ }).first().click()
    await page.getByRole("menuitem", { name: /Office/ }).click()
    await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 144")
    await search()
    await expect(page.locator(".sb-search-result")).toContainText("Office 143")
    release!()
    await page.getByRole("button", { name: "Close search" }).click()
    await search()
    await expect(page.locator(".sb-search-result")).toHaveCount(1)
    await expect(page.locator(".sb-search-result")).toContainText("Office 143")
    // The input and the sidebar search trigger intentionally repeat the query.
    // Only a result from the first device can contain this title prefix.
    await expect(page.locator(".sb-search-result-label")).toHaveText(["Office 143"])
    await expect(page.getByText("Desk only · Notebook 258", { exact: true })).toHaveCount(0)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a v4 greeting stops before any query or command and reports the required update", async ({ page }) => {
  const operations: string[] = []
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      operations.push(frame.type)
      if (frame.type === "auth") ws.send(JSON.stringify({
        type: "auth_result", ok: true, proto: 4, boot: "old", accountId: "admin", rooms: [], devices: [], caps: [],
      }))
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("synthetic-local")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(page.getByText("Update the app and relay to the same version, then reconnect.")).toBeVisible()
  expect(operations).toEqual(["auth"])
})

test("an older match hidden in another tab is withdrawn and stays hidden on a fresh index search", async ({ page, context }) => {
  const host = await library(page)
  const peer = await context.newPage()
  try {
    await host.login()
    await page.getByRole("button", { name: /Search sessions/ }).first().click()
    await page.locator('input[aria-label="Search sessions"]:visible').fill("Notebook 258")
    const row = page.locator(".sb-search-result", { hasText: "Notebook 258" })
    await expect(row).toBeVisible()
    await peer.goto(new URL("/healthz", page.url()).href)
    await peer.evaluate(() => localStorage.setItem("pi_remote_deleted_sessions",
      JSON.stringify({ "session-00258": Date.now() + 3600000 })))
    await expect(row).toHaveCount(0)
    await expect(page.locator(".pi-older-finished")).toBeVisible()
    await expect(row).toHaveCount(0)
    expect(host.relay.index.getSession("admin", "desk", "session-00258").deleted).toBe(false)
    await peer.evaluate(() => localStorage.removeItem("pi_remote_deleted_sessions"))
    await expect(row).toBeVisible()
  } finally {
    await peer.close()
    await page.close()
    await host.close()
  }
})

for (const mobile of [false, true]) {
  test((mobile ? "phone" : "desktop") + " reveals broad local matches as you scroll without another server read", async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 })
    const host = await library(page)
    let requests = 0
    page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
      if (["sessions.list", "sessions.search"].includes(JSON.parse(String(payload)).op)) requests++
    }))
    try {
      await host.login()
      await page.getByRole("button", { name: mobile ? "Search" : /Search sessions/ }).first().click()
      const input = page.locator('input[aria-label="Search sessions"]:visible')
      await input.fill("Notebook 258")
      const next = page.locator("[data-load-older-sessions]:visible").last()
      await next.click()
      await expect(next).toContainText("200 / 259")
      await next.click()
      const hits = page.locator(mobile ? ".pm-search-row" : ".sb-search-result-label")
      await expect(hits).toHaveCount(1)
      const count = requests
      await input.fill("Notebook")
      await expect(hits).toHaveCount(120)
      const scroll = () => page.locator(mobile ? ".pm-search-results" : ".sb-search-body").evaluate(el => { el.scrollTop = el.scrollHeight })
      await scroll()
      await expect(hits).toHaveCount(240)
      await scroll()
      await expect(hits).toHaveCount(259)
      await expect(hits.last()).toContainText("Notebook 258")
      await input.fill("Notebook 258")
      await expect(hits).toHaveCount(1)
      await input.fill("Notebook")
      await expect(hits).toHaveCount(120)
      expect(requests).toBe(count)
    } finally {
      await page.close()
      await host.close()
    }
  })
}

const longExcerpt = "İstanbul " + "消息".repeat(23) + " Amethyst 📑 " + "notes ".repeat(12).trimEnd()

for (const phone of [false, true]) {
  test((phone ? "phone" : "desktop") + " searches titles automatically and scans message pages only on explicit request", async ({ page }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 })
    const host = await library(page, "", false, "Alice’s computer in the corner of the project office")
    const scans: string[] = []
    const queries: string[] = []
    host.source.socket.on("message", (raw: Buffer) => {
      const frame = JSON.parse(String(raw))
      if (frame.type === "content_search") scans.push(frame.query)
    })
    page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
      const frame = JSON.parse(String(payload))
      if (frame.type === "query" && frame.op === "sessions.search") queries.push(frame.params.query)
    }))
    const next = () => host.source.next((frame: { type: string }) => frame.type === "content_search")
    try {
      await host.login()
      await page.getByRole("button", { name: phone ? "Search" : /Search sessions/ }).first().click()
      const input = page.locator('input[aria-label="Search sessions"]:visible')
      for (const part of ["am", "amet", "amethyst"]) await input.fill(part)
      await expect(page.locator(".pi-older-finished")).toContainText("Finished searching")
      expect(queries).toEqual(["amethyst"])
      expect(scans).toEqual([])
      const action = page.locator("[data-search-content]:visible")
      await action.click()
      const first = await next()
      expect(first.files.length).toBe(200)
      expect(scans).toEqual(["amethyst"])
      await expect(action).toContainText("Cancel search")
      await action.click()
      const cancellation = await host.source.next((frame: { type: string }) => frame.type === "content_cancel")
      expect(cancellation.requestId).toBe(first.requestId)
      await expect(action).toContainText("Search messages")
      await action.click()
      const retry = await next()
      expect(retry.requestId).not.toBe(first.requestId)
      host.source.send({ type: "content_result", deviceId: "desk", requestId: retry.requestId, ok: true,
        data: { results: [], scannedFiles: 197, partialFiles: 1, skippedFiles: 2 } })
      await expect(action).toContainText("Search more files")
      const label = action.getByText("Search more files", { exact: true })
      expect(await label.evaluate(el =>
        el.getBoundingClientRect().height < parseFloat(getComputedStyle(el).lineHeight) * 1.5)).toBe(true)
      await expect(page.getByText(/197 of 259 files/)).toBeVisible()
      await expect(page.getByText("No messages matched.")).toHaveCount(0)
      await action.click()
      const last = await next()
      expect(last.files.length).toBe(59)
      const row = last.files.at(-1)
      host.source.send({ type: "content_result", deviceId: "desk", requestId: last.requestId, ok: true, data: {
        results: [{ ...row, session: "/sessions/258.jsonl", title: "By message", cwd: "/work", mtime: Date.now(),
          matchCount: 1, snippets: [{ text: longExcerpt }] }],
        scannedFiles: 59, partialFiles: 0, skippedFiles: 0,
      } })
      const hit = page.getByText("By message", { exact: true })
      await expect(hit).toBeVisible()
      const term = page.locator("mark:visible").filter({ hasText: "Amethyst" })
      await expect(term).toHaveText("Amethyst")
      await expect(term).toBeInViewport({ ratio: 1 })
      await expect(term.locator("..")).toHaveText(longExcerpt)
      await expect(page.getByText(/256 of 259 files.*1 partially searched.*2 skipped/)).toBeVisible()
      await expect(action).toHaveCount(0)
      expect(scans.length).toBe(3)
      await hit.click()
      const preview = await host.source.next((frame: { type: string }) => frame.type === "session_preview")
      expect(preview.sessionId).toBe(row.id)
    } finally {
      await page.close()
      await host.close()
    }
  })
}

test("palette keeps highlighted body matches inside separate rows and opens the selected message", async ({ page }) => {
  const host = await library(page)
  try {
    await host.login()
    await page.keyboard.press("Control+k")
    const input = page.getByRole("combobox", { name: "Search commands and sessions" })
    await input.fill("amethyst")
    await page.locator("[data-search-content]:visible").click()
    const scan = await host.source.next((frame: { type: string }) => frame.type === "content_search")
    const results = [0, 1].map(i => ({
      ...scan.files[i], session: `/sessions/${i}.jsonl`, title: `Body hit ${i}`, cwd: "/work", mtime: Date.now(),
      matchCount: 1, snippets: [{ text: i ? "One Amethyst" : longExcerpt }],
    }))
    host.source.send({ type: "content_result", deviceId: "desk", requestId: scan.requestId, ok: true,
      data: { results, scannedFiles: scan.files.length, partialFiles: 0, skippedFiles: 0 } })
    const rows = page.getByRole("option").filter({ hasText: "Body hit" })
    await expect(rows).toHaveCount(2)
    const contained = await rows.evaluateAll(options => options.every(option => {
      const rect = option.getBoundingClientRect()
      return Array.from(option.children).every(item => {
        const child = item.getBoundingClientRect()
        return child.top >= rect.top && child.bottom <= rect.bottom
      })
    }))
    expect(contained).toBe(true)
    await expect(rows.locator("mark")).toHaveText(["Amethyst", "Amethyst"])
    await expect(rows.last().locator("mark")).toBeInViewport({ ratio: 1 })
    // The reversed clipping direction for leading context must not move
    // a separating space to the beginning of the line.
    const gap = await rows.last().locator("mark").evaluate(term => {
      const prefix = term.parentElement?.querySelector("bdi")?.firstChild
      if (!prefix) return 0
      const word = document.createRange()
      word.setStart(prefix, 0)
      word.setEnd(prefix, 3)
      return term.getBoundingClientRect().left - word.getBoundingClientRect().right
    })
    expect(gap).toBeGreaterThan(1)
    await input.press("ArrowDown")
    await expect(rows.last()).toHaveAttribute("aria-selected", "true")
    await input.press("Enter")
    const preview = await host.source.next((frame: { type: string }) => frame.type === "session_preview")
    expect(preview.sessionId).toBe(results[1].id)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a protected computer discloses the title lookup and never leaks a message-search term without a content key", async ({ page }) => {
  const host = await library(page, "", true)
  const disclosed: string[] = []
  page.on("websocket", ws => ws.on("framesent", ({ payload }) => {
    const frame = JSON.parse(String(payload))
    if (String(payload).includes("Notebook 258")) disclosed.push(frame.op)
  }))
  try {
    await host.login()
    await page.getByRole("button", { name: /Search sessions/ }).first().click()
    await page.locator('input[aria-label="Search sessions"]:visible').fill("Notebook 258")
    const titles = page.locator("[data-search-older-sessions]:visible")
    await expect(titles).toContainText("plain text")
    await page.locator("[data-search-content]:visible").click()
    await expect(page.getByText("A matching content key is required to search messages.")).toBeVisible()
    expect(disclosed).toEqual([])
    await titles.click()
    await expect(page.locator(".sb-search-result-label")).toHaveText(["Notebook 258"])
    expect(disclosed).toEqual(["sessions.search"])
  } finally {
    await page.close()
    await host.close()
  }
})

for (const palette of [false, true]) {
  test((palette ? "palette" : "sidebar") + " keeps a keyboard choice through live reordering and never runs a replacement", async ({ page }) => {
    const host = await library(page, "", true)
    try {
      await host.login()
      if (palette) await page.keyboard.press("Control+k")
      else await page.getByRole("button", { name: /Search sessions/ }).first().click()
      const input = page.getByRole("combobox", { name: palette ? "Search commands and sessions" : "Search sessions" })
      await input.fill("Notebook")
      const rows = page.getByRole("option").filter({ hasText: "Notebook" })
      await expect(rows).toHaveCount(100)
      await input.press("ArrowDown")
      const chosen = page.getByRole("option", { selected: true })
      await expect(chosen).toContainText("Notebook 1")
      const id = await input.getAttribute("aria-activedescendant")
      if (!id) throw new Error("Missing active option")
      await host.rename(11, "Notebook promoted")
      await expect(rows.first()).toContainText("Notebook promoted")
      await expect(input).toHaveAttribute("aria-activedescendant", id)
      await host.rename(1, "No longer a match")
      await expect(rows).toHaveCount(99)
      await expect(chosen).toHaveCount(0)
      await input.press("Enter")
      await expect(input).toBeFocused()
      await input.press("ArrowDown")
      await expect(rows.first()).toHaveAttribute("aria-selected", "true")
    } finally {
      await page.close()
      await host.close()
    }
  })
}

test("palette keyboard selection stays in view on a short screen and resets when typing", async ({ page }) => {
  await page.setViewportSize({ width: 1120, height: 460 })
  const host = await library(page, "", true)
  try {
    await host.login()
    await page.keyboard.press("Control+k")
    const input = page.getByRole("combobox", { name: "Search commands and sessions" })
    await input.fill("Notebook")
    const rows = page.getByRole("option").filter({ hasText: "Notebook" })
    await expect(rows).toHaveCount(100)
    const card = page.getByRole("dialog", { name: "Command palette" })
    await expect(card).toBeInViewport({ ratio: 1 })
    await input.press("ArrowUp")
    await expect(rows.last()).toHaveAttribute("aria-selected", "true")
    await expect(rows.last()).toBeInViewport({ ratio: 1 })
    await expect(input).toBeInViewport({ ratio: 1 })
    await input.press("ArrowDown")
    await expect(rows.first()).toBeInViewport({ ratio: 1 })
    await input.press("ArrowUp")
    await expect(rows.last()).toBeInViewport({ ratio: 1 })
    await input.fill("Notebook 1")
    await expect(rows.first()).toHaveAttribute("aria-selected", "true")
    await expect(rows.first()).toBeInViewport({ ratio: 1 })
    await expect(page.locator("[data-search-content]:visible")).toBeInViewport({ ratio: 1 })
    await expect(input).toBeFocused()
  } finally {
    await page.close()
    await host.close()
  }
})

test("the command palette searches beyond the first 50 rows without moving the library cursor", async ({ page }) => {
  const host = await library(page)
  try {
    await host.login()
    await page.keyboard.press("Control+k")
    const input = page.getByRole("combobox", { name: "Search commands and sessions" })
    await expect(input).toBeVisible()
    await input.fill("Notebook 91")
    await expect(page.getByText("Notebook 91", { exact: true })).toBeVisible()
    await input.fill("Notebook 258")
    await expect(page.getByText("Notebook 258", { exact: true })).toBeVisible()
    await expect(page.locator("[data-search-content]:visible")).toContainText("Search messages")
    await input.press("Escape")
    await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 259")
  } finally {
    await page.close()
    await host.close()
  }
})


test("phone list keeps its measurement across title changes and remeasures a new row height", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const host = await library(page)
  try {
    await host.login()
    const list = page.locator(".pm-chats-list")
    const scroll = page.locator(".pm-home-scroll")
    await expect(list.locator('[data-session-index="0"]')).toHaveAttribute("aria-setsize", "100")
    const height = await list.evaluate(async el => {
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const measure = el.getBoundingClientRect.bind(el)
      el.dataset.measured = "0"
      el.getBoundingClientRect = () => {
        el.dataset.measured = String(Number(el.dataset.measured) + 1)
        return measure()
      }
      return el.scrollHeight
    })
    for (const i of [2, 3, 4]) {
      const title = "New name " + i
      await host.rename(i, title)
      await expect(list.locator('[data-session-index="0"]')).toContainText(title)
    }
    // Updating text at a fixed pitch must not force a synchronous layout.
    await expect(list).toHaveAttribute("data-measured", "0")
    // The first session changed. Size changes must still be noticed even
    // when that original row leaves the mounted window.
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(list.locator('[data-session-index="95"]')).toBeInViewport()
    await page.addStyleTag({ content: ".pm-chats-list .pm-swipe { min-height: 80px !important }" })
    await expect.poll(() => list.evaluate(el => el.scrollHeight)).toBeGreaterThan(height + 1800)
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(list.locator('[data-session-index="95"]')).toBeInViewport()
    await visitRows(page, ".pm-home-scroll", 100)
  } finally {
    await page.close()
    await host.close()
  }
})

// A trackpad or touch scroll can leave the keyboard cursor far outside
// the mounted range. Both Tab directions must reach the adjacent session.
async function checkPhoneTabOrder(page: Page, scroll: Locator) {
  const active = scroll.locator("[data-pi-row-key]:focus")
  for (const [key, next, back] of [["Tab", "session-00006", "Shift+Tab"], ["Shift+Tab", "session-00004", "Tab"]]) {
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(scroll.locator('[data-pi-row-key="session-00250"]')).toBeInViewport()
    await expect(active).toHaveAttribute("data-pi-row-key", "session-00005")
    await page.keyboard.press(key)
    await expect(active).toHaveAttribute("data-pi-row-key", next)
    await expect(active).toBeInViewport()
    await page.keyboard.press(back)
    await expect(active).toHaveAttribute("data-pi-row-key", "session-00005")
  }
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(scroll.locator('[data-pi-row-key="session-00250"]')).toBeInViewport()
  await page.keyboard.press("Shift+F10")
  const actions = page.locator(".pm-longpress-card")
  await expect(actions).toHaveAccessibleName("Notebook 5 session actions")
  await expect(actions.getByRole("button", { name: "Pin", exact: true })).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(actions).toHaveCount(0)
  await expect(active).toHaveAttribute("data-pi-row-key", "session-00005")
  await expect(active).toBeInViewport()
}

for (const mobile of [false, true]) {
  test((mobile ? "phone" : "desktop") + " keeps keyboard focus and all 259 session positions across fast scrolls and resize", async ({ page }) => {
    if (mobile) await page.setViewportSize({ width: 390, height: 844 })
    const host = await library(page)
    try {
      await host.login()
      const selector = mobile ? ".pm-home-scroll" : ".sb-scroll"
      const scroll = page.locator(selector).first()
      const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
      if (!mobile && await folder.isVisible()) await folder.click()
      const more = page.locator("[data-load-older-sessions]:visible").first()
      await more.click()
      await expect(more).toContainText("200 / 259")
      await more.click()
      await expect(more).toHaveCount(0)
      await scroll.evaluate(el => { el.scrollTop = 0 })
      const focused = scroll.locator('[data-pi-row-key="session-00005"]')
      await focused.focus()
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
      await expect(scroll.locator('[data-pi-row-key="session-00250"]')).toBeVisible()
      await expect(focused).toBeFocused()
      if (mobile) await checkPhoneTabOrder(page, scroll)
      await page.setViewportSize(mobile ? { width: 425, height: 712 } : { width: 1180, height: 680 })
      await visitRows(page, selector, 259)
      await expect(focused).toBeFocused()
      if (mobile) {
        await focused.press("Shift+F10")
        const card = page.locator(".pm-longpress-card")
        await expect(card).toHaveAccessibleName("Notebook 5 session actions")
        await card.getByRole("button", { name: "Rename", exact: true }).click()
      } else {
        await focused.click({ button: "right" })
        await page.locator('[data-pi-menu-item="rename"]:visible').first().click()
      }
      await expect(page.locator('[data-cw-id="pi-rename-input"]')).toHaveValue("Notebook 5")
      expect(host.source.messages.some(msg => msg.type === "session_file")).toBe(false)
    } finally {
      await page.close()
      await host.close()
    }
  })
}

// A list landing must not download, mark as viewed or configure a live
// conversation that the owner has never opened.
async function mobileLanding(page: Page, mobileNav: "list" | "drawer" = "list") {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(mobileNav => localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav })), mobileNav)
  const host = await library(page)
  const subscriptions: string[] = [], lookups: string[] = [], previews: string[] = []
  const commands: string[] = [], pages: string[] = []
  let hold = false, release: (() => void) | undefined
  const url = "http://127.0.0.1:" + host.relay.viewerPort + "/"
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
    const server = client.connectToServer()
    client.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame.type === "subscribe") subscriptions.push(frame.room)
      if (frame.type === "query" && frame.op === "sessions.get") lookups.push(frame.params.sessionId)
      if (frame.type === "query" && frame.op === "sessions.preview") previews.push(frame.params.sessionId)
      if (frame.type === "query" && frame.op === "sessions.list") pages.push(frame.params.cursor || "first")
      if (frame.type === "command") commands.push(frame.command)
      server.send(raw)
    })
    server.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (hold && frame.type === "result" && frame.op === "sessions.get") {
        hold = false
        release = () => client.send(raw)
      } else client.send(raw)
    })
  })
  const live = async (id: string) => {
    const peer = await host.connect([], "local")
    peer.send({ type: "room_register", room: {
      id, deviceId: "desk", name: "Live " + id, cwd: "/work", platform: "linux", epoch: 1, instance: id,
    } })
    expect((await peer.next(msg => msg.type === "room_registered" || msg.type === "error")).type).toBe("room_registered")
  }
  const visit = (n: number) => page.goto(url + "?device=desk&session=session-" + String(n).padStart(5, "0"))
  const openAlert = async (deviceId: string, roomId: string) => {
    host.relay.inbox.upsertScheduleError({
      key: "sched:sch_0123456789", accountId: "admin", deviceId, roomId,
      at: Date.now(), title: "Scheduled report failed",
    })
    host.relay.rooms.broadcastRoomList()
    await page.getByRole("button", { name: /Pending \(1\)/ }).click()
    await page.locator(".pm-inbox-open", { hasText: "Scheduled report failed" }).click()
  }
  return {
    ...host, subscriptions, commands, pages, lookups, previews, live, visit, url, openAlert,
    hold: () => { hold = true }, waiting: () => !!release, release: () => release?.(),
  }
}

test("a phone device link opens that list without subscribing to the previously viewed conversation", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.live("session-00000")
    await host.login()
    await addOffice(host)
    await page.locator('[data-pi-row-key="session-00000"]').first().click()
    await expect.poll(() => host.subscriptions).toEqual(["session-00000"])
    await page.goto(host.url + "?keep=1&device=office#reading")
    await expect(page.getByRole("button", { name: /Switch device: current Office/ })).toBeVisible()
    await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 144")
    expect(host.subscriptions).toEqual(["session-00000"])
    expect(host.previews).toEqual([])
    expect(host.lookups).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("switching a phone list between computers replaces the address and survives reload", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    await addOffice(host)
    await page.goto(host.url + "?keep=1&device=desk#reading")
    const trigger = page.getByRole("button", { name: /Switch device:/ })
    await expect(trigger).toHaveAccessibleName(/My device/)
    await trigger.click()
    await page.getByRole("menuitemradio", { name: /Office/ }).click()
    await expect(trigger).toHaveAccessibleName(/Office/)
    await expect(page).toHaveURL(host.url + "?keep=1&device=office#reading")
    await expect(trigger).toBeFocused()
    await page.reload()
    await expect(trigger).toHaveAccessibleName(/Office/)
    await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 144")
    expect(host.subscriptions).toEqual([])
    expect(host.previews).toEqual([])
    // A closed menu can leave a forward entry. One Back must reach the
    // preceding page, without an extra stop at the original Desk list.
    await page.goBack()
    await expect(page).toHaveURL(host.url)
  } finally {
    await page.close()
    await host.close()
  }
})

for (const viaHub of [false, true]) {
  test("switching computers via " + (viaHub ? "Device Center" : "the drawer") + " leaves the previous chat", async ({ page }) => {
    const host = await mobileLanding(page, "drawer")
    const errors: string[] = []
    page.on("pageerror", error => errors.push(error.message))
    try {
      await host.live("session-00000")
      await host.login()
      await addOffice(host)
      await page.locator('[data-pi-row-key="session-00000"]').first().click()
      await expect.poll(() => host.subscriptions).toEqual(["session-00000"])
      await page.getByRole("button", { name: /Open sidebar/ }).click()
      await page.getByRole("button", { name: /Switch device: current My device/ }).click()
      if (viaHub) {
        await page.getByRole("menuitem", { name: /Device Center/ }).click()
        await page.locator('[data-pi-device-card="office"]').click()
      } else {
        await page.getByRole("menuitemradio", { name: /Office/ }).click()
      }
      await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
      await expect(page.locator("[data-load-older-sessions]:visible").first()).toContainText("100 / 144")
      await expect(page).toHaveURL(host.url + "?device=office")
      expect(host.subscriptions).toEqual(["session-00000"])
      expect(host.previews).toEqual([])
      // An explicit Forward still owns the old chat. Returning from there
      // must honor the computer on the list entry, without a stale choice.
      await page.goForward()
      await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
      await expect.poll(() => host.subscriptions).toEqual(["session-00000", "session-00000"])
      await page.goBack()
      await expect(page.getByRole("button", { name: /Switch device: current Office/ })).toBeVisible()
      await expect(page).toHaveURL(host.url + "?device=office")
      expect(errors).toEqual([])
    } finally {
      await page.close()
      await host.close()
    }
  })
}

test("phone list requests only the chosen live room, then restores it on reload", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.live("session-00000")
    await host.live("session-00001")
    await host.login()
    const chosen = page.locator('[data-pi-row-key="session-00001"]:visible').first()
    await expect(chosen).toBeVisible()
    expect(host.subscriptions).toEqual([])
    expect(host.commands).not.toContain("set_approval_policy")
    await chosen.click()
    await expect.poll(() => host.subscriptions.at(-1)).toBe("session-00001")
    expect(host.subscriptions).toEqual(["session-00001"])
    await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
    await page.reload()
    await expect.poll(() => host.subscriptions.slice(-2)).toEqual(["session-00001", "session-00001"])
    expect(host.lookups).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("Back returns a phone reader to the same list position and focused session", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await host.login()
    const scroll = page.locator(".pm-home-scroll")
    const more = scroll.locator("[data-load-older-sessions]")
    await more.click()
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(more).toHaveCount(0)
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    const row = scroll.locator('[data-pi-row-key="session-00250"]')
    await expect(row).toBeInViewport()
    await row.focus()
    const position = () => scroll.evaluate(el => el.scrollTop)
    const before = await position()
    expect(before).toBeGreaterThan(10_000)
    await row.press("Enter")
    await expect.poll(() => host.previews).toEqual(["session-00250"])
    await page.evaluate(() => {
      const mount = new MutationObserver(() => {
        const scroll = document.querySelector<HTMLElement>(".pm-home-scroll")
        if (!scroll) return
        mount.disconnect()
        const paint = new ResizeObserver(() => {
          paint.disconnect()
          const box = scroll.getBoundingClientRect()
          const covered = [.3, .5, .7].every(y =>
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height * y)?.closest("[data-pi-row-key]"))
          Object.assign(window, { firstListPaint: { top: scroll.scrollTop, covered } })
        })
        paint.observe(scroll)
      })
      mount.observe(document.body, { subtree: true, childList: true })
    })
    await page.goBack()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    await expect.poll(position).toBeCloseTo(before, 0)
    await expect(row).toBeInViewport()
    await expect(row).toBeFocused()
    expect(await page.evaluate(() => Reflect.get(window, "firstListPaint"))).toEqual({ top: before, covered: true })
    expect(host.pages).toHaveLength(3)
  } finally {
    await page.close()
    await host.close()
  }
})

test("closing phone search or settings preserves the folder view and its reading position", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    await page.getByRole("button", { name: "More", exact: true }).click()
    const folders = page.locator('[data-home-view="folders"]')
    const scroll = folders.locator(".pm-home-scroll")
    await folders.locator('.pm-group-toggle[aria-expanded="false"]').first().click()
    await scroll.evaluate(el => { el.scrollTop = 2080 })
    const position = () => scroll.evaluate(el => el.scrollTop)
    await expect.poll(position).toBe(2080)
    for (const button of ["Search", "Settings"]) {
      await page.getByRole("button", { name: button, exact: true }).click()
      await expect(folders).toHaveCount(0)
      await page.goBack()
      await expect(folders).toBeVisible()
      await expect.poll(position).toBe(2080)
      await expect(page.getByRole("button", { name: button, exact: true })).toBeFocused()
    }
    await addOffice(host)
    await page.getByRole("button", { name: /Switch device:/ }).click()
    await page.getByRole("menuitemradio", { name: /Office/ }).click()
    await expect(page.getByRole("button", { name: /Switch device: current Office/ })).toBeVisible()
    await expect(page.locator('[data-home-view="chats"]')).toBeVisible()
    expect(await page.locator(".pm-home-scroll").evaluate(el => el.scrollTop)).toBe(0)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a drawer session replaces the chat address after its menu closes", async ({ page }) => {
  const host = await mobileLanding(page, "drawer")
  try {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await host.live("session-00000")
    await host.live("session-00001")
    await host.login()
    await page.locator('[data-pi-row-key="session-00000"]').first().click()
    await page.getByRole("button", { name: /Open sidebar/ }).click()
    await page.locator('.pm-drawer [data-pi-row-key="session-00001"]').click()
    await expect.poll(() => host.subscriptions).toEqual(["session-00000", "session-00001"])
    const address = host.url + "?device=desk&session=session-00001"
    await expect(page).toHaveURL(address)
    await page.goBack()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    await page.goForward()
    await expect(page).toHaveURL(address)
    await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
    expect(host.subscriptions).toEqual(["session-00000", "session-00001"])
  } finally {
    await page.close()
    await host.close()
  }
})

test("an expanded phone drawer keeps all 259 sessions reachable without mounting the full catalog", async ({ page }) => {
  const host = await mobileLanding(page, "drawer")
  try {
    await page.emulateMedia({ reducedMotion: "reduce" })
    await host.live("session-00000")
    await host.login()
    await page.locator('[data-pi-row-key="session-00000"]').first().click()
    await page.getByRole("button", { name: /Open sidebar/ }).click()
    const scroll = page.locator(".pm-drawer-scroll")
    const more = scroll.locator("[data-load-older-sessions]")
    await more.click()
    await expect(more).toContainText("200 / 259")
    await more.click()
    await expect(more).toHaveCount(0)
    await scroll.evaluate(el => { el.scrollTop = 0 })
    const row = scroll.locator('[data-pi-row-key="session-00005"]')
    await row.focus()
    expect(await scroll.locator("[data-pi-row-key]").count()).toBeLessThan(90)
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight })
    await expect(scroll.locator('[data-pi-row-key="session-00250"]')).toBeInViewport()
    await expect(row).toBeFocused()
    await checkPhoneTabOrder(page, scroll)
    await page.setViewportSize({ width: 425, height: 712 })
    await visitRows(page, ".pm-drawer-scroll", 259)
    await expect(row).toBeFocused()
    await scroll.evaluate(el => { el.scrollTop = 9000 })
    await expect(scroll.locator('[data-pi-row-key="session-00180"]')).toBeInViewport()
    await page.keyboard.press("Escape")
    await expect(scroll).toHaveCount(0)
    await page.getByRole("button", { name: /Open sidebar/ }).click()
    await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBe(9000)
    await expect(scroll.locator('[data-pi-row-key="session-00180"]')).toBeInViewport()
    expect(host.subscriptions).toEqual(["session-00000"])
    expect(host.previews).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("a phone Pending item opens an older session with one scoped read and no page scan", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    const roomId = "session-00258"
    await host.openAlert("desk", roomId)
    await expect.poll(() => host.previews).toEqual([roomId])
    await expect(page).toHaveURL(host.url + "?device=desk&session=" + roomId)
    expect(host.lookups).toEqual([roomId])
    expect(host.pages).toEqual(["first"])
    expect(host.subscriptions).toEqual([])
    await page.goBack()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
  } finally {
    await page.close()
    await host.close()
  }
})

test("cancelling a Pending lookup on another computer leaves its list available for a fresh choice", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    await addOffice(host)
    host.hold()
    await host.openAlert("office", "office-143")
    await expect.poll(host.waiting).toBe(true)
    await expect(page).toHaveURL(host.url + "?device=office&session=office-143")
    await page.goBack()
    await expect(page.getByRole("button", { name: /Switch device: current Office/ })).toBeVisible()
    host.release()
    await page.locator('[data-pi-row-key="office-0"]').first().click()
    await expect.poll(() => host.previews).toEqual(["office-0"])
    expect(host.lookups).toEqual(["office-143"])
    expect(host.subscriptions).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("a phone link to a later history page performs one scoped lookup", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    await host.visit(258)
    await expect.poll(() => host.previews, { timeout: 7000 }).toEqual(["session-00258"])
    expect(host.lookups).toEqual(["session-00258"])
    expect(host.subscriptions).toEqual([])
    expect(host.pages.every(id => id === "first")).toBe(true)
    await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
    await expect(page.locator('[data-pi-opening]')).toHaveCount(0)
  } finally {
    await page.close()
    await host.close()
  }
})

test("a timed-out phone link retries the same lookup and ignores its late first result", async ({ page }) => {
  await page.clock.install()
  const host = await mobileLanding(page)
  try {
    await page.setViewportSize({ width: 320, height: 620 })
    await host.login()
    host.hold()
    await host.visit(258)
    await expect.poll(host.waiting).toBe(true)
    const opening = page.locator("[data-pi-opening]")
    await expect(opening).toHaveAttribute("data-pi-opening", "loading")
    await page.clock.fastForward(5100)
    await expect(opening).toHaveAttribute("data-pi-opening", "unavailable")
    const retry = opening.getByRole("button", { name: "Retry", exact: true })
    await expect(opening).toContainText("Request timed out")
    await expect(retry).toBeInViewport({ ratio: 1 })
    expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await retry.click()
    await expect.poll(() => host.previews).toEqual(["session-00258"])
    expect(host.lookups).toEqual(["session-00258", "session-00258"])
    await expect(opening).toHaveCount(0)
    host.release()
    await page.goBack()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    expect(host.previews).toHaveLength(1)
    expect(host.subscriptions).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("going back abandons a deferred phone link without selecting the late history result", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    host.hold()
    await host.visit(254)
    await expect.poll(host.waiting).toBe(true)
    await page.getByRole("button", { name: "Back to session list", exact: true }).first().click()
    await expect(page.locator('[data-load-older-sessions]:visible').first()).toContainText("100 / 259")
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    // The relay may already have finished its local read. Late delivery
    // cannot activate that row or supersede the next explicit selection.
    host.release()
    await page.locator('[data-pi-row-key="session-00000"]:visible').first().click()
    await expect.poll(() => host.previews).toEqual(["session-00000"])
    expect(host.subscriptions).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("a mobile link to a different room wins over the remembered selection", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.live("session-00000")
    await host.live("session-00001")
    await host.login()
    await page.locator('[data-pi-row-key="session-00000"]:visible').first().click()
    await expect.poll(() => host.subscriptions).toEqual(["session-00000"])
    await host.visit(1)
    await expect.poll(() => host.subscriptions).toEqual(["session-00000", "session-00001"])
    await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
    expect(host.lookups).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

test("leaving an archived phone link during reload also abandons the saved selection", async ({ page }) => {
  const host = await mobileLanding(page)
  try {
    await host.login()
    await host.visit(258)
    await expect.poll(() => host.previews).toEqual(["session-00258"])
    host.hold()
    await page.reload()
    await expect.poll(host.waiting).toBe(true)
    await page.getByRole("button", { name: "Back to session list", exact: true }).first().click()
    await expect(page.locator('[data-pi-phone-nav="list"]')).toHaveCount(1)
    host.release()
    await page.locator('[data-pi-row-key="session-00000"]:visible').first().click()
    await expect.poll(() => host.previews).toEqual(["session-00258", "session-00000"])
    expect(host.lookups).toEqual(["session-00258", "session-00258"])
    expect(host.subscriptions).toEqual([])
  } finally {
    await page.close()
    await host.close()
  }
})

for (const mode of ["list", "drawer"] as const) {
  test("a long " + mode + " computer menu stays scrollable and usable after rotation", async ({ page }) => {
    const host = await mobileLanding(page, mode)
    try {
      await page.emulateMedia({ reducedMotion: "reduce" })
      for (let i = 0; i < 12; i++) {
        host.relay.index.upsertDevice("admin", {
          id: "other-" + i, name: "Other computer " + i, platform: "linux", sessionAccess: "all",
        })
      }
      if (mode === "drawer") await host.live("session-00000")
      await host.login()
      if (mode === "drawer") {
        await page.locator('[data-pi-row-key="session-00000"]').first().click()
        await page.getByRole("button", { name: /Open sidebar/ }).click()
      }
      await page.setViewportSize({ width: 320, height: 620 })
      const trigger = page.getByRole("button", { name: /Switch device:/ })
      await trigger.click()
      const menu = page.getByRole("menu", { name: "Select device" })
      await expect(menu.getByRole("menuitemradio")).toHaveCount(13)
      const inBounds = () => menu.evaluate(element => {
        const box = element.getBoundingClientRect()
        const host = element.closest(".pm-home-scroll,.pm-drawer-scroll")!.getBoundingClientRect()
        return box.bottom <= host.bottom && box.top >= host.top && element.scrollHeight > element.clientHeight
      })
      await expect.poll(inBounds).toBe(true)
      await page.keyboard.press("End")
      const last = menu.getByRole("menuitem", { name: /Add device/ })
      await expect(last).toBeFocused()
      await page.setViewportSize({ width: 560, height: 280 })
      await expect.poll(inBounds).toBe(true)
      // The bottom dock and gradient must not obscure either end of the row.
      await expect.poll(() => last.evaluate(element => {
        const box = element.getBoundingClientRect()
        return [.1, .5, .9].every(x =>
          element.contains(document.elementFromPoint(box.left + box.width * x, box.top + box.height / 2)))
      })).toBe(true)
      await page.keyboard.press("Escape")
      await expect(trigger).toBeFocused()
      await expect(trigger).toBeInViewport()
    } finally {
      await page.close()
      await host.close()
    }
  })
}

test.describe("phone session actions", () => {
  test.use({ hasTouch: true })
  for (const mode of ["list", "drawer"] as const) {
    test(mode + " keeps keyboard actions current through a rename and separates a swipe, hold and tap", async ({ page }) => {
      await page.clock.install()
      await page.emulateMedia({ reducedMotion: "reduce" })
      const host = await mobileLanding(page, mode)
      try {
        await host.live("session-00000")
        await host.live("session-00001")
        await host.login()
        const visited = mode === "drawer" ? ["session-00000"] : []
        if (mode === "drawer") {
          await page.locator('[data-pi-row-key="session-00000"]').first().tap()
          await page.getByRole("button", { name: /Open sidebar/ }).tap()
        }
        const scroll = page.locator(mode === "drawer" ? ".pm-drawer-scroll" : ".pm-home-scroll")
        const current = scroll.locator('[data-pi-row-key="session-00002"]')
        const card = page.locator(".pm-longpress-card")
        await current.press("Shift+F10")
        await expect(card).toHaveAccessibleName("Notebook 2 session actions")
        const rename = card.getByRole("button", { name: "Rename", exact: true })
        await rename.focus()
        await host.rename(2, "New title")
        await expect(current).toHaveAccessibleName(/^New title/)
        // Keep the selected file revision bound to this open card. Only
        // the next explicit invocation may use the refreshed selection.
        await expect(card).toHaveAccessibleName("Notebook 2 session actions")
        await expect(rename).toBeFocused()
        await page.keyboard.press("Escape")
        await expect(current).toBeFocused()
        await current.press("Shift+F10")
        await expect(card).toHaveAccessibleName("New title session actions")
        await page.keyboard.press("Escape")
        await expect(current).toBeFocused()

        const live = scroll.locator('[data-pi-row-key="session-00001"]')
        if (mode === "drawer") {
          const time = live.locator(".pm-drawer-session-time")
          await expect(time).toHaveText("Just now")
          await page.clock.fastForward(65_000)
          await expect(time).toHaveText("1m")
        }
        host.relay.inbox.upsertScheduleError({
          key: "sched:sch_0123456789", accountId: "admin", deviceId: "desk", roomId: "session-00001",
          at: Date.now(), title: "Delayed report",
        })
        host.relay.rooms.broadcastRoomList()
        await expect(scroll.getByRole("button", { name: "Pending (1)", exact: true })).toBeVisible()
        const touch = { pointerId: 2, isPrimary: true, pointerType: "touch", button: 0, clientX: 120, clientY: 180 }
        await live.dispatchEvent("pointerdown", touch)
        await live.dispatchEvent("pointermove", { ...touch, clientY: 142 })
        await live.dispatchEvent("pointercancel", touch)
        await page.clock.fastForward(550)
        await expect(card).toHaveCount(0)
        await live.dispatchEvent("pointerdown", touch)
        await page.clock.fastForward(550)
        await expect(card).toBeVisible()
        await live.dispatchEvent("pointerup", touch)
        await live.dispatchEvent("click", { detail: 1 })
        await expect(card).toBeVisible()
        expect(host.subscriptions).toEqual(visited)
        await page.keyboard.press("Escape")
        await expect(live).toBeFocused()
        await live.tap()
        await expect.poll(() => host.subscriptions).toEqual([...visited, "session-00001"])
        await expect(page.locator('[data-pi-phone-nav="chat"]')).toHaveCount(1)
        if (mode === "drawer") {
          await expect(scroll).toHaveCount(0)
          await page.getByRole("button", { name: /Open sidebar/ }).tap()
        } else await page.goBack()
        // A duplicate activation in one event turn still opens one room.
        const next = scroll.locator('[data-pi-row-key="session-00000"]')
        await next.evaluate((button: HTMLElement) => { button.click(); button.click() })
        await expect(page).toHaveURL(host.url + "?device=desk&session=session-00000")
        await expect.poll(() => host.subscriptions).toEqual([...visited, "session-00001", "session-00000"])
      } finally {
        await page.close()
        await host.close()
      }
    })
  }
})

test("a background list refresh between pointer down and up keeps the request for older sessions", async ({ page }) => {
  const host = await library(page)
  const more = page.locator("[data-load-older-sessions]:visible").first()
  let release: (() => void) | undefined
  let continuations = 0
  try {
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, client => {
      const server = client.connectToServer()
      client.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "query" && frame.op === "sessions.list") {
          if (frame.params.cursor) continuations++
          if (frame.params.ifRevision && !release) {
            release = () => server.send(raw)
            return
          }
        }
        server.send(raw)
      })
    })
    await host.login()
    const folder = page.locator('.sb-wsrow-main[aria-expanded="false"]').first()
    if (await folder.isVisible()) await folder.click()
    await more.hover()
    await page.mouse.down()
    await host.rename(258, "Moved while pressed")
    await expect.poll(() => !!release).toBe(true)
    await expect(more).toHaveAttribute("aria-busy", "true")
    await page.mouse.up()
    expect(continuations).toBe(0)
    release!()
    await expect(more).toContainText("200 / 259")
    await expect(more).toBeEnabled()
    expect(continuations).toBe(1)
    await more.click()
    await expect(more).toHaveCount(0)
    expect(continuations).toBe(2)
  } finally {
    await page.close()
    await host.close()
  }
})
