import type { ReactNode } from "react"
import { BackIcon, ForwardIcon, PanelIcon, SearchIcon } from "./icons"
import { t, tpl } from "../../../i18n/index.ts"

/** P11-SIDE-01 tool row (44px, aligned with main top bar): collapse/search + (slots) -> right-aligned back/forward (only when supplied); no traffic lights. */
export function SidebarToolRow({
  collapsed,
  hideSearch = false,
  collapseShortcut,
  onCollapse,
  onSearch,
  onBack,
  onForward,
  endSlot,
}: {
  collapsed: boolean
  /** When the persistent sidebar search box is enabled, hide the duplicate magnifier button here. */
  hideSearch?: boolean
  /** Display string for collapse shortcut (e.g. ⌘B), tooltip only */
  collapseShortcut?: string
  onCollapse?: () => void
  onSearch?: () => void
  onBack?: () => void
  onForward?: () => void
  endSlot?: ReactNode
}) {
  const collapseLabel = collapsed ? t("Expand sidebar") : t("Collapse sidebar")
  return (
    <div className="sb-toolrow" data-p11-surface="P11-SIDE-01">
      <button
        type="button"
        className="sb-iconbtn sb-iconbtn-weak"
        data-sb-collapse=""
        aria-label={collapseLabel}
        title={collapseShortcut ? tpl`${collapseLabel} (${collapseShortcut})` : collapseLabel}
        onClick={onCollapse}
      >
        <PanelIcon size={16} />
      </button>
      {collapsed || hideSearch ? null : (
        <button type="button" className="sb-iconbtn sb-iconbtn-weak" aria-label={t("Search sessions")} title={t("Search sessions")} onClick={onSearch}>
          <SearchIcon size={16} />
        </button>
      )}
      <span className="sb-toolrow-spacer" />
      {endSlot}
      {collapsed || !onBack ? null : (
        <button type="button" className="sb-iconbtn sb-iconbtn-weak" aria-label={t("Back")} title={t("Back")} onClick={onBack}>
          <BackIcon size={16} />
        </button>
      )}
      {collapsed || !onForward ? null : (
        <button type="button" className="sb-iconbtn sb-iconbtn-weak" aria-label={t("Forward")} title={t("Forward")} onClick={onForward}>
          <ForwardIcon size={16} />
        </button>
      )}
    </div>
  )
}
