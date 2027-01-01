import { expect, test, type Page } from "@playwright/test"
import { qrImage } from "./qrImage"

const image = (page: Page, inverted = false, camera = false, margin = 4) =>
  qrImage(page, "http://127.0.0.1:7799/#t=qr-test-viewer", inverted, camera, margin)

async function openForm(page: Page, native = false) {
  const sockets: string[] = []
  const workers: string[] = []
  const errors: string[] = []
  page.on("worker", worker => workers.push(worker.url()))
  page.on("pageerror", error => errors.push(error.message))
  await page.routeWebSocket(/.*/, socket => { sockets.push(socket.url()) })
  await page.goto("/")
  if (native) await page.waitForFunction(() => typeof Reflect.get(window, "appActivity") === "function")
  else await page.getByRole("button", { name: "Switch server", exact: true }).click()
  await expect(page.getByRole("button", { name: "Scan QR", exact: true })).toBeVisible()
  expect(workers).toHaveLength(0)
  return { sockets, workers, errors }
}

for (const mode of ["normal", "inverted", "tight inverted", "image element", "no worker", "blocked worker"] as const) {
  test(`album decodes a local connection QR with ${mode}`, async ({ page }) => {
    await page.addInitScript(mode => {
      Reflect.deleteProperty(window, "BarcodeDetector")
      if (mode === "image element") Reflect.set(window, "createImageBitmap", undefined)
      if (mode === "no worker") Reflect.deleteProperty(window, "Worker")
      if (mode === "blocked worker") {
        // An asynchronous policy/load failure occurs *after* the pixel
        // buffer was transferred. The fallback needs a fresh copy.
        window.Worker = class extends Worker {
          constructor() { super(URL.createObjectURL(new Blob(["throw Error('unavailable')"], { type: "text/javascript" }))) }
        }
      }
    }, mode)
    const { sockets, workers, errors } = await openForm(page)
    await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
    const choosing = page.waitForEvent("filechooser")
    await page.locator('[data-cw-id="pi-qr-source-album"]').click()
    await (await choosing).setFiles(await image(page, mode !== "normal", false, mode === "tight inverted" ? 0 : 4))
    await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
    expect(workers.length).toBe(mode === "no worker" ? 0 : 1)
    expect(errors).toEqual([])
  })
}

test("a camera that rejects native QR detection falls back locally and releases its track", async ({ page }) => {
  const { sockets, workers, errors } = await openForm(page)
  await image(page, true, true)
  await page.evaluate(() => {
    Reflect.set(window, "BarcodeDetector", class {
      async detect() { throw new DOMException("Unavailable", "NotSupportedError") }
    })
  })
  await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
  await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "testCamera")?.readyState)).toBe("ended")
  expect(workers).toHaveLength(1)
  expect(errors).toEqual([])
})

async function holdAlbumWorker(page: Page) {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "BarcodeDetector")
    window.Worker = class extends Worker {
      constructor() { super(URL.createObjectURL(new Blob(["onmessage=()=>{}"], { type: "text/javascript" }))) }
    }
  })
}

test("switching modes terminates an in-flight decoder without waiting for a result", async ({ page }) => {
  await holdAlbumWorker(page)
  const { sockets, errors } = await openForm(page)
  const started = page.waitForEvent("worker", { timeout: 4000 })
  await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles(await image(page))
  const worker = await started
  const closed = worker.waitForEvent("close", { timeout: 4000 })
  await page.getByRole("button", { name: "Team", exact: true }).click()
  await closed
  expect(errors).toEqual([])
  expect(sockets).toEqual([])
})

async function pendingCamera(page: Page) {
  await image(page, false, true)
  await page.evaluate(() => {
    Reflect.set(window, "BarcodeDetector", class {
      detect() {
        return new Promise(resolve => {
          Reflect.set(window, "deliverLate", () => resolve([{ rawValue: "http://127.0.0.1:7799/#t=late" }]))
        })
      }
    })
  })
  const scan = page.locator('[data-cw-id="pi-login-scan-qr"]')
  await scan.click()
  await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
  await page.waitForFunction(() => !!Reflect.get(window, "deliverLate"))
  const close = page.getByRole("button", { name: "Close scanner" })
  return { scan, close }
}

test("closing the camera with Escape returns focus and discards a late detection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const { sockets, errors } = await openForm(page)
  const { scan, close } = await pendingCamera(page)
  await expect(close).toBeFocused()
  await page.keyboard.press("Shift+Tab")
  await expect(page.locator('[data-cw-id="pi-qr-scanner-pick-photo"]')).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(close).toHaveCount(0)
  await expect(scan).toBeFocused()
  await page.evaluate(() => Reflect.get(window, "deliverLate")())
  expect(await page.evaluate(() => Reflect.get(window, "testCamera")?.readyState)).toBe("ended")
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})

test("a native padded image hit does not download a local decoder", async ({ page }) => {
  const requests: string[] = []
  page.on("request", req => { if (/\/(jsQR|qrWorker)-/.test(req.url())) requests.push(req.url()) })
  const { sockets, workers } = await openForm(page)
  await page.evaluate(() => {
    Reflect.set(window, "BarcodeDetector", class {
      async detect(source: unknown) {
        return source instanceof HTMLCanvasElement ? [{ rawValue: "http://127.0.0.1:7799/#t=qr-test-viewer" }] : []
      }
    })
  })
  await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles(await image(page))
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(workers).toEqual([])
  expect(requests).toEqual([])
})

for (const action of ["the page is hidden", "video playback fails"] as const) {
  test("the camera releases its stream when " + action, async ({ page }) => {
    const { sockets, errors } = await openForm(page)
    await image(page, false, true)
    await page.evaluate(rejectPlayback => {
      Reflect.set(window, "BarcodeDetector", class { async detect() { return [] } })
      if (rejectPlayback) HTMLVideoElement.prototype.play = async () => { throw new DOMException("Cannot play") }
    }, action === "video playback fails")
    await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
    await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
    if (action === "the page is hidden") {
      await page.waitForFunction(() => Reflect.get(window, "testCamera")?.readyState === "live")
      await page.evaluate(() => {
        Object.defineProperty(document, "hidden", { value: true })
        document.dispatchEvent(new Event("visibilitychange"))
      })
      await expect(page.getByRole("dialog")).toHaveCount(0)
    } else {
      await expect(page.getByText("Camera QR scanning is unavailable here", { exact: false })).toBeVisible()
      await expect(page.locator('[data-cw-id="pi-qr-scanner-pick-photo"]')).toBeEnabled()
    }
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "testCamera")?.readyState)).toBe("ended")
    expect(sockets).toEqual([])
    expect(errors).toEqual([])
  })
}

test("closing while permission is pending stops a late camera stream", async ({ page }) => {
  const { sockets, errors } = await openForm(page)
  await image(page, false, true)
  await page.evaluate(() => {
    const get = navigator.mediaDevices.getUserMedia
    navigator.mediaDevices.getUserMedia = () => new Promise(resolve => {
      Reflect.set(window, "resolvePermission", () => resolve(get()))
    })
  })
  await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
  await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
  await page.waitForFunction(() => !!Reflect.get(window, "resolvePermission"))
  await page.locator('[data-cw-id="pi-qr-scanner-close"]').click()
  await expect(page.getByRole("dialog")).toHaveCount(0)
  await page.evaluate(() => Reflect.get(window, "resolvePermission")())
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "testCamera")?.readyState)).toBe("ended")
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})

async function mockAndroidActivity(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, {
      androidBridge: { postMessage() {} },
      Capacitor: {
        PluginHeaders: [{ name: "App", methods: [
          { name: "addListener", rtype: "callback" }, { name: "removeListener", rtype: "promise" },
          { name: "getLaunchUrl", rtype: "promise" },
        ] }],
        nativeCallback(plugin: string, method: string, opts: { eventName: string }, cb: (event: { isActive: boolean }) => void) {
          if (plugin === "App" && method === "addListener" && opts.eventName === "appStateChange") {
            Reflect.set(window, "appActivity", cb)
          }
          return opts.eventName
        },
        async nativePromise() { return {} },
      },
    })
  })
}

const setActive = (page: Page, isActive: boolean) =>
  page.evaluate(isActive => Reflect.get(window, "appActivity")({ isActive }), isActive)

test("a disconnected Android camera discards a late result and offers manual entry", async ({ page }) => {
  await mockAndroidActivity(page)
  const { sockets, errors } = await openForm(page, true)
  const { scan } = await pendingCamera(page)
  await page.evaluate(() => {
    const camera: MediaStreamTrack = Reflect.get(window, "testCamera")
    // stop() alone does not fire the event a device disconnection sends.
    camera.stop()
    camera.dispatchEvent(new Event("ended"))
    Reflect.get(window, "deliverLate")()
  })
  await expect(page.getByText("Camera QR scanning is unavailable here", { exact: false })).toBeVisible()
  await expect(page.locator('[data-cw-id="pi-qr-scanner-pick-photo"]')).toBeEnabled()
  await page.getByRole("button", { name: "Enter manually" }).click()
  await expect(scan).toBeFocused()
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})

test("the scanner waits for a fresh camera frame before decoding again", async ({ page }) => {
  await page.clock.install()
  const { sockets, errors } = await openForm(page)
  await image(page, false, true)
  await page.evaluate(() => {
    const frames: number[] = []
    Reflect.set(window, "detectedFrames", frames)
    Reflect.set(window, "BarcodeDetector", class {
      async detect(video: HTMLVideoElement) {
        frames.push(video.getVideoPlaybackQuality().totalVideoFrames)
        return []
      }
    })
  })
  const frames = () => page.evaluate(() => Reflect.get(window, "detectedFrames") as number[])
  await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
  await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
  await expect.poll(frames).toHaveLength(1)
  await page.clock.runFor(1800)
  expect(await frames()).toHaveLength(1)
  await page.evaluate(() => {
    const camera: CanvasCaptureMediaStreamTrack = Reflect.get(window, "testCamera")
    camera.canvas.getContext("2d")!.fillRect(0, 0, 2, 2)
    camera.requestFrame()
  })
  await expect.poll(frames).toHaveLength(2)
  await page.clock.runFor(1000)
  const seen = await frames()
  expect(seen).toHaveLength(2)
  expect(seen[1]).toBeGreaterThan(seen[0]!)
  await page.locator('[data-cw-id="pi-qr-scanner-close"]').click()
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})

test("Android manual login stays available when the QR image decoder cannot load", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockAndroidActivity(page)
  // A failed modulepreload can be retried by the module import itself.
  const decoders = new Set<string>()
  await page.route(/\/assets\/qrImageDecode-.*\.js$/, route => {
    decoders.add(route.request().url())
    return route.abort()
  })
  const { sockets, errors } = await openForm(page, true)
  const address = page.getByLabel("Relay server address", { exact: true })
  const token = page.getByLabel("Viewer token", { exact: true })
  await address.fill("127.0.0.1:7799")
  await token.fill("local-viewer-fixture")
  expect(decoders.size).toBe(0)
  await page.getByRole("button", { name: "Scan QR", exact: true }).click()
  await expect(page.getByRole("alert")).toContainText("paste a link")
  expect(decoders.size).toBe(1)
  expect(sockets).toEqual([])
  await expect(address).toHaveValue("127.0.0.1:7799")
  await expect(token).toHaveValue("local-viewer-fixture")
  await token.press("Enter")
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(errors).toEqual([])
})

for (const source of ["Android", "pagehide"]) {
  test(source + " suspends a QR scan before a late detection can start a connection", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    const native = source === "Android"
    if (native) await mockAndroidActivity(page)
    const { sockets, errors } = await openForm(page, native)
    const { scan, close } = await pendingCamera(page)
    await page.evaluate(native => {
      if (native) Reflect.get(window, "appActivity")({ isActive: false })
      else window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
    }, native)
    await expect(close).toHaveCount(0)
    expect(await page.evaluate(() => document.hidden)).toBe(false)
    expect(await page.evaluate(() => Reflect.get(window, "testCamera").readyState)).toBe("ended")
    await page.evaluate(async native => {
      Reflect.get(window, "deliverLate")()
      if (native) Reflect.get(window, "appActivity")({ isActive: true })
      else window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
    }, native)
    expect(sockets).toEqual([])
    await expect(close).toHaveCount(0)
    // A fresh explicit request should be the only way to restart scanning.
    await scan.click()
    await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
    await page.waitForFunction(() => Reflect.get(window, "testCamera")?.readyState === "live")
    await close.click()
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "testCamera").readyState)).toBe("ended")
    expect(errors).toEqual([])
  })
}

test("a selected QR photo waits for Android foreground and ignores an interrupted result", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockAndroidActivity(page)
  const { sockets, errors } = await openForm(page, true)
  await page.evaluate(() => {
    const finish: Array<(port: number) => void> = []
    Reflect.set(window, "detections", finish)
    Reflect.set(window, "BarcodeDetector", class {
      detect() {
        return new Promise(resolve => finish.push(port => {
          resolve([{ rawValue: "http://127.0.0.1:" + port + "/#t=local-fixture" }])
        }))
      }
    })
  })
  const detections = () => page.evaluate(() => Reflect.get(window, "detections").length)
  const scan = page.locator('[data-cw-id="pi-login-scan-qr"]')
  await scan.click()
  const selecting = page.waitForEvent("filechooser")
  await page.locator('[data-cw-id="pi-qr-source-album"]').click()
  const chooser = await selecting
  // Android can deliver the picker result before the app is active again.
  await setActive(page, false)
  await chooser.setFiles(await image(page))
  await expect(scan).toBeDisabled()
  expect(await detections()).toBe(0)
  await setActive(page, true)
  await expect.poll(detections).toBe(1)
  await setActive(page, false)
  await page.evaluate(() => Reflect.get(window, "detections")[0](7798))
  await setActive(page, true)
  await expect.poll(detections).toBe(2)
  expect(sockets).toEqual([])
  await page.evaluate(() => Reflect.get(window, "detections")[1](7799))
  await expect.poll(() => sockets).toEqual(["ws://127.0.0.1:7799/"])
  expect(errors).toEqual([])
})

test("Android suspension stops an album worker and a manual edit retires its pending file", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await mockAndroidActivity(page)
  await holdAlbumWorker(page)
  const { sockets, workers, errors } = await openForm(page, true)
  const started = page.waitForEvent("worker")
  await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles(await image(page))
  const worker = await started
  const stopped = worker.waitForEvent("close", { timeout: 4000 })
  await setActive(page, false)
  await stopped
  const address = page.getByLabel("Relay server address", { exact: true })
  await address.fill("127.0.0.1:7190")
  await setActive(page, true)
  await expect(page.locator('[data-cw-id="pi-login-scan-qr"]')).toBeEnabled()
  await expect(address).toHaveValue("127.0.0.1:7190")
  expect(workers).toHaveLength(1)
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})

for (const source of ["bitmap", "padded canvas", "image element", "pending image"] as const) {
  test("Android releases a QR photo on suspension before the decoder finishes — " + source, async ({ page }) => {
    await mockAndroidActivity(page)
    const { sockets, errors } = await openForm(page, true)
    const file = await image(page)
    await page.evaluate(source => {
      const usage = { active: 0, ready: false, released: 0 }
      Reflect.set(window, "photoUsage", usage)
      if (source === "bitmap" || source === "padded canvas") {
        const create = window.createImageBitmap.bind(window)
        Reflect.set(window, "createImageBitmap", async (file: File) => {
          const bitmap = await create(file)
          const close = bitmap.close.bind(bitmap)
          usage.active++
          bitmap.close = () => {
            usage.active--
            usage.released++
            close()
          }
          return bitmap
        })
      } else {
        Reflect.set(window, "createImageBitmap", undefined)
        const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL)
        const photos = new Set<string>()
        URL.createObjectURL = data => {
          const url = create(data)
          if (data instanceof File) { photos.add(url); usage.active++ }
          return url
        }
        URL.revokeObjectURL = url => {
          if (photos.has(url)) { usage.active--; usage.released++ }
          revoke(url)
        }
        if (source === "pending image") {
          const src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src")!
          Object.defineProperty(HTMLImageElement.prototype, "src", {
            ...src, set(value: string) {
              if (photos.has(value)) usage.ready = true
              else src.set!.call(this, value)
            },
          })
        }
      }
      Reflect.set(window, "BarcodeDetector", class {
        async detect(image: ImageBitmapSource) {
          if (source === "padded canvas" && !(image instanceof HTMLCanvasElement)) return []
          usage.ready = true
          return new Promise(resolve => {
            Reflect.set(window, "completeDetection", () => resolve([{ rawValue: "http://127.0.0.1:7799/#t=stale" }]))
          })
        }
      })
    }, source)
    await page.locator('[data-cw-id="pi-qr-album-input"]').setInputFiles(file)
    await page.waitForFunction(() => Reflect.get(window, "photoUsage").ready)
    const stats = () => page.evaluate(() => Reflect.get(window, "photoUsage"))
    expect(await stats()).toMatchObject({ active: 1, released: 0 })
    await setActive(page, false)
    await expect.poll(stats).toMatchObject({ active: 0, released: 1 })
    await page.getByLabel("Viewer token", { exact: true }).fill("manual")
    await page.evaluate(() => Reflect.get(window, "completeDetection")?.())
    await setActive(page, true)
    await expect(page.getByLabel("Viewer token", { exact: true })).toHaveValue("manual")
    expect(await stats()).toMatchObject({ active: 0, released: 1 })
    expect(sockets).toEqual([])
    expect(errors).toEqual([])
  })
}

test("closing a frozen camera releases its track even if the WebView cannot cancel the next frame", async ({ page }) => {
  await mockAndroidActivity(page)
  await page.clock.install()
  const { sockets, errors } = await openForm(page, true)
  await image(page, false, true)
  await page.evaluate(() => {
    Reflect.set(window, "BarcodeDetector", class { async detect() { return [] } })
    HTMLVideoElement.prototype.requestVideoFrameCallback = () => {
      Reflect.set(window, "waitingForFrame", true)
      return 123
    }
    HTMLVideoElement.prototype.cancelVideoFrameCallback = () => { throw new DOMException("Unavailable", "NotSupportedError") }
  })
  await page.locator('[data-cw-id="pi-login-scan-qr"]').click()
  await page.locator('[data-cw-id="pi-qr-source-camera"]').click()
  await page.waitForFunction(() => (document.querySelector("video")?.readyState ?? 0) >= 2)
  await page.clock.runFor(1100)
  expect(await page.evaluate(() => Reflect.get(window, "waitingForFrame"))).toBe(true)
  await page.getByRole("button", { name: "Close scanner" }).click()
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "testCamera").readyState)).toBe("ended")
  await expect(page.getByRole("button", { name: "Scan QR", exact: true })).toBeVisible()
  expect(sockets).toEqual([])
  expect(errors).toEqual([])
})
