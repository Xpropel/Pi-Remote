import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { t } from "../../i18n/index.ts"
import { errorCode } from "../../relay/devices.ts"
import type { BranchDirection, ReadHistory } from "../../relay/branchPages.ts"
import { cachedPage, integratePage, requestPage, type PositionedPage, type ReadingPage } from "../model/readingPage.ts"
import { historyTopLineOf, type HistoryLike } from "../model/transcriptView.ts"

export type BranchSource = {
  history: HistoryLike
  read: ReadHistory
  refresh: () => void
}

type RequestState = {
  session?: string
  direction: BranchDirection
  pending?: boolean
  stale?: boolean
  text: string
}

/** Only the visible page may accept a reply. A return to the live tail,
 * a second navigation or a new room retires the previous request. */
export function useBranchRead(
  session: string | undefined, source: BranchSource | undefined, page: ReadingPage | null,
  window: PositionedPage, show: (page: ReadingPage) => void,
) {
  const [notice, setStatus] = useState<RequestState | null>(null)
  const status = notice?.session === session ? notice : null
  const flight = useRef<object | null>(null)
  const current = { ...page, visible: window.visible }
  useLayoutEffect(() => {
    return () => { flight.current = null }
  }, [session])

  const cancel = useCallback(() => {
    flight.current = null
    setStatus(null)
  }, [])

  const read = async (direction: BranchDirection, visible: () => boolean) => {
    if (!source || flight.current) return
    if ((status?.direction === direction && status.stale) ||
        (direction === "history" && source.history.limit === "empty")) {
      source.refresh()
      return
    }
    const ticket = {}
    flight.current = ticket
    setStatus({ session, direction, pending: true, text: direction === "history" ? t("Loading earlier messages…") : t("Loading newer messages…") })
    try {
      const cached = cachedPage(current, direction)
      if (cached) show(cached)
      else {
        const result = await source.read(requestPage(direction, current))
        if (flight.current !== ticket) return
        if (visible()) show(integratePage(current, result))
      }
      setStatus(null)
    } catch (error) {
      if (flight.current !== ticket) return
      const code = errorCode(error)
      const stale = code === "stale_cursor" || code === "session_switched" || code === "access_changed"
      const text = stale ? direction === "history"
        ? t("Earlier messages no longer match this session. Refresh the session to continue.")
        : t("The session changed. Review the latest version before continuing.")
        : code === "payload_too_large" ? t("This view has reached its size limit. Open the session in Pi to read earlier messages.")
        : direction === "history" ? t("Failed to load earlier messages") : t("Failed to load newer messages")
      setStatus({ session, direction, text, stale })
    } finally {
      if (flight.current === ticket) flight.current = null
    }
  }

  const feedback = status && {
    text: status.text, spinner: status.pending,
    action: status.pending ? undefined : status.stale ? t("Refresh") : t("Retry"),
    tone: status.pending ? "muted" as const : "error" as const,
  }
  const history = source?.history
  const start = history && (!page?.root || page.branchRevision) && historyTopLineOf(page?.root ? { ...history, status: "done", truncated: true, limit: undefined }
    : page?.edges?.size ? { ...history, status: "more", limit: undefined } : history, history.room)
  const earlier = status?.direction === "history" ? feedback : start ? {
    text: start.text, spinner: start.spinner, tone: start.tone, action: start.actionText,
  } : null
  const newer = status?.direction === "newer" ? feedback : null
  return { earlier, newer, read, cancel }
}
