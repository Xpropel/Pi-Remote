/**
 * Pure TypeScript QR code encoder for Web & Mobile App UI ("Add controller device" QR share modal).
 * Uses vendored MIT qrcode-generator 1.4.4 (`qrEncodeCore.js`) with UTF-8 byte encoding,
 * zero external network calls, and pure named SVG colors ("white"/"black") so dark/light
 * themes never reduce scanner contrast and no hex color literals enter TSX.
 */
import qrcodeFactory from "./qrEncodeCore.js"

export type QrEccLevel = "L" | "M" | "Q" | "H"

export interface QrMatrix {
  size: number
  version: number
  modules: boolean[][]
}

type QrFactoryFn = ((typeNumber: number, errorCorrectionLevel: QrEccLevel) => {
  addData: (data: string, mode?: string) => void
  make: () => void
  getModuleCount: () => number
  isDark: (row: number, col: number) => boolean
}) & {
  stringToBytes: (s: string) => number[]
}

const qrFactory = qrcodeFactory as unknown as QrFactoryFn

// Ensure full UTF-8 byte encoding (e.g. CJK server names in pi-remote:// deep links).
const utf8Encoder = new TextEncoder()
qrFactory.stringToBytes = (text: string) => Array.from(utf8Encoder.encode(String(text ?? "")))

export function pickQrEccLevel(text: string, explicit?: QrEccLevel): QrEccLevel {
  if (explicit) return explicit
  return utf8Encoder.encode(text).length > 64 ? "L" : "M"
}

export function createQrMatrix(text: string, ecc?: QrEccLevel): QrMatrix {
  const payload = String(text ?? "")
  const qr = qrFactory(0, pickQrEccLevel(payload, ecc))
  qr.addData(payload, "Byte")
  qr.make()
  const size = qr.getModuleCount()
  const modules: boolean[][] = new Array(size)
  for (let r = 0; r < size; r += 1) {
    const row: boolean[] = new Array(size)
    for (let c = 0; c < size; c += 1) row[c] = Boolean(qr.isDark(r, c))
    modules[r] = row
  }
  return { size, version: (size - 17) / 4, modules }
}

/** Merge dark modules per row into a compact SVG string (pure black on white, 4-module quiet zone). */
export function qrMatrixToSvg(modules: readonly (readonly boolean[])[], quiet = 4): string {
  const size = modules.length
  const margin = Math.max(0, Math.floor(quiet))
  const total = size + margin * 2
  let d = ""
  for (let r = 0; r < size; r += 1) {
    let c = 0
    while (c < size) {
      if (!modules[r]?.[c]) {
        c += 1
        continue
      }
      let end = c
      while (end + 1 < size && modules[r]?.[end + 1]) end += 1
      d += `M${c + margin} ${r + margin}h${end - c + 1}v1H${c + margin}z`
      c = end + 1
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" ` +
    `shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="white"/>` +
    `<path d="${d}" fill="black"/></svg>`
  )
}

/** Generate a `data:image/svg+xml` URL ready for `<img src={...} />`, or `""` on overflow. */
export function qrToSvgDataUrl(text: string, opts?: { ecc?: QrEccLevel; quiet?: number }): string {
  if (!text) return ""
  try {
    const matrix = createQrMatrix(text, opts?.ecc)
    const svg = qrMatrixToSvg(matrix.modules, opts?.quiet ?? 4)
    return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
  } catch {
    return ""
  }
}

/** Render a crisp PNG Blob via offscreen `<canvas>` for downloading / sharing the QR code image. */
export async function renderQrToPngBlob(text: string, pixelSize = 640): Promise<Blob | null> {
  if (!text || typeof document === "undefined") return null
  try {
    const { modules, size } = createQrMatrix(text)
    const quiet = 4
    const total = size + quiet * 2
    const scale = Math.max(4, Math.floor(pixelSize / total))
    const canvasSize = total * scale
    const canvas = document.createElement("canvas")
    canvas.width = canvasSize
    canvas.height = canvasSize
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.fillStyle = "white"
    ctx.fillRect(0, 0, canvasSize, canvasSize)
    ctx.fillStyle = "black"
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (modules[r][c]) {
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale)
        }
      }
    }
    return await new Promise<Blob | null>((resolve) => canvas.toBlob((blob) => resolve(blob), "image/png"))
  } catch {
    return null
  }
}
