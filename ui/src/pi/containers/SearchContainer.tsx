import { translate } from "@/i18n"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { ASearchField, ATextButton, PiSearchResults, type PiSearchSection } from "@/components/pi/shell"
import { PiSpinner, PiTopBar, piSidebarRowData, usePiStatic, type PiSessionRowData } from "@/components/pi/shared"
import { useNow } from "@/pi/hooks/useNow"
import { usePiSettingsPrefs } from "@/pi/hooks/usePiSettingsPrefs"
import { filterSessionsByRetention } from "@/pi/model/settingsHost"
import { highlightPartOf } from "@/pi/model/highlightMatch"
import { rowMarkerOf } from "@/pi/model/rowMarker"
import { openSessionRow, sidebarDataOf, type PiDeviceListedSession, type PiSidebarData } from "@/pi/model/sidebarSource"
import { attentionForRoom } from "@/relay/attention"
import { errorCode } from "@/relay/devices"
import {
  BODY_SEARCH_QUERY_MIN,
  bodySearchErrorText,
  bodySearchPageOf,
  bodySearchPartialText,
  bodySearchTruncatedText,
  searchSessions,
  type BodySearchHit,
  type BodySearchPage,
} from "@/shell/searchModel"
import type { PiContainerProps } from "./types"
import { t, tpl } from "../../i18n/index.ts"

/** Body search state (search_session_bodies across selected device projects in parallel, relay/bodySearch.ts); invalidated when query or device changes */
type BodyState =
  | { phase: "idle" }
  | { phase: "searching"; query: string }
  | { phase: "done"; query: string; page: BodySearchPage }
  | { phase: "error"; query: string; text: string }

const SEARCH_NAV = '[data-pi-sidebar] [data-pi-nav="search"]'
const PHONE_SEARCH_BTN = `[data-pi-topbar="phone-list"] button[aria-label="${translate("Search sessions")}"]`

/** Exit search: clear ui.search and restore focus to the search row (desktop) or search button (phone). */
function exitSearch(p: PiContainerProps) {
  p.act.setSearch(null)
  const target = p.variant === "phone" ? PHONE_SEARCH_BTN : SEARCH_NAV
  requestAnimationFrame(() => document.querySelector<HTMLElement>(target)?.focus())
}

function rowOf(x: PiDeviceListedSession, data: PiSidebarData, now: number): PiSessionRowData {
  const device = data.devices.find((d) => d.id === x.deviceId)
  return piSidebarRowData(
    {
      id: x.id,
      title: x.title,
      marker: rowMarkerOf(attentionForRoom(data.attention, x.id), x.busy, x.online, x.openable),
      at: x.updatedAt > 0 ? x.updatedAt : undefined,
      deviceId: x.deviceId,
      dimmed: device ? !device.online : undefined,
    },
    now,
  )
}

const norm = (path: string) => path.replace(/\\/g, "/")

/** search_session_bodies reply -> result state (malformed shape counts as error: prefer no results over fake data) */
function pageState(query: string, data: unknown): BodyState {
  const page = bodySearchPageOf(data)
  return page ? { phase: "done", query, page } : { phase: "error", query, text: t("Unexpected response format for message search. Please try again") }
}

/** Failure -> four honest states (offline / no active session / timeout / unsupported, searchModel) */
function errorState(query: string, error: unknown): BodyState {
  return { phase: "error", query, text: bodySearchErrorText(errorCode(error), error instanceof Error ? error.message : "") }
}

function SearchNote({ phone, children }: { phone: boolean; children: ReactNode }) {
  return (
    <div
      data-pi-search-note=""
      className={cn(
        "flex flex-wrap items-center gap-x-1 gap-y-0.5 text-(--cw-pi-text-secondary)",
        phone ? "min-h-11 px-2 text-[15px] leading-5" : "min-h-8 px-1.5 text-(length:--cw-text-sm) leading-(--cw-leading-sm)",
      )}
    >
      {children}
    </div>
  )
}

/**
 * Search sessions (plan §7.1 session-search, line a): title filtering runs locally (shell/searchModel.ts searchSessions across all devices,
 * same order as list: online first, then recent activity); body search requires >= 2 chars and clicking "Search in bodies" to send search_session_bodies
 * (relay.searchSessionBodies: concurrent per online room per project, merged and deduped; falls back to device-level when no room is online),
 * using searchModel's four error states, truncation note, and partial-results note; matches bolded via model/highlightMatch.ts (no highlight bg).
 * Query lives in ui.search (null = inactive). Desktop renders inside sidebar groups area (with search box); mobile inside list body (SearchTopBar).
 * Static mode (#/live matching) mimics gallery layout: triggers body search once on mount.
 */
export function SearchContainer(props: PiContainerProps) {
  const { relay, ui, act, variant } = props
  const phone = variant === "phone"
  const isStatic = usePiStatic()
  const now = useNow(30_000)
  const settingsPrefs = usePiSettingsPrefs({
    pollMs: isStatic ? 0 : 1000,
    storage: isStatic ? null : undefined,
  })
  const query = ui.search ?? ""
  const trimmed = query.trim()
  const tooShort = trimmed.length < BODY_SEARCH_QUERY_MIN
  const { devices: rawDevices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice } = relay
  const data = useMemo(
    () => sidebarDataOf({ devices: rawDevices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice }),
    [rawDevices, rooms, sessionsByDevice, roomId, dialogs, uiPrompt, turnEnd, roomTurnEnds, selectedDevice],
  )
  const visibleSessions = useMemo(
    () => filterSessionsByRetention(data.sessions, settingsPrefs.retention, now, roomId),
    [data.sessions, settingsPrefs.retention, now, roomId],
  )
  const titles = useMemo(
    () =>
      trimmed
        ? searchSessions(visibleSessions, trimmed).sort((a, b) => Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt)
        : [],
    [visibleSessions, trimmed],
  )
  const deviceId = relay.selectedDeviceId
  const deviceName = relay.selectedDevice?.name ?? ""
  const searchBodies = relay.searchSessionBodies
  // Body search results tag their query and device: changing either resets to unsearched so hits from a previous device never appear under a new one (matches legacy BodySearchSection)
  const [result, setResult] = useState<{ query: string; deviceId: string | null; state: BodyState } | null>(null)
  const ticket = useRef(0)
  const body: BodyState = result && result.query === trimmed && result.deviceId === deviceId ? result.state : { phase: "idle" }
  const run = async () => {
    if (tooShort) return
    const mine = ++ticket.current
    const key = { query: trimmed, deviceId }
    setResult({ ...key, state: { phase: "searching", query: trimmed } })
    try {
      const state = pageState(trimmed, await searchBodies(trimmed))
      if (ticket.current === mine) setResult({ ...key, state })
    } catch (error) {
      if (ticket.current === mine) setResult({ ...key, state: errorState(trimmed, error) })
    }
  }
  // Static mode (#/live visual match): gallery screen shows body search already triggered, so run once on mount
  useEffect(() => {
    if (!isStatic || tooShort) return
    let alive = true
    const key = { query: trimmed, deviceId }
    searchBodies(trimmed).then(
      (data) => {
        if (alive) setResult({ ...key, state: pageState(trimmed, data) })
      },
      (error) => {
        if (alive) setResult({ ...key, state: errorState(trimmed, error) })
      },
    )
    return () => {
      alive = false
    }
  }, [isStatic, tooShort, trimmed, deviceId, searchBodies])

  const open = (x: PiDeviceListedSession) => {
    act.setSearch(null)
    openSessionRow(relay, x, act.openSession)
  }
  const openHit = (hit: BodySearchHit) => {
    const known = data.sessions.find((x) => x.id === hit.id || (!!x.path && norm(x.path) === norm(hit.session)))
    if (known) {
      open(known)
      return
    }
    // Outside the 200-item manifest window: synthesize a row from the reply and open through the same path (matches legacy openHit)
    const online = relay.rooms.some((r) => r.id === hit.id && r.online)
    open({
      id: hit.id,
      title: hit.title,
      path: hit.session,
      cwd: hit.cwd,
      online,
      busy: false,
      viewers: 0,
      messageCount: 0,
      updatedAt: hit.mtime,
      openable: online,
      deviceId: deviceId ?? "",
    })
  }

  const titleRows = titles.map((x) => ({ ...rowOf(x, data, now), highlight: highlightPartOf(x.title, trimmed) }))
  const shownIds = new Set(titles.flatMap((x) => [x.id, ...(x.path ? [norm(x.path)] : [])]))
  const hits = body.phase === "done" ? body.page.results.filter((hit) => !shownIds.has(hit.id) && !shownIds.has(norm(hit.session))) : []
  const bodyRows: PiSessionRowData[] = hits.map((hit) => {
    const known = data.sessions.find((x) => x.id === hit.id)
    const base = known ? rowOf(known, data, now) : { id: hit.id, title: hit.title, marker: "idle" as const }
    const subtitle = hit.snippets[0]?.text ?? ""
    return { ...base, subtitle, highlight: highlightPartOf(base.title, trimmed) ?? highlightPartOf(subtitle, trimmed), trailingText: tpl`${hit.matchCount} results` }
  })

  const trigger =
    body.phase === "idle" && !tooShort ? (
      <SearchNote phone={phone}>
        <ATextButton tone="link" touch={phone} className="-ml-1.5" onClick={() => void run()}>{t("Search in message text “")}{trimmed}{t("”")}</ATextButton>
      </SearchNote>
    ) : null
  const sections: PiSearchSection[] = []
  if (titleRows.length) sections.push({ key: "title", label: tpl`Title match ${titleRows.length}`, rows: titleRows, note: trigger })
  if (body.phase === "searching") {
    sections.push({
      key: "body",
      label: tpl`Content match ${deviceName ? ` · ${deviceName}` : ""}`,
      rows: [],
      note: (
        <SearchNote phone={phone}>
          <PiSpinner size={12} tone="muted" label={t("Searching message body")} />
          {deviceName ? tpl`Searching on ${deviceName}…` : t("Searching…")}
        </SearchNote>
      ),
    })
  } else if (body.phase === "error") {
    sections.push({
      key: "body",
      label: t("Content match"),
      rows: [],
      note: (
        <SearchNote phone={phone}>
          <span role="alert">{body.text}</span>
          <ATextButton tone="link" touch={phone} onClick={() => void run()}>{t("Search again")}</ATextButton>
        </SearchNote>
      ),
    })
  } else if (body.phase === "done") {
    const truncated = body.page.truncated ? bodySearchTruncatedText(body.page) : null
    // Partial results (8.1b): list which projects timed out or failed during concurrent search (recorded by relay/bodySearch.ts during merge)
    const partial = bodySearchPartialText(body.page)
    sections.push({
      key: "body",
      label: tpl`Content match ${bodyRows.length}${deviceName ? ` · ${deviceName}` : ""}`,
      rows: bodyRows,
      note:
        truncated || partial || bodyRows.length === 0 ? (
          <SearchNote phone={phone}>
            {bodyRows.length === 0 ? (body.page.results.length ? t("Sessions with body matches are listed above") : tpl`No “${body.query}” found in the message body`) : null}
            {partial ? <span role="status">{partial}</span> : null}
            {truncated ? <span role="status">{truncated}</span> : null}
          </SearchNote>
        ) : undefined,
    })
  }

  const results =
    sections.length > 0 ? (
      <PiSearchResults
        variant={variant}
        sections={sections}
        selectedId={!phone && relay.roomId ? relay.roomId : undefined}
        onOpenRow={(row) => {
          const known = data.sessions.find((x) => x.id === row.id)
          const hit = body.phase === "done" ? body.page.results.find((h) => h.id === row.id) : undefined
          if (hit && !titles.some((x) => x.id === row.id)) openHit(hit)
          else if (known) open(known)
        }}
      />
    ) : trimmed ? (
      // No results (design session-search states): "No matching sessions" + "Clear search"; still allow body search if query >= 2 chars
      <div data-pi-search-empty="" className={cn("flex flex-col items-start gap-1", phone ? "px-2 pt-4" : "px-1.5 pt-3")}>
        <p className={cn("m-0 text-(--cw-pi-text-secondary)", phone ? "text-[15px] leading-5" : "text-(length:--cw-text-sm) leading-(--cw-leading-sm)")}>{t("No matching sessions")}</p>
        <div className="-ml-1.5 flex flex-wrap items-center">
          <ATextButton
            tone="link"
            touch={phone}
            onClick={() => {
              act.setSearch("")
              requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-pi-search-field] input")?.focus())
            }}
          >{t("Clear search")}</ATextButton>
          {!tooShort && body.phase === "idle" ? (
            <ATextButton tone="link" touch={phone} onClick={() => void run()}>{t("Search in message text “")}{trimmed}{t("”")}</ATextButton>
          ) : null}
        </div>
      </div>
    ) : null

  if (phone) return results
  return (
    <>
      <ASearchField
        variant="desktop"
        value={query}
        autoFocus
        onValueChange={(value) => act.setSearch(value)}
        onClear={() => act.setSearch("")}
        onEscape={() => exitSearch(props)}
        className="mt-1.5 mr-0.5 ml-0.5"
      />
      {results}
    </>
  )
}

/** Mobile list-page search top bar: search input + "Cancel" (matches gallery a/session-search 390) */
export function SearchTopBar(props: PiContainerProps) {
  const { ui, act } = props
  return (
    <PiTopBar
      variant="phone-list"
      search={
        <>
          <ASearchField
            variant="phone"
            value={ui.search ?? ""}
            autoFocus
            onValueChange={(value) => act.setSearch(value)}
            onClear={() => act.setSearch("")}
            onEscape={() => exitSearch(props)}
          />
          <ATextButton touch className="text-[16px] text-(--cw-text)" onClick={() => exitSearch(props)}>{t("Cancel")}</ATextButton>
        </>
      }
    />
  )
}
