import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react"
import { cn } from "@/lib/utils"

export interface ChatColumnThumb {
  /** Thumb top edge relative to top of conversation area (CSS px) */
  top: number
  /** Thumb height (CSS px) */
  height: number
}

export interface ChatColumnProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /**
   * centered: right pane closed, column centered with max width in main area (--cw-content-max-w; #1 #3 #6 #7 #9 #21);
   * pane: narrow column when right pane is open, 16px horizontal padding only (#4 #5 #12 #14 #15 #25-#28);
   * coordinator: Projects coordinator conversation, no margin or prose inset (#23 #24), positioned by the screen.
   */
  layout?: "centered" | "pane" | "coordinator"
  children?: ReactNode
  /** Sticky header: first user message (#1 #5 #28), TodoProgressCard (#12); prose scrolls underneath */
  header?: ReactNode
  /** Row floating at bottom of stream above composer: ActionPillRow, scroll-down button (#1 #3 #6 #7 #14 #21 #23 #25) */
  above?: ReactNode
  /** composer slot */
  footer?: ReactNode
  /** Bottom fade: true = 48px, number = fade length (CSS px), false = off */
  fade?: boolean | number
  /** Override centered max width (CSS px or CSS length) */
  maxWidth?: number | string
  /** Horizontal inset of agent prose relative to user message (default --cw-space-2 = 8; coordinator default 0) */
  inset?: number | string
  /** Initial scroll offset (CSS px) or "bottom"; used by static frames to reproduce prose scrolled under sticky bubble */
  scrollTop?: number | "bottom"
  /** Overlay thin scrollbar: true = live scroll calculation; object = static thumb (measured frame position) */
  scrollbar?: boolean | ChatColumnThumb
  /** Extra class on the content box (override vertical padding etc.) */
  contentClassName?: string
  /** Horizontal column gutter (CSS px or length), applied to scroller, above, and footer; default --cw-space-4 = 16 (none for coordinator; kit-requests pi b) */
  gutter?: number | string
  /** Top padding above first block (on content box without header, on header otherwise); default --cw-space-2-5 = 10 (#7 6.6, #9 7.1, #28 7.1; kit-requests ch2 #7, ch5 #17) */
  topInset?: number | string
}

/**
 * Conversation column: scrolling message stream + sticky header + floating above slot (pill row) + composer slot + fade + overlay scrollbar.
 * Root fills its parent (h-full); width/height come from the screen; transparent background inherits from the main area.
 * Native scrollbar is hidden and replaced with --cw-scrollbar-thumb / --cw-scrollbar-w (tokens.local.css, measured 8 source px gray bar in #1).
 */
export function ChatColumn({
  layout = "centered",
  children,
  header,
  above,
  footer,
  fade = true,
  maxWidth,
  inset,
  scrollTop,
  scrollbar,
  contentClassName,
  gutter: gutterProp,
  topInset,
  className,
  style,
  ...rest
}: ChatColumnProps) {
  const scrollerRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const liveThumb = useScrollThumb(scrollerRef, contentRef, scrollbar === true)
  useInitialScroll(scrollerRef, contentRef, scrollTop)

  const gutter = layout === "coordinator" && gutterProp === undefined ? undefined : "px-[var(--chat-gutter,var(--cw-space-4))]"
  const len = (v: number | string | undefined) => (typeof v === "number" ? `${v}px` : v)
  const box = cn("mx-auto w-full", layout === "centered" && maxWidth === undefined && "max-w-(--cw-content-max-w)")
  const boxStyle: CSSProperties | undefined = maxWidth !== undefined ? { maxWidth } : undefined
  const insetValue = inset ?? (layout === "coordinator" ? 0 : "var(--cw-space-2)")
  const fadeLen = fade === false ? null : fade === true ? "calc(var(--cw-space-8) + var(--cw-space-4))" : `${fade}px`
  // Mask controls opacity only: keep 15% visible at bottom edge (#1 "What was broken" ~35% opaque, #14 prose beside pill stays faintly visible)
  const mask = fadeLen ? `linear-gradient(to top, rgb(0 0 0 / 0.15), black ${fadeLen})` : undefined
  const thumb = typeof scrollbar === "object" ? scrollbar : liveThumb

  return (
    <div
      data-layout={layout}
      className={cn("relative flex h-full min-h-0 w-full flex-col", className)}
      style={{
        ["--stream-inset" as string]: typeof insetValue === "number" ? `${insetValue}px` : insetValue,
        ...(gutterProp !== undefined ? { ["--chat-gutter" as string]: len(gutterProp) } : null),
        ...(topInset !== undefined ? { ["--chat-top-inset" as string]: len(topInset) } : null),
        ...style,
      }}
      {...rest}
    >
      <div className="relative min-h-0 flex-1">
        <div
          ref={scrollerRef}
          data-cw-scroller=""
          className="absolute inset-0 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
        >
          <div className={gutter}>
            <div
              ref={contentRef}
              className={cn(
                box,
                "flow-root",
                header == null && "pt-[var(--chat-top-inset,var(--cw-space-2-5))]",
                above == null
                  ? "pb-(--cw-space-4)"
                  : "pb-[calc(var(--cw-pill-h)_+_var(--cw-space-2-5)_+_var(--cw-space-4))]",
                contentClassName,
              )}
              style={boxStyle}
            >
              {header != null && (
                <div className="sticky top-0 z-10 bg-(--cw-bg) pt-[var(--chat-top-inset,var(--cw-space-2-5))] [&>*]:mt-0">{header}</div>
              )}
              {children}
            </div>
          </div>
        </div>
        {above != null && (
          <div className={cn("pointer-events-none absolute inset-x-0 bottom-0", gutter)}>
            <div className={cn(box, "pb-(--cw-space-2-5) [&>*]:pointer-events-auto")} style={boxStyle}>
              {above}
            </div>
          </div>
        )}
        {thumb && (
          <div
            aria-hidden
            data-cw-part="scrollbar"
            className="pointer-events-none absolute right-(--cw-space-1) w-(--cw-scrollbar-w) rounded-full bg-(--cw-scrollbar-thumb)"
            style={{ top: thumb.top, height: thumb.height }}
          />
        )}
      </div>
      {footer != null && (
        <div className={cn("flex-none", gutter)}>
          <div className={cn(box, "pb-(--cw-space-4)")} style={boxStyle}>
            {footer}
          </div>
        </div>
      )}
    </div>
  )
}

/** Compute overlay thumb position from real scroll state; hidden when content fits */
function useScrollThumb(
  scrollerRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
): ChatColumnThumb | null {
  const [thumb, setThumb] = useState<ChatColumnThumb | null>(null)
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!enabled || !el) {
      setThumb(null)
      return
    }
    const update = () => {
      const { scrollTop, scrollHeight, clientHeight } = el
      if (scrollHeight <= clientHeight + 1) {
        setThumb(null)
        return
      }
      const height = Math.max(24, (clientHeight * clientHeight) / scrollHeight)
      const top = ((clientHeight - height) * scrollTop) / (scrollHeight - clientHeight)
      setThumb({ top, height })
    }
    update()
    el.addEventListener("scroll", update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    if (contentRef.current) ro.observe(contentRef.current)
    return () => {
      el.removeEventListener("scroll", update)
      ro.disconnect()
    }
  }, [enabled, scrollerRef, contentRef])
  return thumb
}

/** Set initial scroll position on first layout; "bottom" keeps sticking to bottom across content resizes (e.g. font load) */
function useInitialScroll(
  scrollerRef: RefObject<HTMLDivElement | null>,
  contentRef: RefObject<HTMLDivElement | null>,
  scrollTop: number | "bottom" | undefined,
) {
  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el || scrollTop === undefined) return
    const apply = () => {
      el.scrollTop = scrollTop === "bottom" ? el.scrollHeight : scrollTop
    }
    apply()
    const ro = new ResizeObserver(apply)
    if (contentRef.current) ro.observe(contentRef.current)
    // Re-apply only on content resize; stop forcing scroll after user manually scrolls
    const stop = () => ro.disconnect()
    el.addEventListener("wheel", stop, { passive: true, once: true })
    el.addEventListener("touchstart", stop, { passive: true, once: true })
    return () => {
      ro.disconnect()
      el.removeEventListener("wheel", stop)
      el.removeEventListener("touchstart", stop)
    }
  }, [scrollTop, scrollerRef, contentRef])
}
