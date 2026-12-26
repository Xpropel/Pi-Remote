import { useEffect, useId, useLayoutEffect, useRef, useState } from "react"
import { ChevronRight, Search, X } from "lucide-react"
import { t } from "@/i18n/index"
import { problemOf, TeamError, type History, type TeamClient, type TeamProblem } from "./api"
import { Dialog, Problem } from "./controls"
import { limits, searchTerm, type MessageMatch } from "./generated/models"
import { findMessages, type SearchBatch, type SearchPosition } from "./messageSearch"
import { sharedInput } from "./sharedInput"

type Props = {
  visible: boolean; client: TeamClient; threadId: string; projectId: string; projectRevision: number
  select: (hit: MessageMatch, page: History) => void; close: () => void; refresh: () => void
}

export function MessageSearchDialog({ visible, client, threadId, projectId, projectRevision, select, close, refresh }: Props) {
  const [term, edit] = useState("")
  const [pages, setPages] = useState<SearchBatch[]>([])
  const [working, busy] = useState<"find" | "open">()
  const [problem, report] = useState<TeamProblem>()
  const input = useRef<HTMLInputElement>(null)
  const results = useRef<HTMLDivElement>(null)
  const [place, remember] = useState<{ seq: number; top: number; dialogTop: number }>()
  const composing = useRef(false)
  const confirming = useRef(false)
  const request = useRef<AbortController>(null)
  const hint = useId()
  const page = pages.at(-1)
  useEffect(() => {
    if (!visible) return
    const list = results.current
    const row = list?.querySelector<HTMLButtonElement>('[aria-current="true"]')
    if (!place || !list || !row) {
      input.current?.focus()
      return
    }
    // Returning to a result must not reopen a phone keyboard. Keep the
    // selected row in view even after a change in screen size.
    list.scrollTop = place.top
    const dialog = list.closest("dialog")
    if (dialog) dialog.scrollTop = place.dialogTop
    row.focus({ preventScroll: true })
    row.scrollIntoView({ block: "nearest" })
  }, [visible, place])
  useLayoutEffect(() => () => {
    request.current?.abort()
    request.current = null
  }, [client, threadId, projectId, projectRevision])

  const cancel = () => {
    request.current?.abort()
    request.current = null
    busy(undefined)
  }
  const field = sharedInput(edit, report)
  const invalidate = () => {
    cancel()
    remember(undefined)
    setPages([])
  }
  async function read(kind: "find" | "open", perform: (signal: AbortSignal) => Promise<void>) {
    if (request.current || problem?.privateText || !searchTerm.is(term)) return
    if (window.matchMedia("(pointer: coarse)").matches) input.current?.blur()
    const controller = request.current = new AbortController()
    report(undefined)
    busy(kind)
    try {
      await perform(controller.signal)
    } catch (err) {
      if (controller.signal.aborted) return
      if (err instanceof TeamError && [401, 403, 404, 409].includes(err.status)) {
        close()
        refresh()
        return
      }
      if (err instanceof TeamError && (err.status === 400 || err.message === "invalid_response")) setPages([])
      report(problemOf(err))
    } finally {
      if (request.current === controller) {
        request.current = null
        busy(undefined)
      }
    }
  }
  const find = (position?: SearchPosition) => read("find", async signal => {
    const result = await findMessages(client, threadId, projectId, projectRevision, term, signal, position)
    if (!signal.aborted) setPages(previous => position ? [...previous.slice(-2), result] : [result])
  })
  const open = (hit: MessageMatch) => read("open", async signal => {
    const history = await client.matchedPage(threadId, projectId, hit, signal)
    if (signal.aborted) return
    const list = results.current
    remember({ seq: hit.seq, top: list?.scrollTop ?? 0, dialogTop: list?.closest("dialog")?.scrollTop ?? 0 })
    select(hit, history)
  })

  if (!visible) return null
  return (
    <Dialog title={t("Search messages")} className="pt-find-dialog" close={() => { cancel(); close() }}>
      <form className="pt-stack compact" onSubmit={event => {
        event.preventDefault()
        if (!composing.current && !confirming.current) void find()
      }}>
        <small id={hint}>{t("Search this session’s messages on the team server.")}</small>
        <div className="pt-search">
          <Search size={16} aria-hidden />
          <input ref={input} type="search" autoComplete="off" spellCheck={false} autoCapitalize="none" autoCorrect="off"
            aria-label={t("Search messages")} aria-describedby={hint} maxLength={limits.searchUnits} value={term}
            onCompositionStart={() => { composing.current = true }}
            onCompositionEnd={() => { composing.current = false }}
            onKeyDown={event => {
              confirming.current = event.key === "Enter" && (composing.current || event.nativeEvent.isComposing)
            }}
            onKeyUp={() => { confirming.current = false }}
            onBlur={() => { composing.current = false; confirming.current = false }}
            onPaste={event => {
              field.onPaste(event)
              if (event.defaultPrevented) invalidate()
            }}
            onChange={event => { invalidate(); field.onChange(event) }} />
          {!!term && <button className="pt-icon" type="button" aria-label={t("Clear search")}
            onClick={() => { invalidate(); edit(""); report(undefined); input.current?.focus() }}><X size={16} /></button>}
        </div>
        {problem && <Problem problem={problem} />}
        <div className="pt-row pt-find-actions">
          <small role="status">{working === "find" ? t("Searching messages…") : working === "open" ? t("Loading…")
            : page && <>{t("Messages checked")} · {page.checked.toLocaleString()}</>}</small>
          {/* Keep these DOM nodes distinct. Changing the clicked cancel
              button into a submit button can start a second request. */}
          {working ? <button key="cancel" type="button" className="pt-action" onClick={cancel}>{t("Cancel search")}</button> : (
            <button key="search" type="submit" className="pt-action primary" disabled={!searchTerm.is(term) || problem?.privateText}>
              {page ? t("Search again") : t("Search")}
            </button>
          )}
        </div>
      </form>
      {page && (
        <>
          {page.items.length ? (
            <div ref={results} className="pt-card pt-scroll pt-find-results" key={page.checked}>
              {page.items.map(hit => (
                <button type="button" className="pt-item pt-search-hit" key={hit.seq} title={t("Open message")}
                  aria-current={place?.seq === hit.seq ? true : undefined}
                  disabled={!!working} onClick={() => void open(hit)}>
                  <span>
                    <small><bdi>{hit.author}</bdi> · {new Date(hit.created).toLocaleString()}</small>
                    <span dir="auto">{hit.offset > hit.prefix.length && "…"}{hit.prefix}<mark>{hit.match}</mark>{hit.suffix}
                      {hit.offset + hit.match.length + hit.suffix.length < hit.units && "…"}</span>
                  </span>
                  <ChevronRight size={16} aria-hidden />
                </button>
              ))}
            </div>
          ) : <p role="status">{page.next ? t("No matches so far") : t("No matching messages")}</p>}
          {(pages.length > 1 || page.next) && (
            <div className="pt-pager">
              {pages.length > 1 && <button type="button" className="pt-link" disabled={!!working}
                onClick={() => { setPages(pages.slice(0, -1)); report(undefined) }}>{t("Newer")}</button>}
              {page.next && <button type="button" className="pt-link" disabled={!!working}
                onClick={() => void find(page.next)}>{t("Search earlier messages")}</button>}
            </div>
          )}
        </>
      )}
    </Dialog>
  )
}
