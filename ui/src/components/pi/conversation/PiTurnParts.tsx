import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { t } from "@/i18n"
import { GhostIconButton, InlineLink, MediaImage, UserMessage } from "@/components/kit"
import { PiDeliveryReview } from "@/components/pi/shared/PiDeliveryReview"
import { usePiStatic } from "@/components/pi/shared/layers"
import { Check, ImageOff, Smartphone } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { nextReplyTime, piAgoEn, piBytes } from "@/components/pi/shared/format"
import { useFixedNow } from "@/pi/hooks/useNow"
import { watchVisibleClock } from "@/pi/hooks/displayClock"
import { itemEndOf } from "./turns"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { compressedImageText, remoteImageRef } from "@/conversation/remoteImage"
import { piImageSrcOf, usePiTranscriptActions } from "./actions"
import { PI_COPIED_MS } from "./clipboard"
import { T_ERROR, T_SECONDARY, TOUCH_44_TEXT } from "./styles"
import type { PiAssistantItem, PiImagePart, PiUserItem } from "@/components/pi/shared/types"

/* ------------------------------------------------------------------ Images */

/** Neutral placeholder for phone screenshot (no bitmaps): light page + bottom keyboard area (also used by PiLightbox) */
export function PhoneShotPlaceholder() {
  return (
    <div data-cw-placeholder="media" className="absolute inset-0 flex flex-col bg-(--cw-surface)">
      <div className="h-[9%] border-b border-(--cw-divider) bg-(--cw-sidebar-bg)" />
      <div className="flex flex-1 flex-col gap-[6%] p-[10%]">
        <div className="h-[4%] w-4/5 rounded-full bg-(--cw-divider)" />
        <div className="h-[4%] w-3/5 rounded-full bg-(--cw-divider)" />
        <div className="h-[4%] w-2/3 rounded-full bg-(--cw-divider)" />
      </div>
      <div className="mx-[6%] mb-[3%] h-[7%] rounded-full border border-(--cw-border) bg-(--cw-surface)" />
      <div className="h-[34%] bg-(--cw-chip-bg)" />
    </div>
  )
}

/**
 * Oversized placeholder (D15): "Image too large, not sent (178 KB) · Load original". Interactive (P5.4): clicking "Load original" fetches via get_image
 * and swaps in the thumbnail; shows "Loading original..." while pending; "Load failed · Retry" on error (M-04); states it cannot load if over the frame limit.
 * Images without locator fields (entryId + blockIndex) cannot be fetched and omit "Load original". Static gallery mode renders the frozen design.
 */
function PiImageOmitted({ image }: { image: PiImagePart }) {
  const actions = usePiTranscriptActions()
  const size = image.bytes != null ? ` (${piBytes(image.bytes)})` : ""
  let tail: ReactNode = (
    <>
      {" "}
      ·{" "}
      <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)}>Load original</InlineLink>
    </>
  )
  let text: ReactNode = `Image omitted${size}`
  if (actions) {
    const load = actions.imageLoad?.(image)
    const can = !!actions.loadImage && remoteImageRef(image) != null
    const go = () => actions.loadImage?.(image)
    if (load?.phase === "loading") tail = " · Loading original…"
    else if (load?.phase === "compressed") {
      text = compressedImageText(image.bytes)
      tail = null
    } else if (load?.phase === "error")
      tail = can ? (
        <>
          {" "}
          · <span title={load.error}>Failed to load</span> ·{" "}
          <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)} onClick={go}>
            Retry
          </InlineLink>
        </>
      ) : (
        " · Failed to load"
      )
    else
      tail = can ? (
        <>
          {" "}
          ·{" "}
          <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)} onClick={go}>
            Load original
          </InlineLink>
        </>
      ) : null
  }
  return (
    <div
      data-pi-part="image-omitted"
      data-load={actions?.imageLoad?.(image)?.phase}
      className="flex h-[72px] w-full max-w-[360px] items-center gap-2 rounded-(--cw-radius-card) bg-(--cw-chip-bg) px-3 text-(length:--cw-text-md)"
    >
      <ImageOff aria-hidden size={16} strokeWidth={1.5} className="shrink-0 text-(--cw-text-3)" />
      {/* Background is --cw-chip-bg: secondary gray only reaches 4.3:1 contrast there, so use --cw-text-2 (§4.6 AA) */}
      <span className="min-w-0 text-(--cw-text-2)">
        {text}
        {tail}
      </span>
    </div>
  )
}

/** Single image: thumbnail (rounded hairline border) or oversized placeholder (D15). Renders real pixels when present (fixed height, aspect width), neutral placeholder for mocks */
export function PiImage({ image, height = 160 }: { image: PiImagePart; height?: number }) {
  const actions = usePiTranscriptActions()
  const src = piImageSrcOf(image, actions?.imageLoad?.(image))
  if (src) {
    return (
      <MediaImage
        data-pi-part="image"
        placeholder="plain"
        className="m-0 aspect-auto w-fit max-w-full border-(--cw-border)"
        style={{ height }}
      >
        <img src={src} alt="Image" draggable={false} className="block h-full w-auto max-w-full object-cover" />
      </MediaImage>
    )
  }
  if (image.omitted) return <PiImageOmitted image={image} />
  const aspect = image.aspect ?? 16 / 10
  return (
    <MediaImage
      data-pi-part="image"
      placeholder="plain"
      className="m-0 aspect-auto border-(--cw-border)"
      style={{ height, width: Math.round(height * aspect) }}
    >
      {aspect < 1 ? <PhoneShotPlaceholder /> : undefined}
    </MediaImage>
  )
}

/**
 * Image grid (PiImageGrid; compose from kit: MediaImage): up to 5 images, single row wrapping as needed.
 * onOpen (interactive, P4): wraps each thumbnail in a button that opens the lightbox (el = clicked image, focus returns on close); oversized placeholders are not clickable (they contain "Load original").
 * Without onOpen, DOM matches the frozen version.
 */
export function PiImageGrid({
  images,
  height = 160,
  onOpen,
}: {
  images: readonly PiImagePart[]
  height?: number
  onOpen?: (index: number, el: HTMLElement) => void
}) {
  const actions = usePiTranscriptActions()
  if (images.length === 0) return null
  const h = images.length > 1 ? Math.round(height * 0.75) : height
  // Oversized omitted images also become clickable once their original is loaded (P5.4)
  const openable = (img: PiImagePart) => !img.omitted || actions?.imageLoad?.(img)?.phase === "ready"
  return (
    <div data-pi-part="image-grid" className="flex flex-wrap gap-2">
      {images.map((img, i) =>
        onOpen && openable(img) ? (
          <button
            key={i}
            type="button"
            data-pi-part="image-open"
            aria-label={images.length > 1 ? `View image ${i + 1} / ${images.length}` : "View image"}
            className="block shrink-0 cursor-zoom-in rounded-(--cw-radius-card) p-0"
            onClick={(e) => onOpen(i, e.currentTarget)}
          >
            <PiImage image={img} height={h} />
          </button>
        ) : (
          <PiImage key={i} image={img} height={h} />
        ),
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ User card */

/**
 * User message (PiUserTurn; compose from kit: UserMessage(card), MediaImage, GhostIconButton).
 * Same-width white card; web origin (from: "remote") shows a muted phone icon at top-right (inferred); delivery status line below card:
 * failed (red + retry) / queued for reconnect (outbox, gray) / delivered to device · awaiting pi (device received, pi has not consumed yet) / sending... (only after 200ms ack delay). Blank once delivered.
 */
export function PiUserTurn({
  item,
  imageHeight = 160,
  onOpenImage,
}: {
  item: PiUserItem
  imageHeight?: number
  /** Interactive: click handler for an image in the card (opens lightbox); omit to make images non-clickable */
  onOpenImage?: (images: readonly PiImagePart[], index: number, el: HTMLElement) => void
}) {
  const remote = item.from === "remote" || item.remote
  const actions = usePiTranscriptActions()
  const retry = actions?.retrySend
  // F4 queue actions for a bubble that is a remote-queue entry (item.queued);
  // shared by the queued label and the awaiting label below.
  const queueAction = (fn?: (item: PiUserItem) => void, label?: string) =>
    fn && label ? (
      <button
        key={label}
        type="button"
        className={cn("cursor-pointer text-inherit underline-offset-2 hover:underline", TOUCH_44_TEXT)}
        onClick={() => fn(item)}
      >
        {label}
      </button>
    ) : null
  const queueButtons = item.queued
    ? [
        queueAction(actions?.queueSendNow, "Send now"),
        queueAction(actions?.queueEdit, "Edit"),
        queueAction(actions?.queueCancel, "Cancel"),
      ].filter(Boolean)
    : []
  const queueButtonsSpan =
    queueButtons.length > 0 ? (
      <span className="inline-flex items-center gap-2 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {queueButtons}
      </span>
    ) : null
  let status: ReactNode = null
  if (item.truncated) {
    status = <PreviewNotice />
  } else if (item.failed && item.deliveryUnknown) {
    status = <PiDeliveryReview key={item.cid ?? item.key} onSend={retry ? () => retry(item) : undefined} />
  } else if (item.failed) {
    status = (
      <span className={T_ERROR} title={actions ? item.failed : undefined}>
        Failed to send ·{" "}
        <InlineLink className={cn("text-inherit underline underline-offset-2", TOUCH_44_TEXT)} onClick={retry ? () => retry(item) : undefined}>
          Retry
        </InlineLink>
      </span>
    )
  } else if (item.outbox) {
    status = <span className={T_SECONDARY}>{item.awaiting ? "Queued on device · waiting" : "Will send on reconnect"}</span>
  } else if (item.status === "awaiting" || item.status === "echoed") {
    // A workstation echo can precede insertion (or fail afterwards).
    // Keep the pending state visible until the matching receipt.
    status = (
      <span className={cn("inline-flex items-center gap-2", T_SECONDARY)}>
        <span>{item.queued ? "Queued on device · waiting for pi" : "Waiting for Pi to confirm receipt"}</span>
        {queueButtonsSpan}
      </span>
    )
  } else if (item.queued) {
    // F4: a queued prompt used to sit here as a dead "sending" bubble. It
    // now says it is queued and carries its own actions -- revealed on
    // hover / focus on fine pointers, always visible on touch.
    status = (
      <span className={cn("inline-flex items-center gap-2", T_SECONDARY)}>
        <span>Queued</span>
        {queueButtonsSpan}
      </span>
    )
  } else if (item.status === "sending") {
    status = <span className={T_SECONDARY}>Sending…</span>
  }
  return (
    <div data-pi-part="user-turn" className="group" data-status={item.failed ? "failed" : item.outbox ? "outbox" : item.queued ? "queued" : item.status}>
      {/* 12px below card (16px above card collapses with 24px turn gap): turn content hugs its own prompt */}
      <UserMessage variant="card" align="right" className={cn("max-w-[85%]", status != null ? "mb-1" : "mb-(--cw-space-3)")}>
        <div className={cn(remote && "pr-5")}>
          {item.text && <div className="whitespace-pre-wrap">{item.text}</div>}
          {item.images.length > 0 && (
            <div className={cn(item.text && "mt-2", "mb-1")}>
              <PiImageGrid
                images={item.images}
                height={imageHeight}
                onOpen={onOpenImage ? (index, el) => onOpenImage(item.images, index, el) : undefined}
              />
            </div>
          )}
        </div>
        {/* Vertically centered on the first line of text (8px top padding + (lineHeight - 13) / 2 ~ 12) */}
        {remote && (
          <Smartphone
            aria-label="Sent from web"
            size={13}
            strokeWidth={1.5}
            className="absolute top-3 right-3 text-(--cw-text-3)"
          />
        )}
      </UserMessage>
      {status != null && (
        <div className="mb-(--cw-space-3) flex justify-end px-1 text-(length:--cw-text-sm) leading-(--cw-leading-sm)">{status}</div>
      )}
    </div>
  )
}

/** Kept outside the excerpt so it can never become part of a retry or quotation. */
export function PreviewNotice({ live }: { live?: boolean }) {
  return (
    <span data-pi-part="partial-message" className={T_SECONDARY}>
      {live
        ? t("This live preview is shortened. The latest text will keep appearing here.")
        : t("Only part of this message is shown. Open the original in Pi on your computer.")}
    </span>
  )
}

/* ------------------------------------------------------------------ Reply actions row */

/* ChatGPT-style rounded reply action icons (24×24 outline, stroke inherits GhostIconButton / override). */
function GptCopyIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="3" />
      <path d="M5.5 15.5H5A2.5 2.5 0 0 1 2.5 13V5A2.5 2.5 0 0 1 5 2.5h8A2.5 2.5 0 0 1 15.5 5v.5" />
    </svg>
  )
}

function GptForkIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="18" cy="5.5" r="2.5" />
      <circle cx="6" cy="12" r="2.5" />
      <circle cx="18" cy="18.5" r="2.5" />
      <path d="M8.3 10.7 15.7 6.8" />
      <path d="M8.3 13.3 15.7 17.2" />
    </svg>
  )
}

function GptRegenerateIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.5" />
      <path d="M20 3.8v4.7h-4.7" />
    </svg>
  )
}

function GptMoreIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden>
      <circle cx="12" cy="5.5" r="1.75" />
      <circle cx="12" cy="12" r="1.75" />
      <circle cx="12" cy="18.5" r="1.75" />
    </svg>
  )
}

/**
 * Reply actions row (PiReplyActions; compose from kit: GhostIconButton; modeled after ChatGPT mobile):
 * Copy / Fork / ↻ Regenerate (last reply only) / More + muted relative time.
 * On phone, always visible only on the last item of a turn (fix U-11); generous hit targets (§4.4).
 */
/** Compact mobile tap target for reply footer icons: generous vertical reach without overlapping neighbors. */
const REPLY_TOUCH =
  "relative size-8 rounded-full [&>svg]:size-[19px] [&>svg]:[stroke-width:1.9] after:absolute after:top-1/2 after:left-1/2 after:h-11 after:w-9 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"

export function PiReplyActions({
  meta,
  retry = true,
  copied: copiedProp,
  variant,
  item,
}: {
  meta: string
  retry?: boolean
  copied?: boolean
  variant: "desktop" | "phone"
  /** Interactive (P5.4): which reply this row belongs to (for copy action) */
  item?: PiAssistantItem
}) {
  const phone = variant === "phone"
  const isStatic = usePiStatic()
  const fixed = useFixedNow()
  const end = !isStatic && fixed == null && item ? itemEndOf(item) : undefined
  const btn = cn(phone && REPLY_TOUCH, "text-(--cw-text-3)")
  const actions = usePiTranscriptActions()
  // Keep checkmark visible for 1.2s after copying (same as code block copy button)
  const [copiedNow, setCopiedNow] = useState(false)
  const [forking, setForking] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copied = copiedProp || copiedNow
  const copyReply = actions?.copyReply
  const onCopy =
    copyReply && item
      ? () => {
          void copyReply(item).then((ok) => {
            if (!ok) return
            hapticSuccess()
            setCopiedNow(true)
            window.clearTimeout(timer.current)
            timer.current = window.setTimeout(() => setCopiedNow(false), PI_COPIED_MS)
          })
        }
      : undefined
  const regenerate = actions?.regenerate
  const onRegenerate = regenerate
    ? () => {
        hapticSelection()
        regenerate()
      }
    : undefined
  const forkReply = actions?.forkReply
  const onFork =
    !isStatic && forkReply && item
      ? () => {
          if (forking) return
          hapticSelection()
          setForking(true)
          void Promise.resolve(forkReply(item)).finally(() => setForking(false))
        }
      : undefined
  // Desktop: show actions on earlier turns only on hover/focus (last turn stays visible; always visible on touch devices)
  const onHover = !phone && !retry
  return (
    <div
      data-pi-part="reply-actions"
      className={cn(
        // Pull left edge in so the Copy icon aligns cleanly with prose left edge
        "mr-(--stream-inset) flex items-center gap-1",
        phone ? "ml-[calc(var(--stream-inset)_-_6px)]" : "ml-[calc(var(--stream-inset)_-_3px)]",
        onHover
          ? // Hidden row does not expand turn spacing: -18px bottom margin collapses with next turn's 24px to 6px, so prose-to-next-card is 6 + 20 + 6 = 32
            cn(
              "mt-(--cw-space-1-5) -mb-[18px] opacity-0 transition-opacity duration-(--pi-motion-in) group-hover/turn:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100",
              (copied || forking) && "opacity-100",
            )
          : "my-(--cw-space-1-5)",
      )}
    >
      <div className={cn("flex shrink-0 items-center", phone ? "gap-1" : "gap-1")}>
        <GhostIconButton
          size={phone ? "md" : "sm"}
          data-cw-id="pi-reply-copy"
          data-copied={copied ? "true" : undefined}
          label={copied ? "Copied" : "Copy reply"}
          title={copied ? "Copied" : "Copy reply"}
          icon={copied ? <Check /> : <GptCopyIcon />}
          className={cn(btn, copied && "text-(--cw-green) hover:text-(--cw-green)")}
          onClick={onCopy}
        />
        {onFork && (
          <GhostIconButton
            size={phone ? "md" : "sm"}
            data-cw-id="pi-reply-fork"
            label="Fork"
            title="Fork conversation from this reply"
            icon={<GptForkIcon />}
            disabled={forking}
            className={cn(btn, forking && "opacity-50")}
            onClick={onFork}
          />
        )}
        {retry && <GhostIconButton size={phone ? "md" : "sm"} label="Regenerate" icon={<GptRegenerateIcon />} className={btn} onClick={onRegenerate} />}
        {isStatic && <GhostIconButton size={phone ? "md" : "sm"} label="More" icon={<GptMoreIcon />} className={btn} />}
      </div>
      {meta ? <ReplyTime end={end} initial={meta} phone={phone} /> : null}
    </div>
  )
}

/** Only the visible labels whose age actually changed need to render.
 * Gallery and static views retain their fixed timestamp. */
function ReplyTime({ end, initial, phone }: { end?: number; initial: string; phone: boolean }) {
  const node = useRef<HTMLTimeElement>(null)
  const subscribe = useCallback((notify: () => void) => {
    if (!node.current || !end) return () => {}
    return watchVisibleClock(node.current, now => nextReplyTime(end, now), notify)
  }, [end])
  const label = useSyncExternalStore(subscribe, () => end ? piAgoEn(end, Date.now()) : initial, () => initial)
  const stamp = end && Math.abs(end) <= 8.64e15 ? new Date(end).toISOString() : undefined
  return (
    <time
      ref={node}
      dateTime={stamp}
      className={cn(phone ? "ml-0.5" : "ml-1.5", "pi-tabular truncate text-(length:--cw-text-sm) leading-(--cw-leading-sm)", T_SECONDARY)}
    >
      {label}
    </time>
  )
}
