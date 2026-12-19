import { useEffect, useRef } from "react"
import type { PiSidebarSession } from "../sidebar/types.ts"
import { IconArchive, IconClose, IconMore, IconPin, IconUnarchive } from "./icons"
import { t, tpl } from "../../i18n/index.ts"

/**
 * P11-MOB-09 long-press preview card (shared across both modes): width min(320, vw - 48), title/repo/path/time · device + pin/archive (unpin/unarchive when active)
 * + "More" (full session menu) when host provides onMore.
 */
export function LongPressCard({
  session,
  onPin,
  onArchive,
  onMore,
  onClose,
}: {
  session: PiSidebarSession
  onPin: (sessionKey: string) => void
  onArchive: (sessionKey: string) => void
  onMore?: () => void
  onClose: () => void
}) {
  const firstRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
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
  const where = [session.dateTimeLabel, session.deviceName].filter(Boolean).join(" · ")
  return (
    <div className="pm-card-layer" role="presentation" onPointerDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className="pm-longpress-card" role="dialog" aria-modal="true" aria-label={tpl`${session.title} session actions`} data-pi-mobile-surface="P11-MOB-09">
        <div className="pm-longpress-head">
          <span className="pm-longpress-title">{session.title}</span>
          <button type="button" className="pm-icon-btn pm-icon-btn-sm" aria-label={t("Close")} onClick={onClose}>
            <IconClose size={16} />
          </button>
        </div>
        {session.repo ? (
          <p className="pm-longpress-line">
            <span className="pm-longpress-key">{t("Repository")}</span>
            <span className="pm-longpress-value">{session.repo}</span>
          </p>
        ) : null}
        {session.cwd ? (
          <p className="pm-longpress-line">
            <span className="pm-longpress-key">{t("Path")}</span>
            <span className="pm-longpress-value pm-mono">{session.cwd}</span>
          </p>
        ) : null}
        {/* D-3: full timestamp (session.dateTimeLabel) so same-title stored rows can be told apart here too. */}
        {where ? <p className="pm-longpress-sub">{where}</p> : null}
        <div className="pm-longpress-actions">
          <button ref={firstRef} type="button" className="pm-longpress-action" onClick={() => { onPin(session.key); onClose() }}>
            <IconPin size={18} />
            {session.pinned ? t("Unpin") : t("Pin")}
          </button>
          <button type="button" className="pm-longpress-action pm-longpress-archive" onClick={() => { onArchive(session.key); onClose() }}>
            {session.archived ? <IconUnarchive size={18} /> : <IconArchive size={18} />}
            {session.archived ? t("Unarchive") : t("Archive")}
          </button>
          {onMore ? (
            <button
              type="button"
              className="pm-longpress-action"
              aria-haspopup="dialog"
              onClick={() => {
                onClose()
                onMore()
              }}
            >
              <IconMore size={18} />{t("More")}</button>
          ) : null}
        </div>
      </div>
    </div>
  )
}
