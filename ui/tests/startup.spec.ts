import { expect, test, type Page } from "@playwright/test"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"

/** The first credential screen must work before any workspace is selected.
 * A cached returning login or a direct session link can take the fast path. */
function watchEntries(page: Page) {
  const scripts: string[] = []
  const connections: string[] = []
  page.on("request", req => {
    const path = new URL(req.url()).pathname
    if (/\/assets\/[^/]+\.js$/.test(path)) scripts.push(path)
  })
  page.on("websocket", ws => connections.push(ws.url()))
  return { scripts, connections }
}

for (const width of [390, 1440]) {
  test("a fresh login does not fetch the workspace before Connect at " + width, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const { scripts, connections } = watchEntries(page)
    const attempts: string[] = []
    const premature: string[] = []
    const hold = Promise.withResolvers<void>()
    let accepted = false
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1/, socket => {
      socket.onMessage(async data => {
        const message = JSON.parse(String(data))
        if (message.type === "auth") {
          attempts.push(message.token)
          await hold.promise
          accepted = true
          socket.send(JSON.stringify({ ...viewerHello, devices: [], rooms: [], serverName: "Local" }))
        } else if (!accepted) premature.push(message.type)
      })
    })
    await page.goto("/")
    const input = page.getByLabel("Viewer token", { exact: true })
    await expect(input).toBeVisible()
    await input.fill("synthetic-credential")
    expect(scripts.filter(path => /\/(vendor-markdown|vendor-radix|pi-relay|PersonalRelay|PiQrScannerModal|PiReply|TeamApp|SessionSurface)-/.test(path))).toEqual([])
    expect(connections).toEqual([])
    expect(attempts).toEqual([])
    const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("pi_remote_login_v2") || "{}").viewer)
    await input.press("Enter")
    try {
      await expect.poll(() => attempts).toEqual(["synthetic-credential"])
      expect(await saved()).toBeUndefined()
      expect(premature).toEqual([])
    } finally {
      hold.resolve()
    }
    await expect.poll(saved).toBe("synthetic-credential")
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
    expect(attempts).toEqual(["synthetic-credential"])
    expect(premature).toEqual([])
    // Neither an empty workspace nor the phone list renders a transcript.
    expect(scripts.filter(url => /\/(vendor-markdown|vendor-marked|PiReply|TranscriptContainer)-/.test(url))).toEqual([])
  })
}

test("a first visit can choose Team while the personal transport is offline", async ({ page }) => {
  const { scripts } = watchEntries(page)
  await page.route(/\/assets\/(?:pi-relay|PersonalRelay)-.*\.js$/, route => route.abort())
  await page.goto("/")
  await expect(page.getByLabel("Viewer token", { exact: true })).toBeEnabled()
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
  expect(scripts.some(path => /\/(pi-relay|PersonalRelay)-/.test(path))).toBe(false)
})

test("a failure to fetch the conversation renderer leaves the login form and Team switch usable", async ({ page }) => {
  const { scripts } = watchEntries(page)
  await page.route(/\/assets\/vendor-markdown-.*\.js$/, route => route.abort())
  await page.goto("/")
  await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
  expect(scripts.filter(path => /\/vendor-markdown-/.test(path))).toEqual([])
})

for (const teamFirst of [false, true]) {
  const target = teamFirst ? "Personal" : "Team"
  test("an unavailable " + target + " module leaves the original login reachable", async ({ page }) => {
    const { connections } = watchEntries(page)
    const chunk = teamFirst ? /\/assets\/PiApp-.*\.js$/ : /\/assets\/TeamApp-.*\.js$/
    await page.route(chunk, route => route.abort("internetdisconnected"))
    await page.goto(teamFirst ? "/?team=1" : "/")
    const label = teamFirst ? "Member login key" : "Viewer token"
    const field = page.getByLabel(label, { exact: true })
    await expect(field).toBeVisible()
    await page.getByRole("button", { name: target, exact: true }).click()
    await expect(page.getByRole("alert")).toContainText("This view couldn’t load")
    await expect(field).toHaveCount(0)
    const previous = page.getByRole("button", { name: teamFirst ? "Team" : "Personal", exact: true })
    await expect(previous).toBeVisible()
    await previous.click()
    await expect(field).toBeEnabled()
    expect(new URL(page.url()).searchParams.get("team")).toBe(teamFirst ? "1" : null)
    expect(connections).toEqual([])
  })
}

test("a late Team module cannot take over a later personal login", async ({ page }) => {
  const chunk = /\/assets\/TeamApp-.*\.js$/
  const hold = Promise.withResolvers<void>()
  await page.route(chunk, async route => {
    await hold.promise
    await route.continue()
  })
  await page.goto("/")
  const download = page.waitForRequest(chunk)
  await page.getByRole("button", { name: "Team", exact: true }).click()
  const request = await download
  const field = page.getByLabel("Viewer token", { exact: true })
  try {
    await expect(field).toHaveCount(0)
    const personal = page.getByRole("button", { name: "Personal", exact: true })
    await expect(personal).toBeVisible()
    await personal.click()
    await field.fill("current-entry")
  } finally {
    hold.resolve()
  }
  await (await request.response())?.finished()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(field).toHaveValue("current-entry")
  await expect(page.getByLabel("Member login key", { exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
})

test("an unavailable scanner leaves typed credentials and manual sign-in intact", async ({ page }) => {
  const { scripts } = watchEntries(page)
  const attempts: string[] = []
  await page.routeWebSocket(/.*/, socket => { attempts.push(socket.url()) })
  await page.route(/\/assets\/PiQrScannerModal-.*\.js$/, route => route.abort())
  await page.goto("/")
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  const address = page.getByLabel("Relay server address", { exact: true })
  const token = page.getByLabel("Viewer token", { exact: true })
  await address.fill("127.0.0.1:7799")
  await token.fill("manual-login")
  expect(scripts.some(path => path.includes("/PiQrScannerModal-"))).toBe(false)
  await page.getByRole("button", { name: "Scan QR", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("paste a link")
  expect(scripts.filter(path => path.includes("/PiQrScannerModal-"))).toHaveLength(1)
  await expect(address).toHaveValue("127.0.0.1:7799")
  await expect(token).toHaveValue("manual-login")
  await token.press("Enter")
  await expect.poll(() => attempts).toEqual(["ws://127.0.0.1:7799/"])
})

test("a late scanner panel cannot cover an edited login", async ({ page }) => {
  let resume!: () => void
  const hold = new Promise<void>(resolve => { resume = resolve })
  await page.route(/\/assets\/PiQrScannerModal-.*\.js$/, async route => {
    await hold
    await route.continue()
  })
  await page.goto("/")
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  const request = page.waitForRequest(/\/assets\/PiQrScannerModal-.*\.js$/)
  const scan = page.locator('[data-cw-id="pi-login-scan-qr"]')
  await scan.click()
  const asset = await request
  await expect(scan).toBeDisabled()
  const input = page.getByLabel("Viewer token", { exact: true })
  await input.fill("keep-this-edit")
  await expect(scan).toBeEnabled()
  resume()
  await (await asset.response())?.finished()
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await expect(input).toBeFocused()
  await expect(input).toHaveValue("keep-this-edit")
  await scan.click()
  await page.locator('[data-cw-id="pi-qr-source-cancel"]').click()
  await expect(scan).toBeFocused()
})

async function delayedInput(page: Page) {
  const sockets: string[] = []
  await page.routeWebSocket(/.*/, socket => { sockets.push(socket.url()) })
  await page.addInitScript(() => {
    const pasted: ((value: string) => void)[] = []
    const decoded: ((value: string) => void)[] = []
    Object.defineProperty(navigator, "clipboard", { value: {
      readText: () => new Promise<string>(resolve => pasted.push(resolve)),
    } })
    Object.assign(window, {
      pasted, decoded,
      BarcodeDetector: class {
        detect() {
          return new Promise(resolve => decoded.push(value => resolve([{ rawValue: value }])))
        }
      },
    })
  })
  await page.goto("/")
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  const paste = page.getByRole("button", { name: "Paste link", exact: true })
  const address = page.getByLabel("Relay server address", { exact: true })
  const token = page.getByLabel("Viewer token", { exact: true })
  const count = (key: string) => page.evaluate(name => Reflect.get(window, name).length, key)
  const finish = async (key: string, value: string, index = 0) => {
    await page.evaluate(({ key, value, index }) => {
      Reflect.get(window, key)[index](value)
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, { key, value, index })
  }
  return { sockets, paste, address, token, count, finish }
}

const oldLink = "http://127.0.0.1:7798/#t=older-viewer-fixture"
const currentLink = "http://127.0.0.1:7799/#t=newer-viewer-fixture"

test.describe("editing a relay on a small phone", () => {
  test.use({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true })

  test("undo restores only the deleted address and leaves a different pairing in progress", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("pi_remote_relay_servers_v1", JSON.stringify([
        { name: "Home", url: "ws://127.0.0.1:7797/", token: "saved-test-value" },
        { name: "Office", url: "ws://127.0.0.1:7798/" },
      ]))
    })
    const { sockets, address, token } = await delayedInput(page)
    const saved = page.locator('[data-cw-id="pi-login-saved-servers"]')
    const home = saved.getByRole("button", { name: "Home", exact: true })
    const office = saved.getByRole("button", { name: "Office", exact: true })
    const remove = saved.getByRole("button", { name: "Remove saved server · Home", exact: true })
    await home.tap()
    await expect(token).toHaveValue("saved-test-value")
    const target = (await remove.boundingBox())!
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44)
    await remove.tap()
    await expect(home).toHaveCount(0)
    await expect(token).toHaveValue("")
    await address.fill("http://127.0.0.1:7798/#pair=K7Q4MX2P")
    await token.fill("manual-entry")
    await page.getByRole("button", { name: "Undo", exact: true }).tap()
    await expect(home).toHaveAttribute("aria-pressed", "false")
    await expect(office).toHaveAttribute("aria-pressed", "true")
    await expect(address).toHaveValue("ws://127.0.0.1:7798/")
    await expect(token).toHaveValue("manual-entry")
    await expect(page.getByRole("status")).toContainText("review this computer")
    await home.tap()
    await expect(token).toHaveValue("")
    await expect(page.getByText("Sign in to review this computer", { exact: false })).toHaveCount(0)
    expect(sockets).toEqual([])
  })

  test("an invalid address explains why Connect is disabled without swallowing a corrective paste", async ({ page }) => {
    const { sockets, address, token, paste, count, finish } = await delayedInput(page)
    const connect = page.getByRole("button", { name: "Connect", exact: true })
    const alert = page.getByRole("alert")
    await address.fill("127.0.0.1:78000")
    await expect(alert).toHaveCount(0)
    await address.press("Enter")
    await expect(address).toHaveAccessibleDescription(/Invalid server address/)
    await token.fill("manual-entry")
    await expect(address).toHaveAttribute("aria-invalid", "true")
    await expect(connect).toBeDisabled()
    await address.fill("127.0.0.1 :7002")
    await address.press("Tab")
    await expect(alert).toContainText("cannot contain spaces")
    await address.fill("127.0.0.1:78000")
    await expect(alert).toHaveCount(0)
    await paste.tap()
    await expect.poll(() => count("pasted")).toBe(1)
    await finish("pasted", currentLink)
    await expect(address).toHaveValue("ws://127.0.0.1:7799/")
    await expect(alert).toHaveCount(0)
    await expect(connect).toBeEnabled()
    expect(sockets).toEqual([])
  })
})

test("a delayed clipboard result cannot replace a later paste or manual edit", async ({ page }) => {
  const { sockets, paste, address, token, count, finish } = await delayedInput(page)
  await paste.click()
  await paste.click()
  await expect.poll(() => count("pasted")).toBe(2)
  await finish("pasted", currentLink, 1)
  await expect(token).toHaveValue("newer-viewer-fixture")
  await finish("pasted", oldLink)
  await expect(address).toHaveValue(/:7799/)
  await expect(token).toHaveValue("newer-viewer-fixture")
  await paste.click()
  await expect.poll(() => count("pasted")).toBe(3)
  await token.fill("manual")
  await finish("pasted", oldLink, 2)
  await expect(token).toHaveValue("manual")
  expect(sockets).toEqual([])
})

for (const action of ["edit", "team", "connect"]) {
  test("a pending album scan cannot sign in after " + action, async ({ page }) => {
    const { sockets, address, token, count, finish } = await delayedInput(page)
    const bytes = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1])
    await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles({
      name: "code.png", mimeType: "image/png", buffer: Buffer.from(bytes, "base64"),
    })
    await expect.poll(() => count("decoded")).toBe(1)
    if (action === "team") {
      await page.getByRole("button", { name: "Team", exact: true }).click()
      await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
    } else {
      await address.fill("http://127.0.0.1:7799/")
      await token.fill("my-choice")
      if (action === "connect") {
        await page.getByRole("button", { name: "Connect", exact: true }).click()
        await expect.poll(() => sockets.length).toBe(1)
      }
    }
    await finish("decoded", oldLink)
    if (action === "edit") await expect(token).toHaveValue("my-choice")
    if (action === "team") await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
    expect(sockets.filter(url => url.includes(":7798"))).toEqual([])
    const active = await page.evaluate(() => JSON.parse(localStorage.getItem("pi_remote_login_v2") || "null")?.url)
    if (action === "connect") expect(active).toContain(":7799")
    else expect(active).toBeUndefined()
  })
}

test("the selected album result connects once and failed older reads cannot replace it", async ({ page }) => {
  const { sockets, count, finish } = await delayedInput(page)
  const bytes = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1])
  const upload = () => page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles({
    name: "code.png", mimeType: "image/png", buffer: Buffer.from(bytes, "base64"),
  })
  await upload()
  await expect.poll(() => count("decoded")).toBe(1)
  await upload()
  await expect.poll(() => count("decoded")).toBe(2)
  await finish("decoded", currentLink, 1)
  await expect.poll(() => sockets.length).toBe(1)
  await finish("decoded", oldLink)
  expect(sockets).toEqual(["ws://127.0.0.1:7799/"])
})

for (const method of ["saved", "link"] as const) {
  test(method + " personal credentials bypass the form and authenticate exactly once", async ({ page }) => {
    const { scripts } = watchEntries(page)
    const attempts: string[] = []
    await page.addInitScript(method => {
      const url = "ws://" + location.host + "/"
      localStorage.setItem("pi_remote_login_v2", JSON.stringify({ id: "fixture-id", url,
        viewer: method === "saved" ? "selected-credential" : "previous-credential" }))
      new MutationObserver(records => {
        for (const event of records) for (const node of event.addedNodes) {
          if (node instanceof Element && (node.matches("[data-pi-login-card]") || node.querySelector("[data-pi-login-card]"))) {
            document.documentElement.dataset.loginFlashed = "true"
          }
        }
      }).observe(document, { childList: true, subtree: true })
    }, method)
    await page.routeWebSocket(/.*/, socket => {
      socket.onMessage(data => {
        const message = JSON.parse(String(data))
        if (message.type !== "auth") return
        attempts.push(message.token)
        socket.send(JSON.stringify({ ...viewerHello, devices: [], rooms: [], serverName: "Local" }))
      })
    })
    await page.goto(method === "link" ? "/#t=selected-credential" : "/")
    await expect.poll(() => attempts).toEqual(["selected-credential"])
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
    expect(await page.evaluate(() => location.hash)).toBe("")
    await expect(page.locator("html")).not.toHaveAttribute("data-login-flashed", "true")
    expect(scripts.filter(path => /\/PersonalRelay-/.test(path))).toHaveLength(1)
    expect(attempts).toEqual(["selected-credential"])
  })
}

for (const saveData of [false, true]) {
  test("Connect intent respects data saving " + saveData + " and opens no socket before submission", async ({ page }) => {
    const { scripts, connections } = watchEntries(page)
    await page.addInitScript(saveData => {
      Object.defineProperty(navigator, "connection", { value: { effectiveType: "4g", saveData }, configurable: true })
    }, saveData)
    await page.goto("/")
    const input = page.getByLabel("Viewer token", { exact: true })
    await input.fill("keep-this-token-local")
    const submit = page.getByRole("button", { name: "Connect", exact: true })
    await submit.focus()
    await submit.hover()
    if (!saveData) await expect.poll(() => scripts.filter(path => /\/PersonalRelay-/.test(path)).length).toBe(1)
    await page.getByRole("button", { name: "Team", exact: true }).click()
    await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
    expect(scripts.filter(path => /\/PersonalRelay-/.test(path))).toHaveLength(saveData ? 0 : 1)
    expect(scripts.filter(path => /\/(SessionSurface|vendor-markdown)-/.test(path))).toEqual([])
    expect(connections).toEqual([])
    expect(await page.evaluate(() => JSON.stringify(localStorage).includes("keep-this-token-local"))).toBe(false)
  })
}

async function sessionList(page: Page, width = 390) {
  const { scripts } = watchEntries(page)
  await page.setViewportSize({ width, height: 844 })
  await page.routeWebSocket(/.*/, socket => {
    const send = (frame: object) => socket.send(JSON.stringify(frame))
    socket.onMessage(raw => {
      const frame = JSON.parse(String(raw))
      const { type, id, room } = frame
      if (type === "auth") {
        send({
          ...viewerHello,
          devices: [{ ...historyGrant, id: "desk", name: "Desk", platform: "linux", online: true }],
          rooms: [{ enc: 0, id: "today", name: "Today", deviceId: "desk", accountId: "admin", label: "Today",
            online: true, busy: false, cwd: "/work" }],
        })
      } else if (type === "query") send(emptyData(frame))
      else if (type === "subscribe") {
        send({ type: "subscribed", id, room, online: true, busy: false })
        send({ type: "snapshot", room, rev: "start", seq: 0, busy: false,
          messages: [{ role: "assistant", content: "Current conversation", timestamp: Date.now() }] })
      } else if (type === "command") {
        send({ type: "ack", id, room, ok: true, data: { settings: {}, available: [] } })
      }
    })
  })
  await page.goto("/#t=local-viewer")
  const row = page.locator('[data-pi-row-key="today"]').first()
  await expect(row).toBeVisible()
  return { row, scripts }
}

test("a phone can return to the list if the first transcript download fails", async ({ page }) => {
  await page.route(/\/assets\/vendor-markdown-.*\.js$/, route => route.abort())
  const { row, scripts } = await sessionList(page)
  expect(scripts.some(path => path.includes("/vendor-markdown-"))).toBe(false)
  await row.click()
  await expect(page.getByRole("alert")).toContainText("This view couldn’t load")
  await expect(page.locator("[data-pi-variant-error]")).toHaveCount(0)
  await page.goBack()
  await expect(row).toBeVisible()
  await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeEnabled()
})

test("data saving skips idle phone settings and conversation loads but allows explicit navigation", async ({ page }) => {
  await page.clock.install()
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "connection", { value: { effectiveType: "4g", saveData: true }, configurable: true })
  })
  const { row, scripts } = await sessionList(page)
  await page.clock.fastForward(3000)
  const settings = page.getByRole("button", { name: "Settings", exact: true })
  await expect(settings).toBeVisible()
  expect(scripts.filter(path => /\/(vendor-markdown|MobileSettingsPage|TranscriptContainer)-/.test(path))).toEqual([])
  await row.click()
  await expect(page.getByText("Current conversation", { exact: true })).toBeVisible()
  expect(scripts.filter(path => path.includes("/vendor-markdown-"))).toHaveLength(1)
  await page.goBack()
  await expect(row).toBeVisible()
  await settings.click()
  await expect(page.locator('[data-pi-settings-mobile]')).toBeVisible()
  expect(scripts.filter(path => path.includes("/MobileSettingsPage-"))).toHaveLength(1)
})

for (const width of [390, 1440]) {
  test("a missing settings download leaves the current login usable at " + width, async ({ page }) => {
    await page.route(/\/assets\/(?:Mobile)?SettingsPage-.*\.js$/, route => route.abort())
    let navigations = 0
    page.on("request", request => {
      if (request.isNavigationRequest()) navigations++
    })
    const { row } = await sessionList(page, width)
    const settings = page.getByRole("button", { name: "Settings", exact: true })
    await settings.click()
    const alert = page.getByRole("alert")
    await expect(alert).toContainText("This view couldn’t load")
    await expect(page.locator("[data-pi-variant-error]")).toHaveCount(0)
    await expect(alert.getByRole("button", { name: "Reload" })).toBeEnabled()
    await alert.getByRole("button", { name: "Back" }).click()
    await expect(row).toBeVisible()
    await row.click()
    await expect(page.getByText("Current conversation", { exact: true })).toBeVisible()
    expect(navigations).toBe(1)
  })

  test("leaving a loading settings page does not reopen it after download at " + width, async ({ page }) => {
    const hold = Promise.withResolvers<void>()
    const chunk = /\/assets\/(?:Mobile)?SettingsPage-.*\.js$/
    await page.route(chunk, async route => {
      await hold.promise
      await route.continue()
    })
    const download = page.waitForRequest(chunk)
    const { row } = await sessionList(page, width)
    const settings = page.getByRole("button", { name: "Settings", exact: true })
    const panel = page.locator(width === 390 ? "[data-pi-settings-mobile]" : "[data-pi-settings]")
    await settings.click()
    const request = await download
    try {
      const loading = page.getByRole("region", { name: "Settings", exact: true })
      await expect(loading.getByRole("status", { name: "Loading…" })).toBeVisible()
      await loading.getByRole("button", { name: "Back", exact: true }).click()
      await expect(row).toBeVisible()
    } finally {
      hold.resolve()
    }
    await (await request.response())?.finished()
    await row.click()
    await expect(page.getByText("Current conversation", { exact: true })).toBeVisible()
    await expect(panel).toHaveCount(0)
    if (width === 390) await page.goBack()
    await settings.click()
    await expect(panel).toBeVisible()
  })
}
