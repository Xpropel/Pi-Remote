import { expect, test, type Page } from "@playwright/test"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"

const sessionId = "weekly"
const revision = "e2".repeat(16)
const messages = Array.from({ length: 6 }, (_, index) => ({
  role: index % 2 ? "assistant" : "user",
  content: index % 2 ? "Same reply" : "Repeat",
  timestamp: 1700000000000 + index * 1000,
}))
const editor = (page: Page) => page.locator('textarea[data-cw-id="pi-composer-input"]:visible')
const forkButtons = (page: Page) => page.locator('[data-cw-id="pi-reply-fork"]:visible')

async function open(page: Page, phone: boolean, operation: "browse" | "fork" | "reply" | "clone" | "late" | "timed") {
  await page.setViewportSize(phone ? { width: 320, height: 700 } : { width: 1280, height: 860 })
  await page.addInitScript(id => {
    sessionStorage.setItem("pi_room", id)
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ theme: "light", mobileNav: "list" }))
  }, sessionId)
  const room = { id: sessionId, busy: false, online: true, deviceId: "pc", accountId: "admin", cwd: "/work", name: "Review", enc: 0 }
  const device = { ...historyGrant, id: "pc", name: "Laptop", online: true, platform: "linux" }
  const subscriptions: string[] = []
  const queries: Record<string, unknown>[] = []
  const writes: { name: string; args: Record<string, unknown> }[] = []
  let rooms = [room]
  let branch: {
    publish: (...peers: string[]) => void
    reply: () => void
    reject: (code: string) => void
    reconnect: (...peers: string[]) => Promise<void>
  } | undefined
  let release: (() => void) | undefined
  let current = revision
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { id, type, command, args } = frame
      const acknowledge = (data: object) => send({ type: "ack", id, room: frame.room, ok: true, data })
      if (type === "auth") {
        send({ ...viewerHello, rooms, devices: [device] })
      } else if (type === "query") {
        send(emptyData(frame))
      } else if (type === "subscribe") {
        subscriptions.push(frame.room)
        send({ type: "subscribed", id, room: frame.room, online: true, busy: false })
        send({
          type: "snapshot", room: frame.room, rev: "first", seq: 0, busy: false,
          messages: frame.room === sessionId ? messages : messages.slice(0, 2),
        })
      } else if (type === "ping") {
        send({ type: "pong" })
      } else if (type === "command") {
        if (command === "get_tree") {
          queries.push(args)
          if (args.view === "turn") {
            const latest = args.head[0].timestamp === messages.at(-1)!.timestamp
            acknowledge({ view: "turn", sessionId, revision: current, entryId: latest ? "e147" : "e10", isLatest: latest })
            return
          }
          const total = args.query ? 1 : 148
          const offset = args.offset ?? Math.max(0, total - args.limit)
          const respond = () => acknowledge({
            view: "page", sessionId, revision: current, leafId: "e147", offset, total, treeSize: 6000,
            rows: Array.from({ length: Math.min(args.limit, total - offset) }, (_, i) => {
              const n = args.query ? 10 : offset + i
              return {
                id: "e" + n, parentId: n === 0 ? null : "e" + (n - 1), entryType: "message", role: "user",
                preview: args.query || "Request " + n, depth: i, onPath: true,
              }
            }),
          })
          if (args.query === "late") release = respond
          else respond()
        } else if (["navigate_tree", "clone", "fork"].includes(command)) {
          writes.push({ name: command, args })
          if (operation === "browse" || operation === "clone") {
            current = "d3".repeat(16)
            send({ type: "ack", room: frame.room, id, ok: false, code: "stale_cursor" })
            return
          }
          const next = { ...room, id: "copy", name: "New branch" }
          const reply = () => acknowledge({ ok: true, sessionId: next.id, text: "    const task = line\n\n" })
          if (operation === "timed") {
            send({ type: "command_accepted", id, room: frame.room, timeoutMs: 30_000 })
            let rosterRev = 1
            const replacement = (ids: string[]) => [
              { ...room, online: false }, ...ids.map(id => id === next.id ? next : { ...room, id, name: id }),
            ]
            branch = {
              publish(...peers) {
                rooms = replacement(peers)
                send({ type: "update", op: "roster", data: {
                  kind: "snapshot", rosterRev: ++rosterRev, cleanupPending: false, inbox: [], devices: [device], rooms,
                } })
              },
              reply,
              reject: code => send({ type: "ack", id, room: frame.room, ok: false, code, error: "Fork unavailable" }),
              async reconnect(...peers) {
                rooms = replacement(peers)
                await ws.close()
              },
            }
            return
          }
          if (operation === "late") {
            const unrelated = { ...room, id: "other", name: "Other work" }
            const update = (rosterRev: number, rooms: typeof room[]) => send({ type: "update", op: "roster", data: {
              kind: "snapshot", rosterRev, cleanupPending: false, inbox: [], devices: [device], rooms,
            } })
            const offline = { ...room, online: false }
            update(2, [offline, unrelated])
            release = () => {
              update(3, [offline, unrelated, next])
              reply()
            }
            return
          }
          reply()
          const publish = () => send({ type: "update", op: "roster", data: {
            kind: "snapshot", rosterRev: 2, cleanupPending: false, inbox: [], devices: [device],
            rooms: [{ ...room, online: false }, next],
          } })
          if (operation === "fork") release = publish
          else publish()
        } else acknowledge({ settings: {}, available: [] })
      }
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const row = page.locator('[data-pi-row-key="weekly"]:visible').first()
  if (phone) await row.click()
  await expect(forkButtons(page)).toHaveCount(3)
  const menu = async (item: string) => {
    if (phone) await page.locator("[data-pi-session-more]:visible").click()
    else await row.click({ button: "right" })
    await page.locator('[data-pi-menu-item="' + item + '"]:visible').click()
  }
  const accepted = async () => {
    await expect.poll(() => !!branch).toBe(true)
    return branch!
  }
  return { subscriptions, queries, writes, menu, accepted, release: () => release?.() }
}

for (const phone of [false, true]) {
  const layout = phone ? "phone" : "desktop"
  test(layout + " session tree keeps one page, ignores late search and requires an explicit refresh on branch change", async ({ page }) => {
    const host = await open(page, phone, "browse")
    await host.menu("tree")
    const dialog = page.locator('[data-slot="pi-tree-dialog"]')
    const rows = dialog.getByRole("listitem")
    await expect(rows).toHaveCount(60)
    await expect(dialog.locator('[aria-current="true"]')).toBeInViewport()
    expect(host.queries).toEqual([{ view: "page", sessionId, mode: "default", query: "", limit: 60 }])
    const pager = page.locator('[data-slot="pi-branch-pager"]')
    await expect(pager).toBeInViewport()
    await expect(pager).toContainText("89–148 / 148")
    await pager.getByRole("button", { name: "Previous page" }).click()
    await expect(pager).toContainText("29–88 / 148")
    expect(host.queries[1]).toMatchObject({ ifRevision: revision, offset: 28 })
    await expect(rows).toHaveCount(60)
    await expect(rows.first()).toContainText("Request 28")

    const search = dialog.getByRole("textbox")
    await search.fill("late")
    await expect.poll(() => host.queries.at(-1)?.query).toBe("late")
    await search.press("ControlOrMeta+a")
    await search.pressSequentially("fresh")
    await expect(rows).toHaveCount(1)
    await expect(search).toBeFocused()
    expect(host.queries.length).toBe(4)
    host.release()
    await expect(rows.first()).toContainText("fresh")
    await rows.first().click()
    await expect(dialog.getByText(/The session changed/)).toBeVisible()
    await expect(rows).toHaveCount(0)
    expect(host.writes).toEqual([{ name: "navigate_tree", args: { targetId: "e10", sessionId, ifRevision: revision } }])
    await dialog.getByRole("button", { name: "Refresh" }).click()
    await expect(rows.first()).toContainText("fresh")
    expect(host.writes).toHaveLength(1)
    expect(host.queries.at(-1)).toEqual({ view: "page", sessionId, mode: "default", query: "fresh", limit: 60 })
  })
}

test("forking from a user message restores the complete original including indentation without replacing a draft", async ({ page }) => {
  const host = await open(page, true, "fork")
  await editor(page).fill("New draft")
  await host.menu("fork")
  // Hold exactly one backward step as the sheet closes. Browsers implement
  // it through back() or go(-1). Any other distance must still fail.
  await page.evaluate(() => {
    const back = history.back.bind(history)
    const go = history.go.bind(history)
    const hold = () => {
      history.back = back
      history.go = go
      document.documentElement.dataset.waitingForBack = "true"
      window.addEventListener("popstate", () => {
        document.documentElement.dataset.waitingForBack = "false"
      }, { once: true })
    }
    history.back = hold
    history.go = delta => delta === -1 ? hold() : go(delta)
  })
  const dialog = page.locator('[data-slot="pi-fork-dialog"]')
  await expect(dialog.getByRole("listitem")).toHaveCount(60)
  expect(host.queries[0]).toMatchObject({ mode: "user-only", activeOnly: true, limit: 60, sessionId })
  await dialog.getByRole("textbox").fill("target")
  await dialog.getByText("target", { exact: true }).click()
  await expect(page.locator("html")).toHaveAttribute("data-waiting-for-back", "true")
  host.release()
  await expect(forkButtons(page)).toHaveCount(1)
  await page.evaluate(() => history.back())
  await expect(page.locator("html")).toHaveAttribute("data-waiting-for-back", "false")
  await expect(dialog).toBeHidden()
  await expect.poll(() => page.evaluate(() => !history.state?.__piMobileLayer &&
    new URL(location.href).searchParams.get("session") === "copy")).toBe(true)
  await expect(editor(page)).toHaveValue("New draft\n    const task = line\n\n")
  expect(host.writes).toEqual([{ name: "fork", args: { sessionId, ifRevision: revision, entryId: "e10", position: "before" } }])
  await page.goBack()
  await expect.poll(() => page.evaluate(() => !new URL(location.href).searchParams.has("session"))).toBe(true)
  await page.goForward()
  await expect.poll(() => page.evaluate(() => new URL(location.href).searchParams.get("session"))).toBe("copy")
  await expect(editor(page)).toHaveValue("New draft\n    const task = line\n\n")
})

for (const latest of [false, true]) {
  test("the " + (latest ? "latest" : "earlier") + " identical reply is resolved by its timestamp before branching", async ({ page }) => {
    const host = await open(page, false, "reply")
    await forkButtons(page).nth(latest ? 2 : 0).click()
    await expect.poll(() => host.writes.length).toBe(1)
    expect(host.queries).toHaveLength(1)
    expect(host.queries[0]).toMatchObject({ sessionId, view: "turn" })
    const hints = host.queries[0].head as { timestamp: number }[]
    expect(hints[0].timestamp).toBe(messages[latest ? 5 : 1].timestamp)
    expect(host.writes[0]).toEqual(latest
      ? { name: "clone", args: { sessionId, ifRevision: revision } }
      : { name: "fork", args: { sessionId, ifRevision: revision, entryId: "e10", position: "at" } })
    await expect(forkButtons(page)).toHaveCount(1)
    await expect(editor(page)).toHaveValue("")
  })
}

test("a late fork reply chooses its own target even if a same-project session came online first", async ({ page }) => {
  const host = await open(page, false, "late")
  await forkButtons(page).first().click()
  const row = (id: string) => page.locator('[data-pi-row-key="' + id + '"]:visible').first()
  await expect(row("other")).toBeVisible()
  expect(host.subscriptions).toEqual([sessionId])
  expect(await page.evaluate(() => sessionStorage.getItem("pi_room"))).toBe(sessionId)
  host.release()
  await expect(row("copy")).toBeVisible()
  await expect.poll(() => host.subscriptions).toEqual([sessionId, "copy"])
  await expect(forkButtons(page)).toHaveCount(1)
  expect(host.writes).toHaveLength(1)
})

test("selecting a different room while a fork is pending retires the late reply", async ({ page }) => {
  const host = await open(page, false, "late")
  await forkButtons(page).first().click()
  await page.locator('[data-pi-row-key="other"]:visible').first().click()
  await expect.poll(() => host.subscriptions).toEqual([sessionId, "other"])
  await expect(forkButtons(page)).toHaveCount(1)
  await editor(page).fill("New work belongs to the chosen session")
  host.release()
  await expect(page.locator('[data-pi-row-key="copy"]:visible').first()).toBeVisible()
  expect(host.subscriptions).toEqual([sessionId, "other"])
  expect(await page.evaluate(() => sessionStorage.getItem("pi_room"))).toBe("other")
  await expect(editor(page)).toHaveValue("New work belongs to the chosen session")
  expect(host.writes).toHaveLength(1)
})

test("a 21-second fork waits for the accepted command even when its target is already listed", async ({ page }) => {
  await page.clock.install()
  const host = await open(page, false, "timed")
  await forkButtons(page).first().click()
  const branch = await host.accepted()
  branch.publish("other", "copy")
  await expect(page.locator('[data-pi-row-key="copy"]:visible').first()).toBeVisible()
  await page.clock.fastForward(21_000)
  expect(host.subscriptions).toEqual([sessionId])
  branch.reply()
  await expect.poll(() => host.subscriptions).toEqual([sessionId, "copy"])
  await expect(forkButtons(page)).toHaveCount(1)
  expect(host.writes).toHaveLength(1)
})

for (const reconnect of [false, true]) {
  test("phone fork keeps the draft when its acknowledged target first appears " + (reconnect ? "on reconnect" : "after 21 seconds"), async ({ page }) => {
    await page.clock.install()
    const host = await open(page, true, "timed")
    await editor(page).fill("My draft")
    await host.menu("fork")
    const dialog = page.locator('[data-slot="pi-fork-dialog"]')
    await dialog.getByText("Request 88", { exact: true }).click()
    const branch = await host.accepted()
    if (!reconnect) await page.clock.fastForward(21_000)
    branch.reply()
    await expect(dialog).toBeHidden()
    if (reconnect) {
      await branch.reconnect("other", "copy")
    } else {
      branch.publish("other")
      await page.clock.fastForward(4000)
      expect(host.subscriptions).toEqual([sessionId])
      branch.publish("other", "copy")
    }
    await expect.poll(() => host.subscriptions).toEqual([sessionId, "copy"])
    await expect(editor(page)).toHaveValue("My draft\n    const task = line\n\n")
    await expect.poll(() => page.evaluate(() => new URL(location.href).searchParams.get("session"))).toBe("copy")
    expect(host.writes).toHaveLength(1)
  })
}

for (const acknowledged of [false, true]) {
  test("a manual choice wins while waiting for the " + (acknowledged ? "fork target" : "21-second fork reply"), async ({ page }) => {
    await page.clock.install()
    const host = await open(page, false, "timed")
    await forkButtons(page).first().click()
    const branch = await host.accepted()
    if (acknowledged) {
      branch.reply()
      await expect(page.getByText(/Branched from here/).first()).toBeVisible()
    }
    branch.publish("other")
    await page.locator('[data-pi-row-key="other"]:visible').first().click()
    await expect.poll(() => host.subscriptions).toEqual([sessionId, "other"])
    await editor(page).fill("Manual choice")
    await page.clock.fastForward(21_000)
    await expect(page.getByText(/Check the session list before trying again/)).toHaveCount(0)
    if (!acknowledged) branch.reply()
    branch.publish("other", "copy")
    await expect(page.locator('[data-pi-row-key="copy"]:visible').first()).toBeVisible()
    expect(host.subscriptions).toEqual([sessionId, "other"])
    await expect(editor(page)).toHaveValue("Manual choice")
    expect(host.writes).toHaveLength(1)
  })
}

for (const failure of ["stale_cursor", "result_unknown", "no response"] as const) {
  test("a fork with " + failure + " releases the session for a later direct switch", async ({ page }) => {
    await page.clock.install()
    const host = await open(page, false, "timed")
    await forkButtons(page).first().click()
    const branch = await host.accepted()
    if (failure === "no response") {
      // The accepted command expires after the relay deadline and the
      // channel's delivery margin. It must never be issued twice.
      await page.clock.fastForward(21_000)
      await expect(page.getByText(/No response received/)).toHaveCount(0)
      await page.clock.fastForward(15_000)
      await expect(page.getByText(/No response received/).first()).toBeVisible()
    } else {
      branch.reject(failure)
      const error = failure === "stale_cursor" ? /The session changed/ : /Fork unavailable/
      await expect(page.getByText(error).first()).toBeVisible()
    }
    expect(host.subscriptions).toEqual([sessionId])
    branch.publish("direct")
    await expect.poll(() => host.subscriptions).toEqual([sessionId, "direct"])
    expect(host.writes).toHaveLength(1)
  })
}

test("a successful fork whose target never registers ends its wait without guessing a peer", async ({ page }) => {
  await page.clock.install()
  const host = await open(page, false, "timed")
  await forkButtons(page).first().click()
  const branch = await host.accepted()
  branch.reply()
  await expect(page.getByText(/Branched from here/).first()).toBeVisible()
  branch.publish("other")
  await expect(page.locator('[data-pi-row-key="other"]:visible').first()).toBeVisible()
  await page.clock.fastForward(21_000)
  await expect(page.getByText(/Check the session list before trying again/).first()).toBeVisible()
  expect(host.subscriptions).toEqual([sessionId])
  branch.publish("direct")
  await expect.poll(() => host.subscriptions).toEqual([sessionId, "direct"])
  expect(host.writes).toHaveLength(1)
})

test("cloning locks the version at dialog open and a changed version cannot be confirmed twice", async ({ page }) => {
  const host = await open(page, false, "clone")
  await host.menu("clone")
  const dialog = page.getByRole("dialog")
  const confirm = dialog.getByRole("button", { name: "Clone", exact: true })
  await confirm.click()
  expect(host.queries).toEqual([{ view: "page", sessionId, mode: "default", query: "", limit: 1 }])
  await expect(dialog.getByText(/The session changed/)).toBeVisible()
  await expect(confirm).toBeDisabled()
  await dialog.getByRole("button", { name: "Refresh" }).click()
  await expect(confirm).toBeEnabled()
  expect(host.writes).toEqual([{ name: "clone", args: { sessionId, ifRevision: revision } }])
})
