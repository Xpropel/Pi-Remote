import "./olderSessions.css"
import { t } from "../../../i18n/index.ts"
import type { PiSidebarActions, PiSidebarData } from "../types.ts"
import { ChevronDownIcon } from "./icons"

/** Device-wide paging is independent of a folder's local “More” control.
 * Keep the query, selected session and drawer open while the next page arrives. */
export function OlderSessions({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  const { sessionPage, selectedDeviceId } = data
  if (!selectedDeviceId || !sessionPage?.hasMore || !actions.loadMoreSessions) return null
  return (
    <button
      type="button"
      className="pi-older-sessions"
      data-load-older-sessions=""
      disabled={sessionPage.loading || !data.online}
      aria-busy={sessionPage.loading}
      onClick={() => actions.loadMoreSessions?.(selectedDeviceId)}
    >
      <ChevronDownIcon size={14} />
      <span>{sessionPage.loading ? t("Loading sessions…") : t("Load older sessions")}</span>
      <span className="pi-older-count" aria-live="polite">{sessionPage.loaded} / {sessionPage.total}</span>
    </button>
  )
}
