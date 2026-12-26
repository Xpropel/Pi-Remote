import "./olderSessions.css"
import { t } from "../../../i18n/index.ts"
import type { PiSidebarActions, PiSidebarData } from "../types.ts"
import { CheckIcon, ChevronDownIcon, SearchIcon } from "./icons"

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

export function SearchOlderSessions({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  const state = data.search.older
  if (!state || !actions.searchOlderSessions) return null
  if (state === "done") {
    return (
      <p className="pi-older-finished" role="status">
        <CheckIcon size={14} />
        {t("Finished searching older sessions")}
      </p>
    )
  }
  const label = state === "loading" ? t("Searching older sessions…") :
    state === "error" ? t("Retry older session search") :
    state === "more" ? t("Continue searching") : t("Search older sessions")
  return (
    <button
      type="button"
      className="pi-older-sessions pi-older-search"
      data-search-older-sessions=""
      aria-label={label}
      disabled={state === "loading" || data.sessionPage?.loading || !data.online}
      aria-busy={state === "loading"}
      onClick={actions.searchOlderSessions}
    >
      <SearchIcon size={15} />
      <span aria-live="polite">
        {label}
        <small>{t("Titles, folders and unencrypted previews")}</small>
      </span>
    </button>
  )
}
