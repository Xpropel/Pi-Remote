import { LocalQrDecoder } from "./qrLocal.ts"

export interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>
}

type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike

export interface QrCropPass {
  sx: number
  sy: number
  sw: number
  sh: number
  maxEdge: number
  pad: number
}

/**
 * Plan multi-scale canvas passes for decoding QR codes from arbitrary album photos
 * and screenshots (including high-res 2K/4K phone screenshots and tight-cropped terminal QRs).
 */
export function planQrScanPasses(width: number, height: number): QrCropPass[] {
  const w = Math.max(1, Math.round(width))
  const h = Math.max(1, Math.round(height))
  const passes: QrCropPass[] = [
    // Pass 1: full image up to 1600px with white quiet-zone padding
    { sx: 0, sy: 0, sw: w, sh: h, maxEdge: 1600, pad: 28 },
  ]
  if (Math.max(w, h) > 960) {
    // Pass 2: downscaled pass smooths terminal half-block / subpixel aliasing
    passes.push({ sx: 0, sy: 0, sw: w, sh: h, maxEdge: 900, pad: 24 })
  }
  const aspect = w / h
  if (aspect > 1.35 || aspect < 0.74) {
    // Pass 3: center crop for tall phone screenshots or wide desktop screenshots
    const cw = Math.max(1, Math.round(w * (aspect > 1.35 ? 0.7 : 0.92)))
    const ch = Math.max(1, Math.round(h * (aspect < 0.74 ? 0.68 : 0.92)))
    passes.push({
      sx: Math.floor((w - cw) / 2),
      sy: Math.floor((h - ch) / 2),
      sw: cw,
      sh: ch,
      maxEdge: 1200,
      pad: 28,
    })
  }
  return passes
}

export function createBarcodeDetector(): BarcodeDetectorLike | null {
  if (typeof window === "undefined") return null
  const Ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
  if (typeof Ctor !== "function") return null
  try {
    return new Ctor({ formats: ["qr_code"] })
  } catch {
    return null
  }
}

function drawPassToCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  pass: QrCropPass,
  padColor: string,
): void {
  const scale = Math.min(1, pass.maxEdge / Math.max(pass.sw, pass.sh))
  const dw = Math.max(1, Math.round(pass.sw * scale))
  const dh = Math.max(1, Math.round(pass.sh * scale))
  const totalW = dw + pass.pad * 2
  const totalH = dh + pass.pad * 2
  if (canvas.width !== totalW || canvas.height !== totalH) {
    canvas.width = totalW
    canvas.height = totalH
  }
  ctx.fillStyle = padColor
  ctx.fillRect(0, 0, totalW, totalH)
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(source, pass.sx, pass.sy, pass.sw, pass.sh, pass.pad, pass.pad, dw, dh)
}

/**
 * Decode a QR code from an image source using native BarcodeDetector first,
 * then multi-pass offline `jsqr` with quiet-zone padding and both normal & inverted polarity
 * (so white-on-black terminal QR screenshots decode reliably).
 */
export async function decodeQrFromImageSource(
  source: ImageBitmapSource & CanvasImageSource,
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted || !width || !height) return null

  const detector = createBarcodeDetector()
  if (detector) {
    try {
      const hits = await detector.detect(source)
      if (signal?.aborted) return null
      const direct = hits.find((h) => h.rawValue)?.rawValue?.trim()
      if (direct) return direct
    } catch {
      /* continue to padded & jsQR fallbacks */
    }
  }

  if (signal?.aborted) return null
  const canvas = document.createElement("canvas")
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  if (!ctx) return null

  const passes = planQrScanPasses(width, height)
  const decoder = new LocalQrDecoder()
  signal?.addEventListener("abort", decoder.dispose, { once: true })
  try {
    for (const pass of passes) {
      if (signal?.aborted) return null
      drawPassToCanvas(canvas, ctx, source, pass, "#ffffff")
      // A native retry with a quiet zone can read tight crops. It doesn't
      // need to start the worker or fetch the JavaScript decoder.
      if (detector && pass === passes[0]) {
        try {
          const hits = await detector.detect(canvas)
          if (signal?.aborted) return null
          const val = hits.find((h) => h.rawValue)?.rawValue?.trim()
          if (val) return val
        } catch {
          /* continue to jsQR */
        }
      }
      try {
        const val = await decoder.decode(ctx, { inversionAttempts: "attemptBoth" })
        if (val && !signal?.aborted) return val
      } catch {
        /* try next pass */
      }
    }

    if (signal?.aborted) return null
    // In jsQR 1.4, onlyInvert doesn't build an inverted matrix. invertFirst
    // works for edge-to-edge dark terminal codes with a black quiet zone.
    drawPassToCanvas(canvas, ctx, source, passes[0]!, "#000000")
    const result = await decoder.decode(ctx, { inversionAttempts: "invertFirst" })
    return signal?.aborted ? null : result
  } catch {
    return null
  } finally {
    signal?.removeEventListener("abort", decoder.dispose)
    decoder.dispose()
  }
}

function loadHtmlImageFromFile(file: File): Promise<{ img: HTMLImageElement; cleanup: () => void }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    const cleanup = () => URL.revokeObjectURL(url)
    img.onload = () => resolve({ img, cleanup })
    img.onerror = () => {
      cleanup()
      reject(new Error("Failed to load image"))
    }
    img.src = url
  })
}

/**
 * Decode a QR code locally from a user-selected image File (album photo / screenshot).
 * Never uploads the image anywhere; cleans up ImageBitmap / ObjectURL handles immediately.
 */
export async function decodeQrFromImageFile(file: File, signal?: AbortSignal): Promise<string | null> {
  if (!file || signal?.aborted) return null
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file)
      try {
        return await decodeQrFromImageSource(bitmap, bitmap.width, bitmap.height, signal)
      } finally {
        try {
          bitmap.close()
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* fall back to HTMLImageElement */
    }
  }
  if (signal?.aborted) return null
  try {
    const { img, cleanup } = await loadHtmlImageFromFile(file)
    try {
      return await decodeQrFromImageSource(img, img.naturalWidth || img.width, img.naturalHeight || img.height, signal)
    } finally {
      cleanup()
    }
  } catch {
    return null
  }
}
