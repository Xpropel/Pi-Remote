import type { Page } from "@playwright/test"
import { createQrMatrix } from "../src/lib/qrEncode.ts"

// Render a real QR image locally. The camera reads a synthetic stream from
// that same canvas and never needs permission to access a physical camera.
export async function qrImage(page: Page, value: string, inverted = false, camera = false, margin = 4) {
  const qr = createQrMatrix(value).modules
  const png = await page.evaluate(({ modules, inverted, camera, margin }) => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = (modules.length + 2 * margin) * 8
    const ctx = canvas.getContext("2d")!
    const draw = () => {
      ctx.fillStyle = inverted ? "#000" : "#fff"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = inverted ? "#fff" : "#000"
      modules.forEach((row, y) => row.forEach((dark, x) => {
        if (dark) ctx.fillRect((x + margin) * 8, (y + margin) * 8, 8, 8)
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
  }, { modules: qr, inverted, camera, margin })
  return { name: "connection.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") }
}
