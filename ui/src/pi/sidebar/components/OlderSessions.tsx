import "./olderSessions.css"
import { t } from "../../../i18n/index.ts"
import type { PiSidebarActions, PiSidebarData, PiSidebarSearchState } from "../types.ts"
import { CheckIcon, ChevronDownIcon, SearchIcon } from "./icons"

/** Device-wide paging is independent of a folder's local “More” control.
 * Keep the query, selected session and drawer open while the next page arrives. */
export function OlderSessions({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  const { sessionPage, selectedDeviceId } = data
  if (!selectedDeviceId || !sessionPage) return null
  if (sessionPage.error && actions.retrySessions) {
    return (
      <div className="pi-library-error" data-library-error="" role="status">
        <span>{sessionPage.error}</span>
        <button type="button" disabled={!data.online} onClick={() => actions.retrySessions?.(selectedDeviceId)}>
          {t("Retry")}
        </button>
      </div>
    )
  }
  if (!sessionPage.hasMore || !actions.loadMoreSessions) return null
  return (
    <button
      type="button"
      className="pi-older-sessions"
      data-load-older-sessions=""
      disabled={sessionPage.loadingMore || !data.online}
      aria-busy={sessionPage.loading}
      onClick={() => actions.loadMoreSessions?.(selectedDeviceId)}
    >
      <ChevronDownIcon size={14} />
      <span>{sessionPage.loadingMore ? t("Loading sessions…") : t("Load older sessions")}</span>
      <span className="pi-older-count" aria-live="polite">{sessionPage.loaded} / {sessionPage.total}</span>
    </button>
  )
}

type SearchToolsProps = Pick<PiSidebarSearchState, "older" | "body"> & {
  busy?: boolean
  onOlder?: () => void
  onContent?: () => void
}

/** An encrypted message search never starts a plaintext metadata lookup.
 * The optional relay action tells the user exactly where the term goes. */
export function SearchTools({ older, body, busy, onOlder, onContent }: SearchToolsProps) {
  if (!older && !body?.action) return null
  const label = older === "ready" ? t("Search older titles")
    : older === "error" ? t("Retry older session search")
    : older === "more" ? t("Continue searching") : null
  return (
    <div className="pi-search-tools">
      {body?.action && onContent && (
        <button type="button" className="pi-search-action" onClick={onContent} data-search-content="" data-phase={body.phase}>
          <SearchIcon size={15} />
          <span>{body.action}</span>
          <small>{body.deviceName}</small>
        </button>
      )}
      {older === "done" || older === "loading" || older === "limit" ? (
        <p className="pi-older-finished" role="status" aria-busy={older === "loading"}>
          {older === "done" ? <CheckIcon size={14} /> : null}
          {older === "done" ? t("Finished searching older sessions")
            : older === "limit" ? t("Only loaded titles are searched over 100 characters.")
            : t("Searching older sessions…")}
        </p>
      ) : null}
      {label && onOlder && (
        <button type="button" className="pi-search-action is-index" onClick={onOlder}
          data-search-older-sessions="" disabled={!!busy}>
          <span>{label}</span>
          {older === "ready" ? <small>{t("Sends the search term to your relay in plain text.")}</small> : null}
        </button>
      )}
    </div>
  )
}

export function SearchOlderSessions({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  return <SearchTools older={data.search.older} body={data.search.body} busy={data.sessionPage?.loading || !data.online}
    onOlder={actions.searchOlderSessions} onContent={actions.searchContent} />
}
