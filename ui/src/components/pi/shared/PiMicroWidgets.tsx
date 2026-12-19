import { useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { Check, ChevronRight } from "@/components/kit/icons"
import { hapticSelection } from "@/platform/haptics"
import { middleTruncateText } from "./PiMiddleTruncate"
import { t, tpl } from "../../../i18n/index.ts"

/* ============================================================================
 * 1. PiSkeleton — 1:1 layout-matched skeleton family (zero CLS, respects reduced-motion)
 * ============================================================================ */
export function PiSkeleton({
  kind,
  count = 2,
  className,
}: {
  kind: "device-card" | "session-row" | "code-lines" | "kpi-grid"
  count?: number
  className?: string
}) {
  if (kind === "device-card") {
    return (
      <div data-pi-skeleton="device-card" className={cn("grid gap-4 md:grid-cols-2", className)}>
        {Array.from({ length: count }).map((_, i) => (
          <div
            key={i}
            className="flex flex-col justify-between rounded-[24px] border border-(--cw-border) bg-(--cw-surface) p-5 shadow-(--cw-shadow-card)"
          >
            <div className="flex items-center gap-3.5">
              <div className="pi-skeleton-bar size-11 rounded-[15px]" />
              <div className="flex-1 space-y-2">
                <div className="pi-skeleton-bar h-4 w-32 rounded-full" />
                <div className="pi-skeleton-bar h-3 w-20 rounded-full" />
              </div>
            </div>
            <div className="mt-5 flex items-center gap-2">
              <div className="pi-skeleton-bar h-5 w-20 rounded-full" />
              <div className="pi-skeleton-bar h-5 w-24 rounded-full" />
            </div>
          </div>
        ))}
      </div>
    )
  }

  if (kind === "session-row") {
    return (
      <div data-pi-skeleton="session-row" className={cn("space-y-2", className)}>
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 rounded-[14px] bg-(--cw-surface) px-3.5 py-3">
            <div className="pi-skeleton-bar size-2.5 shrink-0 rounded-full" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="pi-skeleton-bar h-3.5 w-3/5 rounded-full" />
              <div className="pi-skeleton-bar h-3 w-2/5 rounded-full" />
            </div>
            <div className="pi-skeleton-bar h-3 w-10 shrink-0 rounded-full" />
          </div>
        ))}
      </div>
    )
  }

  if (kind === "kpi-grid") {
    return (
      <div data-pi-skeleton="kpi-grid" className={cn("grid grid-cols-2 gap-3 md:grid-cols-4", className)}>
        {Array.from({ length: count }).map((_, i) => (
          <div key={i} className="rounded-[18px] border border-(--cw-border) bg-(--cw-surface) p-4">
            <div className="pi-skeleton-bar h-3 w-16 rounded-full" />
            <div className="pi-skeleton-bar mt-3 h-7 w-24 rounded-[8px]" />
            <div className="pi-skeleton-bar mt-3 h-5 w-full rounded-[6px]" />
          </div>
        ))}
      </div>
    )
  }

  return (
    <div data-pi-skeleton="code-lines" className={cn("space-y-2.5 p-4", className)}>
      {Array.from({ length: count }).map((_, i) => (
        <div
          key={i}
          className="pi-skeleton-bar h-3.5 rounded-full"
          style={{ width: `${55 + ((i * 19) % 40)}%` }}
        />
      ))}
    </div>
  )
}

/* ============================================================================
 * 2. PiTagList — Tag Overflow collapsing extra chips into an expandable "+N" pill
 * ============================================================================ */
export interface PiTagItem {
  key: string
  label: string
  icon?: ReactNode
  title?: string
}

export function PiTagList({
  items,
  maxVisible = 3,
  stopPropagation = false,
  className,
}: {
  items: readonly PiTagItem[]
  maxVisible?: number
  stopPropagation?: boolean
  className?: string
}) {
  const [expanded, setExpanded] = useState(false)
  if (items.length === 0) return null
  const overflow = !expanded && items.length > maxVisible ? items.length - maxVisible : 0
  const visible = overflow > 0 ? items.slice(0, maxVisible) : items

  return (
    <div data-pi-tag-list="" className={cn("flex flex-wrap items-center gap-1.5", className)}>
      {visible.map((item) => (
        <span
          key={item.key}
          title={item.title ?? item.label}
          className="inline-flex max-w-full items-center gap-1 rounded-full bg-(--pi-nested-bg) px-2.5 py-0.5 text-(length:--cw-text-xs) text-(--cw-text-2)"
        >
          {item.icon}
          <span className="truncate">{item.label}</span>
        </span>
      ))}
      {overflow > 0 && (
        <button
          type="button"
          onClick={(e) => {
            if (stopPropagation) e.stopPropagation()
            hapticSelection()
            setExpanded(true)
          }}
          className="pi-tabular inline-flex items-center rounded-full border border-(--cw-divider-soft) bg-(--cw-surface) px-2 py-0.5 text-[11px] font-medium text-(--cw-pi-text-secondary) transition hover:border-(--cw-border-strong) hover:text-(--cw-text)"
        >
          {`+${overflow}`}
        </button>
      )}
    </div>
  )
}

/* ============================================================================
 * 3. PiSegmentedBar — Multi-segment proportional bar & countdown progress bar
 * ============================================================================ */
export type PiBarTone = "blue" | "green" | "amber" | "red" | "muted"

export interface PiSegmentedBarPart {
  key: string
  value: number
  label?: string
  tone?: PiBarTone
}

const TONE_BG: Record<PiBarTone, string> = {
  blue: "bg-(--cw-blue)",
  green: "bg-(--cw-green-solid)",
  amber: "bg-(--cw-pi-warning)",
  red: "bg-(--cw-red)",
  muted: "bg-(--cw-border-strong)",
}

export function PiSegmentedBar({
  parts,
  total,
  height = 6,
  ariaLabel,
  className,
}: {
  parts: readonly PiSegmentedBarPart[]
  total?: number
  height?: number
  ariaLabel?: string
  className?: string
}) {
  const sum = parts.reduce((acc, p) => acc + Math.max(0, p.value), 0)
  const denom = Math.max(total ?? sum, 0.0001)
  return (
    <div
      role="img"
      aria-label={ariaLabel}
      data-pi-segmented-bar=""
      className={cn("flex w-full overflow-hidden rounded-full bg-(--pi-nested-bg)", className)}
      style={{ height: `${height}px`, gap: parts.length > 1 ? "2px" : "0px" }}
    >
      {parts.map((part) => {
        const pct = Math.max(0, Math.min(100, (Math.max(0, part.value) / denom) * 100))
        if (pct <= 0) return null
        return (
          <div
            key={part.key}
            title={part.label}
            className={cn("h-full rounded-full transition-[width] duration-300 ease-out", TONE_BG[part.tone ?? "blue"])}
            style={{ width: `${pct}%` }}
          />
        )
      })}
    </div>
  )
}

/* ============================================================================
 * 4. PiSparkline — Lightweight pure SVG trend line (zero chart lib, zero hex)
 * ============================================================================ */
export function PiSparkline({
  values,
  width = 112,
  height = 28,
  ariaLabel,
  className,
}: {
  values: readonly number[]
  width?: number
  height?: number
  ariaLabel?: string
  className?: string
}) {
  const clean = values.map((v) => (Number.isFinite(v) && v >= 0 ? v : 0))
  if (clean.length < 2) return null
  const max = Math.max(...clean, 1)
  const min = Math.min(...clean, 0)
  const span = Math.max(max - min, 1)
  const pad = 2
  const innerW = width - pad * 2
  const innerH = height - pad * 2

  const pts = clean.map((v, i) => {
    const x = pad + (i / (clean.length - 1)) * innerW
    const y = pad + innerH - ((v - min) / span) * innerH
    return [Number(x.toFixed(2)), Number(y.toFixed(2))] as const
  })
  const linePath = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x} ${y}`).join(" ")
  const areaPath = `${linePath} L${pts[pts.length - 1][0]} ${height - pad} L${pts[0][0]} ${height - pad} Z`

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role={ariaLabel ? "img" : undefined}
      aria-label={ariaLabel}
      aria-hidden={ariaLabel ? undefined : true}
      data-pi-sparkline=""
      className={cn("block overflow-visible text-(--cw-blue)", className)}
    >
      <path d={areaPath} fill="currentColor" fillOpacity={0.12} />
      <path d={linePath} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/* ============================================================================
 * 5. PiNumberTicker — Smooth tabular-nums transition when aggregate values change
 * ============================================================================ */
export function PiNumberTicker({
  value,
  className,
}: {
  value: string | number
  className?: string
}) {
  const text = String(value)
  return (
    <span key={text} data-pi-number-ticker="" className={cn("pi-tabular pi-anim-ticker", className)}>
      {text}
    </span>
  )
}

/* ============================================================================
 * 6. PiBreadcrumb — Path breadcrumb with middle ellipsis collapse & segment click
 * ============================================================================ */
export function PiBreadcrumb({
  path,
  maxSegments = 4,
  onSelectPrefix,
  className,
}: {
  path: string
  maxSegments?: number
  onSelectPrefix?: (prefixPath: string) => void
  className?: string
}) {
  const normalized = String(path || "").replace(/\\/g, "/")
  const leadingSlash = normalized.startsWith("/")
  const rawParts = normalized.split("/").filter(Boolean)
  if (rawParts.length === 0) return null

  const collapsed = rawParts.length > maxSegments
  const head = collapsed ? rawParts.slice(0, 1) : rawParts
  const tail = collapsed ? rawParts.slice(-(maxSegments - 1)) : []
  const entries: Array<{ label: string; fullPath: string; ellipsis?: boolean; isLast: boolean }> = []

  if (!collapsed) {
    rawParts.forEach((seg, idx) => {
      const prefix = (leadingSlash ? "/" : "") + rawParts.slice(0, idx + 1).join("/")
      entries.push({ label: seg, fullPath: prefix, isLast: idx === rawParts.length - 1 })
    })
  } else {
    entries.push({
      label: head[0],
      fullPath: (leadingSlash ? "/" : "") + head[0],
      isLast: false,
    })
    entries.push({ label: "…", fullPath: "", ellipsis: true, isLast: false })
    const startIdx = rawParts.length - tail.length
    tail.forEach((seg, offset) => {
      const idx = startIdx + offset
      const prefix = (leadingSlash ? "/" : "") + rawParts.slice(0, idx + 1).join("/")
      entries.push({ label: seg, fullPath: prefix, isLast: idx === rawParts.length - 1 })
    })
  }

  return (
    <nav aria-label={t("File path")} data-pi-breadcrumb="" className={cn("flex min-w-0 items-center gap-1 overflow-hidden text-(length:--cw-text-xs)", className)}>
      {entries.map((entry, idx) => (
        <span key={`${entry.fullPath || "el"}-${idx}`} className="inline-flex min-w-0 items-center gap-1">
          {idx > 0 && <ChevronRight size={11} strokeWidth={1.7} aria-hidden className="shrink-0 text-(--cw-text-3)" />}
          {entry.ellipsis ? (
            <span className="shrink-0 text-(--cw-text-3)" title={path}>
              …
            </span>
          ) : entry.isLast || !onSelectPrefix ? (
            <span
              title={entry.fullPath}
              className={cn(
                "truncate font-(family-name:--cw-font-mono)",
                entry.isLast ? "font-medium text-(--cw-text)" : "text-(--cw-pi-text-secondary)",
              )}
            >
              {middleTruncateText(entry.label, 28)}
            </span>
          ) : (
            <button
              type="button"
              title={entry.fullPath}
              onClick={() => {
                hapticSelection()
                onSelectPrefix(entry.fullPath)
              }}
              className="truncate rounded-[6px] px-1 py-0.5 font-(family-name:--cw-font-mono) text-(--cw-pi-text-secondary) transition hover:bg-(--cw-row-hover) hover:text-(--cw-text)"
            >
              {middleTruncateText(entry.label, 20)}
            </button>
          )}
        </span>
      ))}
    </nav>
  )
}

/* ============================================================================
 * 7. PiOtpDisplay & PiOtpInput — 6-slot monospace OTP / pairing code boxes
 * ============================================================================ */
export function PiOtpDisplay({
  code,
  slots = 6,
  className,
}: {
  code: string
  slots?: number
  className?: string
}) {
  const chars = String(code || "")
    .replace(/\s+/g, "")
    .toUpperCase()
    .slice(0, slots)
    .split("")
  return (
    <div
      data-pi-otp-display=""
      aria-label={chars.join(" ")}
      className={cn("inline-flex items-center gap-1.5 select-all", className)}
    >
      {Array.from({ length: slots }).map((_, idx) => (
        <span
          key={idx}
          className="pi-tabular flex size-10 items-center justify-center rounded-[11px] border border-(--cw-border) bg-(--cw-bg) font-(family-name:--cw-font-mono) text-[18px] font-semibold text-(--cw-text) shadow-(--cw-shadow-card)"
        >
          {chars[idx] ?? ""}
        </span>
      ))}
    </div>
  )
}

export function PiOtpInput({
  value,
  onChange,
  slots = 6,
  ariaLabel = t("Pairing code"),
  className,
}: {
  value: string
  onChange: (next: string) => void
  slots?: number
  ariaLabel?: string
  className?: string
}) {
  const clean = String(value || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase().slice(0, slots)
  return (
    <div data-pi-otp-input="" className={cn("inline-flex items-center gap-1.5", className)}>
      {Array.from({ length: slots }).map((_, idx) => (
        <input
          key={idx}
          type="text"
          inputMode="text"
          maxLength={slots}
          aria-label={tpl`${ariaLabel} ${idx + 1}`}
          value={clean[idx] ?? ""}
          onChange={(e) => {
            const raw = e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase()
            if (raw.length > 1) {
              onChange(raw.slice(0, slots))
              return
            }
            const nextArr = Array.from({ length: slots }, (__, i) => clean[i] ?? "")
            nextArr[idx] = raw
            onChange(nextArr.join(""))
          }}
          className="pi-tabular size-10 rounded-[10px] border border-(--cw-border) bg-(--cw-bg) text-center font-(family-name:--cw-font-mono) text-[16px] font-semibold text-(--cw-text) focus:border-(--cw-blue) focus:outline-none"
        />
      ))}
    </div>
  )
}

/* ============================================================================
 * 8. PiStepIndicator — Clear 1-2-3 horizontal/vertical onboarding stepper
 * ============================================================================ */
export interface PiStepItem {
  title: string
  detail?: string
  done?: boolean
  active?: boolean
}

export function PiStepIndicator({
  steps,
  className,
}: {
  steps: readonly PiStepItem[]
  className?: string
}) {
  return (
    <ol data-pi-step-indicator="" className={cn("m-0 list-none space-y-2.5 p-0 text-left", className)}>
      {steps.map((step, idx) => (
        <li key={idx} className="flex items-start gap-2.5">
          <span
            aria-hidden
            className={cn(
              "pi-tabular mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold",
              step.done
                ? "bg-(--pi-tint-green) text-(--cw-green)"
                : step.active
                  ? "bg-(--cw-primary) text-(--cw-primary-fg)"
                  : "border border-(--cw-border) bg-(--pi-nested-bg) text-(--cw-pi-text-secondary)",
            )}
          >
            {step.done ? <Check size={11} strokeWidth={2.4} /> : idx + 1}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-(length:--cw-text-sm) font-medium text-(--cw-text)">{step.title}</div>
            {step.detail && (
              <div className="mt-0.5 text-(length:--cw-text-xs) leading-relaxed text-(--cw-pi-text-secondary)">
                {step.detail}
              </div>
            )}
          </div>
        </li>
      ))}
    </ol>
  )
}

