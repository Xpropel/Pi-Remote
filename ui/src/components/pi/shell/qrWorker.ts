import jsQR, { type Options } from "jsqr"

export interface QrFrame {
  pixels: Uint8ClampedArray
  width: number
  height: number
  options: Options
}

// Only the decoded string returns to the page. Each transferred frame (and
// the decoder's internal buffers) dies with this short-lived local worker.
self.onmessage = ({ data }: MessageEvent<QrFrame>) => {
  const { pixels, width, height, options } = data
  try {
    self.postMessage(jsQR(pixels, width, height, options)?.data?.trim() || null)
  } catch {
    self.postMessage(null)
  }
}
