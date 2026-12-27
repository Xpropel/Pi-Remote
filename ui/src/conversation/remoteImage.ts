/**
 * On-demand fetching for omitted images (pure logic, no React/DOM dependency).
 *
 * Locators strictly require extension-provided `entryId + blockIndex`: if either is missing, return null
 * without sending commands or guessing by text/size. Backend `get_image` expects
 * `{entryId, blockIndex}`, where `blockIndex` is the raw content array index.
 */
import { imageAddressOf } from "../relay/transcript.ts"
import { t, tpl } from "../i18n/index.ts"

export type RemoteImageRef = { entryId: string; blockIndex: number }

export type RemoteImageLookup = {
  entryId?: unknown
  blockIndex?: unknown
}

/** Whether an image block/ImagePart carries a complete locator. */
export function remoteImageRef(image: RemoteImageLookup | null | undefined): RemoteImageRef | null {
  return imageAddressOf(image)
}

export type RemoteImagePhase = "idle" | "loading" | "ready" | "compressed" | "error"

/** Displayable state for an on-demand fetch. `ready` carries a data URL; `compressed` never has `src` (never fake the original image). */
export type RemoteImageState = {
  phase: RemoteImagePhase
  src?: string
  mimeType?: string
  bytes?: number
  error?: string
}

// Originals are fetched outside the transcript's byte budget. Keep at
// most 16 MiB of data URL characters, plus bounded request/error slots.
const ORIGINAL_CHARS = 16 * 1024 * 1024
const ORIGINAL_SLOTS = 64

export function storeImageLoad(
  current: ReadonlyMap<string, RemoteImageState>,
  key: string,
  value: RemoteImageState,
  displayed?: string,
): ReadonlyMap<string, RemoteImageState> {
  const next = new Map(current)
  // A retry is a new request. Completion order should not decide which
  // image stays, and an older reply must not evict the open lightbox.
  if (value.phase === "loading") next.delete(key)
  next.set(key, value)
  let chars = 0
  for (const load of next.values()) chars += load.src?.length ?? 0
  for (const [id, load] of next) {
    if (next.size <= ORIGINAL_SLOTS && chars <= ORIGINAL_CHARS) break
    if (id === displayed) continue
    next.delete(id)
    chars -= load.src?.length ?? 0
  }
  return next
}

export const REMOTE_IMAGE_LOAD = t("Click to load original image")
export const REMOTE_IMAGE_LOADING = t("Loading original image…")
export const REMOTE_IMAGE_RETRY = t("Retry")

export function formatRemoteImageBytes(bytes: number | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** Oversized-compression placeholder message: explicitly states it cannot be loaded rather than wrapping empty data as an image. */
export function compressedImageText(bytes?: number): string {
  const size = formatRemoteImageBytes(bytes)
  return tpl`Original image ${size ? tpl` (${size})` : ""} exceeds the web client's single-frame limit and can't be loaded; view it locally`
}

export function dataUrlFor(mimeType: string, data: string): string {
  return `data:${mimeType};base64,${data}`
}

function isImageMime(value: unknown): value is string {
  return typeof value === "string" && /^image\/[a-z0-9.+-]+$/i.test(value)
}

function payloadBytes(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined
}

/** Map a successful `get_image` response to display state. Compressed or empty data always returns unavailable; never builds a fake data URL. */
export function imagePayloadState(payload: unknown): RemoteImageState {
  if (!payload || typeof payload !== "object") return { phase: "error", error: t("The original image response isn't valid data") }
  const record = payload as Record<string, unknown>
  const mimeType = isImageMime(record.mimeType) ? record.mimeType : undefined
  const bytes = payloadBytes(record.bytes)
  if (record.compressed === true) {
    return { phase: "compressed", mimeType, bytes, error: compressedImageText(bytes) }
  }
  if (record.omitted === true) {
    // Backend flagged omitted without compressed: still no original bytes, so show a neutral unavailable note.
    return { phase: "error", error: t("The original image wasn't included in the response; view it locally") }
  }
  if (typeof record.data === "string" && record.data.length > 0 && mimeType) {
    return { phase: "ready", src: dataUrlFor(mimeType, record.data), mimeType, bytes }
  }
  return { phase: "error", error: t("The original image data is empty or in an invalid format") }
}

const IMAGE_ERROR_COPY: Record<string, string> = {
  payload_too_large: t("The original image exceeds the web client's single-frame limit and can't be loaded; view it locally"),
  too_large: t("The original image exceeds the web client's single-frame limit and can't be loaded; view it locally"),
  not_found: t("This original image can't be found in the local session anymore (it may have been compressed or cleaned up)"),
  bad_args: t("Invalid image location information; unable to load"),
  bad_payload: t("The original image data is incomplete and can't be displayed"),
  device_offline: t("Device not connected: original image can't be loaded right now"),
  offline: t("Connection disconnected: reconnect and then load the original image"),
  no_room: t("Select a session before loading the original image"),
  room_offline: t("This session has ended; the original image can't be loaded right now"),
  not_loaded: t("This session hasn't been loaded yet: send a message first to load the session"),
  unknown_command: t("The current backend version doesn't support on-demand loading of original images; please update the extension"),
  unknown_type: t("The current backend version doesn't support on-demand loading of original images; please update the extension"),
  unsupported: t("The current backend version doesn't support on-demand loading of original images; please update the extension"),
  timeout: t("Timed out loading original image; please try again"),
  result_unknown: t("No response containing the original image was received; the command may still be running. Please try again"),
  closed: t("Connection closed: reconnect and then load the original image"),
  internal: t("Failed to read the original image locally; please try again later"),
}

function errorCodeOf(error: unknown): string {
  if (!error || typeof error !== "object" || !("code" in error)) return ""
  const code = (error as { code?: unknown }).code
  return typeof code === "string" ? code : ""
}

/** Map load failure to readable copy. Known codes use fixed messages; unknown errors prefer the error's own message. */
export function imageLoadErrorText(error: unknown): string {
  const code = errorCodeOf(error)
  const message = error instanceof Error ? error.message.trim() : ""
  if (code && IMAGE_ERROR_COPY[code]) return IMAGE_ERROR_COPY[code]
  if (message) return message
  return t("Failed to load original image; please try again")
}

export type RemoteImageLoader = (ref: RemoteImageRef) => Promise<unknown>

let activeLoader: RemoteImageLoader | null = null

/** Registers the active session's `get_image` transport from useRelay; returns an unregister fn so unmounts release the old relay. */
export function setRemoteImageLoader(loader: RemoteImageLoader | null): () => void {
  if (!loader) {
    activeLoader = null
    return () => {}
  }
  activeLoader = loader
  return () => {
    if (activeLoader === loader) activeLoader = null
  }
}

export function getRemoteImageLoader(): RemoteImageLoader | null {
  return activeLoader
}

/** Perform one on-demand fetch. Never rejects: failures fold into error state for Lightbox to display. */
export async function loadRemoteImage(
  ref: RemoteImageRef,
  loader: RemoteImageLoader | null = activeLoader,
): Promise<RemoteImageState> {
  if (!loader) return { phase: "error", error: t("Not connected to a session yet; the original image can't be loaded right now") }
  try {
    const payload = await loader(ref)
    return imagePayloadState(payload)
  } catch (error) {
    return { phase: "error", error: imageLoadErrorText(error) }
  }
}

/** `get_image` command params: explicitly include only entryId/blockIndex with no extra fields. */
export function remoteImageCommandArgs(ref: RemoteImageRef): { entryId: string; blockIndex: number } {
  return { entryId: ref.entryId, blockIndex: ref.blockIndex }
}
