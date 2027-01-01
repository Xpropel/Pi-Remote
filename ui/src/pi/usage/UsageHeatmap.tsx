import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { t, tpl } from "../../i18n/index.ts"
import { calendarTarget, heatmapWeekDates, usageValue, type UsageMetric } from "./calendar.ts"
import { addDaysToDayKey, formatCount, heatmapScaleOf, usageTodayDayKey } from "./format.ts"
import type { UsageDay, UsageSnapshotV1 } from "./types.ts"

type Props = { snapshot: UsageSnapshotV1; metric: UsageMetric; weeks: 26 | 52 }
type Cell = { date: string; level: number; label: string; day?: UsageDay; hot: boolean }
type Tip = { date: string; x: number; y: number; below: boolean }

function values(day?: UsageDay) {
  if (!day) return t("No data")
  return [
    t("Total tokens") + " " + formatCount(day.tokens.total),
    t("Messages sent") + " " + formatCount(day.messages.user),
    t("Sessions") + " " + formatCount(day.sessions),
  ].join(" · ")
}

function DayCounts({ day }: { day?: UsageDay }) {
  if (!day) return t("No data")
  return (
    <span className="usage-day-counts">
      <span><b>{formatCount(day.tokens.total)}</b>{t("Total tokens")}</span>
      <span><b>{formatCount(day.messages.user)}</b>{t("Messages sent")}</span>
      <span><b>{formatCount(day.sessions)}</b>{t("Sessions")}</span>
    </span>
  )
}

function deviceDate(date: string) {
  return tpl`${date} (device time)`
}

/** Keep the buttons mounted and their accessible names stable during
 * hover. Only the old and new focus weeks change on keyboard navigation. */
const Week = memo(function Week({ cells, active, today, phone }: {
  cells: Cell[]; active?: string; today: string; phone: boolean
}) {
  return (
    <div className={phone ? "sm-heat-week" : "settings-usage-heat-week"}>
      {cells.map(({ date, level, label, day, hot }) => (
        <button
          key={date}
          type="button"
          className={phone ? "sm-heat-cell" : "settings-usage-cell"}
          disabled={date > today}
          aria-label={label}
          aria-current={date === today ? "date" : undefined}
          aria-pressed={phone ? active === date : undefined}
          data-usage-date={date}
          data-today={date === today ? "" : undefined}
          data-future={date > today ? "" : undefined}
          data-level={level}
          data-empty={!day && date <= today ? "" : undefined}
          data-hot={hot ? "" : undefined}
          tabIndex={active === date ? 0 : -1}
        />
      ))}
    </div>
  )
})

const Months = memo(function Months({ dates }: { dates: string[][] }) {
  return (
    <div className="settings-usage-months" aria-hidden="true" style={{ gridTemplateColumns: `repeat(${dates.length}, 13px)` }}>
      {dates.map(([date], i) => {
        const month = date.slice(0, 7)
        const hide = (i && month === dates[i - 1][0].slice(0, 7)) || (!i && dates[2][0].slice(0, 7) !== month)
        return <span key={date} className="settings-usage-month">{hide ? "" : tpl`Month ${Number(date.slice(5, 7))}`}</span>
      })}
    </div>
  )
})

function targetOf(target: EventTarget) {
  const cell = target instanceof Element ? target.closest<HTMLButtonElement>("button[data-usage-date]") : null
  return cell && !cell.disabled ? cell : null
}

function positionOf(cell: HTMLButtonElement): Tip {
  const rect = cell.getBoundingClientRect()
  const bounds = cell.closest(".settings-usage-heat-scroll")?.getBoundingClientRect()
  const left = Math.max(0, bounds?.left ?? 0)
  const right = Math.min(window.innerWidth, bounds?.right ?? window.innerWidth)
  const x = right - left < 310 ? (left + right) / 2 : Math.max(left + 155, Math.min(right - 155, rect.left + rect.width / 2))
  const below = rect.top < 104
  return { date: cell.dataset.usageDate!, x, y: below ? rect.bottom + 8 : rect.top - 8, below }
}

export const UsageHeatmap = memo(function UsageHeatmap({ snapshot, metric, weeks }: Props) {
  const phone = weeks === 26
  const today = usageTodayDayKey(snapshot)
  const dates = useMemo(() => heatmapWeekDates(today, weeks), [today, weeks])
  const byDate = useMemo(() => new Map(snapshot.days.map(day => [day.date, day])), [snapshot.days])
  const columns = useMemo(() => {
    const amounts = snapshot.days.map(day => usageValue(day, metric))
    const scale = heatmapScaleOf(amounts)
    const peak = Math.max(0, ...amounts)
    return dates.map(week => week.map(date => {
      const day = date <= today ? byDate.get(date) : undefined
      const value = day ? usageValue(day, metric) : 0
      const label = date > today ? tpl`${date} · not reached` : `${deviceDate(date)} · ${values(day)}`
      return { date, day, label, level: scale.bucketOf(value), hot: value > 0 && value === peak }
    }))
  }, [dates, today, byDate, snapshot.days, metric])

  const [selection, setSelection] = useState("")
  const [tip, setTip] = useState<Tip | null>(null)
  const first = dates[0][0]
  const active = selection >= first && selection <= today ? selection : today
  const wrap = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const view = wrap.current
    if (view && !phone) view.scrollLeft = view.scrollWidth
  }, [phone, today])

  // A floating detail must not remain over another date after scrolling.
  const floating = tip != null
  useEffect(() => {
    if (!floating) return
    const dismiss = () => setTip(null)
    window.addEventListener("scroll", dismiss, true)
    window.addEventListener("resize", dismiss)
    return () => {
      window.removeEventListener("scroll", dismiss, true)
      window.removeEventListener("resize", dismiss)
    }
  }, [floating])

  const pick = (date: string) => {
    if (date >= first && date <= today) setSelection(date === today ? "" : date)
  }
  const grid = (
    <div
      className={phone ? "sm-heat-body" : "settings-usage-heat-grid"}
      role="group"
      aria-label={t("Daily Usage Heatmap")}
      data-settings-local-escape={tip ? "" : undefined}
      onFocus={event => {
        const cell = targetOf(event.target)
        if (!cell) return
        pick(cell.dataset.usageDate!)
        if (!phone) setTip(positionOf(cell))
      }}
      onBlur={() => setTip(null)}
      onPointerOver={event => {
        if (phone || event.pointerType === "touch") return
        const cell = targetOf(event.target)
        setTip(cell ? positionOf(cell) : null)
      }}
      onPointerLeave={() => setTip(null)}
      onClick={event => {
        const cell = targetOf(event.target)
        if (cell) {
          pick(cell.dataset.usageDate!)
          if (!phone) setTip(positionOf(cell))
        } else if (phone) {
          // A tap in a narrow gutter still selects the nearest day.
          const bounds = event.currentTarget.getBoundingClientRect()
          const x = Math.floor((event.clientX - bounds.left) * dates.length / bounds.width)
          const y = Math.floor((event.clientY - bounds.top) * 7 / bounds.height)
          const date = dates[x]?.[y]
          if (date) pick(date)
        }
      }}
      onKeyDown={event => {
        if (event.key === "Escape" && tip) {
          event.preventDefault()
          event.stopPropagation()
          setTip(null)
          return
        }
        const date = targetOf(event.target)?.dataset.usageDate
        if (!date) return
        const next = calendarTarget(date, event.key, first, today)
        if (!next) return
        event.preventDefault()
        event.currentTarget.querySelector<HTMLElement>(`[data-usage-date="${next}"]`)?.focus()
      }}
    >
      {columns.map(cells => (
        <Week
          key={cells[0].date}
          cells={cells}
          today={today}
          phone={phone}
          active={active >= cells[0].date && active <= cells[6].date ? active : undefined}
        />
      ))}
    </div>
  )

  if (phone) {
    return (
      <div className="sm-heat">
        {grid}
        <div className="sm-heat-detail">
          <button type="button" aria-label={t("Previous day")} disabled={active === first} onClick={() => pick(addDaysToDayKey(active, -1))}>
            <ChevronLeft aria-hidden size={18} />
          </button>
          <button type="button" aria-label={active === today ? deviceDate(active) : t("Go to today")} disabled={active === today} onClick={() => pick(today)}>
            <time dateTime={active}>{deviceDate(active)}</time>
          </button>
          <button type="button" aria-label={t("Next day")} disabled={active === today} onClick={() => pick(addDaysToDayKey(active, 1))}>
            <ChevronRight aria-hidden size={18} />
          </button>
        </div>
        <output className="sm-heat-counts" data-usage-detail={active}>
          <span className="sr-only">{deviceDate(active)} · </span>
          <DayCounts day={byDate.get(active)} />
        </output>
      </div>
    )
  }
  return (
    <div className="settings-usage-heat">
      <div ref={wrap} className="settings-usage-heat-scroll">
        {grid}
        <Months dates={dates} />
      </div>
      {tip ? (
        <div
          role="tooltip"
          className="settings-usage-tip"
          data-usage-detail={tip.date}
          data-below={tip.below ? "" : undefined}
          style={{ left: tip.x, top: tip.y }}
        >
          <b><time dateTime={tip.date}>{deviceDate(tip.date)}</time></b>
          <DayCounts day={byDate.get(tip.date)} />
        </div>
      ) : null}
    </div>
  )
})
