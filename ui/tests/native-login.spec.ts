import { expect, test, type Page, type WebSocketRoute } from "@playwright/test"
import { emptyData, historyGrant, viewerHello } from "./personalFrames"

const link = (port: number) =>
  "pi-remote://connect?" + new URLSearchParams({ url: "http://127.0.0.1:" + port, token: "local-viewer-fixture" })

async function nativeLogin(page: Page, delayBack = false, connect?: (socket: WebSocketRoute) => void) {
  const sockets: string[] = []
  const errors: string[] = []
  page.on("pageerror", err => errors.push(err.message))
  await page.routeWebSocket(/.*/, socket => {
    sockets.push(socket.url())
    connect?.(socket)
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(delayBack => {
    const events: Array<(data: { url: string }) => void> = []
    const ready = new Promise<{ url?: string }>(resolve => Reflect.set(window, "finishLaunch", resolve))
    let launches = 0
    Object.assign(window, {
      androidBridge: { postMessage() {} },
      events,
      launches: () => launches,
      Capacitor: {
        PluginHeaders: [{ name: "App", methods: [
          { name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" },
          { name: "getLaunchUrl", rtype: "promise" }, { name: "getState", rtype: "promise" },
        ] }],
        nativeCallback(plugin: string, name: string, opts: { eventName: string }, cb: (data: { url: string }) => void) {
          if (plugin === "App" && name === "addListener") {
            if (opts.eventName === "appUrlOpen") events.push(cb)
            if (opts.eventName === "appStateChange") Reflect.set(window, "appActivity", cb)
            if (delayBack && opts.eventName === "backButton") {
              return new Promise(resolve => Reflect.set(window, "finishBack", () => resolve(opts.eventName)))
            }
          }
          return opts.eventName
        },
        async nativePromise(plugin: string, name: string) {
          if (plugin === "App" && name === "getLaunchUrl") {
            launches++
            return ready
          }
          if (plugin === "App" && name === "getState") return Reflect.get(window, "initialActivity")?.() ?? { isActive: true }
          return {}
        },
      },
    })
  }, delayBack)
  await page.goto("/")
  const address = page.getByLabel("Relay server address", { exact: true })
  const token = page.getByLabel("Viewer token", { exact: true })
  await expect(address).toBeVisible()
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "launches")())).toBe(1)
  async function deliver(source: "launch" | number, port: number) {
    await page.evaluate(({ source, url }) => {
      const target = source === "launch" ? Reflect.get(window, "finishLaunch") : Reflect.get(window, "events")[source]
      target({ url })
      return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, { source, url: link(port) })
  }
  return { deliver, sockets, errors, address, token }
}

test("an untouched native login still accepts its initial connection link", async ({ page }) => {
  const { deliver, sockets, errors } = await nativeLogin(page)
  await deliver("launch", 7798)
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7798/"])
  expect(errors).toEqual([])
})

test("a newer open event takes precedence over the unresolved initial link", async ({ page }) => {
  const { deliver, sockets, errors } = await nativeLogin(page)
  await deliver(0, 7799)
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  await deliver("launch", 7798)
  expect(sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(errors).toEqual([])
})

test("editing login details retires the initial link without disabling later scans", async ({ page }) => {
  const { deliver, sockets, errors, address, token } = await nativeLogin(page)
  await address.fill("127.0.0.1:7766")
  await token.fill("manual-value")
  await deliver("launch", 7798)
  await expect(address).toHaveValue("127.0.0.1:7766")
  await expect(token).toHaveValue("manual-value")
  expect(sockets).toEqual([])
  await deliver(0, 7799)
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(errors).toEqual([])
})

test("mode switches cannot replay an initial link or retired native callback", async ({ page }) => {
  const { deliver, sockets, errors, token } = await nativeLogin(page)
  await page.getByRole("button", { name: "Team", exact: true }).click()
  const personal = page.getByRole("button", { name: "Personal", exact: true })
  await expect(personal).toHaveAttribute("aria-pressed", "false")
  await deliver("launch", 7798)
  await personal.click()
  await page.waitForFunction(() => Reflect.get(window, "events").length > 1)
  await deliver(0, 7797)
  expect(await page.evaluate(() => Reflect.get(window, "launches")())).toBe(1)
  await expect(token).toHaveValue("")
  expect(sockets).toEqual([])
  await deliver(1, 7799)
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(errors).toEqual([])
})

test("a pending Android Back registration cannot block the initial link", async ({ page }) => {
  const { deliver, sockets, errors } = await nativeLogin(page, true)
  await deliver("launch", 7798)
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7798/"])
  await page.evaluate(() => Reflect.get(window, "finishBack")())
  expect(errors).toEqual([])
})

test("Android login retains current window mode, IME and field focus across overlapping bridge events", async ({ page }) => {
  const sockets: string[] = []
  await page.routeWebSocket(/.*/, socket => { sockets.push(socket.url()) })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => {
    Object.assign(window, {
      androidBridge: { postMessage() {} },
      Capacitor: { Plugins: { PiWindowMetrics: {
        getMetrics: () => new Promise(resolve => Reflect.set(window, "initialMetrics", resolve)),
        addListener(_event: string, change: (value: unknown) => void) {
          Reflect.set(window, "updateMetrics", change)
          return { remove() {} }
        },
      } } },
    })
  })
  await page.goto("/")
  const address = page.getByLabel("Relay server address", { exact: true })
  await address.fill("127.0.0.1:7190")
  const snapshot = {
    platform: "android", deviceClass: "phone", width: 390, height: 844,
    windowMode: "split", hardwareKeyboardConnected: true, keyboardInsetBottom: 216, foldingFeatures: [],
  }
  await page.evaluate(value => {
    Reflect.get(window, "updateMetrics")(value)
    window.visualViewport!.dispatchEvent(new Event("resize"))
    window.visualViewport!.dispatchEvent(new Event("scroll"))
  }, snapshot)
  const root = page.locator("html")
  await expect(root).toHaveAttribute("data-pi-window-mode", "split")
  await page.evaluate(async value => {
    Reflect.get(window, "initialMetrics")({ ...value, windowMode: "full", hardwareKeyboardConnected: false, keyboardInsetBottom: 0 })
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  }, snapshot)
  await expect(root).toHaveAttribute("data-pi-window-mode", "split")
  await expect(root).toHaveAttribute("data-pi-hw-keyboard", "true")
  await expect(root).toHaveCSS("--pi-kb-inset", "216px")
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("127.0.0.1:7190")
  expect(sockets).toEqual([])
})

for (const [background, saveData] of [
  ["event", false], ["event", true], ["initial state", false], ["event then late state", false],
] as const) {
  test(`Android login finishing in the background defers idle settings loading, data saver ${saveData}, ${background}`, async ({ page }) => {
    await page.clock.install()
    await page.addInitScript(background => {
      Object.defineProperty(navigator, "connection", { configurable: true, value: { effectiveType: "4g", saveData: false } })
      if (background === "initial state") Reflect.set(window, "initialActivity", () => ({ isActive: false }))
      if (background === "event then late state") {
        Reflect.set(window, "initialActivity", () => new Promise(resolve => {
          Reflect.set(window, "releaseActivity", () => resolve({ isActive: true }))
        }))
      }
    }, background)
    const settings: string[] = []
    page.on("request", request => {
      if (request.resourceType() === "script" && /\/MobileSettingsPage-/.test(request.url())) settings.push(request.url())
    })
    let finish: (() => void) | undefined
    const { address, token, errors, sockets } = await nativeLogin(page, false, socket => {
      const send = (frame: object) => socket.send(JSON.stringify(frame))
      socket.onMessage(raw => {
        const frame = JSON.parse(String(raw))
        if (frame.type === "auth") finish = () => send({
          ...viewerHello, devices: [{ ...historyGrant, id: "desk", name: "Desk", platform: "linux", online: true }],
          rooms: [{ enc: 0, id: "today", name: "Today", deviceId: "desk", accountId: "admin",
            label: "Today", online: true, busy: false, cwd: "/work" }],
        })
        else if (frame.type === "query") send(emptyData(frame))
        else if (frame.type === "ping") send({ type: "pong" })
      })
    })
    await address.fill("127.0.0.1:7190")
    await token.fill("local-viewer-fixture")
    await page.getByRole("button", { name: "Connect", exact: true }).click()
    await expect.poll(() => !!finish).toBe(true)
    const activate = (isActive: boolean) => page.evaluate(active => Reflect.get(window, "appActivity")({ isActive: active }), isActive)
    if (background === "event then late state") await page.waitForFunction(() => !!Reflect.get(window, "releaseActivity"))
    if (background !== "initial state") await activate(false)
    if (background === "event then late state") await page.evaluate(() => Reflect.get(window, "releaseActivity")())
    finish!()
    await expect(page.locator('[data-pi-row-key="today"]').first()).toBeVisible()
    await page.clock.fastForward(3000)
    expect(settings).toEqual([])
    await page.evaluate(saveData => {
      Object.defineProperty(navigator, "connection", { value: { effectiveType: "4g", saveData } })
    }, saveData)
    await activate(true)
    await page.clock.fastForward(3000)
    if (saveData) expect(settings).toEqual([])
    else await expect.poll(() => settings.length).toBe(1)
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(page.locator("[data-pi-settings-mobile]")).toBeVisible()
    expect(settings).toHaveLength(1)
    expect(sockets).toHaveLength(1)
    expect(errors).toEqual([])
  })
}

for (const overlay of ["delayed", "unsupported"]) {
  test("Android login follows the current theme when overlay setup is " + overlay, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.emulateMedia({ colorScheme: "light" })
    await page.routeWebSocket(/.*/, socket => socket.close())
    await page.addInitScript(overlay => {
      const bars = { overlays: 0, style: "", color: "", canvas: "" }
      Object.assign(window, {
        androidBridge: { postMessage() {} },
        bars,
        Capacitor: {
          PluginHeaders: [{ name: "StatusBar", methods: ["setStyle", "setBackgroundColor", "setOverlaysWebView"]
            .map(name => ({ name, rtype: "promise" })) }],
          Plugins: { PiSystemUi: { setTheme({ theme }: { theme: string }) { bars.canvas = theme } } },
          async nativePromise(plugin: string, method: string, args: { style: string; color: string }) {
            if (plugin !== "StatusBar") return {}
            if (method === "setOverlaysWebView") {
              bars.overlays++
              if (overlay === "unsupported") throw new Error("Overlay unavailable")
              if (bars.overlays === 1) await new Promise(resolve => Reflect.set(window, "finishOverlay", resolve))
            }
            if (method === "setStyle") bars.style = args.style
            if (method === "setBackgroundColor") bars.color = args.color
            return {}
          },
        },
      })
    }, overlay)
    await page.goto("/")
    await expect(page.getByLabel("Viewer token", { exact: true })).toBeVisible()
    const bars = () => page.evaluate(() => Reflect.get(window, "bars"))
    await expect.poll(bars).toMatchObject({ overlays: 1 })
    await page.emulateMedia({ colorScheme: "dark" })
    await expect(page.locator("html")).toHaveAttribute("data-pi-theme", "dark")
    const expected = { style: "DARK", color: "#111111", canvas: "dark" }
    await expect.poll(bars).toMatchObject(expected)
    if (overlay === "delayed") {
      await page.evaluate(async () => {
        Reflect.get(window, "finishOverlay")()
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      })
      expect(await bars()).toMatchObject(expected)
    }
    await page.emulateMedia({ colorScheme: "light" })
    await expect.poll(bars).toMatchObject({ style: "LIGHT", color: "#F5F6F8", canvas: "light" })
  })
}
