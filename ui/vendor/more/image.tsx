"use client"

import { cn } from "@/lib/utils"
import { useCallback, type ImgHTMLAttributes } from "react"

export type GeneratedImageLike = {
  base64?: string
  uint8Array?: Uint8Array
  mediaType?: string
}

export type ImageProps = GeneratedImageLike &
  Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
    alt: string
  }

function getImageSrc({
  base64,
  mediaType,
}: Pick<GeneratedImageLike, "base64" | "mediaType">) {
  if (base64 && mediaType) {
    return `data:${mediaType};base64,${base64}`
  }
  return undefined
}

export const Image = ({
  base64,
  uint8Array,
  mediaType = "image/png",
  className,
  alt,
  ...props
}: ImageProps) => {
  const src = getImageSrc({ base64, mediaType })
  const bytes = !src && mediaType ? uint8Array : undefined
  // The mounted img owns its URL. Assign it before paint and revoke it on
  // replacement or unmount. A data URI never needs a parallel blob.
  const attach = useCallback((image: HTMLImageElement | null) => {
    if (!image || !bytes) return
    const blob = new Blob([bytes as BlobPart], { type: mediaType })
    const url = URL.createObjectURL(blob)
    image.src = url
    return () => {
      if (image.getAttribute("src") === url) image.removeAttribute("src")
      URL.revokeObjectURL(url)
    }
  }, [bytes, mediaType])

  if (!src && !bytes) {
    return (
      <div
        aria-label={alt}
        role="img"
        className={cn(
          "h-auto max-w-full animate-pulse overflow-hidden rounded-md bg-gray-100 dark:bg-neutral-800",
          className
        )}
        {...props}
      />
    )
  }

  return (
    <img
      ref={attach}
      src={src}
      alt={alt}
      className={cn("h-auto max-w-full overflow-hidden rounded-md", className)}
      role="img"
      {...props}
    />
  )
}
