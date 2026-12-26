import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"

const deviceId = "home"
const active = "notes"
const peer = "outline"
const draft = "Keep these private notes"
const composer = (page: Page) => page.locator('textarea[data-cw-id="pi-composer-input"]')
const chosen = (page: Page) => page.evaluate(() => sessionStorage.getItem("pi_room"))
const room = (id: string, online: boolean) => ({
  id, label: id, name: id, online, deviceId, accountId: "admin", cwd: "/same/project",
})

// The browser may authenticate between the two Pi processes. Hold that
// order explicitly instead of depending on reconnect timers or machine load.
for (const action of ["wait", "reload", "offline", "choose another"] as const) {
  test("the selected Pi rejoins last after a relay restart — " + action, async ({ page }) => {
    const subscriptions: string[] = []
    const commands: { room: string; text: string }[] = []
    const devices = [{ id: deviceId, name: "Private computer", online: true, platform: "linux" }]
    const both = [room(peer, true), room(active, true)]
    let rooms = [room(active, true)]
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
          send(ws, { type: "auth_result", ok: true, proto: 4, accountId: "admin", boot: "relay" + logins,
            caps: ["err.v4", "sync.v3", "device.token", "msg.cid"], devices, rooms })
        } else if (msg.type === "get_sessions") {
          send(ws, { type: "session_list", id, deviceId, sessions: [], truncated: false })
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
    rooms = action === "offline" ? [room(peer, true), room(active, false)] : [room(peer, true)]
    if (action === "reload") await page.reload()
    else await current!.close()
    await expect.poll(() => logins, { timeout: 12_000 }).toBe(2)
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
    rooms = both
    send(current!, { type: "room_list", devices, rooms })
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

test("a quick socket failure keeps a pending route probe and STT follows the authenticated relay", async ({page}) => {
  const primary = "ws://127.0.0.1:7191/"
  const alternate = "ws://127.0.0.1:7192/"
  const other = "ws://127.0.0.1:7193/"
  const relayId = "abc12345".repeat(4)
  const attempts: string[] = []
  const speech: string[] = []
  await page.setViewportSize({width: 390, height: 844})
  await page.addInitScript(({primary, alternate, other, relayId}) => {
    localStorage.setItem("pi_remote_relay_active_url_v1", primary)
    localStorage.setItem("pi_remote_login_v2", JSON.stringify({id:"local", url:primary, viewer:"local-test"}))
    localStorage.setItem("pi_remote_relay_servers_v1", JSON.stringify([
      {id:"home", name:"Home", url:primary, relayId, fallbackUrls:[other, alternate], lastUsedAt:Date.now()},
    ]))
  }, {primary,alternate,other,relayId})
  const headers = {"Access-Control-Allow-Origin":"*", "Access-Control-Allow-Headers":"*"}
  await page.route(/^http:\/\/127\.0\.0\.1:719[123]\//, async route => {
    const url = new URL(route.request().url())
    if (route.request().method() === "OPTIONS") return route.fulfill({headers,status:204})
    if (url.pathname === "/api/stt/config") {
      speech.push(url.port)
      return route.fulfill({headers,json:{configured:false,providers:[]}})
    }
    if (url.port === "7191") return route.abort()
    if (url.port === "7192") await new Promise(resolve=>setTimeout(resolve,150))
    return route.fulfill({headers,json:{ok:true,relayId:url.port==="7192"?relayId:"f".repeat(32)}})
  })
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:719[123]\//, ws => {
    attempts.push(ws.url())
    if (ws.url() !== alternate) { void ws.close(); return }
    ws.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      if (frame.type === "auth") ws.send(JSON.stringify({
        type:"auth_result",ok:true,proto:4,boot:"home",accountId:"admin",caps:[],devices:[],rooms:[],
      }))
    })
  })
  await page.goto("/")
  await page.getByRole("button", { name: "Settings", exact: true }).click({ timeout: 10000 })
  await page.getByRole("button", { name: "General", exact: true }).click()
  await expect.poll(()=>speech.length).toBeGreaterThan(0)
  expect(speech.every(port=>port==="7192")).toBe(true)
  expect(attempts).toEqual([primary,alternate])
  expect(await page.evaluate(()=>JSON.parse(localStorage.getItem("pi_remote_login_v2")!).url)).toBe(primary)
})
