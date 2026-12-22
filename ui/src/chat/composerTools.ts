/** Pure logic for composer footer toolbar: delivery mode, image budget, model display, text file reading and insertion.
 *  No React / browser globals (except TextDecoder, available in both Node and browsers); directly unit-testable. */

import { prepareSendImage, type SendImage } from "../relay/transcript.ts"
import { t, tpl } from "../i18n/index.ts"

export const COMPOSER_MAX_CHARS = 8000
export const TEXT_FILE_MAX_BYTES = 64 * 1024
export const SEND_IMAGE_MAX_CHARS = 131072
/** Max 5 pending images on the input bar; matches S0-S7 attachmentMaxCount default. */
export const MAX_PENDING_IMAGES = 5
/** Total image budget (base64 chars). Viewer single-frame limit is 256KB, leaving room for body and JSON overhead;
 *  images exceeding it are not added, and send explicitly reports which ones were dropped. */
export const SEND_IMAGE_TOTAL_MAX_CHARS = 192 * 1024
/** Do not compress images below this budget: shrinking past legibility is not worth sending, so reject explicitly. */
export const MIN_IMAGE_BUDGET_CHARS = 4096
export const SEND_MODE_KEY = "pi_remote_send_mode"

export type SendMode = "auto" | "steer" | "follow_up"
export type SendCommand = "prompt" | "steer" | "follow_up"

export const SEND_MODES: readonly SendMode[] = ["auto", "steer", "follow_up"]

/** Only accept the three real delivery modes from localStorage; legacy/invalid values fall back to auto. */
export function parseSendMode(value: unknown): SendMode {
  return value === "steer" || value === "follow_up" ? value : "auto"
}

export function sendModeLabel(mode: SendMode): string {
  if (mode === "steer") return t("Insert into current turn")
  if (mode === "follow_up") return t("Queue")
  return t("Automatic")
}

export function sendModeShortLabel(mode: SendMode): string {
  if (mode === "steer") return t("Current turn")
  if (mode === "follow_up") return t("Queue")
  return t("Automatic")
}

export function sendModeNote(mode: SendMode): string {
  if (mode === "steer") return t("steer: insert after the current tool finishes; when idle, send immediately as a regular message")
  if (mode === "follow_up") return t("follow_up: deliver after the current turn is completely finished; when idle, send immediately as a regular message")
  return t("Insert into the current turn when busy; send immediately when idle")
}

export type DeliveryPlan = { command: SendCommand; idleFallback: boolean }

/** When idle, prompt/steer/follow_up all start a new turn (pi ignores deliverAs when idle),
 *  so fall back explicitly to prompt instead of pretending to queue. When busy, follow user steer / follow_up choice. */
export function deliveryPlan(mode: SendMode, busy: boolean): DeliveryPlan {
  if (!busy) return { command: "prompt", idleFallback: mode !== "auto" }
  if (mode === "follow_up") return { command: "follow_up", idleFallback: false }
  return { command: "steer", idleFallback: false }
}

export type SizedImage = { data: string }

/** Total base64 character count of pending images (excludes data URL prefix, matching extension/relay). */
export function imageCharsTotal(images: readonly SizedImage[] | null | undefined): number {
  if (!images?.length) return 0
  let total = 0
  for (const image of images) total += typeof image?.data === "string" ? image.data.length : 0
  return total
}

/** How many more images can still be accepted. */
export function remainingImageSlots(count: number, maxCount = MAX_PENDING_IMAGES): number {
  return Math.max(0, Math.floor(maxCount) - Math.max(0, Math.floor(count)))
}

/**
 * Per-image budget for a new batch: first ensure the whole batch fits the total budget, then cap at 128K per image.
 * E.g. 5 images at once get ~38K each; 1 image gets up to 128K.
 * May return less than MIN_IMAGE_BUDGET_CHARS; callers should reject explicitly instead of squeezing.
 */
export function imageBudgetFor(
  totalChars: number,
  batchRemaining: number,
  maxSingle = SEND_IMAGE_MAX_CHARS,
  maxTotal = SEND_IMAGE_TOTAL_MAX_CHARS,
): number {
  const remaining = Math.max(0, maxTotal - Math.max(0, totalChars))
  const slots = Math.max(0, Math.floor(batchRemaining))
  if (!slots) return 0
  return Math.min(maxSingle, Math.floor(remaining / slots))
}

export type PlannedSendImages = { images: SendImage[] | undefined; notice: string }

/**
 * Pre-send image filtering: an oversized/invalid image drops only itself; exceeding total budget drops only what cannot fit.
 * Body text is not returned -- caller sends original text as usual, **never block the whole message for one bad image**.
 */
export function planSendImages(
  attached: readonly SendImage[],
  maxTotal = SEND_IMAGE_TOTAL_MAX_CHARS,
): PlannedSendImages {
  const accepted: SendImage[] = []
  const rejected: string[] = []
  let total = 0
  for (const image of attached) {
    const prepared = prepareSendImage(image)
    if (!prepared.image) {
      if (prepared.reason) rejected.push(prepared.reason)
      continue
    }
    if (total + prepared.image.data.length > maxTotal) {
      rejected.push(tpl`Images exceed ${Math.round(maxTotal / 1024)}K characters in total; this image wasn’t sent`)
      continue
    }
    accepted.push(prepared.image)
    total += prepared.image.data.length
  }
  const images = accepted.length ? accepted : undefined
  if (!rejected.length) return { images, notice: "" }
  return {
    images,
    notice:
      rejected.length === 1
        ? rejected[0]
        : tpl`${rejected.length} images were not sent with the message: ${rejected.slice(0, 3).join(t("; "))}${rejected.length > 3 ? "…" : ""}`,
  }
}

export type ModelMeta = { provider?: string; modelId?: string; name?: string }

function nonEmpty(value: unknown): string {
  return typeof value === "string" && value.trim() ? value.trim() : ""
}

/** Extract model identity from a pi Model object, event model object, or assistant message.
 *  assistant message model field is the model id; modelId/id are also ids; name is display name only. */
export function modelMetaFrom(value: unknown, fallbackId?: string): ModelMeta | null {
  if (!value || typeof value !== "object") {
    const id = nonEmpty(fallbackId)
    return id ? { modelId: id } : null
  }
  const row = value as Record<string, unknown>
  const provider = nonEmpty(row.provider)
  const modelId = nonEmpty(row.modelId) || nonEmpty(row.id) || nonEmpty(row.model) || nonEmpty(fallbackId)
  const name = nonEmpty(row.name)
  if (!provider && !modelId && !name) return null
  const out: ModelMeta = {}
  if (provider) out.provider = provider
  if (modelId) out.modelId = modelId
  if (name) out.name = name
  return out
}

/** After switching models, the old name must not overwrite the new model; for the same model, keep the display name from get_state. */
export function mergeModelMeta(prev: ModelMeta, next: ModelMeta | null): ModelMeta {
  if (!next) return prev
  const changed = (!!prev.modelId && !!next.modelId && prev.modelId !== next.modelId) ||
    (!!prev.provider && !!next.provider && prev.provider !== next.provider)
  if (changed) return next
  const merged: ModelMeta = { ...prev, ...next }
  if (!next.name && prev.name) merged.name = prev.name
  return merged
}

/** Prefer modelId (e.g. step-5-preview); fall back to display name only when modelId is absent. */
export function modelLabel(meta: ModelMeta | null | undefined, fallback?: string | null): string {
  return nonEmpty(meta?.modelId) || nonEmpty(meta?.name) || nonEmpty(fallback) || t("Model")
}

/** Full provider/modelId for tooltip; do not join half when one side is missing. */
export function modelTitle(meta: ModelMeta | null | undefined, fallback?: string | null): string {
  const provider = nonEmpty(meta?.provider)
  const modelId = nonEmpty(meta?.modelId)
  if (provider && modelId) return `${provider}/${modelId}`
  if (modelId) return modelId
  return nonEmpty(meta?.name) || nonEmpty(fallback)
}

export type TextDecodeResult = { ok: true; text: string } | { ok: false; reason: string }

/** Accept UTF-8 text only: reject NUL bytes as binary; reject invalid UTF-8 via fatal decode.
 *  Strip UTF-8 BOM; do not insert empty files. */
export function decodeTextFile(bytes: Uint8Array): TextDecodeResult {
  if (!bytes.length) return { ok: false, reason: t("File is empty; no text to insert") }
  for (let i = 0; i < Math.min(bytes.length, 8192); i += 1) {
    if (bytes[i] === 0) return { ok: false, reason: t("This is a binary file, not UTF-8 text; not inserted") }
  }
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return { ok: false, reason: t("File is not valid UTF-8 text; not inserted") }
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (!text.trim()) return { ok: false, reason: t("File contains only whitespace; no text to insert") }
  return { ok: true, text: text.replace(/\r\n/g, "\n").replace(/\r/g, "\n") }
}

export type FileInsertResult =
  | {
      ok: true
      text: string
      contentChars: number
      insertedChars: number
      truncated: boolean
      omittedChars: number
    }
  | { ok: false; reason: string }

function fenceFor(content: string): string {
  const runs = content.match(/`+/g) || []
  let longest = 2
  for (const run of runs) longest = Math.max(longest, run.length)
  return "`".repeat(longest + 1)
}

function safeFileName(name: string): string {
  return (name || "file.txt").replace(/[\r\n`]/g, " ").replace(/\s+/g, " ").trim() || "file.txt"
}

/** Do not split surrogate pairs (emoji, etc.); drop one full code point rather than half. */
function cutAt(text: string, length: number): string {
  if (length <= 0) return ""
  if (length >= text.length) return text
  let end = length
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, Math.max(0, end))
}

/**
 * Append a text file to the composer as a named fenced block while enforcing the 8000-char limit.
 * Truncate overflow (ending with "...") and let caller report how many chars were cut without blowing up the textarea.
 * Reject with reason if even the fence header does not fit.
 */
export function insertFileBlock(
  draft: string,
  fileName: string,
  content: string,
  maxChars = COMPOSER_MAX_CHARS,
): FileInsertResult {
  const base = typeof draft === "string" ? draft : ""
  const name = safeFileName(fileName)
  const body = typeof content === "string" ? content : ""
  if (!body.trim()) return { ok: false, reason: t("File contains only whitespace; no text to insert") }
  const fence = fenceFor(body)
  const prefix = base ? (base.endsWith("\n") ? "\n" : "\n\n") : ""
  const head = `${fence}${name}\n`
  const tail = `\n${fence}`
  const overhead = base.length + prefix.length + head.length + tail.length
  const room = maxChars - overhead
  if (room <= 1) {
    return { ok: false, reason: tpl`Input is close to the ${maxChars}-character limit; there isn’t enough room for the file contents, so they weren’t inserted` }
  }
  const truncated = body.length > room
  // Reserve one char for the truncation marker
  const budget = truncated ? room - 1 : room
  const kept = cutAt(body, Math.max(0, budget))
  if (!kept) {
    return { ok: false, reason: tpl`Input is close to the ${maxChars}-character limit; there isn’t enough room for the file contents, so they weren’t inserted` }
  }
  const marker = truncated ? "…" : ""
  const text = `${base}${prefix}${head}${kept}${marker}${tail}`
  if (text.length > maxChars) {
    // Defensive fallback: math above should prevent overflow, but refuse rather than blow up the input if it happens
    return { ok: false, reason: tpl`Input is close to the ${maxChars}-character limit; there isn’t enough room for the file contents, so they weren’t inserted` }
  }
  return {
    ok: true,
    text,
    contentChars: body.length,
    insertedChars: kept.length,
    truncated,
    omittedChars: Math.max(0, body.length - kept.length),
  }
}
