import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { test, expect, type BrowserContext, type Page } from "@playwright/test"

const room = "local-queue-test"
const deviceId = "desktop"
const box = (p: Page) => p.locator('textarea[data-cw-id="pi-composer-input"]')

type Submitted = {
  command: "prompt" | "steer" | "follow_up"
  id: string
  args: { message: string; cid: string; expandPromptTemplates?: boolean }
}

type ReceiptProbe = {
  send?: (frame: object) => void
  resources: boolean
  queue?: (id: string, command: string, args: Record<string, unknown>) => void
  requests: Submitted[]
}

type ReconnectGate = { attempts: number; release?: () => void; receivedOn: number[] }

/** Exercise the compiled UI, shared storage and separate page event loops.
 * The fixture only acknowledges synthetic messages, with both response orders. */
async function open(context: BrowserContext, first: Page, gate?: ReconnectGate, probe?: ReceiptProbe) {
  const received: { text: string; id: string }[] = []
  await context.addInitScript(id => {
    sessionStorage.setItem("pi_room", id)
    Object.defineProperty(navigator, "locks", { value: undefined })
  }, room)
  await context.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, socket => {
    let connection = 0
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    if (probe) probe.send = send
    socket.onMessage(raw => {
      const msg = JSON.parse(String(raw))
      const id = msg.id
      if (msg.type === "auth") {
        const accept = () => send({ ...viewerHello, boot: "queue-fixture",
          caps: ["err.v5", "sync.v3", "device.token"],
          devices: [{ ...historyGrant, id: deviceId, name: "Local device", online: true, platform: "linux" }],
          rooms: [{ enc: 0, id: room, busy: false, label: "Test", name: "Test", online: true, deviceId, accountId: "admin", cwd: "/work" }] })
        if (gate) connection = ++gate.attempts
        if (gate && connection > 1) gate.release = accept
        else accept()
      } else if (msg.type === "query") {
        send(emptyData(msg))
      } else if (msg.type === "subscribe") {
        send({ type: "subscribed", id, room: msg.room, online: true, busy: false })
        send({ type: "snapshot", room: msg.room, rev: "initial", seq: 0, busy: false, messages: [], truncated: false })
      } else if (msg.type === "command") {
        const target = msg.room ?? room
        if (probe && msg.command === "get_commands") {
          probe.resources = true
          return send({ type: "ack", room: target, id, ok: true, data: { commands: [
            { name: "inspect", source: "extension" }, { name: "rubric", source: "prompt" },
          ] } })
        }
        if (probe?.queue && msg.command.startsWith("queue_")) {
          probe.queue(id, msg.command, msg.args ?? {})
          return
        }
        if (probe && ["prompt", "steer", "follow_up"].includes(msg.command)) {
          probe.requests.push(msg)
          return
        }
        const cid = msg.args?.cid
        const answer = () => send({ type: "ack", id, room: target, ok: true, data: { disposition: "queued", settings: {}, available: [] } })
        if (!cid) return answer()
        gate?.receivedOn.push(connection)
        received.push({ text: msg.args.message, id: cid })
        const deliver = () => send({ type: "room_event", room: target, event: { type: "remote_message_delivered", cid, at: Date.now() } })
        if (received.length % 2) { deliver(); answer() }
        else { answer(); deliver() }
      } else if (msg.type === "ping") send({ type: "pong" })
    })
  })
  await first.goto("/")
  await first.getByLabel("Viewer token", { exact: true }).fill("test-local-viewer")
  await first.getByRole("button", { name: "Connect", exact: true }).click()
  if ((first.viewportSize()?.width ?? 1440) < 600) await first.locator(`[data-pi-row-key="${room}"]`).first().click()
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

async function openPeer(context: BrowserContext) {
  const peer = await context.newPage()
  await peer.goto("/")
  await expect(box(peer)).toBeVisible()
  return peer
}

// Deliver a real storage event between selecting text and inserting its
// replacement. The writer uses the normal draft debounce and storage key.
async function publishDraft(writer: Page, reader: Page, text: string) {
  await reader.evaluate(expected => {
    delete document.body.dataset.peerDraft
    const received = (event: StorageEvent) => {
      if (event.key !== "pi_remote_drafts_v1" || !event.newValue?.includes(expected)) return
      window.removeEventListener("storage", received)
      requestAnimationFrame(() => requestAnimationFrame(() => { document.body.dataset.peerDraft = "received" }))
    }
    window.addEventListener("storage", received)
  }, text)
  await box(writer).fill(text)
  await expect(reader.locator("body")).toHaveAttribute("data-peer-draft", "received")
}

test("a storage update before the first keystroke cannot prefix a different tab's offline send", async ({ page, context }) => {
  const sent = await open(context, page)
  const peer = await openPeer(context)
  await context.setOffline(true)
  await box(peer).selectText()
  await publishDraft(page, peer, "Page 0 draft")
  await expect(box(peer)).toBeFocused()
  await peer.keyboard.insertText("Page 3 message")
  await box(peer).press("Enter")
  await expect(box(peer)).toHaveValue("")
  expect(await saved(peer)).toEqual(["Page 3 message"])
  await expect(box(page)).toHaveValue("Page 0 draft")
  expect(sent).toEqual([])
  await context.setOffline(false)
  await expect.poll(() => saved(peer)).toEqual([])
  expect(sent.map(item => item.text)).toEqual(["Page 3 message"])
  await expect(box(page)).toHaveValue("Page 0 draft")
})

test("a focused editor catches up on blur but preserves a replacement in its own tab", async ({ page, context }) => {
  await open(context, page)
  const peer = await openPeer(context)
  await box(peer).focus()
  await publishDraft(page, peer, "First shared copy")
  await publishDraft(page, peer, "Latest shared copy")
  await expect(box(peer)).toHaveValue("")
  await box(peer).blur()
  await expect(box(peer)).toHaveValue("Latest shared copy")
  // A peer may have sent the shared message. Its withdrawal must still
  // clear an untouched copy before another Enter can send it again.
  await box(peer).focus()
  await box(page).fill("")
  await expect(box(peer)).toHaveValue("")
  await box(peer).blur()
  await publishDraft(page, peer, "Shared while idle")
  await expect(box(peer)).toHaveValue("Shared while idle")
  await box(peer).selectText()
  await publishDraft(page, peer, "Newer shared copy")
  await peer.keyboard.insertText("Replacement in this tab")
  await expect(box(peer)).toHaveValue("Replacement in this tab")
  await box(peer).blur()
  await expect.poll(() => peer.evaluate(() => sessionStorage.getItem("pi_remote_tab_drafts_v1"))).toContain("Replacement in this tab")
  await peer.reload()
  await expect(box(peer)).toHaveValue("Replacement in this tab")
  await expect(box(page)).toHaveValue("Newer shared copy")
})

test("a peer save before and during IME composition leaves the committed text intact", async ({ page, context }) => {
  const sent = await open(context, page)
  const peer = await openPeer(context)
  await box(peer).focus()
  const input = await context.newCDPSession(peer)
  try {
    await publishDraft(page, peer, "Writer before composition")
    await input.send("Input.imeSetComposition", { text: "pinyin", selectionStart: 6, selectionEnd: 6 })
    await expect(box(peer)).toHaveValue("pinyin")
    await publishDraft(page, peer, "Writer during composition")
    await expect(box(peer)).toHaveValue("pinyin")
    await input.send("Input.insertText", { text: "拼音" })
    await expect(box(peer)).toHaveValue("拼音")
    await box(peer).blur()
    await expect.poll(() => peer.evaluate(() => sessionStorage.getItem("pi_remote_tab_drafts_v1"))).toContain("拼音")
    await expect(box(page)).toHaveValue("Writer during composition")
    expect(sent).toEqual([])
  } finally {
    await input.detach()
  }
})

for (const mention of [false, true]) {
  test("holding Enter to confirm Chinese input cannot " + (mention ? "choose a file" : "send the draft"), async ({ page, context }) => {
    const probe: ReceiptProbe = { requests: [], resources: false }
    await open(context, page, undefined, probe)
    const editor = box(page)
    if (mention) {
      probe.send!({ type: "snapshot", room, rev: "files", seq: 0, busy: false, messages: [
        { role: "assistant", content: [{ type: "toolCall", id: "read", name: "read", arguments: { path: "/work/报告.md" } }] },
        { role: "toolResult", toolCallId: "read", toolName: "read", content: "Report" },
      ] })
    }
    const prefix = mention ? "请检查 @" : "请检查"
    await editor.fill(prefix)
    const input = await context.newCDPSession(page)
    try {
      await input.send("Input.imeSetComposition", { text: "baogao", selectionStart: 6, selectionEnd: 6 })
      // Stand in for the IME consuming the candidate key before Chromium's
      // normal textarea action. The key remains down after compositionend.
      await editor.evaluate(el => el.addEventListener("keydown", event => {
        if ((event as KeyboardEvent).isComposing) event.preventDefault()
      }, { once: true }))
      await page.keyboard.down("Enter")
      await input.send("Input.insertText", { text: "报告" })
      await expect(editor).toHaveValue(prefix + "报告")
      if (mention) await expect(editor).toHaveAttribute("aria-activedescendant", /mention/)
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await expect(editor).toHaveValue(prefix + "报告")
      expect(probe.requests).toHaveLength(0)
      if (mention) {
        await editor.press("Enter")
        await expect(editor).toHaveValue(prefix + "报告.md ")
      }
      const complete = prefix + (mention ? "报告.md " : "报告") + "的内容"
      await page.keyboard.insertText("的内容")
      await expect(editor).toHaveValue(complete)
      await editor.press("Enter")
      await expect.poll(() => probe.requests.map(item => item.args.message)).toEqual([complete])
    } finally {
      await input.detach()
    }
  })
}

test("a deferred shared draft cannot follow the editor into another room", async ({ page, context }) => {
  const probe: ReceiptProbe = { requests: [], resources: false }
  await open(context, page, undefined, probe)
  const peer = await openPeer(context)
  await box(peer).focus()
  await publishDraft(page, peer, "Draft in the first room")
  await expect(box(peer)).toHaveValue("")
  const other = "other-room"
  probe.send!({ type: "update", op: "roster", data: {
    kind: "snapshot", rosterRev: 2, inbox: [], cleanupPending: false,
    devices: [{ ...historyGrant, id: deviceId, name: "Local device", online: true, platform: "linux" }],
    rooms: [room, other].map(id => ({
      id, enc: 0, name: id, label: id, busy: false, online: true, deviceId, accountId: "admin", cwd: "/work",
    })),
  } })
  // Switch without blurring first, as a keyboard shortcut would do.
  await peer.locator('[data-pi-row-key="other-room"]').first().evaluate(el => (el as HTMLElement).click())
  await expect.poll(() => peer.evaluate(() => sessionStorage.getItem("pi_room"))).toBe(other)
  await box(peer).blur()
  await expect(box(peer)).toHaveValue("")
  await box(peer).fill("Draft in the other room")
  await expect.poll(() => peer.evaluate(() => localStorage.getItem("pi_remote_drafts_v1"))).toContain("Draft in the other room")
  await expect(box(page)).toHaveValue("Draft in the first room")
  expect(probe.requests).toEqual([])
})

test("peer refreshes stay read-only and an upgrade or pagehide releases the shared queue connection", async ({ page, context }) => {
  await context.addInitScript(() => {
    const counts = { opens: 0, reads: 0, writes: 0 }
    Reflect.set(window, "queueCounts", counts)
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (...args: Parameters<typeof open>) {
      if (args[0] === "pi-remote:outbox" && args[1] === 2) counts.opens++
      return open.apply(this, args)
    }
    const transaction = IDBDatabase.prototype.transaction
    IDBDatabase.prototype.transaction = function (...args: Parameters<typeof transaction>) {
      const tx = transaction.apply(this, args)
      if (this.name === "pi-remote:outbox" && args[1] === "readonly") counts.reads++
      if (this.name === "pi-remote:outbox" && args[1] === "readwrite") counts.writes++
      return tx
    }
  })
  const counts = () => page.evaluate(() => Reflect.get(window, "queueCounts") as { opens: number; reads: number; writes: number })
  const sent = await open(context, page)
  await context.setOffline(true)
  const enqueue = async (text: string) => {
    await box(page).fill(text)
    await box(page).press("Enter")
    await expect(box(page)).toHaveValue("")
  }
  await enqueue("First")
  const before = await counts()
  await page.evaluate(() => {
    for (let i = 0; i < 20; i++) dispatchEvent(new StorageEvent("storage", { key: "pi_remote_outbox_changed_v2" }))
  })
  await expect.poll(async () => (await counts()).reads).toBeGreaterThan(before.reads)
  await enqueue("Second")
  const refreshed = await counts()
  expect(refreshed.opens).toBe(before.opens)
  expect(refreshed.reads - before.reads).toBeLessThanOrEqual(2)
  expect(refreshed.writes).toBe(before.writes + 1)
  // A different page can request an upgrade. Abort it here to check
  // that the next write reopens the same version with both rows intact.
  const outcome = await page.evaluate(() => new Promise<string>((resolve, reject) => {
    const request = indexedDB.open("pi-remote:outbox", 3)
    request.onblocked = () => reject(new Error("Queue blocked an upgrade"))
    request.onupgradeneeded = () => request.transaction!.abort()
    request.onerror = () => resolve(request.error!.name)
    request.onsuccess = () => { request.result.close(); reject(new Error("Unexpected upgrade")) }
  }))
  expect(outcome).toBe("AbortError")
  await enqueue("Third")
  const reopened = await counts()
  expect(reopened.opens).toBe(refreshed.opens + 1)
  await page.evaluate(() => {
    dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
    dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
  })
  await expect.poll(async () => (await counts()).opens).toBeGreaterThan(reopened.opens)
  const messages = ["First", "Second", "Third"]
  await expect.poll(() => saved(page)).toEqual(messages)
  expect(sent).toEqual([])
  await context.setOffline(false)
  await expect.poll(() => saved(page)).toEqual([])
  expect(sent.map(item => item.text)).toEqual(messages)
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

test("ordinary typing avoids preference reads while another tab can change send and privacy settings", async ({ page, context }) => {
  const key = "pi_remote_pi_settings_v2"
  await page.addInitScript(key => {
    const get = Storage.prototype.getItem
    let reads = 0
    Storage.prototype.getItem = function(name: string) {
      if (name === key && this === localStorage) reads++
      return get.call(this, name)
    }
    Object.defineProperty(window, "localSettingReads", { get: () => reads })
  }, key)
  const sent = await open(context, page)
  const peer = await context.newPage()
  await peer.route("**/preferences-fixture", route => route.fulfill({ contentType: "text/html", body: "<title>Preferences</title>" }))
  await peer.goto("/preferences-fixture")
  await page.bringToFront()
  const input = box(page)
  await input.focus()
  const count = () => page.evaluate(() => (window as Window & { localSettingReads?: number }).localSettingReads!)
  const baseline = await count()
  const sentence = "Review the draft and keep this line unchanged."
  await input.pressSequentially(sentence)
  await expect(input).toHaveValue(sentence)
  const reads = await count() - baseline
  const privacy = page.locator('[data-pi-privacy="on"]').first()
  await peer.evaluate(key => localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { privacyMode: true, sendKey: "ctrl-enter" } })), key)
  await expect(privacy).toBeAttached()
  await input.press("Enter")
  await expect(input).toHaveValue(sentence + "\n")
  expect(sent).toHaveLength(0)
  await peer.evaluate(key => localStorage.removeItem(key), key)
  await expect(privacy).not.toBeAttached()
  await input.press("Enter")
  await expect.poll(() => sent.map(item => item.text)).toEqual([sentence])
  await peer.close()
  // A same-tab store edit that missed its event must still take effect
  // before interpreting the very next Enter as a send.
  await input.fill("Do not send")
  await page.evaluate(key => localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { privacyMode: true, sendKey: "ctrl-enter" } })), key)
  await input.press("Enter")
  await expect(input).toHaveValue("Do not send\n")
  expect(sent).toHaveLength(1)
  expect(reads).toBeLessThan(4)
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

async function manualReceipts(context: BrowserContext, page: Page) {
  const probe: ReceiptProbe = { resources: false, requests: [] }
  await open(context, page, undefined, probe)
  await expect.poll(() => probe.resources).toBe(true)
  const send = (frame: object) => probe.send!({ room, ...frame })
  const event = (event: object) => send({ type: "room_event", event })
  const step = (n: number, disposition: string) => {
    const { id, args } = probe.requests[n]
    send({ type: "ack", id, ok: true, data: { disposition, ...(args.expandPromptTemplates && { expanded: true }) } })
  }
  const snapshot = (rev = "initial") => send({ type: "snapshot", rev, seq: 0, busy: false, messages: [] })
  const receipt = (cid: string, disposition: string) => {
    send({ type: "delivery_receipts", finalFrames: [{ cid, disposition, at: Date.now() }] })
  }
  const requests = probe.requests
  const submitted = async (n: number) => {
    await expect.poll(() => requests.length).toBe(n)
    const prompt = requests[n - 1]
    expect(prompt.id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(prompt.args.cid).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    return prompt.args.cid
  }
  const submit = async (text: string) => {
    const n = requests.length + 1
    await box(page).fill(text)
    await box(page).press("Enter")
    return submitted(n)
  }
  return { event, step, snapshot, receipt, requests, submit, submitted, probe, send }
}

for (const order of ["event first", "ack first", "newer edit"] as const) {
  test(`a clipped edit updates only the matching pending message (${order})`, async ({ page, context }) => {
    const host = await manualReceipts(context, page)
    const prefix = "Queue " + "测试🌱".repeat(1040)
    const original = prefix + " old text"
    const edited = prefix + " revised"
    const cid = await host.submit(original)
    const id = "rq_000000000001"
    const row = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Queue " })
    const project = (text: string, textHash: string) => ({
      id, cid, text: text.slice(0, 4000), textHash, textLen: text.length, truncated: text.length > 4000,
      segment: "follow_up", status: "pending", source: "web", at: 1, images: [],
    })
    let version = 1, value = original
    const entry = () => project(value, "version-" + version)
    const snapshot = () => ({ rev: version, items: [entry()] })
    const publish = () => host.event({ type: "remote_queue_state", ...snapshot() })
    host.probe.queue = (request, command, args) => {
      const reply = (data: object) => host.send({ type: "ack", id: request, ok: true, data })
      if (command === "queue_get") {
        if (!args.full) return reply(snapshot())
        return reply({ ok: true, rev: version, item: { ...entry(), text: value, truncated: false } })
      }
      expect(command).toBe("queue_edit")
      expect(args.id).toBe(id)
      expect(args.baseHash).toBe("version-1")
      expect(args.text === edited).toBe(true)
      value = edited
      version++
      const data = { ok: true, rev: version, item: entry() }
      if (order !== "ack first") publish()
      if (order === "newer edit") { version++; value = "Queue changed on desktop"; publish() }
      reply(data)
      if (order === "ack first") publish()
    }
    host.step(0, "queued")
    publish()
    await expect(row).toHaveAttribute("data-status", "queued")
    await expect(row).toContainText("old text")
    await box(page).fill("Unrelated draft")
    await row.hover()
    await row.getByRole("button", { name: "Edit", exact: true }).click()
    const editor = page.locator('[data-cw-id="pi-queue-edit"]:visible')
    await expect(editor).toHaveValue(original)
    await editor.fill(edited)
    await page.locator('[data-cw-id="pi-queue-panel"]:visible').getByRole("button", { name: "Save", exact: true }).click()
    await expect(editor).toHaveCount(0)
    await page.keyboard.press("Escape")
    await expect(row).toContainText(order === "newer edit" ? "changed on desktop" : "revised")
    await expect(row).not.toContainText("old text")
    await expect(row).toHaveAttribute("data-status", "queued")
    await expect(box(page)).toHaveValue("Unrelated draft")
    expect(host.requests.length).toBe(1)
  })
}

test("a started prompt stays visible until a terminal receipt, even across queue removal and a full resync", async ({ page, context }) => {
  const host = await manualReceipts(context, page)
  const rows = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Original question" })
  const text = "Original question"
  const cid = await host.submit(text)
  host.step(0, "started")
  await expect(rows).toHaveAttribute("data-status", "awaiting")
  host.snapshot()
  await expect(rows).toHaveAttribute("data-status", "awaiting")
  host.event({ type: "remote_queue_state", rev: 1, items: [
    { id: "busy", cid, status: "pending", segment: "steer", text, at: Date.now(), images: [] },
  ] })
  await expect(rows).toHaveAttribute("data-status", "queued")
  host.event({ type: "remote_queue_state", rev: 2, items: [] })
  await expect(rows).toHaveAttribute("data-status", "awaiting")
  host.event({ type: "remote_message", cid, text })
  await expect(rows).toHaveAttribute("data-status", "echoed")
  await expect(rows.getByText("Waiting for Pi to confirm receipt")).toBeVisible()
  host.receipt("another-id", "failed")
  host.receipt(cid, "failed")
  await expect(rows).toHaveAttribute("data-status", "failed")
  host.event({ type: "remote_message", cid, text })
  host.snapshot()
  await expect(rows).toHaveAttribute("data-status", "failed")
  host.snapshot("different-branch")
  await expect(rows).toHaveCount(0)
  expect(host.requests).toHaveLength(1)
})

test("offline handoff survives an accepted command and only its own late receipt removes the saved copy", async ({ page, context }) => {
  const host = await manualReceipts(context, page)
  await context.setOffline(true)
  await box(page).fill("Queue this question")
  await box(page).press("Enter")
  await expect.poll(() => saved(page)).toEqual(["Queue this question"])
  await context.setOffline(false)
  const cid = await host.submitted(1)
  host.step(0, "started")
  const row = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Queue this question" })
  await expect(row).toHaveAttribute("data-status", "awaiting")
  host.event({ type: "remote_message", cid, text: "Queue this question" })
  host.receipt("other", "delivered")
  await expect(row).toHaveAttribute("data-status", "echoed")
  expect(await saved(page)).toEqual(["Queue this question"])
  host.receipt(cid, "delivered")
  await expect.poll(() => saved(page)).toEqual([])
  await expect(row).toHaveAttribute("data-status", "delivered")
  expect(host.requests).toHaveLength(1)
})

test("explicit extension commands, template retries and /follow keep their own receipt and intent", async ({ page, context }) => {
  const host = await manualReceipts(context, page)
  const rows = page.locator('[data-pi-part="user-turn"]')
  const id = await host.submit("/inspect item")
  expect(host.requests[0].args).toEqual({ message: "/inspect item", cid: id, expandPromptTemplates: true })
  await box(page).fill("Already typing the next draft")
  host.step(0, "dispatched")
  await expect(rows.filter({ hasText: "/inspect" })).toHaveCount(0)
  await expect(box(page)).toHaveValue("Already typing the next draft")
  const failed = await host.submit("/rubric chapter one")
  host.step(1, "started")
  await expect(rows).toHaveAttribute("data-status", "awaiting")
  host.receipt(failed, "failed")
  await expect(rows).toHaveAttribute("data-status", "failed")
  await rows.getByText("Retry", { exact: true }).click()
  const cid = await host.submitted(3)
  expect(cid).not.toBe(failed)
  expect(host.requests[2].args).toEqual({ message: "/rubric chapter one", cid, expandPromptTemplates: true })
  host.step(2, "started")
  host.receipt(cid, "delivered")
  host.event({ type: "message_end", cid, message: { role: "user", content: "Expanded chapter one", timestamp: Date.now() } })
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText("Expanded chapter one")
  const follow = await host.submit("/follow do this later")
  expect(host.requests[3].command).toBe("follow_up")
  expect(host.requests[3].args).toEqual({ message: "do this later", cid: follow })
  host.step(3, "queued")
  host.receipt(follow, "canceled")
  await expect(rows.filter({ hasText: "do this later" })).toHaveCount(0)
  expect(new Set(host.requests.map(item => item.args.cid)).size).toBe(4)
})

test("a lazy retry keeps its model and the next draft through startup and model setup failures", async ({ page }) => {
  const sessionId = "sleeping"
  const record = {
    id: sessionId, path: "/work/session.jsonl", name: "Sleeping session", fileRevision: "first", firstMessage: "",
    parentSession: null, cwd: "/work", messageCount: 5, sizeBytes: 1250, updatedAt: Date.now(), active: false, online: false,
  }
  const devices = [{ ...historyGrant, id: deviceId, name: "Office", platform: "linux", online: true, requiresSealedContent: false }]
  const rooms = [{ id: sessionId, label: record.name, cwd: record.cwd, deviceId, accountId: "admin", enc: 0, busy: false, online: true }]
  const selected = { provider: "local", modelId: "careful" }
  let starts = 0
  const models: object[] = []
  const sends: Submitted[] = []
  let final!: (cid: string) => void
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, socket => {
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    final = cid => send({ type: "room_event", room: sessionId, event: { type: "remote_message_delivered", cid } })
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { op, command, id, type } = frame
      const data = (data: object) => send({ type: "result", id, op, ok: true, data })
      const answer = (data: object) => send({ type: "ack", id, ok: true, room: frame.room, data })
      if (type === "auth") return send({ ...viewerHello, devices, rooms: [] })
      if (type === "ping") return send({ type: "pong" })
      if (type === "query") {
        if (op === "sessions.list") return data({
          kind: "page", deviceId, revision: "1".repeat(16), total: 1, sessions: [record], truncated: false, nextCursor: null,
        })
        if (op === "sessions.preview") return data({ deviceId, sessionId, state: "loading" })
        if (op === "models.list") return data({
          deviceId, revision: "b".repeat(32), total: 1, catalog: "installed", nextCursor: null,
          models: [{ id: selected.modelId, provider: selected.provider, available: true, editable: false }],
        })
        return send(emptyData(frame))
      }
      if (type === "subscribe") {
        send({ type: "subscribed", id, room: sessionId, online: true, busy: false })
        return send({ type: "snapshot", room: sessionId, rev: "fresh", seq: 0, busy: false, messages: [] })
      }
      if (type !== "command") return
      if (command === "harness_start") {
        if (++starts === 1) return send({ type: "ack", id, ok: false, code: "busy", error: "Please retry" })
        answer({ status: "started", roomId: sessionId })
        return send({ type: "update", op: "roster", data: {
          kind: "snapshot", rosterRev: 2, devices, rooms, inbox: [], cleanupPending: false,
        } })
      }
      if (command === "set_model") {
        models.push(frame.args)
        if (models.length === 1) return send({ type: "ack", room: sessionId, id, ok: false, code: "result_unknown" })
        return answer({ model: selected })
      }
      if (["prompt", "steer", "follow_up"].includes(command)) {
        sends.push(frame)
        return answer({ disposition: "started" })
      }
      answer({ available: [], commands: [] })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const folder = page.getByRole("button", { name: "work", exact: true })
  if (await folder.getAttribute("aria-expanded") === "false") await folder.click()
  await page.locator('[data-pi-row-key="sleeping"]').first().click()
  await box(page).fill("/model local/careful")
  await box(page).press("Enter")
  await expect(box(page)).toHaveValue("")
  await box(page).fill("Original message")
  await box(page).press("Enter")
  const bubble = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Original message" })
  await expect(bubble).toHaveAttribute("data-status", "failed")
  expect(starts).toBe(1)
  expect(models).toEqual([])
  await box(page).fill("Next draft")
  await bubble.getByText("Retry", { exact: true }).click()
  await expect.poll(() => starts).toBe(2)
  await expect.poll(() => models.length).toBe(1)
  await expect(bubble).toHaveAttribute("data-status", "failed")
  await expect(bubble.locator('[data-slot="delivery-review"]')).toHaveCount(0)
  expect(sends).toEqual([])
  await expect(box(page)).toHaveValue("Next draft")
  await bubble.getByText("Retry", { exact: true }).click()
  await expect.poll(() => sends.length).toBe(1)
  expect(models).toEqual([selected, selected])
  const [request] = sends
  expect(request.args).toMatchObject({ message: "Original message", expectedSelection: { model: selected } })
  expect(request.args.cid).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
  await expect(bubble).toHaveAttribute("data-status", "awaiting")
  final(request.args.cid)
  await expect(bubble).toHaveAttribute("data-status", "delivered")
  await expect(box(page)).toHaveValue("Next draft")
})

test("uncertain sends require review, then yield to late success, failure or cancellation", async ({ page, context }) => {
  const host = await manualReceipts(context, page)
  const id = await host.submit("Review this first")
  const row = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Review this first" })
  const review = row.locator('[data-slot="delivery-review"]')
  host.event({ type: "remote_message_unknown", cid: id, at: Date.now() })
  host.step(0, "started")
  await expect(review).toContainText("Check the session")
  host.snapshot()
  await review.getByRole("button", { name: "Retry" }).click()
  await expect(review).toContainText("may run the same task twice")
  expect(host.requests).toHaveLength(1)
  host.receipt(id, "delivered")
  host.receipt(id, "unknown")
  await expect(row).toHaveAttribute("data-status", "delivered")
  await expect(review).toHaveCount(0)
  const second = await host.submit("One more")
  const next = page.locator('[data-pi-part="user-turn"]').filter({ hasText: "One more" })
  host.step(1, "queued")
  host.receipt(second, "unknown")
  await expect(next.locator('[data-slot="delivery-review"]')).toBeVisible()
  host.receipt(second, "failed")
  host.receipt(second, "unknown")
  await expect(next.locator('[data-slot="delivery-review"]')).toHaveCount(0)
  await expect(next).toHaveAttribute("data-status", "failed")
  const third = await host.submit("Do not repeat")
  host.step(2, "queued")
  host.receipt(third, "unknown")
  host.receipt(third, "canceled")
  host.event({ type: "remote_message", cid: third, text: "Do not repeat" })
  await expect(page.locator('[data-pi-part="user-turn"]').filter({ hasText: "Do not repeat" })).toHaveCount(0)
  expect(host.requests).toHaveLength(3)
})

for (const [method, language, expected] of [
  ["shortcut", "auto", "zh-CN"],
  ["shortcut", "fr", "fr-FR"],
  ["android", "auto", "zh-CN"],
  ["android", "fr", "fr-FR"],
] as const) {
  test(method + " dictation uses " + expected + " independently of an English interface", async ({ page, context }) => {
    const mobile = method === "android"
    await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 })
    await page.addInitScript(({ language, mobile }) => {
      Object.defineProperty(navigator, "language", { get: () => "zh-CN" })
      Object.defineProperty(navigator, "languages", { get: () => ["zh-CN", "en-US"] })
      if (language !== "auto") localStorage.setItem("pi_remote_pi_settings_v2", JSON.stringify({
        v: 1, prefs: { language: "en", dictationLanguage: language },
      }))
      const heard: string[] = []
      Reflect.set(window, "recognizerLocales", heard)
      if (mobile) {
        localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
        Object.assign(window, { androidBridge: { postMessage() {} }, Capacitor: { Plugins: { PiSpeech: {
          async start(options: { lang: string }) { heard.push(options.lang); return { ok: true } },
          async abort() { return { ok: true } },
        } } } })
      } else {
        Reflect.set(window, "SpeechRecognition", class {
          lang = ""
          start() { heard.push(this.lang) }
          abort() {}
        })
      }
    }, { language, mobile })
    const received = await open(context, page)
    await expect(page.locator("html")).toHaveAttribute("lang", "en")
    if (mobile) await page.getByRole("button", { name: "Voice input", exact: true }).first().click()
    else await page.keyboard.press("CapsLock")
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "recognizerLocales"))).toEqual([expected])
    expect(received).toEqual([])
  })
}
