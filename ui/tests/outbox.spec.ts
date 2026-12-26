import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { test, expect, type BrowserContext, type Page } from "@playwright/test"

const room = "local-queue-test"
const deviceId = "desktop"
const box = (p: Page) => p.locator('textarea[data-cw-id="pi-composer-input"]')

type ReconnectGate = { attempts: number; release?: () => void; receivedOn: number[] }

/** Exercise the compiled UI, shared storage and separate page event loops.
 * The fixture only acknowledges synthetic messages, with both response orders. */
async function open(context: BrowserContext, first: Page, gate?: ReconnectGate) {
  const received: { text: string; id: string }[] = []
  await context.addInitScript(id => {
    sessionStorage.setItem("pi_room", id)
    Object.defineProperty(navigator, "locks", { value: undefined })
  }, room)
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, socket => {
    let connection = 0
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    socket.onMessage(raw => {
      const msg = JSON.parse(String(raw))
      const id = msg.id
      if (msg.type === "auth") {
        const accept = () => send({ ...viewerHello, boot: "queue-fixture",
          caps: ["err.v5", "sync.v3", "device.token", "msg.cid"],
          devices: [{ ...historyGrant, id: deviceId, name: "Local device", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: room, busy: false, label: "Test", name: "Test", online: true, deviceId, accountId: "admin", cwd: "/work" }] })
        if (gate) connection = ++gate.attempts
        if (gate && connection > 1) gate.release = accept
        else accept()
      } else if (msg.type === "query") {
        send(emptyData(msg))
      } else if (msg.type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({ type: "snapshot", room, rev: "initial", seq: 0, busy: false, messages: [], truncated: false })
      } else if (msg.type === "command") {
        const cid = msg.args?.cid
        const answer = () => send({ type: "ack", id, room, ok: true, data: { disposition: "queued", settings: {}, available: [] } })
        if (!cid) return answer()
        gate?.receivedOn.push(connection)
        received.push({ text: msg.args.message, id: cid })
        const deliver = () => send({ type: "room_event", room, event: { type: "remote_message_delivered", cid, at: Date.now() } })
        if (received.length % 2) { deliver(); answer() }
        else { answer(); deliver() }
      } else if (msg.type === "ping") send({ type: "pong" })
    })
  })
  await first.goto("/")
  await first.getByLabel("Viewer token", { exact: true }).fill("test-local-viewer")
  await first.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(box(first)).toBeVisible()
  return received
}

async function saved(page: Page) {
  return page.evaluate(id => new Promise<string[]>((resolve, reject) => {
    const key = JSON.parse(localStorage.getItem("pi_remote_login_v2") || "{}").id
    const request = indexedDB.open("pi-remote:outbox")
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const read = db.transaction("queue").objectStore("queue").get(key)
      read.onerror = () => reject(read.error)
      read.onsuccess = () => {
        const items = read.result ? JSON.parse(read.result.rows).rooms[id] ?? [] : []
        resolve(items.map((item: { text: string }) => item.text))
        db.close()
      }
    }
  }), room)
}

test("multiple offline pages never overwrite each other, even with Web Locks unavailable", async ({ page, context }) => {
  const sent = await open(context, page)
  const tabs = [page]
  for (let i = 0; i < 3; i++) {
    const next = await context.newPage()
    await next.goto("/")
    await expect(box(next)).toBeVisible()
    tabs.push(next)
  }
  await context.setOffline(true)
  const expected: string[] = []
  for (let batch = 0; batch < 5; batch++) {
    const texts = tabs.map((_, i) => "Page " + i + " batch " + batch)
    expected.push(...texts)
    await Promise.all(tabs.map((p, i) => box(p).fill(texts[i])))
    await Promise.all(tabs.map(p => box(p).press("Enter")))
    await Promise.all(tabs.map(p => expect(box(p)).toHaveValue("")))
  }
  expect(sent).toHaveLength(0)
  const ordered = await saved(page)
  expect([...ordered].sort()).toEqual(expected.sort())
  await context.setOffline(false)
  await expect.poll(() => saved(page), { timeout: 15000 }).toEqual([])
  expect(sent.map(item => item.text)).toEqual(ordered)
  expect(new Set(sent.map(item => item.id)).size).toEqual(ordered.length)
})

test("a successful write request followed by a transaction abort leaves the input untouched", async ({ page, context }) => {
  const sent = await open(context, page)
  await context.setOffline(true)
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args: Parameters<typeof put>) {
      const request = put.apply(this, args)
      if (this.name === "queue") request.onsuccess = () => this.transaction.abort()
      return request
    }
  })
  await box(page).fill("Keep this draft")
  await box(page).press("Enter")
  await expect(page.getByText(/Message not queued/).first()).toBeVisible()
  await expect(box(page)).toHaveValue("Keep this draft")
  expect(await saved(page)).toEqual([])
  await context.setOffline(false)
  await expect(box(page)).toHaveValue("Keep this draft")
  expect(sent).toEqual([])
})

test("closing the writer offline keeps the surviving message and honors a cancellation from another tab", async ({ page, context }) => {
  const sent = await open(context, page)
  const second = await context.newPage()
  await second.goto("/")
  await expect(box(second)).toBeVisible()
  await context.setOffline(true)
  await box(page).fill("Send after reconnect")
  await box(page).press("Enter")
  await expect(box(page)).toHaveValue("")
  await box(second).fill("Withdraw from the other tab")
  await box(second).press("Enter")
  await expect.poll(() => saved(page)).toEqual(["Send after reconnect", "Withdraw from the other tab"])
  await page.locator('[data-cw-id="pi-tray-queue"]').click()
  await page.getByRole("button", { name: "Cancel: Withdraw from the other tab", exact: true }).click()
  await expect.poll(() => saved(second)).toEqual(["Send after reconnect"])
  await page.close()
  expect(sent).toEqual([])
  await context.setOffline(false)
  await expect.poll(() => saved(second)).toEqual([])
  await second.reload()
  await expect(box(second)).toBeVisible()
  expect(sent.map(entry => entry.text)).toEqual(["Send after reconnect"])
})

test("browser offline before socket close shows reconnection controls and keeps the draft through a second outage", async ({ page, context }) => {
  await page.clock.install()
  const sent = await open(context, page)
  const status = page.locator("[data-pi-status-line]")
  await box(page).fill("Unsent while reconnecting")
  await context.setOffline(true)
  await expect(status).toHaveAttribute("data-pi-status-line", "reconnecting")
  await page.clock.fastForward(31_000)
  await expect(status).toHaveAttribute("data-pi-status-line", "offline")
  await expect(status.getByText("Reconnect now", { exact: true })).toBeVisible()
  await context.setOffline(false)
  await expect(status).toHaveAttribute("data-pi-status-line", "restored")
  await context.setOffline(true)
  await expect(status).toHaveAttribute("data-pi-status-line", "reconnecting")
  await page.clock.fastForward(2_000)
  await expect(status).toHaveAttribute("data-pi-status-line", "reconnecting")
  await context.setOffline(false)
  await expect(status).toHaveAttribute("data-pi-status-line", "restored")
  await page.clock.fastForward(2_000)
  await expect(status).toHaveCount(0)
  await expect(box(page)).toHaveValue("Unsent while reconnecting")
  expect(sent).toEqual([])
})

test("preferences survive a bad read and refresh on return without leaking the previous send shortcut", async ({ page, context }) => {
  const sent = await open(context, page)
  const key = "pi_remote_pi_settings_v2"
  const masked = page.locator('[data-pi-privacy="on"]').first()
  await page.evaluate(key => {
    localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { privacyMode: true, sendKey: "ctrl-enter", reducedMotion: true } }))
    dispatchEvent(new Event("pi-remote:settings-prefs"))
  }, key)
  await expect(masked).toBeAttached()
  await expect(page.locator("html")).toHaveAttribute("data-pi-reduced-motion", "on")
  await page.evaluate(key => {
    localStorage.setItem(key, "{partial")
    dispatchEvent(new Event("focus"))
  }, key)
  await box(page).fill("Keep")
  await box(page).press("Enter")
  await expect(box(page)).toHaveValue("Keep\n")
  await expect(masked).toBeAttached()
  await expect(page.locator("html")).toHaveAttribute("data-pi-reduced-motion", "on")
  expect(sent).toEqual([])
  await page.evaluate(key => {
    // An older client may change storage without a same-page broadcast.
    localStorage.removeItem(key)
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
  }, key)
  await expect(masked).not.toBeAttached()
  await expect(page.locator("html")).not.toHaveAttribute("data-pi-reduced-motion")
  await box(page).fill("Send explicitly")
  await box(page).press("Enter")
  await expect.poll(() => sent.map(item => item.text)).toEqual(["Send explicitly"])
})

for (const signal of ["online", "pageshow", "visibilitychange"] as const) {
  test("offline sends wait for fresh authentication after " + signal, async ({ page, context }) => {
    const gate: ReconnectGate = { attempts: 0, receivedOn: [] }
    const sent = await open(context, page, gate)
    // Simulate the browser network signal while the old transport still
    // looks OPEN. Do not emit a close or rely on a heartbeat deadline.
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { value: false, configurable: true })
      window.dispatchEvent(new Event("offline"))
      window.dispatchEvent(new Event("offline"))
    })
    const text = "Wait until reconnected"
    await box(page).fill(text)
    await box(page).press("Enter")
    await expect.poll(() => saved(page)).toEqual([text])
    await box(page).fill("Unsent edit")
    await page.evaluate(event => {
      Object.defineProperty(navigator, "onLine", { value: true, configurable: true })
      const target = event === "visibilitychange" ? document : window
      target.dispatchEvent(new Event(event))
    }, signal)
    await expect.poll(() => gate.attempts).toBe(2)
    expect(await saved(page)).toEqual([text])
    expect(sent).toEqual([])
    gate.release!()
    await expect.poll(() => saved(page)).toEqual([])
    expect(sent.map(item => item.text)).toEqual([text])
    expect(gate.receivedOn).toEqual([2])
    expect(gate.attempts).toBe(2)
    await expect(box(page)).toHaveValue("Unsent edit")
  })
}
