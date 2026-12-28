import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"

type Surface = "desktop" | "phone" | "android" | "ios"

type Card = {
  phase: string
  sensitive: boolean
  details: boolean
  roomId: boolean
  progress?: number
  chip?: string
}

async function connect(page: Page, surface: Surface, privacyMode: boolean) {
  const phone = surface !== "desktop"
  await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1380, height: 852 })
  await page.addInitScript(({ surface, privacyMode }) => {
    localStorage.setItem("pi_remote_pi_settings_v2", JSON.stringify({ v: 1, prefs: { privacyMode } }))
    localStorage.setItem("pi_remote_pi_prefs", JSON.stringify({ mobileNav: "list" }))
    sessionStorage.setItem("pi_room", "weekly")
    if (surface !== "android" && surface !== "ios") return
    const bridge = { postMessage() {} }
    if (surface === "android") Object.defineProperty(window, "androidBridge", { value: bridge })
    else Object.defineProperty(window, "webkit", { value: { messageHandlers: { bridge } } })
    localStorage.setItem("pi_remote_relay_active_url_v1", "ws://" + location.host + "/")
    // Exercise the actual Capacitor client through its native boundary.
    // Only retain fields that establish status or an unwanted disclosure.
    const cards: Card[] = []
    Object.assign(window, { cards, Capacitor: {
      PluginHeaders: [{ name: "PiLiveUpdate", methods:
        ["requestPermission", "update", "clear", "getStatus", "runDemo", "requestBatteryOptimization", "openBatterySettings"].map(name => ({ name, rtype: "promise" })) }],
      async nativePromise(plugin: string, method: string, input: Record<string, unknown> = {}) {
        if (plugin !== "PiLiveUpdate") return {}
        if (method === "requestBatteryOptimization" || method === "openBatterySettings") {
          return Reflect.get(window, "batteryAction")?.(method) ?? { opened: false }
        }
        const read = (window as Window & { readLiveStatus?: () => Promise<object> }).readLiveStatus
        if (method === "getStatus" && read) return read()
        if (method === "runDemo" && (window as Window & { rejectPreview?: boolean }).rejectPreview) {
          return { ok: false, reason: "service_unavailable" }
        }
        if (method === "update" || method === "clear") {
          cards.push({
            phase: method === "clear" ? "clear" : String(input.phase),
            chip: input.chip as string,
            sensitive: /Private/.test(JSON.stringify(input)),
            details: ["sessionTitle", "modelProvider", "modelId", "contextPercent", "activeTask", "taskLines"]
              .some(key => Object.hasOwn(input, key)),
            roomId: "roomId" in input,
            progress: input.progress as number,
          })
        }
        return { granted: true, ok: true, notificationGranted: true, supported: true, canPostPromoted: true }
      },
    } })
  }, { surface, privacyMode })

  let connection!: WebSocketRoute
  let revision = 1
  let seq = 0
  let busy = false
  const time = Date.now()
  const roster = (grant = historyGrant.accessRevision, enc = 0) => ({
    devices: [{ ...historyGrant, accessRevision: grant, id: "home", name: "Laptop", online: true, platform: "linux",
      auth: "shared", requiresSealedContent: enc === 1 }],
    rooms: [{ enc, id: "weekly", busy, accountId: "admin", name: "Private weekly report", label: "Private weekly report",
      hostRevision: "0".repeat(16), cwd: "/reports", online: true, deviceId: "home", lastActivity: time,
      lastEvent: { type: "tool_execution_start", toolName: "Private utility", at: time } }],
    inbox: [{ key: "dialog:weekly:test", accountId: "admin", deviceId: "home", roomId: "weekly", at: time,
      title: "Private pending question", kind: "waiting", subkind: "dialog", dialogKind: "confirm", answerable: true }],
    rosterRev: revision, cleanupPending: false,
  })
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    connection = ws
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, id, room } = frame
      if (type === "auth") send({ ...viewerHello, ...roster() })
      else if (type === "query") send(emptyData(frame))
      else if (type === "subscribe") {
        seq = 0
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({ type: "snapshot", room, rev: "initial", seq: 0, busy: false, messages: [] })
      } else if (type === "command") send({ type: "ack", room, id, ok: true, data: { settings: {}, available: [] } })
      else if (type === "ping") send({ type: "pong", rosterRev: revision })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("test-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const row = page.locator('[data-pi-row-key="weekly"]:visible').first()
  if (!phone) {
    await expect(page.locator('.sb-wsrow-main:visible, [data-pi-row-key="weekly"]:visible').first()).toBeVisible()
    if (!await row.isVisible()) await page.locator('.sb-wsrow-main[aria-expanded="false"]').first().click()
  }
  await expect(row).toBeVisible()
  const event = (event: { type: string; [key: string]: unknown }) => {
    if (event.type === "agent_start" || event.type === "agent_end") busy = event.type === "agent_start"
    connection.send(JSON.stringify({ type: "room_event", room: "weekly", rev: "initial", seq: ++seq, event }))
  }
  const start = () => {
    event({ type: "agent_start" })
    event({ type: "message_start", message: { role: "assistant", timestamp: Date.now(), content: [], model: "Private model" } })
    event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "thinking_start" } })
    event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "thinking_delta", delta: "Private reasoning" } })
  }
  const update = (revisionId: string, enc = 0, hostRevision = "0".repeat(16)) => {
    revision++
    const next = roster(revisionId, enc)
    next.rooms[0].hostRevision = hostRevision
    connection.send(JSON.stringify({ type: "update", op: "roster", data: { kind: "snapshot", ...next } }))
  }
  const question = () => {
    revision++
    const next = roster()
    const other = { ...next.rooms[0], id: "other", name: "Private work", waiting: [
      { kind: "input", title: "Private question from another room", dialogId: "other-message" },
    ] }
    connection.send(JSON.stringify({ type: "update", op: "roster",
      data: { ...next, kind: "snapshot", rooms: [...next.rooms, other] } }))
  }
  const cards = () => page.evaluate(() => (window as unknown as { cards: Card[] }).cards)
  return { row, event, start, cards, update, question }
}

async function begin(page: Page, platform: "android" | "ios", privacyMode = false) {
  const host = await connect(page, platform, privacyMode)
  await host.row.click()
  await expect(page.locator('[data-pi-topbar="phone-chat"]')).toBeVisible()
  await expect(page.locator('[data-cw-id="pi-composer-input"]:visible').first()).toBeVisible()
  host.start()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("thinking")
  return host
}

for (const platform of ["android", "ios"] as const) {
  test(platform + " shows progress without session text on the lock screen by default and in privacy mode", async ({ page }) => {
    const host = await begin(page, platform, platform === "ios")
    host.event({ type: "task_list_state", tasks: [
      { id: "a", content: "Private plan", status: "completed" },
      { id: "b", content: "Private work", status: "in_progress" },
    ] })
    await expect.poll(async () => (await host.cards()).at(-1)?.progress).toBeGreaterThan(0)
    const tool = { toolName: "bash", toolCallId: "sample", args: { command: "Private script" } }
    host.event({ type: "tool_execution_start", startedAt: Date.now(), ...tool })
    await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("running")
    host.event({ type: "tool_execution_end", ...tool, isError: false, result: { content: [{ type: "text", text: "Private output" }] } })
    host.event({ type: "message_end", message: { role: "assistant", timestamp: Date.now(), content: "Private result", stopReason: "stop" } })
    host.event({ type: "agent_end" })
    await expect.poll(async () => (await host.cards()).some(card => card.phase === "done")).toBe(true)
    const cards = await host.cards()
    expect(cards.map(card => card.chip)).toEqual(expect.arrayContaining(["Thinking", "Running", "Worked"]))
    expect(cards.some(card => card.sensitive || card.details || card.roomId)).toBe(false)
  })
}

for (const platform of ["desktop", "phone"] as const) {
  test(platform + " protects search summaries and inbox titles while leaving session actions usable", async ({ page }) => {
    const phone = platform === "phone"
    await connect(page, platform, true)
    await expect(page.locator("html")).toHaveAttribute("data-pi-privacy", "on")
    await page.getByRole("button", { name: phone ? "Search" : "Search sessions", exact: true }).first().click()
    await page.getByLabel("Search sessions", { exact: true }).filter({ visible: true }).last().fill("weekly")
    const result = page.locator(phone ? ".pm-search-row" : ".sb-search-result").filter({ hasText: "Private weekly" }).first()
    await expect(result).toBeVisible()
    await page.mouse.move(1, 1)
    const hidden = (node: typeof result) => node.evaluate(element => {
      let active: Element | null = element
      while (active) {
        if (getComputedStyle(active).filter.startsWith("blur(")) return true
        active = active.parentElement
      }
      return false
    })
    const title = result.locator(phone ? ".pm-search-row-title" : ".sb-search-result-label")
    const summary = result.locator(phone ? ".pm-search-row-summary" : ".sb-search-result-detail")
    await expect.poll(() => hidden(title)).toBe(true)
    await expect.poll(() => hidden(summary)).toBe(true)
    await result.hover()
    await expect.poll(() => hidden(title)).toBe(false)
    await page.mouse.move(1, 1)
    await expect.poll(() => hidden(title)).toBe(true)
    if (!phone) {
      const input = page.getByRole("combobox", { name: "Search sessions" })
      await input.press("ArrowDown")
      await expect.poll(() => hidden(title)).toBe(false)
      await input.press("Tab")
      await expect.poll(() => hidden(title)).toBe(true)
    }
    await page.getByRole("button", { name: "Close search" }).first().click()
    if (!phone) {
      await page.keyboard.press("Control+k")
      const palette = page.getByRole("combobox", { name: "Search commands and sessions" })
      await palette.fill("weekly")
      const line = page.getByRole("option").getByText("Private weekly report", { exact: true })
      await expect(line).toBeVisible()
      await expect.poll(() => hidden(line)).toBe(true)
      await palette.press("ArrowDown")
      await expect.poll(() => hidden(line)).toBe(false)
      await palette.press("Escape")
    }
    await page.getByRole("button", { name: /Pending/ }).first().click()
    const item = page.locator(phone ? ".pm-inbox-open" : "[data-pi-inbox] button").filter({ hasText: "Private weekly" }).first()
    await expect(item).toBeVisible()
    await expect(page.getByText("Open the session to review this request.")).toBeVisible()
    await expect(page.locator("[data-pi-inbox]").getByRole("button", { name: "Allow" })).toHaveCount(0)
    await page.mouse.move(1, 1)
    const name = item.getByText("Private weekly report", { exact: true })
    await expect.poll(() => hidden(name)).toBe(true)
    await expect.poll(() => hidden(item.getByText(/Private pending/))).toBe(true)
    await item.focus()
    await expect.poll(() => hidden(name)).toBe(false)
  })
}

async function detailsControl(page: Page) {
  await page.getByRole("button", { name: "Home", exact: true }).first().click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await page.getByRole("button", { name: "Notifications", exact: true }).click()
  return page.getByRole("switch", { name: "Show details on the lock screen" })
}

test("returning from Android settings ignores a late status and reads once per visible frame", async ({ page }) => {
  await begin(page, "android")
  await page.evaluate(() => {
    let pending: (() => void) | undefined, reads = 0
    const state = { supported: true, notificationGranted: true, canPostPromoted: true, ignoringBatteryOptimizations: true }
    Object.assign(window, {
      readLiveStatus() {
        reads++
        if (reads === 1) return new Promise(resolve => {
          pending = () => resolve({ ...state, notificationGranted: false, ignoringBatteryOptimizations: false })
        })
        return Promise.resolve(state)
      },
      releaseOldStatus() { pending?.() },
      statusReads() { return reads },
    })
  })
  const count = () => page.evaluate(() => (window as Window & { statusReads: () => number }).statusReads())
  await detailsControl(page)
  await expect.poll(count).toBe(1)
  await page.evaluate(() => {
    for (const hidden of [true, false]) {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
      document.dispatchEvent(new Event("visibilitychange"))
      window.dispatchEvent(new Event("focus"))
    }
  })
  const ready = page.getByText("Ready · Live Updates active", { exact: true })
  await expect(ready).toBeVisible()
  await page.evaluate(async () => {
    ;(window as Window & { releaseOldStatus: () => void }).releaseOldStatus()
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  })
  await expect(ready).toBeVisible({ timeout: 1500 })
  await expect(page.getByText("Exempt for this app", { exact: true })).toBeVisible()
  expect(await count()).toBe(2)
})

for (const platform of ["android", "ios"] as const) {
  test(platform + " system permission can be checked again after the native status read fails", async ({ page }) => {
    await begin(page, platform)
    await page.evaluate(() => {
      let failed = false
      Object.assign(window, { async readLiveStatus() {
        if (!failed) { failed = true; throw new Error("status unavailable") }
        return { notificationGranted: true, supported: true, canPostPromoted: true }
      } })
    })
    await detailsControl(page)
    const retry = page.getByRole("button", { name: "Retry", exact: true })
    await expect(retry).toBeVisible({ timeout: 2000 })
    await expect(page.getByText("Unavailable", { exact: true })).toBeVisible()
    await retry.click()
    await expect(retry).toHaveCount(0)
    await expect(page.getByText(platform === "android" ? "Ready · Live Updates active" : "Ready · Dynamic Island active")).toBeVisible()
  })
}

test("an Android preview recovers after rejection and releases the button when real work resumes", async ({ page }) => {
  const host = await begin(page, "android")
  await detailsControl(page)
  const start = page.getByRole("button", { name: "Test Live Capsule", exact: true })
  await page.evaluate(() => { Object.assign(window, { rejectPreview: true }) })
  await start.click()
  await expect(page.getByText(/Android could not start the preview/).first()).toBeVisible()
  await expect(start).toBeEnabled()
  expect((await host.cards()).at(-1)?.phase).toBe("thinking")
  await page.evaluate(() => { Object.assign(window, { rejectPreview: false }) })
  await start.click()
  await expect(page.getByRole("button", { name: "Running demo…" })).toBeDisabled()
  host.event({ type: "tool_execution_start", toolName: "bash", toolCallId: "preview", args: { command: "Private script" } })
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("running")
  await expect(start).toBeEnabled()
  expect((await host.cards()).some(card => card.sensitive || card.roomId)).toBe(false)
})

test("only an explicit opt-in for the current verified plaintext session survives switching apps", async ({ page }) => {
  await page.clock.install()
  const host = await begin(page, "android")
  const control = await detailsControl(page)
  await expect(control).not.toBeChecked()
  await expect(control).toBeEnabled()
  const settings = () => page.evaluate(() => localStorage.getItem("pi_remote_pi_settings_v2"))
  const initial = await settings()
  await control.click()
  await expect(control).toBeChecked()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  expect(await settings()).toBe(initial)

  await page.evaluate(() => {
    for (const hidden of [true, false]) {
      Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
      document.dispatchEvent(new Event("visibilitychange"))
    }
  })
  await expect(control).toBeChecked()
  const current = (await host.cards()).length
  host.event({ type: "message_update", assistantMessageEvent: { contentIndex: 0, type: "thinking_delta", delta: "Private delayed text" } })
  await control.click()
  await expect(control).not.toBeChecked()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("thinking")
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(false)
  // The native stream throttles text updates for 2.5s. Advancing across
  // the deadline must not replay a delayed card from the old permission.
  await page.clock.fastForward(3000)
  expect((await host.cards()).slice(current).some(card => card.sensitive || card.details || card.roomId)).toBe(false)

  await control.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  const before = (await host.cards()).length
  host.update("b".repeat(32))
  await expect.poll(async () => (await host.cards()).slice(before).some(card => card.phase === "clear")).toBe(true)
  expect((await host.cards()).slice(before).some(card => card.sensitive || card.details || card.roomId)).toBe(false)
})

test("a sensitive finished card clears on privacy changes and encrypted rooms never offer the switch", async ({ page }) => {
  const host = await begin(page, "ios")
  const control = await detailsControl(page)
  await expect(control).toBeEnabled()
  await control.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  host.event({ type: "message_end", message: { role: "assistant", timestamp: Date.now(), content: "Private result", stopReason: "stop" } })
  host.event({ type: "agent_end" })
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("done")
  const change = (privacyMode: boolean) => page.evaluate(privacyMode => {
    const key = "pi_remote_pi_settings_v2"
    localStorage.setItem(key, JSON.stringify({ v: 1, prefs: { privacyMode } }))
    window.dispatchEvent(new StorageEvent("storage", { key }))
  }, privacyMode)
  await change(true)
  await expect(control).not.toBeChecked()
  await expect(control).toBeDisabled()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("clear")
  await change(false)
  await expect(control).toBeEnabled()
  await expect(control).not.toBeChecked()
  host.update(historyGrant.accessRevision, 1)
  await expect(control).toBeDisabled()
  await expect(page.getByText(/Encrypted sessions show status/)).toBeVisible()
})

test("a blocked preference write cannot bring back an explicitly disabled notification", async ({ page }) => {
  const host = await begin(page, "android")
  const control = await detailsControl(page)
  await control.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  await page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function(key, value) {
      if (key === "pi_remote_android_live_update_v1") throw new DOMException("Unavailable", "QuotaExceededError")
      return original.call(this, key, value)
    }
  })
  const main = page.getByRole("switch", { name: "Live status capsule" })
  await main.click()
  await expect(main).not.toBeChecked()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("clear")
  const start = (await host.cards()).length
  host.event({ type: "tool_execution_start", toolName: "bash", toolCallId: "sample", args: { command: "Private script" } })
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
  expect((await host.cards()).slice(start).filter(card => card.phase !== "clear")).toHaveLength(0)
})

test("an opt-in never reaches a background question, and switching servers clears the card", async ({ page }) => {
  const host = await begin(page, "ios")
  const control = await detailsControl(page)
  await control.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  host.question()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("asking")
  expect((await host.cards()).at(-1)).toMatchObject({ sensitive: false, details: false, roomId: false, chip: "Asking" })
  host.update(historyGrant.accessRevision)
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  await page.locator(".sm-back").click()
  await page.getByRole("button", { name: "General", exact: true }).click()
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("clear")
})

test("a new host for the same plaintext session needs a separate notification opt-in", async ({ page }) => {
  const host = await begin(page, "android")
  const control = await detailsControl(page)
  await control.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  const before = (await host.cards()).length
  host.update(historyGrant.accessRevision, 0, "e".repeat(16))
  await expect(control).not.toBeChecked()
  await expect.poll(async () => (await host.cards()).slice(before).some(card => card.phase === "clear")).toBe(true)
  host.update(historyGrant.accessRevision)
  await expect(control).toBeEnabled()
  await expect(control).not.toBeChecked()
  host.start()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("thinking")
  expect((await host.cards()).slice(before).some(card => card.sensitive || card.details || card.roomId)).toBe(false)
})

test("another login to the same server cannot inherit the previous notification opt-in", async ({ page }) => {
  const host = await begin(page, "android")
  const first = await detailsControl(page)
  await first.click()
  await expect.poll(async () => (await host.cards()).at(-1)?.sensitive).toBe(true)
  await page.locator(".sm-back").click()
  await page.getByRole("button", { name: "General", exact: true }).click()
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("clear")
  const before = (await host.cards()).length
  await page.getByLabel("Viewer token", { exact: true }).fill("second-synthetic-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  // The freshly authenticated tab can restore the room directly, or
  // first show the inbox while it checks the saved selection.
  const chat = page.locator('[data-pi-topbar="phone-chat"]')
  await expect(chat.or(host.row).first()).toBeVisible()
  if (!await chat.isVisible()) await host.row.click()
  await expect(chat).toBeVisible()
  await expect(page.locator('[data-cw-id="pi-composer-input"]:visible').first()).toBeVisible()
  host.start()
  await expect.poll(async () => (await host.cards()).at(-1)?.phase).toBe("thinking")
  await page.getByRole("button", { name: "Home", exact: true }).first().click()
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  // A second login in the same tab can reopen the previous General page.
  const notifications = page.getByRole("button", { name: "Notifications", exact: true })
  const back = page.locator(".sm-back")
  await expect(notifications.or(back).first()).toBeVisible()
  if (!await notifications.isVisible()) await back.click()
  await notifications.click()
  const second = page.getByRole("switch", { name: "Show details on the lock screen" })
  await expect(second).toBeEnabled()
  await expect(second).not.toBeChecked()
  expect((await host.cards()).slice(before).some(card => card.sensitive || card.details || card.roomId)).toBe(false)
})

test("Android battery controls follow actual settings and do not repeat a pending system action", async ({ page }) => {
  await begin(page, "android")
  await page.evaluate(() => {
    const history: string[] = []
    let exempt = true
    Object.assign(window, {
      batteryCalls: history,
      async readLiveStatus() {
        return { supported: true, notificationGranted: true, canPostPromoted: true, ignoringBatteryOptimizations: exempt }
      },
      batteryAction(method: string) {
        history.push(method)
        return new Promise(resolve => Reflect.set(window, "finishBattery", (value: boolean) => {
          exempt = value
          resolve({ opened: true })
        }))
      },
    })
  })
  await detailsControl(page)
  const calls = () => page.evaluate(() => Reflect.get(window, "batteryCalls") as string[])
  const request = page.getByRole("button", { name: "Request exemption", exact: true })
  const manage = page.getByRole("button", { name: "Battery settings", exact: true })
  await expect(page.getByText("Exempt for this app", { exact: true })).toBeVisible()
  expect(await calls()).toEqual([])
  await expect(request).toHaveCount(0)
  const returnToApp = (value: boolean) => page.evaluate(value => {
    Reflect.get(window, "finishBattery")(value)
    window.dispatchEvent(new Event("focus"))
  }, value)
  await expect(manage).toBeEnabled()
  await manage.click()
  await expect(manage).toBeDisabled()
  await manage.evaluate(el => (el as HTMLButtonElement).click())
  await expect.poll(calls).toEqual(["openBatterySettings"])
  await returnToApp(false)
  await expect(page.getByText("System default", { exact: true })).toBeVisible()
  await expect(request).toBeEnabled()
  await request.click()
  await expect(request).toBeDisabled()
  await expect.poll(calls).toEqual(["openBatterySettings", "requestBatteryOptimization"])
  await returnToApp(true)
  await expect(manage).toBeEnabled()
  expect(await calls()).toEqual(["openBatterySettings", "requestBatteryOptimization"])
})

test("a failed Android settings handoff remains retryable and a late failure stays on its own page", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", error => errors.push(error.message))
  await begin(page, "android")
  await page.evaluate(() => {
    Object.assign(window, {
      async readLiveStatus() {
        return { supported: true, notificationGranted: true, canPostPromoted: true, ignoringBatteryOptimizations: true }
      },
      batteryAction() {
        return new Promise(resolve => Reflect.set(window, "endSettingsOpen", resolve))
      },
    })
  })
  await detailsControl(page)
  const manage = page.getByRole("button", { name: "Battery settings", exact: true })
  await manage.click()
  await expect(manage).toBeDisabled()
  await page.evaluate(() => Reflect.get(window, "endSettingsOpen")(null))
  await expect(manage).toBeEnabled()
  const notice = page.getByText("Open Android settings and select Pi-Remote to change this setting.", { exact: true })
  await expect(notice.first()).toBeVisible()
  await expect(notice.first()).toBeHidden()
  await manage.click()
  await expect(manage).toBeDisabled()
  await page.getByRole("button", { name: /Back/ }).first().click()
  await expect(manage).toHaveCount(0)
  await page.evaluate(async () => {
    Reflect.get(window, "endSettingsOpen")({ opened: false })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await expect(notice).toHaveCount(0)
  expect(errors).toEqual([])
})
