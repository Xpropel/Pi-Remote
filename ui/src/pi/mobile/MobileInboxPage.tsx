import { IconClose } from "./icons"
import { usePiPrivacy } from "../headless/privacyContext.ts"
import { MobileTopBar } from "./MobileTopBar"
import type { PiSidebarStyle, PiSidebarTheme } from "../sidebar/types.ts"
import { t, tpl } from "../../i18n/index.ts"

export type MobileInboxKind = "waiting" | "error" | "done"

export interface MobileInboxRow {
  key: string
  title: string
  /** Status line (prefixed with workspace name, built by shared inboxViewOf model) */
  detail: string
  timeLabel: string
  onOpen: () => void
  /** Confirm action answerable inline (only confirm items marked answerable by ledger) */
  confirm?: { busy: boolean; allowLabel: string; denyLabel: string; onAllow: () => void; onDeny: () => void }
  /** Errors / unread done items can be dismissed; awaiting-answer items cannot (ledger refuses too) */
  onDismiss?: () => void
}

export interface MobileInboxGroup {
  kind: MobileInboxKind
  label: string
  rows: MobileInboxRow[]
}

/**
 * Pending inbox pushed page (phone layout): 54px top bar "< Pending" + grouped two-line rows (same as search results),
 * trailing dismiss button / inline "Deny / Allow" row below confirms all use 44px touch targets; constrained and centered on wide phone layout.
 */
export function MobileInboxPage({
  style,
  theme,
  groups,
  onBack,
}: {
  style: PiSidebarStyle
  theme: PiSidebarTheme
  groups: MobileInboxGroup[]
  onBack: () => void
}) {
  const privacy = usePiPrivacy()
  const total = groups.reduce((count, group) => count + group.rows.length, 0)
  return (
    <div
      className="pi-mobile pm-mobile-shell"
      data-pi-sidebar=""
      data-pi-mobile=""
      data-pi-sidebar-style={style}
      data-pi-theme={theme}
    >
      <div className="pm-list-page pm-inbox-page" data-pi-inbox="">
        <MobileTopBar variant="page" title={t("Pending")} subtitle={total > 0 ? tpl`${total} items` : undefined} onBack={onBack} />
        <div className="pm-inbox-scroll">
          {total === 0 ? (
            <div className="pm-empty">
              <p className="pm-empty-title">{t("Nothing waiting for you")}</p>
              <p className="pm-empty-hint">{t("Questions, errors, and unread completions in sessions are collected here.")}</p>
            </div>
          ) : (
            groups.map((group) =>
              group.rows.length > 0 ? (
                <section key={group.kind} className="pm-inbox-group" aria-labelledby={`pm-inbox-${group.kind}`}>
                  <h2 id={`pm-inbox-${group.kind}`} className="pm-inbox-head">
                    <span className="pm-inbox-dot" data-kind={group.kind} aria-hidden />
                    {group.label}
                    <span className="pm-inbox-count">{group.rows.length}</span>
                  </h2>
                  {group.rows.map((row) => (
                    <div key={row.key} className="pm-inbox-row">
                      <div className="pm-inbox-line" data-dismissible={row.onDismiss ? "" : undefined}>
                        <button type="button" className="pm-inbox-open" onClick={row.onOpen}>
                          <span className="pm-search-row-main">
                            <span className="pm-search-row-title">{row.title}</span>
                            <span className="pm-search-row-summary">{row.detail}</span>
                          </span>
                          <span className="pm-search-row-time">{row.timeLabel}</span>
                        </button>
                        {row.onDismiss ? (
                          <button type="button" className="pm-icon-btn pm-inbox-dismiss" aria-label={tpl`Clear: ${row.title}`} title={t("Clear")} onClick={row.onDismiss}>
                            <IconClose size={16} />
                          </button>
                        ) : null}
                      </div>
                      {row.confirm && privacy ? (
                        <div className="pm-inbox-actions">{t("Open the session to review this request.")}</div>
                      ) : row.confirm ? (
                        <div className="pm-inbox-actions">
                          <button type="button" className="pm-inbox-btn" disabled={row.confirm.busy} onClick={row.confirm.onDeny}>
                            {row.confirm.denyLabel}
                          </button>
                          <button type="button" className="pm-inbox-btn" data-primary="" disabled={row.confirm.busy} onClick={row.confirm.onAllow}>
                            {row.confirm.allowLabel}
                          </button>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </section>
              ) : null,
            )
          )}
        </div>
      </div>
    </div>
  )
}
