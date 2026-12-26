import { useSearchInput } from "../../hooks/useSearchInput.ts"
import { useSearchWindow } from "./useSearchWindow"
import { OlderSessions, SearchOlderSessions } from "./OlderSessions"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { FolderClosedIcon, SearchIcon } from "./icons"
import type { PiSessionTone, PiSidebarActions, PiSidebarData, PiSidebarSearchResult } from "../types"
import { t, tpl } from "../../../i18n/index.ts"

type Option = { id: string; run: () => void }

/** Bold matched substring without background fill; query is already lowercased */
function highlight(label: string, query: string): ReactNode {
  if (!query) return label
  return label.split(new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})`, "ig")).map((part, index) =>
    part.toLowerCase() === query ? <mark key={index}>{part}</mark> : <span key={index}>{part}</span>,
  )
}

/**
 * P11-SIDE-14: sidebar search (full-sidebar search overlay, not a centered modal).
 * P1 fix: filters PiSidebarData locally (title / workspace / cwd) without requiring host-supplied results;
 * capped at 20 items with empty state. Selecting calls actions.selectSession; workspace hits expand that group and close search.
 * ArrowUp/Down move across all results (aria-activedescendant), Enter opens, Esc closes.
 * A-3: when host supplies data.search.body, adds a "Body matches · <device>" section below local results
 * (hits call actions.selectBodyHit); relay searches plaintext sessions on selected device only and notes excluded encrypted rooms.
 */
export function SidebarSearchOverlay({ data, actions }: { data: PiSidebarData; actions: PiSidebarActions }) {
  const query = data.search.query.trim().toLowerCase()
  const localResults = useMemo<PiSidebarSearchResult[]>(() => {
    if (!query) return []
    const out: PiSidebarSearchResult[] = []
    for (const group of data.groups) {
      if (group.kind === "workspace" && (group.label.toLowerCase().includes(query) || (group.cwd ?? "").toLowerCase().includes(query))) {
        out.push({ kind: "workspace", id: group.id, label: group.label, detail: group.cwd })
      }
      for (const session of group.sessions) {
        if (out.length >= 20) break
        if (session.title.toLowerCase().includes(query) || (session.cwd ?? "").toLowerCase().includes(query) || (session.repo ?? "").toLowerCase().includes(query)) {
          out.push({ kind: "session", id: session.key, label: session.title, detail: group.kind === "pinned" ? session.cwd : group.label })
        }
      }
      if (out.length >= 20) break
    }
    return out.slice(0, 20)
  }, [data.groups, query])
  const results = data.search.results !== undefined
    ? [...data.search.results, ...localResults.filter(row => row.kind === "workspace")]
    : localResults
  const body = data.search.body
  const input = useSearchInput(data.search.query, actions.setSearchQuery)
  const toneOf = useMemo(() => {
    const map = new Map<string, PiSessionTone>()
    for (const group of data.groups) for (const session of group.sessions) map.set(session.key, session.status.tone)
    return map
  }, [data.groups])
  const matches = results.filter(result => result.kind !== "workspace")
  const windowed = useSearchWindow(matches, query, data.selectedDeviceId)
  const sessions = windowed.rows
  const workspaces = results.filter((result) => result.kind === "workspace")
  const openResult = (result: PiSidebarSearchResult) => {
    if (result.kind === "workspace") {
      const group = data.groups.find((g) => g.id === result.id)
      if (group?.collapsed) actions.toggleGroup(result.id)
      actions.closeSearch()
      return
    }
    actions.selectSession(result.id)
    actions.closeSearch()
  }
  const options: Option[] = [
    ...sessions.map((result) => ({ id: `sb-search-s-${result.id}`, run: () => openResult(result) })),
    ...(windowed.more ? [{ id: "sb-search-more", run: windowed.reveal }] : []),
    ...workspaces.map((result) => ({ id: `sb-search-w-${result.id}`, run: () => openResult(result) })),
    ...(body?.hits ?? []).map((hit) => ({
      id: `sb-search-b-${hit.id}`,
      run: () => {
        actions.selectBodyHit?.(hit.id)
        actions.closeSearch()
      },
    })),
  ]
  // Reset highlight to first item when query changes (tracked by query, no effect needed)
  const [activeState, setActiveState] = useState({ query, index: 0, peek: false })
  const active = activeState.query === query ? activeState.index : 0
  const setActive = (next: number | ((index: number) => number), peek = false) =>
    setActiveState({ query, index: typeof next === "function" ? next(active) : next, peek })
  const activeId = options[Math.min(active, options.length - 1)]?.id
  const listRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (!activeId) return
    listRef.current?.querySelector(`[id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest" })
  }, [activeId])
  if (!data.search.open) return null
  const optionProps = (id: string, run: () => void) => ({
    id,
    role: "option" as const,
    "aria-selected": id === activeId,
    "data-active": id === activeId ? "" : undefined,
    "data-key-peek": id === activeId && activeState.query === query && activeState.peek ? "" : undefined,
    tabIndex: -1,
    onMouseMove: () => {
      const index = options.findIndex((option) => option.id === id)
      if (index >= 0 && (index !== active || activeState.peek)) setActive(index)
    },
    onClick: run,
  })
  return (
    <div
      className="sb-search"
      data-p11-surface="P11-SIDE-14"
      role="dialog"
      aria-modal="true"
      aria-label={t("Search sessions")}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing) {
          event.stopPropagation()
          actions.closeSearch()
        }
      }}
    >
      <div className="sb-search-head">
        <label className="sb-search-input">
          <SearchIcon size={14} />
          <input
            autoFocus
            {...input}
            placeholder={t("Search sessions, workspaces…")}
            aria-label={t("Search sessions")}
            role="combobox"
            aria-expanded={options.length > 0}
            aria-controls={options.length > 0 ? "sb-search-list" : undefined}
            aria-activedescendant={activeId}
            aria-autocomplete="list"
            onBlur={() => { if (activeState.peek) setActive(active) }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                if (options.length === 0) return
                event.preventDefault()
                const step = event.key === "ArrowDown" ? 1 : -1
                setActive((index) => (Math.min(index, options.length - 1) + step + options.length) % options.length, true)
                return
              }
              if (event.key === "Enter") {
                event.preventDefault()
                options.find((option) => option.id === activeId)?.run()
              }
            }}
          />
        </label>
        <button type="button" className="sb-search-close" onClick={actions.closeSearch} aria-label={t("Close search")} title={t("Close search")}>
          <kbd className="sb-kbd">Esc</kbd>
        </button>
      </div>
      <div className="sb-search-body" ref={listRef} onScroll={windowed.onScroll}>
        <SearchOlderSessions data={data} actions={actions} />
        {query === "" ? (
          <p className="sb-search-empty">{t("Enter keywords to search session titles, workspaces, and directories")}</p>
        ) : (
          <>
            {options.length > 0 ? (
              <div id="sb-search-list" role="listbox" aria-label={t("Search results")}>
                {sessions.length > 0 ? (
                  <div className="sb-search-section" role="group" aria-label={t("Sessions")}>
                    <p className="sb-search-bodyhead" aria-hidden>{t("Sessions")}</p>
                    {sessions.map((result) => (
                      <div key={`${result.kind}:${result.id}`} className="sb-search-result" {...optionProps(`sb-search-s-${result.id}`, () => openResult(result))}>
                        <span className="sb-search-marker" aria-hidden data-tone={toneOf.get(result.id) ?? "idle"} />
                        <span className="sb-search-result-text">
                          <span className="sb-search-result-label">{highlight(result.label, query)}</span>
                          {result.detail ? <span className="sb-search-result-detail">{result.detail}</span> : null}
                        </span>
                      </div>
                    ))}
                    {windowed.more ? (
                      <div className="sb-search-result" data-more-matches="" {...optionProps("sb-search-more", windowed.reveal)}>
                        {t("Show more matches")}
                        <span className="pi-older-count">{sessions.length} / {matches.length}</span>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {workspaces.length > 0 ? (
                  <div className="sb-search-section" role="group" aria-label={t("Workspace")}>
                    <p className="sb-search-bodyhead" aria-hidden>{t("Workspace")}</p>
                    {workspaces.map((result) => (
                      <div key={`${result.kind}:${result.id}`} className="sb-search-result" {...optionProps(`sb-search-w-${result.id}`, () => openResult(result))}>
                        <FolderClosedIcon size={14} />
                        <span className="sb-search-result-text">
                          <span className="sb-search-result-label">{highlight(result.label, query)}</span>
                          {result.detail ? <span className="sb-search-result-detail">{result.detail}</span> : null}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {body && body.hits.length > 0 ? (
                  <div className="sb-search-section" role="group" aria-label={t("Body matches")}>
                    <p className="sb-search-bodyhead" aria-hidden>{tpl`Body matches ${body.deviceName ? ` · ${body.deviceName}` : ""}`}</p>
                    {body.hits.map((hit) => (
                      <div
                        key={hit.id}
                        className="sb-search-result"
                        {...optionProps(`sb-search-b-${hit.id}`, () => {
                          actions.selectBodyHit?.(hit.id)
                          actions.closeSearch()
                        })}
                      >
                        <span className="sb-search-marker" aria-hidden data-tone="idle" />
                        <span className="sb-search-result-text">
                          <span className="sb-search-result-label">{highlight(hit.label, query)}</span>
                          <span className="sb-search-result-detail">{tpl`${hit.snippet ? `${hit.snippet} · ` : ""} found ${hit.matchCount} matches`}</span>
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {results.length === 0 && !body && !data.search.older ? <p className="sb-search-empty">{t("No sessions or workspaces match “")}{data.search.query.trim()}{t("”")}</p> : null}
            {body?.note && body.hits.length === 0 ? <p className="sb-search-bodyhead">{tpl`Body matches ${body.deviceName ? ` · ${body.deviceName}` : ""}`}</p> : null}
            {body?.note ? (
              <p className="sb-search-note" data-phase={body.phase} role="status">
                {body.note}
              </p>
            ) : null}
          </>
        )}
        <OlderSessions data={data} actions={actions} />
      </div>
    </div>
  )
}
