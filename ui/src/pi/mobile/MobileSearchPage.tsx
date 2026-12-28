import { useSearchInput } from "../hooks/useSearchInput.ts"
import { useSearchWindow } from "../sidebar/components/useSearchWindow"
import { OlderSessions, SearchOlderSessions } from "../sidebar/components/OlderSessions"
import { useEffect, useMemo, useRef, useState } from "react"
import { SearchSnippet } from "@/components/pi/shared/SearchSnippet"
import { contentResultCount, searchSessions } from "@/shell/searchModel"
import type { PiSidebarSession } from "../sidebar/types.ts"
import { IconBack, IconClose, IconDot, IconSearch } from "./icons"
import type { PiMobileNavProps } from "./types.ts"
import { t, tpl } from "../../i18n/index.ts"

/** P11-MOB-11 full-screen search (opened from list home top bar or drawer header): filters as you type. Query is sent up via actions.setSearchQuery.
 *  Session results follow host-supplied data.search.results (matching desktop: searchSessions on title / cwd / firstMessage in group order), falling back to local searchSessions.
 *  A-3: when host supplies data.search.body, adds a "Body matches · <device>" section below local results (hits invoke actions.selectBodyHit);
 *  message search starts only on explicit request. */
export function MobileSearchPage({ data, actions, onOpenSession }: PiMobileNavProps) {
  const [localQuery, setLocalQuery] = useState(data.search.query)
  const query = actions.setSearchQuery ? data.search.query : localQuery
  const sessions = useMemo(() => {
    const all: PiSidebarSession[] = data.groups.flatMap((group) => group.sessions)
    if (!query.trim()) return all
    const results = data.search.results
    if (!results) return searchSessions(all, query)
    const byKey = new Map(all.map((session) => [session.key, session]))
    return results.flatMap((result) => (result.kind === "session" ? (byKey.get(result.id) ?? []) : []))
  }, [data.groups, data.search.results, query])
  const windowed = useSearchWindow(sessions, query, data.selectedDeviceId)
  const inputRef = useRef<HTMLInputElement>(null)
  const setQuery = (next: string) => {
    setLocalQuery(next)
    actions.setSearchQuery?.(next)
  }
  const input = useSearchInput(query, setQuery)
  const close = () => actions.closeSearch()
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault()
        actions.closeSearch()
      }
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [actions])
  return (
    <div className="pm-search-page" data-pi-mobile-surface="P11-MOB-11">
      <header className="pm-topbar pm-search-bar">
        <button type="button" className="pm-icon-btn" aria-label={t("Close search")} onClick={close}>
          <IconBack size={20} />
        </button>
        <label className="pm-search-field">
          <IconSearch size={17} />
          <input
            ref={inputRef}
            autoFocus
            type="search"
            enterKeyHint="search"
            className="pm-search-input"
            placeholder={t("Search sessions")}
            aria-label={t("Search sessions")}
            {...input}
            onKeyDown={(event) => {
              // Filtering is live; Enter only dismisses the keyboard to reveal results
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault()
                event.currentTarget.blur()
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className="pm-search-clear"
              aria-label={t("Clear search")}
              onClick={() => {
                setQuery("")
                inputRef.current?.focus()
              }}
            >
              <IconClose size={14} />
            </button>
          ) : null}
        </label>
      </header>
      <div className="pm-search-results" onScroll={windowed.onScroll}>
        <SearchOlderSessions data={data} actions={actions} />
        {sessions.length === 0 && !data.search.body && !data.search.older ? (
          <p className="pm-home-note">{query ? t("No matching sessions") : t("No sessions yet")}</p>
        ) : (
          <>
            {windowed.rows.map((session) => (
              <button
                key={session.key}
                type="button"
                className="pm-search-row"
                onClick={() => {
                  onOpenSession(session.key)
                  close()
                }}
              >
                <span className="pm-row-dot pm-search-row-dot" data-marker={session.status.tone} aria-hidden>
                  <IconDot size={8} />
                </span>
                <span className="pm-search-row-main">
                  <span className="pm-search-row-title">{session.title}</span>
                  <span className="pm-search-row-summary">{session.summary || "\u00a0"}</span>
                </span>
                {session.timeLabel ? <span className="pm-search-row-time" title={session.dateTimeLabel}>{session.timeLabel}</span> : null}
              </button>
            ))}
            {windowed.more ? (
              <button type="button" className="pi-older-sessions" data-more-matches="" onClick={windowed.reveal}>
                {t("Show more matches")}
                <span className="pi-older-count">{windowed.rows.length} / {sessions.length}</span>
              </button>
            ) : null}
            {data.search.body && (data.search.body.note || data.search.body.hits.length > 0) ? (
              <>
                <p className="pm-search-bodyhead">{tpl`Body matches ${data.search.body.deviceName ? ` · ${data.search.body.deviceName}` : ""}`}</p>
                {data.search.body.hits.map((hit) => (
                  <button
                    key={hit.id}
                    type="button"
                    className="pm-search-row"
                    onClick={() => {
                      actions.selectBodyHit?.(hit.id)
                      close()
                    }}
                  >
                    <span className="pm-search-row-main">
                      <span className="pm-search-row-title">{hit.label}</span>
                      {hit.snippet ? <span className="pm-search-row-summary"><SearchSnippet text={hit.snippet} query={query} /></span> : null}
                    </span>
                    <span className="pm-search-row-time">{contentResultCount(hit.matchCount)}</span>
                  </button>
                ))}
                {data.search.body.note ? <p className="pm-home-note">{data.search.body.note}</p> : null}
              </>
            ) : null}
          </>
        )}
        <OlderSessions data={data} actions={actions} />
      </div>
    </div>
  )
}
