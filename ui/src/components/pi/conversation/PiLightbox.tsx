import { useEffect, useRef, type ComponentProps, type CSSProperties, type ReactNode } from "react"
import { Dialog } from "radix-ui"
import { MediaImage } from "@/components/kit"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { PiOverlay } from "@/components/pi/shared/PiOverlay"
import { usePiControllableOpen, usePiStatic, type PiOverlayControl, type PiReturnFocus } from "@/components/pi/shared/layers"
import { X } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { PhoneShotPlaceholder } from "./PiTurnParts"
import { TOUCH_44_TEXT } from "./styles"
import type { PiImagePart } from "@/components/pi/shared/types"
import { t, tpl } from "../../../i18n/index.ts"

/**
 * An image in the lightbox: original pixel dimensions bound "never upscale past native size" (provided directly in mocks).
 * `src` (P5.4, production): image URL (pixels carried with the message or data URL fetched via `get_image`). When `src` is present, render the real image:
 * max-width / max-height 100% naturally scales into the viewport without upscaling beyond native size.
 */
export type PiLightboxImage = PiImagePart & { width?: number; height?: number; src?: string }

export interface PiLightboxProps extends PiOverlayControl {
  images: readonly PiLightboxImage[]
  /** Current slide index (0-based). */
  index: number
  variant: "desktop" | "phone"
  /** Full-image load state: loading = centered Spinner; failed = centered "Load failed · Retry". */
  state?: "loaded" | "loading" | "failed"
  /** Close (Esc, close button, backdrop click): called alongside onOpenChange(false). */
  onClose?: () => void
  /** Navigate between multiple images via arrow keys or horizontal swipe. */
  onIndexChange?: (index: number) => void
  onRetry?: () => void
  /** Interactive: where to restore focus on close (container passes the clicked image; default = trigger before open, design §4.7). */
  returnFocus?: PiReturnFocus
  className?: string
}

/**
 * Bottom-right "2 / 3" secondary text on the lightbox (v1.3 §12.3-5). Fixed color regardless of theme: --cw-pi-lightbox-fg is defined only in the light block of pi-theme.css,
 * giving ~7.4 contrast on light / ~10 on dark composited backdrops. "Load failed", "Retry", and Spinner use white directly.
 */
const LIGHTBOX_FG = "text-[color:var(--cw-pi-lightbox-fg,#B4B4B8)]"
/** Fullscreen backdrop: --cw-pi-lightbox-bg (rgba(0,0,0,.85); avoids 0.40 --cw-overlay so transcript does not bleed through). */
const LIGHTBOX_BG: CSSProperties = { background: "var(--cw-pi-lightbox-bg, rgba(0,0,0,.85))" }

/**
 * Image lightbox (PiLightbox; composed from kit MediaImage and Spinner; layout design §2 D15, inferred).
 * Fullscreen --cw-pi-lightbox-bg. Scales image proportionally (contain) with 16px margin, extra top safe area + 48px close-button row on phone; never upscales.
 * Top-right white 20px close icon with 48x48 hit target; closes on Esc or backdrop click (mobile back gesture handled by container). Pinch-zoom left to browser.
 * Multiple images: arrow keys / swipe, bottom-right gray "2 / 3".
 * Static mode (gallery) renders frozen view with no focus trap or listeners. Interactive (P4): PiOverlay (Radix Dialog) -- focus enters container (not close button),
 * Tab trapped inside, background inert, Esc handled by Radix; restores focus to clicked thumbnail (`returnFocus`). Not portaled so it stays inside the shell and inherits mobile safe-area vars.
 */
export function PiLightbox(props: PiLightboxProps) {
  const isStatic = usePiStatic(props.static)
  if (props.open === false || props.images.length === 0) return null
  return isStatic ? <PiLightboxStatic {...props} /> : <PiLightboxInteractive {...props} />
}

function clampIndex(index: number, count: number) {
  return Math.min(Math.max(index, 0), Math.max(count - 1, 0))
}

function labelOf(i: number, count: number) {
  return count > 1 ? tpl`Image ${i + 1} / ${count}` : t("Image")
}

function PiLightboxStatic({ images, index, variant, state = "loaded", className }: PiLightboxProps) {
  const i = clampIndex(index, images.length)
  return (
    <div
      data-pi-part="lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={labelOf(i, images.length)}
      tabIndex={-1}
      className={cn("absolute inset-0 z-(--cw-pi-z-modal) outline-none", className)}
      style={LIGHTBOX_BG}
    >
      <LightboxBody images={images} index={i} variant={variant} state={state} close={<CloseButton variant={variant} />} />
    </div>
  )
}

function PiLightboxInteractive({
  images,
  index,
  variant,
  state = "loaded",
  open: openProp,
  onOpenChange,
  onClose,
  onIndexChange,
  onRetry,
  returnFocus,
  className,
}: PiLightboxProps) {
  const [open, setOpen] = usePiControllableOpen(
    openProp,
    (next) => {
      onOpenChange?.(next)
      if (!next) onClose?.()
    },
    true,
  )
  const count = images.length
  const i = clampIndex(index, count)
  const go = (next: number) => {
    if (count > 1 && next >= 0 && next < count) onIndexChange?.(next)
  }
  // Attach Left/Right arrow handling to the lightbox container (Radix Dialog.Content) rather than document; Esc is handled by Radix.
  const bodyRef = useRef<HTMLDivElement>(null)
  const goRef = useRef(go)
  useEffect(() => {
    goRef.current = go
  })
  useEffect(() => {
    const dialog = bodyRef.current?.parentElement
    if (!dialog) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") goRef.current(i - 1)
      else if (e.key === "ArrowRight") goRef.current(i + 1)
      else return
      e.preventDefault()
    }
    dialog.addEventListener("keydown", onKey)
    return () => dialog.removeEventListener("keydown", onKey)
  }, [i])
  const touchX = useRef<number | null>(null)
  return (
    <PiOverlay
      open={open}
      onOpenChange={setOpen}
      label={labelOf(i, count)}
      focus="content"
      returnFocus={returnFocus}
      portal={false}
      backdrop={false}
      layerData={{ "data-pi-lightbox-layer": "" }}
      contentData={{ "data-pi-part": "lightbox" }}
      className={cn("absolute inset-0", className)}
      style={LIGHTBOX_BG}
    >
      <div
        ref={bodyRef}
        className="absolute inset-0"
        // Clicking the backdrop (empty margins around the image area) closes the lightbox.
        onClick={(e) => {
          if (e.target === e.currentTarget || (e.target as HTMLElement).dataset.piLightboxArea != null) setOpen(false)
        }}
        onTouchStart={(e) => {
          touchX.current = e.touches.length === 1 ? e.touches[0].clientX : null
        }}
        onTouchEnd={(e) => {
          const start = touchX.current
          touchX.current = null
          if (start == null) return
          const dx = e.changedTouches[0].clientX - start
          if (Math.abs(dx) > 48) go(dx < 0 ? i + 1 : i - 1)
        }}
      >
        <LightboxBody
          images={images}
          index={i}
          variant={variant}
          state={state}
          onRetry={onRetry}
          close={
            <Dialog.Close asChild>
              <CloseButton variant={variant} />
            </Dialog.Close>
          }
        />
      </div>
    </PiOverlay>
  )
}

/** Top-right close button: white 20px icon, 48x48 hit target. */
function CloseButton({ variant, ...rest }: { variant: "desktop" | "phone" } & ComponentProps<"button">) {
  const phone = variant === "phone"
  return (
    <button
      type="button"
      data-pi-part="lightbox-close"
      aria-label={t("Close image")}
      {...rest}
      className="absolute flex size-12 items-center justify-center rounded-full text-white hover:bg-white/10"
      style={{ top: phone ? "var(--cw-pi-safe-top)" : 8, right: phone ? 4 : 8 }}
    >
      <X aria-hidden size={20} strokeWidth={1.75} />
    </button>
  )
}

/** Lightbox contents (shared by static and interactive): image area -> close button -> optional bottom-right "2 / 3". */
function LightboxBody({
  images,
  index: i,
  variant,
  state,
  onRetry,
  close,
}: {
  images: readonly PiLightboxImage[]
  index: number
  variant: "desktop" | "phone"
  state: "loaded" | "loading" | "failed"
  onRetry?: () => void
  close: ReactNode
}) {
  const phone = variant === "phone"
  const count = images.length
  const image = images[i]
  const aspect = image.aspect ?? (image.width && image.height ? image.width / image.height : 16 / 10)
  // contain: width = min(naturalW, availableW, availableH * aspectRatio); height follows from aspect-ratio (cqw / cqh = image area size).
  const naturalW = image.width ?? 100_000
  const imgStyle: CSSProperties = {
    aspectRatio: String(aspect),
    width: `min(${naturalW}px, 100cqw, calc(100cqh * ${aspect}))`,
  }
  return (
    <>
      {/* Image area: 16px margin, extra top safe area on phone; bottom clears "2 / 3" row (plus home indicator on phone); clicking empty space closes. */}
      <div
        data-pi-lightbox-area=""
        className="absolute inset-x-4 flex items-center justify-center [container-type:size]"
        style={{
          // Phone: reserve a 48px row below safe area for the close button so white icon never sits over a bright image.
          top: phone ? "calc(var(--cw-pi-safe-top) + 48px)" : 16,
          bottom: count > 1 ? (phone ? "calc(var(--cw-pi-safe-bottom) + 28px)" : 44) : 16,
        }}
      >
        {state === "loading" ? (
          // Omit tone="muted": it sets --cw-status-spinner which conflicts with white (§12.3-5).
          <PiSpinner size={20} label={t("Loading original image")} className="text-white" />
        ) : state === "failed" ? (
          <div className="text-(length:--cw-text-md) text-white">{t("Failed to load ·")}{" "}
            {/* 46x46 hit target (two characters are only ~26-30px wide, §4.4, §12.3-5). */}
            <button type="button" className={cn("text-white underline underline-offset-2", TOUCH_44_TEXT)} onClick={onRetry}>{t("Retry")}</button>
          </div>
        ) : image.src ? (
          <img
            data-pi-part="lightbox-image"
            src={image.src}
            alt={count > 1 ? tpl`Original image, ${i + 1} of ${count}` : t("Original image")}
            draggable={false}
            className="block max-h-full max-w-full object-contain"
          />
        ) : (
          <MediaImage
            data-pi-part="lightbox-image"
            role="img"
            aria-label={count > 1 ? tpl`Original image, ${i + 1} of ${count}` : t("Original image")}
            placeholder="screenshot"
            className="m-0 aspect-auto rounded-none border-0"
            style={imgStyle}
          >
            {aspect < 1 ? <PhoneShotPlaceholder /> : undefined}
          </MediaImage>
        )}
      </div>
      {close}
      {count > 1 && (
        <div
          data-pi-part="lightbox-counter"
          aria-hidden
          className={cn("pointer-events-none absolute right-4 tabular-nums text-(length:--cw-text-md)", LIGHTBOX_FG)}
          style={{ bottom: phone ? "var(--cw-pi-safe-bottom)" : 14 }}
        >
          {i + 1} / {count}
        </div>
      )}
    </>
  )
}
