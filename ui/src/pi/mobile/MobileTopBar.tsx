import type { ReactNode } from "react"
import { hapticSelection } from "@/platform/haptics"
import { IconBack, IconHome, IconSearch, IconSettings, IconSidebar } from "./icons"
import { t, tpl } from "../../i18n/index.ts"

export type MobileTopBarVariant = "home" | "chat" | "page"

/**
 * P11-MOB-01 top bar (shared by both modes, 54px): list home = Pi-Remote + search/settings;
 * drawer chat page = sidebar button + session title; pushed / chat page = back + title.
 * attentionCount hangs on the left button (other sessions waiting for you, matching legacy mobile top bar "‹ 3").
 * Chat page tags data-pi-topbar="phone-chat" (same marker as PiTopBar): composer overlays compute available height from its bottom edge.
 */
export function MobileTopBar({
  variant = "home",
  title,
  subtitle,
  titleBadge,
  attentionCount = 0,
  onTitleClick,
  onOpenDrawer,
  onBack,
  onSearch,
  onOpenSettings,
  actions,
}: {
  variant?: MobileTopBarVariant
  title?: ReactNode
  subtitle?: string
  /** Small icon after the title; stays visible when the title is truncated */
  titleBadge?: ReactNode
  attentionCount?: number
  /** Click title (chat page: session info); title is plain text when omitted */
  onTitleClick?: () => void
  onOpenDrawer?: () => void
  onBack?: () => void
  onSearch?: () => void
  onOpenSettings?: () => void
  actions?: ReactNode
}) {
  const count = attentionCount > 0 ? attentionCount : 0
  const countBadge = count ? (
    <span className="pm-topbar-count pi-tabular" aria-hidden>
      {count}
    </span>
  ) : null
  const titleText = <span className={variant === "chat" ? "pm-topbar-title pm-topbar-title-chat" : "pm-topbar-title"}>{title}</span>
  const heading = (
    <>
      {titleBadge ? (
        <span className="pm-topbar-title-row">
          {titleText}
          {titleBadge}
        </span>
      ) : (
        titleText
      )}
      {subtitle ? <span className="pm-topbar-sub">{subtitle}</span> : null}
    </>
  )
  return (
    <header
      className="pm-topbar"
      data-pi-mobile-surface="P11-MOB-01"
      data-variant={variant}
      data-pi-topbar={variant === "chat" ? "phone-chat" : variant === "page" ? "phone-page" : undefined}
    >
      {variant === "home" ? (
        <span className="pm-topbar-title">Pi-Remote</span>
      ) : (
        <>
          {onBack ? (
            <button
              type="button"
              className={count ? "pm-icon-btn pm-icon-btn-count" : "pm-icon-btn"}
              aria-label={
                variant === "chat"
                  ? count
                    ? tpl`Home, ${count} sessions need attention`
                    : t("Home")
                  : count
                    ? tpl`Back, ${count} sessions need attention`
                    : t("Back")
              }
              onClick={() => {
                hapticSelection()
                onBack()
              }}
            >
              {variant === "chat" ? <IconHome size={21} /> : <IconBack size={20} />}
              {countBadge}
            </button>
          ) : onOpenDrawer ? (
            <button
              type="button"
              className={count ? "pm-icon-btn pm-icon-btn-count" : "pm-icon-btn"}
              aria-label={count ? tpl`Open sidebar, ${count} sessions need attention` : t("Open sidebar")}
              onClick={() => {
                hapticSelection()
                onOpenDrawer()
              }}
            >
              <IconSidebar size={20} />
              {countBadge}
            </button>
          ) : (
            <span className="pm-topbar-backspace" aria-hidden />
          )}
          {onTitleClick ? (
            <button
              type="button"
              className="pm-topbar-heading pm-topbar-heading-btn"
              onClick={() => {
                hapticSelection()
                onTitleClick()
              }}
            >
              {heading}
            </button>
          ) : (
            <span className="pm-topbar-heading">{heading}</span>
          )}
        </>
      )}
      <span className="pm-topbar-actions">
        {actions}
        {onSearch ? (
          <button
            type="button"
            className="pm-icon-btn"
            aria-label={t("Search")}
            onClick={() => {
              hapticSelection()
              onSearch()
            }}
          >
            <IconSearch size={20} />
          </button>
        ) : null}
        {onOpenSettings ? (
          <button
            type="button"
            className="pm-icon-btn"
            aria-label={t("Settings")}
            onClick={() => {
              hapticSelection()
              onOpenSettings()
            }}
          >
            <IconSettings size={20} />
          </button>
        ) : null}
      </span>
    </header>
  )
}
