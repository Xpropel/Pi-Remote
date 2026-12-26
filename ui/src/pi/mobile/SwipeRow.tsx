import type { RowPosition } from "../sidebar/components/SessionRows.tsx"
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react"
import { hapticImpact } from "@/platform/haptics"
import type { PiSidebarSession } from "../sidebar/types.ts"
import { IconDot } from "./icons"
import { shouldSuppressPenSwipe } from "../../platform/android.ts"
import { t, tpl } from "../../i18n/index.ts"

const LONG_PRESS_MS = 480
const TAP_SLOP_PX = 8

/**
 * Mobile session list row (ChatGPT mobile UX):
 * zero left-swipe tray, full-capsule press highlight (`data-pressed` / `data-menu-open`),
 * and pointer-driven long-press (`LONG_PRESS_MS = 480`) anchoring the floating action popover.
 */
export function SwipeRow({
  session,
  position,
  onOpen,
  onLongPress,
  minimal = false,
  menuOpen = false,
}: {
  session: PiSidebarSession
  position?: RowPosition
  onOpen: (sessionKey: string) => void
  onPin?: (sessionKey: string) => void
  onArchive?: (sessionKey: string) => void
  onLongPress: (session: PiSidebarSession, anchorRect?: DOMRect) => void
  minimal?: boolean
  menuOpen?: boolean
}) {
  const [pressed, setPressed] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const pressOrigin = useRef<{ x: number; y: number } | null>(null)
  const longPress = useRef<number | null>(null)
  const clickSuppress = useRef(false)
  const longPressFired = useRef(false)
  const tone = session.status.tone
  const indicator = tone !== "idle" ? tone : session.unread ? "unread" : null
  const indicatorLabel =
    indicator === "waiting"
      ? t("Waiting for your response")
      : indicator === "error"
        ? t("Unread errors")
        : indicator === "unread"
          ? t("Unread completions")
          : indicator === "running"
            ? t("Running")
            : undefined

  useEffect(() => () => {
    if (longPress.current != null) window.clearTimeout(longPress.current)
  }, [])

  const cancelLongPress = () => {
    if (longPress.current != null) {
      window.clearTimeout(longPress.current)
      longPress.current = null
    }
  }
  const triggerLongPress = () => {
    window.getSelection?.()?.removeAllRanges()
    hapticImpact("medium")
    onLongPress(session, rowRef.current?.getBoundingClientRect())
  }
  const startLongPress = () => {
    cancelLongPress()
    longPress.current = window.setTimeout(() => {
      longPress.current = null
      clickSuppress.current = true
      longPressFired.current = true
      setPressed(false)
      triggerLongPress()
    }, LONG_PRESS_MS)
  }
  const endPress = (_event?: ReactPointerEvent<HTMLElement>) => {
    pressOrigin.current = null
    setPressed(false)
    cancelLongPress()
  }

  return (
    <div {...position} className="pm-swipe" data-pi-mobile-surface="P11-MOB-08">
      <div
        ref={rowRef}
        className={minimal ? "pm-swipe-row pm-swipe-row-minimal" : "pm-swipe-row"}
        data-pi-row-key={session.id}
        data-pressed={pressed ? "" : undefined}
        data-menu-open={menuOpen ? "" : undefined}
        onPointerDown={(event) => {
          if (event.pointerType === "mouse" && event.button !== 0) return
          if (shouldSuppressPenSwipe(event.pointerType)) return
          pressOrigin.current = { x: event.clientX, y: event.clientY }
          clickSuppress.current = false
          longPressFired.current = false
          setPressed(true)
          startLongPress()
        }}
        onPointerMove={(event) => {
          const origin = pressOrigin.current
          if (!origin) return
          if (Math.abs(event.clientX - origin.x) > TAP_SLOP_PX || Math.abs(event.clientY - origin.y) > TAP_SLOP_PX) {
            clickSuppress.current = true
            endPress(event)
          }
        }}
        onPointerUp={endPress}
        onPointerCancel={endPress}
        onPointerLeave={() => {
          setPressed(false)
          cancelLongPress()
        }}
        onClick={() => {
          endPress()
          if (clickSuppress.current) {
            clickSuppress.current = false
            return
          }
          onOpen(session.key)
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          if (longPressFired.current) {
            longPressFired.current = false
            return
          }
          endPress()
          triggerLongPress()
        }}
        role="button"
        tabIndex={0}
        aria-label={`${session.title}${session.dateTimeLabel ? ` · ${session.dateTimeLabel}` : ""}${session.summary ? tpl`: ${session.summary}` : ""}`}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            onOpen(session.key)
          }
          if (event.key === "F10" && event.shiftKey) {
            event.preventDefault()
            triggerLongPress()
          }
        }}
      >
        {minimal ? (
          <>
            <span className="pm-minimal-title">{session.title}</span>
            {indicator ? (
              <span className="pm-row-dot pm-minimal-dot" data-marker={indicator} role="img" aria-label={indicatorLabel} title={indicatorLabel}>
                <IconDot size={8} />
              </span>
            ) : null}
          </>
        ) : (
          <>
            <span className="pm-row-dot" data-marker={indicator ?? tone} aria-hidden>
              <IconDot size={8} />
            </span>
            <span className="pm-row-main">
              <span className="pm-row-line1">
                <span className="pm-row-title">{session.title}</span>
                {session.timeLabel ? <span className="pm-row-time" title={session.dateTimeLabel}>{session.timeLabel}</span> : null}
              </span>
              <span className="pm-row-line2">{session.summary || "\u00a0"}</span>
            </span>
          </>
        )}
      </div>
    </div>
  )
}
