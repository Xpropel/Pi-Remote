import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react"
import { hapticSelection } from "@/platform/haptics"
import type { PiSidebarSession } from "../sidebar/types.ts"
import { IconArchive, IconChevronRight, IconEdit, IconMore, IconPin, IconTrash, IconUnarchive } from "./icons"
import { t, tpl } from "../../i18n/index.ts"

const VIEWPORT_MARGIN = 16
const ANCHOR_GAP = 6

/**
 * P11-MOB-09 long-press floating context popover (ChatGPT mobile style):
 * compact rounded card anchored near the pressed row, subtle timestamp header,
 * crisp vertical outline-icon actions (Pin, Rename, Archive, More, Delete).
 */
export function LongPressCard({
  session,
  anchorRect,
  onPin,
  onArchive,
  onRename,
  onDelete,
  onMore,
  onClose,
}: {
  session: PiSidebarSession
  anchorRect?: DOMRect | null
  onPin: (sessionKey: string) => void
  onArchive: (sessionKey: string) => void
  onRename?: () => void
  onDelete?: () => void
  onMore?: () => void
  onClose: () => void
}) {
  const cardRef = useRef<HTMLDivElement>(null)
  const firstRef = useRef<HTMLButtonElement>(null)
  const [pos, setPos] = useState<CSSProperties | undefined>(undefined)

  useEffect(() => {
    window.getSelection?.()?.removeAllRanges()
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    firstRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        onClose()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("keydown", onKey)
      previous?.focus?.()
    }
  }, [onClose])

  useLayoutEffect(() => {
    const cardEl = cardRef.current
    if (!cardEl || typeof window === "undefined") return
    const card = cardEl.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    if (!anchorRect) {
      setPos({
        left: `${Math.round(Math.max(VIEWPORT_MARGIN, (vw - card.width) / 2))}px`,
        top: `${Math.round(Math.max(VIEWPORT_MARGIN, (vh - card.height) / 2))}px`,
        transformOrigin: "center center",
      })
      return
    }
    const left = Math.max(VIEWPORT_MARGIN, Math.min(anchorRect.left + 4, vw - card.width - VIEWPORT_MARGIN))
    const spaceBelow = vh - anchorRect.bottom - VIEWPORT_MARGIN - 84
    const spaceAbove = anchorRect.top - VIEWPORT_MARGIN
    const flipUp = spaceBelow < card.height + ANCHOR_GAP && spaceAbove > spaceBelow
    const top = flipUp
      ? Math.max(VIEWPORT_MARGIN, anchorRect.top - card.height - ANCHOR_GAP)
      : Math.min(anchorRect.bottom + ANCHOR_GAP, vh - card.height - VIEWPORT_MARGIN)
    setPos({
      left: `${Math.round(left)}px`,
      top: `${Math.round(Math.max(VIEWPORT_MARGIN, top))}px`,
      transformOrigin: flipUp ? "bottom left" : "top left",
    })
  }, [anchorRect])

  const metaLine = session.dateTimeLabel || session.timeLabel || session.deviceName || ""
  const run = (fn: () => void) => {
    hapticSelection()
    onClose()
    fn()
  }

  return (
    <div
      className="pm-card-layer"
      role="presentation"
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={cardRef}
        className="pm-longpress-card"
        style={pos}
        role="dialog"
        aria-modal="true"
        aria-label={tpl`${session.title} session actions`}
        data-pi-mobile-surface="P11-MOB-09"
      >
        {metaLine ? <div className="pm-longpress-meta">{metaLine}</div> : null}
        <div className="pm-longpress-actions">
          <button ref={firstRef} type="button" className="pm-longpress-action" onClick={() => run(() => onPin(session.key))}>
            <IconPin size={20} className="pm-longpress-icon" />
            <span className="pm-longpress-label">{session.pinned ? t("Unpin") : t("Pin")}</span>
          </button>
          {onRename ? (
            <button type="button" className="pm-longpress-action" onClick={() => run(onRename)}>
              <IconEdit size={20} className="pm-longpress-icon" />
              <span className="pm-longpress-label">{t("Rename")}</span>
            </button>
          ) : null}
          <button type="button" className="pm-longpress-action" onClick={() => run(() => onArchive(session.key))}>
            {session.archived ? (
              <IconUnarchive size={20} className="pm-longpress-icon" />
            ) : (
              <IconArchive size={20} className="pm-longpress-icon" />
            )}
            <span className="pm-longpress-label">{session.archived ? t("Unarchive") : t("Archive")}</span>
          </button>
          {onMore ? (
            <button type="button" className="pm-longpress-action" aria-haspopup="dialog" onClick={() => run(onMore)}>
              <IconMore size={20} className="pm-longpress-icon" />
              <span className="pm-longpress-label">{t("More actions")}</span>
              <IconChevronRight size={17} className="pm-longpress-chevron" />
            </button>
          ) : null}
          {onDelete ? (
            <button type="button" className="pm-longpress-action pm-longpress-danger" onClick={() => run(onDelete)}>
              <IconTrash size={20} className="pm-longpress-icon" />
              <span className="pm-longpress-label">{t("Delete")}</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
