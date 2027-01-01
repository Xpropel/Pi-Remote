import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react"
import { hapticSelection } from "@/platform/haptics"
import type { PiSidebarSession } from "../sidebar/types.ts"
import { IconArchive, IconChevronRight, IconEdit, IconMore, IconPin, IconTrash, IconUnarchive } from "./icons"
import { t, tpl } from "../../i18n/index.ts"
import { useMobileLayer } from "./layers"

const VIEWPORT_MARGIN = 16
const ANCHOR_GAP = 6
const DOCK_SPACE = 84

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
  const dismiss = useEffectEvent(onClose)
  useMobileLayer(true, onClose)

  useEffect(() => {
    window.getSelection?.()?.removeAllRanges()
    const opener = cardRef.current?.closest("[data-pi-mobile]")?.querySelector<HTMLElement>("[data-pi-row-key][data-menu-open]")
    const previous = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
    let revealOpener = false
    firstRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        // The keyboard cursor may have been outside the viewport when
        // Shift+F10 opened the card. Escape should reveal that row.
        revealOpener = true
        dismiss()
        return
      }
      const card = cardRef.current
      if (event.key !== "Tab" || !card) return
      const first = firstRef.current
      const last = Array.from(card.querySelectorAll<HTMLButtonElement>("button:enabled")).at(-1)
      if (card.contains(document.activeElement) && document.activeElement !== (event.shiftKey ? first : last)) return
      event.preventDefault()
      const next = event.shiftKey ? last : first
      next?.focus()
    }
    // The card may sit above the drawer, which has its own Escape and Tab
    // handlers. A live reply must not reset this dialog's focus to Pin.
    document.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("keydown", onKey, true)
      if (document.activeElement === document.body) previous?.focus({ preventScroll: !revealOpener })
    }
  }, [])

  useLayoutEffect(() => {
    const cardEl = cardRef.current
    const layer = cardEl?.parentElement
    if (!cardEl || !layer) return
    const place = () => {
      // offset* ignores the card's scale animation. Use the host bounds so
      // changing orientation or entering split screen cannot hide actions.
      const width = cardEl.offsetWidth
      const height = cardEl.offsetHeight
      const bounds = layer.getBoundingClientRect()
      const above = anchorRect ? anchorRect.top - bounds.top - VIEWPORT_MARGIN : 0
      const below = anchorRect ? bounds.bottom - anchorRect.bottom - VIEWPORT_MARGIN - DOCK_SPACE : 0
      const flip = below < height + ANCHOR_GAP && above > below
      const left = anchorRect ? anchorRect.left - bounds.left + 4 : (bounds.width - width) / 2
      const top = !anchorRect ? (bounds.height - height) / 2 : flip
        ? anchorRect.top - bounds.top - height - ANCHOR_GAP
        : anchorRect.bottom - bounds.top + ANCHOR_GAP
      const clamp = (value: number, space: number) =>
        Math.round(Math.max(VIEWPORT_MARGIN, Math.min(value, space - VIEWPORT_MARGIN))) + "px"
      cardEl.style.left = clamp(left, bounds.width - width)
      cardEl.style.top = clamp(top, bounds.height - height)
      cardEl.style.transformOrigin = !anchorRect ? "center center" : flip ? "bottom left" : "top left"
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(cardEl)
    observer.observe(layer)
    return () => observer.disconnect()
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
