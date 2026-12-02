import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { hapticSelection } from "@/platform/haptics"

export interface PiSegmentedOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  title?: string
}

export interface PiSegmentedControlProps<T extends string = string> {
  options: readonly PiSegmentedOption<T>[]
  value: T
  onChange: (value: T) => void
  ariaLabel: string
  size?: "sm" | "md"
  fullWidth?: boolean
  className?: string
}

/**
 * Shared-element animated Segmented Control (`Tabs vs. Segmented` + `Concentric Radius` + `Spring`).
 * Measures the active segment and smoothly slides a crisp elevated thumb underneath via GPU `translateX`.
 */
export function PiSegmentedControl<T extends string = string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = "sm",
  fullWidth = false,
  className,
}: PiSegmentedControlProps<T>) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [thumb, setThumb] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  })

  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.value === value),
  )

  const measure = useCallback(() => {
    const track = trackRef.current
    const activeBtn = btnRefs.current[activeIdx]
    if (!track || !activeBtn) return
    const left = activeBtn.offsetLeft
    const width = activeBtn.offsetWidth
    if (width <= 0) return
    setThumb((prev) => (prev.left === left && prev.width === width && prev.ready ? prev : { left, width, ready: true }))
  }, [activeIdx])

  useLayoutEffect(() => {
    measure()
  }, [measure, options.length, size, fullWidth])

  useEffect(() => {
    const track = trackRef.current
    if (!track || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => measure())
    ro.observe(track)
    return () => ro.disconnect()
  }, [measure])

  const select = (next: T) => {
    if (next === value) return
    hapticSelection()
    onChange(next)
  }

  const handleKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft" && e.key !== "Home" && e.key !== "End") return
    e.preventDefault()
    const enabled = options.map((o, i) => ({ o, i })).filter((x) => !x.o.disabled)
    if (!enabled.length) return
    const curPos = enabled.findIndex((x) => x.i === idx)
    let nextPos = curPos
    if (e.key === "ArrowRight") nextPos = (curPos + 1) % enabled.length
    else if (e.key === "ArrowLeft") nextPos = (curPos - 1 + enabled.length) % enabled.length
    else if (e.key === "Home") nextPos = 0
    else if (e.key === "End") nextPos = enabled.length - 1
    const target = enabled[nextPos]
    if (!target) return
    select(target.o.value)
    btnRefs.current[target.i]?.focus()
  }

  return (
    <div
      ref={trackRef}
      role="tablist"
      aria-label={ariaLabel}
      data-pi-segmented=""
      className={cn(
        "relative inline-grid select-none rounded-[12px] border border-(--cw-divider-soft) bg-(--pi-nested-bg) p-[3px]",
        fullWidth ? "w-full" : "max-w-full",
        className,
      )}
      style={{ gridTemplateColumns: `repeat(${Math.max(1, options.length)}, minmax(0, 1fr))` }}
    >
      {thumb.ready && (
        <span
          aria-hidden
          data-pi-segmented-thumb=""
          className="pointer-events-none absolute top-[3px] bottom-[3px] left-0 rounded-[9px] bg-(--cw-surface) shadow-(--cw-shadow-card)"
          style={{
            width: `${thumb.width}px`,
            transform: `translateX(${thumb.left}px)`,
            transition: "transform var(--pi-motion-snappy, 220ms) var(--pi-spring-snappy, ease), width var(--pi-motion-snappy, 220ms) var(--pi-spring-snappy, ease)",
          }}
        />
      )}
      {options.map((opt, idx) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el
            }}
            type="button"
            role="tab"
            title={opt.title}
            disabled={opt.disabled}
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => select(opt.value)}
            onKeyDown={(e) => handleKeyDown(e, idx)}
            className={cn(
              "relative inline-flex min-w-0 items-center justify-center gap-1.5 rounded-[9px] font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-(--cw-blue) disabled:cursor-not-allowed disabled:opacity-45",
              size === "md" ? "h-8 px-3 text-(length:--cw-text-sm)" : "h-7 px-2.5 text-(length:--cw-text-xs)",
              active ? "text-(--cw-text)" : "text-(--cw-pi-text-secondary) hover:text-(--cw-text)",
            )}
          >
            {opt.icon}
            <span className="truncate">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
