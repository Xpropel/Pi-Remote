import { expect, test, type Page } from "@playwright/test"
import { createQrMatrix } from "../src/lib/qrEncode.ts"

const qr = createQrMatrix("http://127.0.0.1:7799/#t=qr-test-viewer").modules

async function openForm(page: Page) {
  const sockets: string[] = []
  const workers: string[] = []
  const errors: string[] = []
  page.on("worker", worker => workers.push(worker.url()))
  page.on("pageerror", error => errors.push(error.message))
  await page.routeWebSocket(/.*/, socket => { sockets.push(socket.url()) })
  await page.goto("/")
  await page.getByRole("button", { name: "Switch server", exact: true }).click()
  await expect(page.getByRole("button", { name: "Scan QR", exact: true })).toBeVisible()
  expect(workers).toHaveLength(0)
  return { sockets, workers, errors }
}

// Render a real QR image locally. The camera reads a synthetic stream from
// that same canvas and never needs permission to access a physical camera.
async function image(page: Page, inverted = false, camera = false) {
  const png = await page.evaluate(({ modules, inverted, camera }) => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = (modules.length + 8) * 8
    const ctx = canvas.getContext("2d")!
    const draw = () => {
      ctx.fillStyle = inverted ? "#000" : "#fff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = inverted ? "#fff" : "#000"
      modules.forEach((row, y) => row.forEach((dark, x) => {
        if (dark) ctx.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8)
      }))
    }
    draw()
    if (camera) {
      Object.defineProperty(navigator, "mediaDevices", { value: {
        getUserMedia: async () => {
          const stream = canvas.captureStream(10)
          Reflect.set(window, "testCamera", stream.getVideoTracks()[0])
          draw()
          return stream
        },
      } })
    }
    return canvas.toDataURL().split(",")[1]!
  }, { modules: qr, inverted, camera })
  return { name: "connection.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") }
}

for (const mode of ["normal", "inverted", "no worker", "blocked worker"] as const) {
  test(`album decodes a local connection QR with ${mode}`, async ({ page }) => {
    await page.addInitScript(mode => {
      Reflect.deleteProperty(window, "BarcodeDetector")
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
    await (await choosing).setFiles(await image(page, mode !== "normal"))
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

test("switching modes terminates an in-flight decoder without waiting for a result", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, "BarcodeDetector")
    window.Worker = class extends Worker {
      constructor() { super(URL.createObjectURL(new Blob(["onmessage=()=>{}"], { type: "text/javascript" }))) }
    }
  })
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
