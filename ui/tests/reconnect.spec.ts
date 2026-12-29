import { emptyData, historyGrant, viewerHello } from "./personalFrames"
import { expect, test, type Page, type Request, type Route, type WebSocketRoute } from "@playwright/test"

const deviceId = "home"
const active = "notes"
const peer = "outline"
const draft = "Keep these private notes"
const composer = (page: Page) => page.locator('textarea[data-cw-id="pi-composer-input"]')
const chosen = (page: Page) => page.evaluate(() => sessionStorage.getItem("pi_room"))
const room = (id: string, online: boolean) => ({
  id, enc: 0, label: id, name: id, online, busy: false, deviceId, accountId: "admin", cwd: "/same/project",
})

async function liveRooms(page: Page, initial = [room(active, true)]) {
  const subscriptions: string[] = []
  const commands: { room: string; text: string }[] = []
  const devices = [{ ...historyGrant, id: deviceId, name: "Private computer", online: true, platform: "linux" }]
  let rooms = initial
  let current: WebSocketRoute
  let logins = 0
  const send = (ws: WebSocketRoute, data: object) => ws.send(JSON.stringify(data))
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    ws.onMessage(raw => {
      const msg = JSON.parse(String(raw))
      const id = msg.id
      if (msg.type === "auth") {
        logins++
        current = ws
        send(ws, { ...viewerHello, boot: "relay" + logins,
          caps: ["err.v5", "sync.v3", "device.token"], devices, rooms })
      } else if (msg.type === "query") {
        send(ws, emptyData(msg))
      } else if (msg.type === "subscribe") {
        const found = rooms.find(r => r.id === msg.room)
        subscriptions.push(msg.room)
        if (!found) return send(ws, { type: "error", code: "no_room", room: msg.room, id })
        send(ws, { type: "subscribed", id, room: msg.room, online: found.online, busy: false })
        send(ws, { type: "snapshot", room: msg.room, rev: "fresh", seq: 0, busy: false, messages: [], truncated: false })
      } else if (msg.type === "command") {
        if (msg.args?.cid) commands.push({ room: msg.room, text: msg.args.message })
        send(ws, { type: "ack", id, room: msg.room, ok: true, data: { disposition: "queued", settings: {}, available: [] } })
      } else if (msg.type === "ping") send(ws, { type: "pong" })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("local-viewer")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect.poll(() => subscriptions).toEqual([active])
  await composer(page).fill(draft)
  await expect.poll(() => page.evaluate(() => localStorage.getItem("pi_remote_drafts_v1"))).toContain(draft)
  subscriptions.length = 0
  let rosterRev = 1
  return {
    commands,
    subscriptions,
    async reconnect(next: typeof rooms, reload: boolean) {
      rooms = next
      if (reload) await page.reload()
      else await current.close()
      await expect.poll(() => logins, { timeout: 12_000 }).toBe(2)
    },
    update(next: typeof rooms) {
      rooms = next
      send(current, { type: "update", op: "roster", data: {
        kind: "snapshot", rosterRev: ++rosterRev, devices, rooms, inbox: [], cleanupPending: false,
      } })
    },
  }
}

// The browser may authenticate between the two Pi processes. Hold that
// order explicitly instead of depending on reconnect timers or machine load.
for (const action of ["wait", "reload", "offline", "choose another"] as const) {
  test("the selected Pi rejoins last after a relay restart — " + action, async ({ page }) => {
    const { commands, subscriptions, update, reconnect } = await liveRooms(page)
    await reconnect(action === "offline" ? [room(peer, true), room(active, false)] : [room(peer, true)], action === "reload")
    const other = page.locator('[data-pi-row-key="' + peer + '"]').first()
    await expect(other).toBeVisible()
    await expect.poll(() => chosen(page)).toBe(active)
    if (action !== "reload") await expect(composer(page)).toHaveValue(draft)
    expect(subscriptions).not.toContain(peer)
    if (action === "choose another") {
      await other.click()
      await expect.poll(() => chosen(page)).toBe(peer)
      await expect(composer(page)).toHaveValue("")
      await composer(page).fill("A different draft")
    }
    update([room(peer, true), room(active, true)])
    const target = action === "choose another" ? peer : active
    const text = target === peer ? "A different draft" : draft
    await expect.poll(() => subscriptions.at(-1)).toBe(target)
    await expect(page.locator('[data-pi-row-key="' + active + '"]').first()).toBeVisible()
    await expect(composer(page)).toHaveValue(text)
    expect(await chosen(page)).toBe(target)
    expect(commands).toEqual([])
    await composer(page).press("Enter")
    await expect.poll(() => commands).toEqual([{ room: target, text }])
  })
}

for (const scenario of ["two new", "two new in reverse", "already running"] as const) {
  test("same-project sessions cannot take over an offline draft — " + scenario, async ({ page }) => {
    const sameProject = [room(peer, true), room("review", true)]
    const existing = scenario === "already running"
    const initial = existing ? [room(active, true), room(peer, true)] : [room(active, true)]
    const { commands, subscriptions, update } = await liveRooms(page, initial)
    const marker = { ...room("received", true), cwd: "/received" }
    const candidates = existing ? [room(peer, true)] : scenario === "two new" ? sameProject : sameProject.reverse()
    update([room(active, false), ...candidates, marker])
    await expect(page.getByRole("button", { name: "received", exact: true })).toBeVisible()
    expect(await chosen(page)).toBe(active)
    await expect(composer(page)).toHaveValue(draft)
    expect(subscriptions).toEqual([])
    const notice = page.getByText(existing ? /This session has ended/ : /Multiple online sessions detected/)
    await expect(notice.first()).toBeVisible()
    // A later roster can lose one of the candidates. That still is
    // not a request to transfer the open draft to the one left.
    const newer = { ...room("refreshed", true), cwd: "/refreshed" }
    update([room(active, false), room(peer, true), newer])
    await expect(page.getByRole("button", { name: "refreshed", exact: true })).toBeVisible()
    expect(await chosen(page)).toBe(active)
    expect(subscriptions).toEqual([])
    await savedRow(page, peer).click()
    await expect.poll(() => chosen(page)).toBe(peer)
    await expect(notice).toHaveCount(0)
    await expect(composer(page)).toHaveValue("")
    update([room(peer, true), room(active, true)])
    await savedRow(page, active).click()
    await expect(composer(page)).toHaveValue(draft)
    expect(commands).toEqual([])
  })
}

test("after an ambiguous switch the original session can return and send its own draft", async ({ page }) => {
  const { commands, subscriptions, update } = await liveRooms(page)
  update([room(active, false), room(peer, true), room("review", true)])
  await expect(savedRow(page, "review")).toBeVisible()
  expect(await chosen(page)).toBe(active)
  expect(subscriptions).toEqual([])
  await expect(page.getByText(/Multiple online sessions detected/).first()).toBeVisible()
  update([room(active, true), room(peer, true), room("review", true)])
  await expect(page.getByText(/Multiple online sessions detected/)).toHaveCount(0)
  await expect(composer(page)).toHaveValue(draft)
  await composer(page).press("Enter")
  await expect.poll(() => commands).toEqual([{ room: active, text: draft }])
})

const primary = "ws://127.0.0.1:7191/"
const alternate = "ws://127.0.0.1:7192/"
const other = "ws://127.0.0.1:7193/"
const proxies = ["ws://127.0.0.1:7194/", "ws://127.0.0.1:7195/"]
const relayId = "abc12345".repeat(4)

// A successful HTTP check proves neither WebSocket support nor authentication.
// Exercise both an unreachable primary and proxies that reject the upgrade.
const failoverCases: { label: string; blocked: string[]; expireFirst?: boolean }[] = [
  { label: "a quick socket failure keeps a pending route probe and STT follows the authenticated relay", blocked: [] },
  { label: "an expired probe retries the primary until the alternate address is verified", blocked: [], expireFirst: true },
  { label: "a primary that serves health checks but fails WebSockets yields to the slower working route", blocked: [primary] },
  { label: "two proxies that fail WebSockets cannot starve a third working route", blocked: proxies },
]
for (const scenario of failoverCases) {
  test(scenario.label, async ({ page }) => {
    const attempts: string[] = []
    const speech: string[] = []
    const failed = [...new Set([primary, ...scenario.blocked])]
    if (scenario.expireFirst) failed.push(primary)
    const fallbackUrls = [other, ...scenario.blocked.filter(url => url !== primary), alternate]

    // Wait for the socket to fail while the alternate check is in flight.
    // A busy test host can otherwise turn a nominally short delay into a
    // real timeout and legitimately cause a second attempt at the primary.
    const start = Date.now()
    await page.clock.install({ time: start })
    await page.clock.pauseAt(start + 60_000)
    const pending: Route[] = []
    let completed = 0
    let closed = 0
    const finish = (request: Request) => {
      if (request.method() === "GET" && /^http:\/\/127\.0\.0\.1:719[1-5]\/healthz$/.test(request.url())) completed++
    }
    page.on("requestfinished", finish)
    page.on("requestfailed", finish)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.addInitScript(({ primary, fallbackUrls, relayId }) => {
      localStorage.setItem("pi_remote_relay_active_url_v1", primary)
      localStorage.setItem("pi_remote_login_v2", JSON.stringify({ id: "local", url: primary, viewer: "local-test" }))
      localStorage.setItem("pi_remote_relay_servers_v1", JSON.stringify([
        { id: "home", name: "Home", url: primary, relayId, fallbackUrls, lastUsedAt: Date.now() },
      ]))
    }, { primary, fallbackUrls, relayId })
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" }
    await page.route(/^http:\/\/127\.0\.0\.1:719[1-5]\//, async route => {
      const url = new URL(route.request().url())
      if (route.request().method() === "OPTIONS") return route.fulfill({ headers, status: 204 })
      if (url.pathname === "/api/stt/config") {
        speech.push(url.port)
        return route.fulfill({ headers, json: { configured: false, providers: [] } })
      }
      if (url.port === "7191" && !scenario.blocked.includes(primary)) return route.abort()
      if (url.port === "7192" && url.pathname === "/healthz" && pending.length < failed.length) { pending.push(route); return }
      return route.fulfill({ headers, json: { ok: true, relayId: url.port === "7193" ? "f".repeat(32) : relayId } })
    })
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:719[1-5]\//, async ws => {
      attempts.push(ws.url())
      if (ws.url() !== alternate) {
        await ws.close()
        closed++
        return
      }
      ws.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "auth") ws.send(JSON.stringify({
          ...viewerHello, boot: "home", caps: [], devices: [], rooms: [],
        }))
      })
    })
    await page.goto("/")
    for (let i = 0; i < failed.length; i++) {
      const probes = (i + 1) * (1 + fallbackUrls.length)
      // Allow the initial lazy-loaded shell to finish mounting.
      await expect.poll(async () => {
        if (!i && !pending.length) await page.clock.runFor(100)
        return pending.length
      }).toBe(i + 1)
      await expect.poll(() => closed).toBe(i + 1)
      await expect.poll(() => completed).toBe(probes - 1)
      // Finish on either side of the 700ms probe deadline, then run
      // the connection backoff (1s, 2s, 4s) without waiting in real time.
      const delay = scenario.expireFirst && i === 0 ? 800 : 150
      await page.clock.fastForward(delay)
      await pending[i].fulfill({ headers, json: { ok: true, relayId } })
      await expect.poll(() => completed).toBe(probes)
      await page.clock.fastForward(1000 * 2 ** i)
    }
    await expect.poll(() => attempts.at(-1)).toBe(alternate)
    await page.clock.resume()
    await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 15_000 })
    await page.getByRole("button", { name: "General", exact: true }).click()
    await expect.poll(() => speech.length).toBeGreaterThan(0)
    expect(speech.every(port => port === "7192")).toBe(true)
    expect(attempts[0]).toBe(primary)
    expect(attempts.at(-1)).toBe(alternate)
    expect(attempts.slice(0, -1).sort()).toEqual(failed.sort())
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("pi_remote_login_v2")!).url)).toBe(primary)
  })
}

const libraryEntry = (id: string) => ({
  id, fileRevision: "entry-1", parentSession: null, firstMessage: null, sizeBytes: 1, active: false, online: false,
  name: "Notes on " + id, path: "/sessions/" + id + ".jsonl", cwd: "/same/project", messageCount: 3, updatedAt: Date.now(),
})
const savedRow = (page: Page, id: string) => page.locator('[data-pi-row-key="' + id + '"]').first()

// Keep a saved session distinct from the live room. Both servers use the same
// device and account identifiers, exactly as two private installations can.
async function openLibrary(page: Page) {
  const devices = [{ ...historyGrant, id: deviceId, name: "Home", online: true, platform: "linux" }]
  const rooms = [room(active, true)]
  const next: ((reply: object) => void)[] = []
  let current: WebSocketRoute
  let first = true
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:/, ws => {
    const send = (frame: object) => ws.send(JSON.stringify(frame))
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const id = frame.id
      if (frame.type === "auth") {
        current = ws
        send({ ...viewerHello, boot: ws.url(),
          caps: ["err.v5", "sync.v3", "device.token"], devices, rooms })
      } else if (frame.type === "query") {
        if (frame.op !== "sessions.list") return send(emptyData(frame))
        const reply = (body: object) => send({ type: "result", op: frame.op, id, ok: true, data: {
          deviceId, kind: "page", revision: "a".repeat(16), total: 1, nextCursor: null, truncated: false, ...body,
        } })
        if (first) {
          first = false
          reply({ sessions: [libraryEntry("first")] })
        } else next.push(reply)
      } else if (frame.type === "subscribe") {
        send({ type: "subscribed", id, room: frame.room, online: true, busy: false })
        send({ type: "snapshot", room: frame.room, rev: "current", seq: 0, busy: false, messages: [], truncated: false })
      } else if (frame.type === "command") {
        send({ type: "ack", id, room: frame.room, ok: true, data: { settings: {}, available: [] } })
      } else if (frame.type === "ping") send({ type: "pong" })
    })
  })
  await page.goto("/")
  await page.getByLabel("Viewer token", { exact: true }).fill("local-example-a")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  await expect(savedRow(page, "first")).toBeVisible()
  const refresh = (libraryRev: number) => current.send(JSON.stringify({
    type: "update", op: "roster", data: {
      kind: "snapshot", rosterRev: libraryRev, devices: [{ ...devices[0], libraryRev }], rooms, inbox: [], cleanupPending: false,
    },
  }))
  const read = async () => {
    await expect.poll(() => next.length).toBeGreaterThan(0)
    return next.shift()!
  }
  return { refresh, read }
}

test("switching relays clears the previous sidebar before the new index arrives", async ({ page }) => {
  const { read } = await openLibrary(page)
  const switchServer = page.getByRole("button", { name: "Switch server", exact: true })
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  await switchServer.click()
  const viewer = page.getByLabel("Viewer token", { exact: true })
  await expect(viewer).toBeVisible()
  const address = page.getByLabel("Relay server address", { exact: true })
  if (!await address.isVisible()) await switchServer.click()
  await address.fill("127.0.0.1:7299")
  await viewer.fill("local-example-b")
  await page.getByRole("button", { name: "Connect", exact: true }).click()
  const reply = await read()
  await expect(savedRow(page, active)).toBeVisible()
  await expect(savedRow(page, "first")).toHaveCount(0)
  reply({ sessions: [libraryEntry("second")] })
  await expect(savedRow(page, "second")).toBeVisible()
  await expect(savedRow(page, "first")).toHaveCount(0)
})

for (const invalid of ["non-array sessions", "wrong device"]) {
  test("an invalid v5 index keeps the last good list and can recover — " + invalid, async ({ page }) => {
    const { refresh, read } = await openLibrary(page)
    refresh(2)
    // The conditional request and its one clean rebuild both fail.
    for (let i = 0; i < 2; i++) {
      const reply = await read()
      reply(invalid === "wrong device" ? { deviceId: "away", sessions: [libraryEntry("foreign")] } : { sessions: {} })
    }
    await expect(page.getByText("Incomplete server response. Please try again.").first()).toBeVisible()
    await expect(savedRow(page, "first")).toBeVisible()
    await expect(savedRow(page, "foreign")).toHaveCount(0)
    refresh(3)
    const recover = await read()
    recover({ sessions: [libraryEntry("new")] })
    await expect(savedRow(page, "new")).toBeVisible()
    await expect(savedRow(page, "first")).toHaveCount(0)
  })
}

test("a delayed speech settings refresh cannot undo a successful provider edit", async ({ page }) => {
  const config = (name: string, updatedAt: number) => ({
    configured: false, activeProviderId: "local", updatedAt,
    providers: [{
      id: "local", name, protocol: "openai_whisper", baseUrl: "http://127.0.0.1:7123", model: "local-model",
      models: [], prompt: "", builtin: false, hasApiKey: false, apiKeyHint: null, keySource: null,
    }],
  })
  const gate = Promise.withResolvers<void>()
  let hold = false
  let pending = false
  let saved = ""
  await page.route("**/api/stt/config", async route => {
    const request = route.request()
    if (request.method() === "PUT") {
      saved = request.postDataJSON().provider.name
      return route.fulfill({ json: config(saved, 200) })
    }
    const snapshot = saved ? config(saved, 200) : config("Original provider", 100)
    if (hold) {
      hold = false
      pending = true
      await gate.promise
    }
    return route.fulfill({ json: snapshot })
  })
  await openLibrary(page)
  await page.getByRole("button", { name: "Settings", exact: true }).click()
  const refresh = page.getByTitle("Refresh speech providers", { exact: true })
  const initial = page.getByTitle("Configure Original provider", { exact: true })
  const updated = page.getByTitle("Configure Updated provider", { exact: true })
  await expect(initial).toBeVisible()
  hold = true
  try {
    await refresh.click()
    await expect.poll(() => pending).toBe(true)
    await initial.click()
    await page.getByLabel("Display name", { exact: true }).fill("Updated provider")
    await page.getByRole("button", { name: "Save", exact: true }).click()
    await expect(updated).toBeVisible()
    expect(saved).toBe("Updated provider")
  } finally {
    gate.resolve()
  }
  await expect(refresh).toBeEnabled()
  await expect(updated).toBeVisible()
  await expect(initial).toHaveCount(0)
})
