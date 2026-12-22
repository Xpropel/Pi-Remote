import {
  MAX_PENDING_IMAGES,
  MIN_IMAGE_BUDGET_CHARS,
  SEND_IMAGE_MAX_CHARS,
  SEND_IMAGE_TOTAL_MAX_CHARS,
  imageBudgetFor,
  imageCharsTotal,
  remainingImageSlots,
} from "@/chat/composerTools"
import { normalizeSendImageMime, type SendImage } from "@/relay/transcript"
import type { Relay } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/*
 * Import pipeline for + menu "Images..." (P5 lane c). Mirrors chat/toolbar.tsx importImageFiles (same compression ladder, per-image/total quotas, rejection reasons)
 * without importing it directly: toolbar.tsx pulls in legacy global CSS (style/composer.css with site-wide kbd rules) that overrides kit keycap backgrounds
 * (verified in P5 lane c L1: c/command-palette keycaps). lane-requests/p5-c.md item 2 tracks extracting this into a style-free shared module.
 * Uses browser APIs only (FileReader, createImageBitmap, canvas); not included in node tests.
 */

/** MIME type from file picker; falls back to extension for png / jpeg / gif / webp when empty or octet-stream. */
function imageSendMime(file: File): string | null {
  const fromType = normalizeSendImageMime(file.type)
  if (fromType) return fromType
  if (file.type && file.type !== "application/octet-stream") return null
  const name = file.name.toLowerCase()
  if (name.endsWith(".png")) return "image/png"
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg"
  if (name.endsWith(".gif")) return "image/gif"
  if (name.endsWith(".webp")) return "image/webp"
  return null
}

function formatChars(chars: number) {
  return tpl`${Math.max(1, Math.round(chars / 1024))}K characters`
}

/** Compression edge-length and quality ladders: preserve dimensions first, lower quality if still over budget, then shrink further. */
const IMAGE_EDGE_STEPS = [1568, 1280, 1024, 896, 768, 640, 512, 384, 256, 192, 128, 96, 64]
const IMAGE_QUALITIES = [0.85, 0.72, 0.6]

function readFileDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "")
    reader.onerror = () => reject(reader.error ?? new Error("read failed"))
    reader.readAsDataURL(file)
  })
}

type Drawable = { source: CanvasImageSource; width: number; height: number; close: () => void }

async function loadDrawable(file: File): Promise<Drawable | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file)
      return { source: bitmap, width: bitmap.width, height: bitmap.height, close: () => bitmap.close() }
    } catch {
      // Fall back to <img> if createImageBitmap decode fails
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const image = new Image()
    image.decoding = "async"
    const loaded = new Promise<void>((resolve, reject) => {
      image.onload = () => resolve()
      image.onerror = () => reject(new Error("decode failed"))
    })
    image.src = url
    await loaded
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("empty image")
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, close: () => URL.revokeObjectURL(url) }
  } catch {
    URL.revokeObjectURL(url)
    return null
  }
}

/** Resize/convert image to JPEG until base64 <= targetChars; fills canvas white first so transparent PNGs don't turn black. */
async function compressImageFile(file: File, targetChars: number): Promise<{ ok: true; data: string; mimeType: string } | { ok: false; reason: "decode" | "size" }> {
  const drawable = await loadDrawable(file)
  if (!drawable) return { ok: false, reason: "decode" }
  try {
    const canvas = document.createElement("canvas")
    const context = canvas.getContext("2d")
    if (!context) return { ok: false, reason: "decode" }
    const longEdge = Math.max(drawable.width, drawable.height)
    const edges = [...new Set(IMAGE_EDGE_STEPS.map((edge) => Math.min(edge, longEdge)))]
    for (const edge of edges) {
      const scale = edge / longEdge
      const width = Math.max(1, Math.round(drawable.width * scale))
      const height = Math.max(1, Math.round(drawable.height * scale))
      canvas.width = width
      canvas.height = height
      context.fillStyle = "#ffffff"
      context.fillRect(0, 0, width, height)
      context.drawImage(drawable.source, 0, 0, width, height)
      for (const quality of IMAGE_QUALITIES) {
        const dataUrl = canvas.toDataURL("image/jpeg", quality)
        const comma = dataUrl.indexOf(",")
        const data = comma >= 0 ? dataUrl.slice(comma + 1) : ""
        if (data && data.length <= targetChars) return { ok: true, data, mimeType: "image/jpeg" }
      }
      // Each encode is synchronous: yield a tick so processing 5 images in a row won't freeze the composer
      await new Promise<void>((resolve) => {
        window.setTimeout(resolve, 0)
      })
    }
    return { ok: false, reason: "size" }
  } finally {
    drawable.close()
  }
}

async function prepareImageForBudget(file: File, budgetChars: number): Promise<{ ok: true; image: SendImage; note?: string } | { ok: false; reason: string }> {
  const mimeType = imageSendMime(file)
  if (!mimeType) return { ok: false, reason: t("Only png / jpeg / gif / webp are accepted") }
  if (budgetChars < MIN_IMAGE_BUDGET_CHARS) return { ok: false, reason: tpl`Insufficient total image quota (requires ≥${formatChars(MIN_IMAGE_BUDGET_CHARS)})` }
  const target = Math.min(budgetChars, SEND_IMAGE_MAX_CHARS)
  let raw: string
  try {
    raw = await readFileDataUrl(file)
  } catch {
    return { ok: false, reason: t("Could not read file") }
  }
  const comma = raw.indexOf(",")
  const data = comma >= 0 ? raw.slice(comma + 1) : ""
  if (!data) return { ok: false, reason: t("Could not read") }
  if (data.length <= target && data.length <= SEND_IMAGE_MAX_CHARS) return { ok: true, image: { data, mimeType } }
  const compressed = await compressImageFile(file, target)
  if (!compressed.ok) {
    return { ok: false, reason: compressed.reason === "decode" ? t("This image could not be decoded (unsupported format) and was not added") : tpl`Still exceeds ${formatChars(target)} after compression; not added` }
  }
  const name = file.name || t("Image")
  const note = mimeType === "image/gif" ? tpl`${name} exceeds the limit and was converted to a static JPEG` : mimeType === "image/png" ? tpl`${name} was compressed to JPEG (transparent areas filled with white)` : tpl`${name} compressed`
  return { ok: true, image: { data: compressed.data, mimeType: compressed.mimeType }, note }
}

/**
 * Multi-image entry: a single compression failure records a rejection reason without dropping the other images. Rejection/compression notes go via relay.notify (warning notice card).
 */
export async function importImageFiles(relay: Pick<Relay, "composer" | "pendingImages" | "addPendingImages" | "notify" | "captureDraft">, files: readonly File[]): Promise<void> {
  if (!files.length) return
  if (!relay.composer.canType) {
    relay.notify(t("Cannot add images to the current session"), "warn")
    return
  }
  const current = relay.pendingImages ?? []
  const slots = remainingImageSlots(current.length)
  if (!slots) {
    relay.notify(tpl`The input bar can hold at most ${MAX_PENDING_IMAGES} images at a time. Remove one before adding another`, "warn")
    return
  }
  const draft = relay.captureDraft()
  const acceptedFiles = files.slice(0, slots)
  const overflow = files.length - acceptedFiles.length
  const rejected: string[] = []
  const notes: string[] = []
  let total = imageCharsTotal(current)
  for (let index = 0; index < acceptedFiles.length; index += 1) {
    const file = acceptedFiles[index]!
    const budget = imageBudgetFor(total, acceptedFiles.length - index)
    if (budget < MIN_IMAGE_BUDGET_CHARS) {
      rejected.push(tpl`Total images exceed ${formatChars(SEND_IMAGE_TOTAL_MAX_CHARS)}; insufficient remaining quota`)
      break
    }
    const prepared = await prepareImageForBudget(file, budget)
    if (!draft.active()) return
    if (!prepared.ok) {
      rejected.push(tpl`${file.name || t("Image")}: ${prepared.reason}`)
      continue
    }
    if (relay.addPendingImages([prepared.image]) !== 1) {
      rejected.push(tpl`Total images exceed ${formatChars(SEND_IMAGE_TOTAL_MAX_CHARS)}; ${file.name || t("Image")} was not added`)
      break
    }
    total += prepared.image.data.length
    if (prepared.note) notes.push(prepared.note)
  }
  if (overflow > 0) rejected.push(tpl`Up to ${MAX_PENDING_IMAGES} images; ${overflow} more were not added`)
  if (!notes.length && !rejected.length) return
  const parts: string[] = []
  if (notes.length) parts.push(notes.slice(0, 2).join(t("; ")))
  if (rejected.length) parts.push(tpl`Not added: ${rejected.slice(0, 2).join(t("; "))}${rejected.length > 2 ? tpl`; ${rejected.length - 2} more items` : ""}`)
  relay.notify(parts.join(t("; ")), rejected.length ? "bad" : "warn")
}
