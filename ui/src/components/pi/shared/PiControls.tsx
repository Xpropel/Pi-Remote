import { useEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { MenuItem, MenuLabel, MenuSearch, MenuSeparator, MenuSurface } from "@/components/kit"
import { Check, Copy, Layers } from "@/components/kit/icons"
import { paletteMatches } from "@/pi/model/composerInput"
import { piAgo, piDuration, piPercent, piTokens } from "./format"
import { PiPlatformIcon } from "./PiMark"
import { usePiMenuSurface } from "./layers"
import type { PiDevice } from "./types"
import { t, tpl } from "../../../i18n/index.ts"

/* ======================= Copy Field ======================= */

export interface PiCopyFieldProps {
  value: string
  /** Gray label above the field. */
  label?: ReactNode
  /** md = height --cw-pi-field-h (desktop 32, phone 44, default); sm = compact 24px field (fits 28px composer status row). */
  size?: "md" | "sm"
  className?: string
}

/**
 * Single-line monospace value + "Copy" button (design §6.3): swaps to check / "Copied" for 1.2s after copy.
 * Height is --cw-pi-field-h (desktop 32, phone 44); "Copy" hit target matches field height.
 */
export function PiCopyField({ value, label, size = "md", className }: PiCopyFieldProps) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = () => {
    void navigator.clipboard?.writeText(value).catch(() => undefined)
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1200)
  }
  return (
    <div data-pi-copy-field="" className={cn("flex min-w-0 flex-col gap-1", className)}>
      {label != null && <span className="text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{label}</span>}
      <div
        className={cn(
          "flex min-w-0 items-center border border-solid border-(--cw-border) bg-(--cw-surface)",
          size === "sm" ? "h-6 rounded-(--cw-radius-button) pl-2" : "h-(--cw-pi-field-h) rounded-(--cw-radius-input) pl-2.5",
        )}
      >
        <code
          className={cn(
            "min-w-0 flex-1 truncate font-mono leading-(--cw-leading-tight) text-(--cw-text)",
            size === "sm" ? "text-[11.5px]" : "text-(length:--cw-text-code)",
          )}
        >
          {value}
        </code>
        <button
          type="button"
          onClick={copy}
          aria-label={copied ? t("Copied") : tpl`Copy ${value}`}
          className={cn(
            "ml-1 inline-flex h-full shrink-0 items-center gap-1 border-l border-solid border-(--cw-border) text-(length:--cw-text-sm) text-(--cw-text-2) outline-none select-none hover:bg-(--cw-text)/5",
            size === "sm"
              ? "rounded-r-(--cw-radius-button) px-1.5"
              : // Hit target covers top/bottom 1px borders to equal field height --cw-pi-field-h (phone 44, design §4.4; visual unchanged).
                "relative rounded-r-(--cw-radius-input) px-2.5 after:absolute after:inset-x-0 after:-inset-y-px after:content-['']",
          )}
        >
          {copied ? (
            <Check aria-hidden size={14} strokeWidth={2} className="text-(--cw-blue)" />
          ) : (
            <Copy aria-hidden size={14} strokeWidth={1.5} />
          )}
          {copied ? t("Copied") : t("Copy")}
        </button>
      </div>
    </div>
  )
}

/* ======================= Context Ring ======================= */

export interface PiContextRingProps {
  /** Context usage percentage (e.g. 30.9); null = unknown. */
  percent: number | null
  /** Window size is reliable (`contextUsage.contextWindow`); when untrusted, show token count only without a ring. */
  trusted: boolean
  /** Token count displayed when window is untrusted. */
  tokens?: number | null
  /** Outer diameter, default 14. */
  size?: number
  /** Show "30.9%" label after the ring. */
  showLabel?: boolean
  className?: string
}

/**
 * Context ring (design E13): light gray track + clockwise arc from 12 o'clock; <70 gray, 70-89 dark, >=90 red (inferred).
 * Geometry matches ch2/ContextRing (drawn directly because original supports only one color).
 */
export function PiContextRing({ percent, trusted, tokens, size = 14, showLabel = false, className }: PiContextRingProps) {
  if (!trusted || percent == null) {
    return (
      <span data-pi-context-ring="untrusted" className={cn("tabular-nums", className)}>
        {tokens != null ? `${piTokens(tokens)} tokens` : "—"}
      </span>
    )
  }
  const sw = 1.75
  const r = (size - sw) / 2
  const c = size / 2
  const circ = 2 * Math.PI * r
  const frac = Math.min(1, Math.max(0, percent / 100))
  const tone = percent >= 90 ? "var(--cw-pi-error)" : percent >= 70 ? "var(--cw-text)" : "var(--cw-text-3)"
  return (
    <span data-pi-context-ring={percent >= 90 ? "high" : percent >= 70 ? "warn" : "ok"} className={cn("inline-flex items-center gap-1.5", className)}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={tpl`Context ${piPercent(percent)}%`} className="block shrink-0">
        <circle cx={c} cy={c} r={r} fill="none" stroke="var(--cw-border)" strokeWidth={sw} />
        {frac > 0 && (
          <circle
            cx={c}
            cy={c}
            r={r}
            fill="none"
            stroke={tone}
            strokeWidth={sw}
            strokeLinecap="round"
            strokeDasharray={tpl`${frac * circ} ${circ}`}
            transform={`rotate(-90 ${c} ${c})`}
          />
        )}
      </svg>
      {showLabel && <span className="tabular-nums">{piPercent(percent)}%</span>}
    </span>
  )
}

/* ======================= Device Menu ======================= */

/** Device row secondary text: e.g. "Online · 5h 12m window left" / "Offline · last online 1d ago". */
export function piDeviceStatusText(device: PiDevice, now: number): string {
  if (device.online) {
    return device.windowExpiresAt ? tpl`Online · ${piDuration(device.windowExpiresAt - now)} window remaining` : t("Online")
  }
  const ago = piAgo(device.lastAttachAt, now)
  return ago ? tpl`Disconnected · ${ago} online` : t("Not connected")
}

export interface PiDeviceMenuProps {
  devices: PiDevice[]
  /** Session count per device (trailing gray count). */
  counts: Record<string, number>
  /** Current selection (device id or "all"). */
  value?: string
  /** Show "All devices" as first item. */
  allowAll?: boolean
  /** Menu section heading (e.g. "Run on", "Devices"). */
  title?: string
  /** Phone sheet layout: strip card chrome and use mobile row height (48). */
  asSheet?: boolean
  /** Extra item below separator (e.g. "Pair new device..."). */
  footer?: ReactNode
  /** Relative time anchor. */
  now: number
  /** P4: called on row selection (device id or "all"); closes automatically inside PiMenu. */
  onSelect?: (value: string) => void
  className?: string
}

/**
 * Device list menu (design C02 / C03): icon + name + status subtitle + trailing count, checkmark on current item (not pinned); shows search when >6 devices.
 * Composed from kit MenuSurface (static), MenuLabel, MenuItem, MenuSeparator, MenuSearch (see ch4/RunOnMenu L2).
 * P6: search filters by device name (same as PiFolderPicker, paletteMatches; "All devices" included); 16px tall 44 in phone sheet (design §4.2 rule 8, §4.4).
 */
export function PiDeviceMenu({ devices, counts, value, allowAll = false, title, asSheet = false, footer, now, onSelect, className }: PiDeviceMenuProps) {
  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  // P4: inside PiMenu render as Radix dropdown content; elsewhere (static or embedded sheet) stay static.
  // asSheet (reused inside another menu/sheet) avoids nesting another Radix Content.
  const surface = usePiMenuSurface()
  const searchable = devices.length > 6
  const [query, setQuery] = useState("")
  const q = searchable ? query : ""
  const shown = devices.filter((device) => paletteMatches(q, device.name))
  const showAll = allowAll && paletteMatches(q, t("All devices"))
  return (
    <MenuSurface
      {...(asSheet ? undefined : surface)}
      data-pi-device-menu=""
      className={cn(asSheet ? "w-full bg-transparent p-0 shadow-none" : "w-[300px]", className)}
    >
      {searchable && (
        <MenuSearch
          placeholder={t("Search devices…")}
          aria-label={t("Search devices")}
          value={query}
          onValueChange={setQuery}
          className={cn(asSheet && "h-11 text-[16px]")}
        />
      )}
      {title && <MenuLabel>{title}</MenuLabel>}
      {showAll && (
        <MenuItem
          icon={<Layers />}
          checked={value === "all"}
          trailing={<span className="text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) tabular-nums">{total}</span>}
          onSelect={onSelect && (() => onSelect("all"))}
        >{t("All devices")}</MenuItem>
      )}
      {searchable && !showAll && shown.length === 0 && (
        <div className={cn("px-2 py-1.5 text-(--cw-pi-text-secondary)", asSheet ? "text-[13px]" : "text-(length:--cw-text-sm)")}>{t("No matching devices")}</div>
      )}
      {shown.map((device) => (
        <MenuItem
          key={device.id}
          data-pi-device={device.id}
          icon={<PiPlatformIcon platform={device.platform} size={16} className="text-(--cw-icon-fg)" />}
          subtitle={<span className="text-(--cw-pi-text-secondary)">{piDeviceStatusText(device, now)}</span>}
          checked={value === device.id}
          trailing={
            <span className="text-(length:--cw-text-sm) text-(--cw-pi-text-secondary) tabular-nums">{counts[device.id] ?? 0}{t(" sessions")}</span>
          }
          className={cn(!device.online && "[&_[data-slot=menu-item-label]]:text-(--cw-text-2)")}
          onSelect={onSelect && (() => onSelect(device.id))}
        >
          {device.name}
        </MenuItem>
      ))}
      {footer != null && (
        <>
          <MenuSeparator />
          {footer}
        </>
      )}
    </MenuSurface>
  )
}
