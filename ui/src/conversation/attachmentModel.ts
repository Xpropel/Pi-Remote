/**
 * Attachment display model (pure functions, no React/DOM).
 *
 * Consumes only real ImagePart entries present on the message: the protocol has no file attachments, upload progress, or delete command,
 * so no synthetic "uploading / file card / download" states are generated.
 */
import { remoteImageRef, type RemoteImageRef } from "./remoteImage.ts"
import { t, tpl } from "../i18n/index.ts"

export type AttachmentImageLike = {
  data?: string
  mimeType?: string
  omitted?: boolean
  bytes?: number
  /** Present only when the entry can actually be located in projection/history; skip on-demand fetch if any field is missing. */
  entryId?: string
  blockIndex?: number
}

export type AttachmentEntry =
  | {
      kind: "image"
      key: string
      src: string
      mimeType: string
      alt: string
      gif: boolean
      bytes?: number
      shotIndex: number
    }
  | {
      kind: "omitted"
      key: string
      note: string
      mimeType: string
      bytes?: number
      /** Locator for on-demand fetch; show placeholder text only when absent. */
      remote?: RemoteImageRef
      /** Page index of this entry inside Lightbox (fetchable placeholders participate in paging). */
      shotIndex?: number
    }

export type AttachmentLayout = "single" | "grid" | "hero"

export function formatImageBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/** Keep legacy ImgView copy: oversized images stay local without fabricating broken data URLs.
 *  When a real locator exists, replace "view on host" with a "Click to load original" action (rendered by grid) and show only size. */
export function imageNote(image: AttachmentImageLike): string {
  if (image.omitted) {
    const local = remoteImageRef(image) ? "" : t(", please check on the local device")
    return tpl`Image too large; not transferred${image.bytes ? tpl` (${formatImageBytes(image.bytes)})` : ""}${local}`
  }
  if (!image.data) return t("Image not transferred")
  return image.data
}

export function isGifMime(mimeType: string | undefined): boolean {
  return /^image\/gif$/i.test((mimeType || "").trim())
}

function usableImage(image: AttachmentImageLike): boolean {
  if (image.omitted) return false
  if (!image.data) return false
  if (image.data.startsWith("[")) return false
  if (!image.mimeType) return false
  return /^image\//i.test(image.mimeType)
}

/** 1 single / 2-4 two-column / 5+ hero spans two columns; counted from actual entries. */
export function attachmentLayout(count: number): AttachmentLayout {
  if (count <= 1) return "single"
  if (count <= 4) return "grid"
  return "hero"
}

export function attachmentEntries(images: readonly AttachmentImageLike[]): AttachmentEntry[] {
  let shotIndex = 0
  return images.map((image, index) => {
    const mimeType = image.mimeType || "application/octet-stream"
    const key = `${index}-${mimeType}-${image.data?.length ?? 0}`
    if (!usableImage(image)) {
      const remote = remoteImageRef(image) ?? undefined
      return {
        kind: "omitted",
        key,
        note: imageNote(image),
        mimeType,
        bytes: image.bytes,
        remote,
        shotIndex: remote ? shotIndex++ : undefined,
      }
    }
    return {
      kind: "image",
      key,
      src: `data:${mimeType};base64,${image.data}`,
      mimeType,
      alt: tpl`Image ${index + 1}`,
      gif: isGifMime(mimeType),
      bytes: image.bytes,
      shotIndex: shotIndex++,
    }
  })
}

/**
 * Images shown in Lightbox: real images directly, plus located omit placeholders (fetched on demand when opened).
 * Unlocated placeholders are excluded from paging since they cannot be opened.
 */
export function lightboxImages(entries: readonly AttachmentEntry[]) {
  return entries.flatMap((entry) => {
    if (entry.kind === "image") {
      return [{ src: entry.src, alt: entry.alt, mimeType: entry.mimeType, gif: entry.gif, bytes: entry.bytes }]
    }
    if (entry.remote) {
      return [
        {
          src: "",
          alt: t("Original image to load"),
          mimeType: entry.mimeType,
          gif: false,
          bytes: entry.bytes,
          remote: entry.remote,
        },
      ]
    }
    return []
  })
}

/** When every entry is an unopenable placeholder, show plain text directly instead of an empty grid.
 *  Located fetchable placeholders render as grid buttons, so they do not count as only-notes. */
export function attachmentsAreOnlyNotes(entries: readonly AttachmentEntry[]): boolean {
  return entries.length > 0 && entries.every((entry) => entry.kind === "omitted" && !entry.remote)
}
