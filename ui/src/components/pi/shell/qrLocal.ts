import type { QrFrame } from "./qrWorker.ts"

type Hit = string | null

/** One owner (an album read or camera), one frame at a time. Reuse the
 * module across passes and drop all pending work when the owner closes. */
export class LocalQrDecoder {
  private worker: Worker | null = null
  private unavailable = false
  private stopped = false
  // A null value means the frame had no QR. Undefined means the worker failed.
  private pending?: (result: Hit | undefined) => void

  private finish(result: Hit | undefined) {
    const resolve = this.pending
    this.pending = undefined
    resolve?.(result)
  }

  private release() {
    this.worker?.terminate()
    this.worker = null
  }

  dispose = () => {
    this.stopped = true
    this.release()
    this.finish(null)
  }

  private start() {
    if (this.worker || this.unavailable) return this.worker
    try {
      const worker = new Worker(new URL("./qrWorker.ts", import.meta.url), { type: "module" })
      const fail = () => {
        if (worker !== this.worker) return
        this.unavailable = true
        this.release()
        this.finish(undefined)
      }
      worker.onerror = (error) => {
        error.preventDefault()
        fail()
      }
      worker.onmessageerror = fail
      worker.onmessage = ({ data }: MessageEvent<Hit>) => {
        if (worker === this.worker) this.finish(data)
      }
      this.worker = worker
    } catch {
      this.unavailable = true
    }
    return this.worker
  }

  async decode(ctx: CanvasRenderingContext2D, options: QrFrame["options"]): Promise<Hit> {
    if (this.stopped || this.pending) return null
    const { width, height } = ctx.canvas
    const read = () => ctx.getImageData(0, 0, width, height).data
    const worker = this.start()
    if (worker) {
      const pixels = read()
      const result = await new Promise<Hit | undefined>(resolve => {
        this.pending = resolve
        try {
          worker.postMessage({ pixels, width, height, options } satisfies QrFrame, [pixels.buffer])
        } catch {
          this.unavailable = true
          this.release()
          this.finish(undefined)
        }
      })
      if (result !== undefined) return result
    }

    // Embedded browsers may block workers. Yield between passes and re-read
    // the original canvas since the transferred pixel buffer may be detached.
    if (this.stopped) return null
    const { default: jsQR } = await import("jsqr")
    await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    if (this.stopped) return null
    return jsQR(read(), width, height, options)?.data?.trim() || null
  }
}
