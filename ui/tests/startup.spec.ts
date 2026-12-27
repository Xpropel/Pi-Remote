import { expect, test, type Page } from "@playwright/test"
import { viewerHello } from "./personalFrames"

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
    await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1/, socket => {
      socket.onMessage(data => {
        const message = JSON.parse(String(data))
        if (message.type === "auth") {
          attempts.push(message.token)
          socket.send(JSON.stringify({ ...viewerHello, devices: [], rooms: [], serverName: "Local" }))
        }
      })
    })
    await page.goto("/")
    const input = page.getByLabel("Viewer token", { exact: true })
    await expect(input).toBeVisible()
    await input.fill("synthetic-credential")
    expect(scripts.filter(path => /\/(vendor-markdown|vendor-radix|PiQrScannerModal|PiReply|TeamApp|SessionSurface)-/.test(path))).toEqual([])
    expect(connections).toEqual([])
    expect(attempts).toEqual([])
    await input.press("Enter")
    await expect(page.getByRole("button", { name: "Settings", exact: true })).toBeVisible()
    expect(attempts).toEqual(["synthetic-credential"])
    expect(scripts.filter(url => /\/vendor-markdown-/.test(url))).toHaveLength(1)
  })
}

test("a failure to fetch the conversation renderer leaves the login form and Team switch usable", async ({ page }) => {
  const { scripts } = watchEntries(page)
  await page.route(/\/assets\/vendor-markdown-.*\.js$/, route => route.abort())
  await page.goto("/")
  await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await expect(page.getByLabel("Member login key", { exact: true })).toBeVisible()
  expect(scripts.filter(path => /\/vendor-markdown-/.test(path))).toEqual([])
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
