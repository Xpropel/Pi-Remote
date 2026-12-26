/**
 * Settings v2 shared primitive components.
 *
 * Visual class names start with `settings-` and consume only `--st-*` from tokens.css.
 * Status legend (design spec §2):
 *   existing / local: interactive; local persistence is handled by `act` from useSettings().
 *   bridge: read-only presentation + "Bridge required" badge, write controls disabled.
 *   reserved: unavailable presentation + "Design placeholder" badge.
 * Reads no relay or storage and defines no business copy.
 */
import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react"
import {
  Activity,
  ArrowLeft,
  Bell,
  Check,
  ChevronDown,
  ChevronRight,
  Cpu,
  Info,
  Keyboard,
  LockKeyhole,
  Monitor,
  Palette,
  Puzzle,
  ShieldCheck,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react"
import {
  SETTINGS_PAGE_META,
  SETTINGS_STATUS_BADGE,
  settingsItemInert,
  type SettingsIconName,
  type SettingsItemStatus,
  type SettingsPageId,
} from "./types.ts"
import { nextEnabledOptionIndex, radioArrowStep } from "./radioNav.ts"
import { t, tpl } from "../../i18n/index.ts"

const ICONS: Record<SettingsIconName, LucideIcon> = {
  SlidersHorizontal,
  Cpu,
  ShieldCheck,
  Puzzle,
  Palette,
  Monitor,
  Bell,
  Keyboard,
  LockKeyhole,
  Activity,
  Info,
}

export function SettingsIcon({ name, size = 15 }: { name: SettingsIconName; size?: number }) {
  const Icon = ICONS[name]
  return <Icon size={size} strokeWidth={1.55} aria-hidden="true" className="settings-icon" />
}

/**
 * Arrow-key navigation for radio groups: Left/Up previous, Right/Down next (wraps, skips disabled), moving focus and selection together.
 * Space stays unhandled for native button activation; inert groups ignore keys.
 */
function handleRadioArrow<T extends string>(
  event: ReactKeyboardEvent<HTMLElement>,
  options: readonly { value: T; disabled?: boolean }[],
  value: T | null,
  blocked: boolean,
  onChange?: (value: T) => void,
): void {
  const step = radioArrowStep(event.key)
  if (!step || blocked) return
  const current = options.findIndex((option) => option.value === value)
  const next = nextEnabledOptionIndex(options, current, step)
  if (next < 0) return
  event.preventDefault()
  const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')
  buttons[next]?.focus()
  if (!options[next]?.disabled) onChange?.(options[next].value)
}

export const SETTINGS_TITLE_TOOLTIP_DELAY_MS = 1500

interface TooltipCoords {
  x: number
  y: number
  placement: "above" | "below"
}

/**
 * 1.5s hover tooltip for titles: appears only after hovering longer than `SETTINGS_TITLE_TOOLTIP_DELAY_MS`,
 * clearing immediately on leave, pointerdown, scroll, or Esc; zero extra wrapper/listeners when `tooltip` is absent.
 */
export function SettingsHoverTitle({
  children,
  tooltip,
  className,
}: {
  children: ReactNode
  tooltip?: string
  className?: string
}) {
  if (!tooltip) return className ? <span className={className}>{children}</span> : <>{children}</>
  return <TooltipAnchor tooltip={tooltip} className={className}>{children}</TooltipAnchor>
}

function TooltipAnchor({ tooltip, children, className }: { tooltip: string; children: ReactNode; className?: string }) {
  const [tip, setTip] = useState<TooltipCoords | null>(null)
  const cleanup = useRef<(() => void) | null>(null)
  const anchorRef = useRef<HTMLSpanElement | null>(null)
  const id = useId()

  const close = useCallback(() => {
    cleanup.current?.()
    cleanup.current = null
    setTip(null)
  }, [])

  useLayoutEffect(() => () => cleanup.current?.(), [])

  const handleMouseEnter = () => {
    cleanup.current?.()
    // Escape and scrolling must cancel the pending timer too, not just an
    // already visible tooltip. Only the hovered title owns listeners.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close()
    }
    window.addEventListener("scroll", close, true)
    window.addEventListener("keydown", onKeyDown, true)
    const timer = window.setTimeout(() => {
      const el = anchorRef.current
      if (!el) return
      const rect = el.getBoundingClientRect()
      const placement = rect.top > 110 ? "above" : "below"
      const maxLeft = Math.max(12, window.innerWidth - 312)
      const x = Math.min(Math.max(12, Math.round(rect.left)), maxLeft)
      const y = placement === "above" ? Math.round(rect.top - 7) : Math.round(rect.bottom + 7)
      setTip({ x, y, placement })
    }, SETTINGS_TITLE_TOOLTIP_DELAY_MS)
    cleanup.current = () => {
      window.clearTimeout(timer)
      window.removeEventListener("scroll", close, true)
      window.removeEventListener("keydown", onKeyDown, true)
    }
  }

  return (
    <span
      ref={anchorRef}
      className={className ? `${className} settings-has-tooltip` : "settings-has-tooltip"}
      data-settings-tooltip=""
      aria-describedby={tip ? id : undefined}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={close}
      onPointerDown={close}
    >
      {children}
      {tip ? (
        <span
          id={id}
          role="tooltip"
          className={`settings-title-tip settings-title-tip--${tip.placement}`}
          style={{ left: `${tip.x}px`, top: `${tip.y}px` }}
        >
          {tooltip}
        </span>
      ) : null}
    </span>
  )
}

/* ------------------------------------------------------------------ */
/* Structure                                                           */
/* ------------------------------------------------------------------ */

export function SettingsPageTitle({ title, note, tooltip }: { title: string; note?: ReactNode; tooltip?: string }) {
  return (
    <header className="settings-page-head">
      <h1 className="settings-page-title">
        <SettingsHoverTitle tooltip={tooltip}>{title}</SettingsHoverTitle>
      </h1>
      {note ? <p className="settings-page-note">{note}</p> : null}
    </header>
  )
}

export function SettingsGroup({
  label,
  headerActions,
  description,
  tooltip,
  first = false,
  children,
}: {
  label?: string
  headerActions?: ReactNode
  description?: ReactNode
  tooltip?: string
  first?: boolean
  children: ReactNode
}) {
  return (
    <section className={first ? "settings-group settings-group--first" : "settings-group"}>
      {label && headerActions ? (
        <div className="settings-group-header">
          <h2 className="settings-group-label">
            <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
          </h2>
          <div className="settings-group-actions">{headerActions}</div>
        </div>
      ) : label ? (
        <h2 className="settings-group-label">
          <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
        </h2>
      ) : null}
      <div className="settings-card">{children}</div>
      {description ? <p className="settings-group-description">{description}</p> : null}
    </section>
  )
}

export function SettingsNote({ children }: { children: ReactNode }) {
  return <p className="settings-note">{children}</p>
}

/** Back button ("Return to session" in left rail); caller owns navigation via onClick. */
export function SettingsBackButton({ label = t("Return to session"), onClick }: { label?: string; onClick: () => void }) {
  return (
    <button type="button" className="settings-back" onClick={onClick}>
      <ArrowLeft size={16} strokeWidth={1.6} aria-hidden="true" className="settings-back-icon" />
      <span>{label}</span>
    </button>
  )
}

/* ------------------------------------------------------------------ */
/* Status badge                                                        */
/* ------------------------------------------------------------------ */

export function SettingsStatusBadge({ status }: { status?: SettingsItemStatus }) {
  if (!status) return null
  const label = SETTINGS_STATUS_BADGE[status]
  if (!label) return null
  return (
    <span className={`settings-badge settings-badge--${status}`} data-settings-badge={status}>
      {label}
    </span>
  )
}

function RowTitle({ title, status, tooltip }: { title: ReactNode; status?: SettingsItemStatus; tooltip?: string }) {
  return (
    <span className="settings-row-title">
      <SettingsHoverTitle tooltip={tooltip} className="settings-row-title-text">
        {title}
      </SettingsHoverTitle>
      <SettingsStatusBadge status={status} />
    </span>
  )
}

function RowCopy({
  title,
  description,
  status,
  tooltip,
}: {
  title: ReactNode
  description?: ReactNode
  status?: SettingsItemStatus
  tooltip?: string
}) {
  return (
    <span className="settings-row-grow">
      <RowTitle title={title} status={status} tooltip={tooltip} />
      {description ? <span className="settings-row-description">{description}</span> : null}
    </span>
  )
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

export interface SettingsRowProps {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  status?: SettingsItemStatus
  disabled?: boolean
  children?: ReactNode
  className?: string
}

/** Standard row: title/description on left, controls on right. bridge/reserved rows are auto-marked inert with a badge. */
export function SettingsRow({ title, description, tooltip, status, disabled, children, className }: SettingsRowProps) {
  const inert = settingsItemInert(status, disabled)
  return (
    <div
      className={className ? `settings-row ${className}` : "settings-row"}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <RowCopy title={title} description={description} status={status} tooltip={tooltip} />
      {children ? (
        <span className="settings-row-controls" inert={inert || undefined}>
          {children}
        </span>
      ) : null}
    </div>
  )
}

/** Read-only info row for bridge (default) and existing display states. */
export function SettingsReadOnlyRow({
  title,
  description,
  tooltip,
  value,
  status = "bridge",
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  value: ReactNode
  status?: SettingsItemStatus
}) {
  return (
    <SettingsRow title={title} description={description} tooltip={tooltip} status={status}>
      <span className="settings-value">{value}</span>
    </SettingsRow>
  )
}

/** Full-row action with chevron (e.g. Re-pair, Connection diagnostics). */
export function SettingsActionRow({
  title,
  description,
  tooltip,
  status,
  disabled,
  onClick,
  value,
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  status?: SettingsItemStatus
  disabled?: boolean
  onClick?: () => void
  value?: ReactNode
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <button
      type="button"
      className="settings-row settings-row--action"
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
      disabled={inert}
      onClick={() => {
        if (!inert) onClick?.()
      }}
    >
      <RowCopy title={title} description={description} status={status} tooltip={tooltip} />
      <span className="settings-row-controls">
        {value ? <span className="settings-value">{value}</span> : null}
        <ChevronRight size={14} strokeWidth={2} aria-hidden="true" className="settings-chevron" />
      </span>
    </button>
  )
}

export interface SettingsActionButtonProps {
  title: ReactNode
  label?: ReactNode
  hint?: string
  disabled?: boolean
  tone?: "default" | "primary" | "danger"
  leading?: ReactNode
  dataOp?: string
  ariaExpanded?: boolean
  onClick?: () => void
}

/** Compact horizontal action button for multi-button toolbars / side-by-side row actions. */
export function SettingsActionButton({
  title,
  label,
  hint,
  disabled,
  tone = "default",
  leading,
  dataOp,
  ariaExpanded,
  onClick,
}: SettingsActionButtonProps) {
  const toneClass =
    tone === "primary"
      ? " settings-button--primary"
      : tone === "danger"
        ? " settings-button--danger"
        : ""
  return (
    <button
      type="button"
      className={`settings-button settings-button--compact${toneClass}`}
      disabled={disabled}
      title={hint ?? (typeof title === "string" ? title : undefined)}
      data-settings-op={dataOp}
      aria-expanded={ariaExpanded}
      onClick={() => {
        if (!disabled) onClick?.()
      }}
    >
      {leading}
      <span>{label ?? title}</span>
    </button>
  )
}

/** Compact multi-button action row: copy on left, button group on right (or button-only strip). */
export function SettingsActionBar({
  title,
  description,
  tooltip,
  children,
}: {
  title?: ReactNode
  description?: ReactNode
  tooltip?: string
  children: ReactNode
}) {
  const hasCopy = title != null || description != null
  if (!hasCopy) {
    return (
      <div className="settings-row settings-action-bar is-strip">
        <span className="settings-action-bar-btns">{children}</span>
      </div>
    )
  }
  return (
    <div className="settings-row settings-action-bar">
      <span className="settings-action-bar-copy">
        {title ? (
          <span className="settings-row-title">
            <SettingsHoverTitle tooltip={tooltip} className="settings-row-title-text">
              {title}
            </SettingsHoverTitle>
          </span>
        ) : null}
        {description ? <span className="settings-row-description">{description}</span> : null}
      </span>
      <span className="settings-action-bar-btns">{children}</span>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Form controls                                                       */
/* ------------------------------------------------------------------ */

export function SettingsSwitch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange?: (checked: boolean) => void
  /** Accessible label; visual label sits in the row title. */
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      className={checked ? "settings-switch is-on" : "settings-switch"}
      onClick={() => {
        if (!disabled) onChange?.(!checked)
      }}
    >
      <span className="settings-switch-thumb" aria-hidden="true" />
    </button>
  )
}

export interface SettingsOption<T extends string> {
  value: T
  label: ReactNode
  disabled?: boolean
}

export function SettingsRadioGroup<T extends string>({
  label,
  description,
  tooltip,
  value,
  options,
  onChange,
  disabled,
  status,
}: {
  label: string
  description?: ReactNode
  tooltip?: string
  value: T | null
  options: readonly SettingsOption<T>[]
  onChange?: (value: T) => void
  disabled?: boolean
  status?: SettingsItemStatus
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <div
      className="settings-row settings-row--stack"
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <RowCopy title={label} description={description} status={status} tooltip={tooltip} />
      <div
        className="settings-radio-group"
        role="radiogroup"
        aria-label={label}
        inert={inert || undefined}
        onKeyDown={(event) => handleRadioArrow(event, options, value, inert, onChange)}
      >
        {options.map((option) => {
          const on = option.value === value
          const off = inert || option.disabled
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={off}
              className={on ? "settings-radio is-on" : "settings-radio"}
              onClick={() => {
                if (!off) onChange?.(option.value)
              }}
            >
              <span className="settings-radio-ring" aria-hidden="true" />
              <span className="settings-radio-label">{option.label}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function SettingsInlineRadio<T extends string>({
  label,
  description,
  tooltip,
  value,
  options,
  onChange,
  disabled,
  status,
}: {
  label: string
  description?: ReactNode
  tooltip?: string
  value: T | null
  options: readonly SettingsOption<T>[]
  onChange?: (value: T) => void
  disabled?: boolean
  status?: SettingsItemStatus
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <SettingsRow title={label} description={description} tooltip={tooltip} status={status} disabled={disabled}>
      <span
        className="settings-inline-options"
        role="radiogroup"
        aria-label={label}
        onKeyDown={(event) => handleRadioArrow(event, options, value, inert, onChange)}
      >
        {options.map((option) => {
          const on = option.value === value
          const off = inert || option.disabled
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={on}
              disabled={off}
              className={on ? "settings-inline-option is-on" : "settings-inline-option"}
              onClick={() => {
                if (!off) onChange?.(option.value)
              }}
            >
              <span className="settings-inline-ring" aria-hidden="true" />
              <span>{option.label}</span>
            </button>
          )
        })}
      </span>
    </SettingsRow>
  )
}

export function SettingsSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  /** Accessible label for the control; visual heading is usually provided by SettingsGroup. */
  label: string
  value: T
  options: readonly (SettingsOption<T> & { icon?: SettingsIconName })[]
  onChange: (value: T) => void
  disabled?: boolean
}) {
  return (
    <div
      className="settings-segmented"
      role="radiogroup"
      aria-label={label}
      data-settings-segmented=""
      onKeyDown={(event) => handleRadioArrow(event, options, value, disabled === true, onChange)}
    >
      {options.map((option) => {
        const on = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={typeof option.label === "string" ? option.label : undefined}
            disabled={disabled || option.disabled}
            className={on ? "settings-segment is-on" : "settings-segment"}
            onClick={() => {
              if (!disabled && !option.disabled && !on) onChange(option.value)
            }}
          >
            {option.icon ? <SettingsIcon name={option.icon} size={13.5} /> : null}
            <span>{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function SettingsSelect<T extends string>({
  label,
  description,
  tooltip,
  value,
  options,
  groups,
  onChange,
  disabled,
  status,
}: {
  label: string
  description?: ReactNode
  tooltip?: string
  value: T
  options: readonly SettingsOption<T>[]
  /** Optional grouped options, rendered as <optgroup> after the flat ones
   *  (F7: the default-model select groups hundreds of models by provider). */
  groups?: readonly { label: string; options: readonly SettingsOption<T>[] }[]
  onChange?: (value: T) => void
  disabled?: boolean
  status?: SettingsItemStatus
}) {
  const inert = settingsItemInert(status, disabled)
  const renderOption = (option: SettingsOption<T>) => (
    <option key={option.value} value={option.value} disabled={option.disabled}>
      {option.label}
    </option>
  )
  return (
    <SettingsRow title={label} description={description} tooltip={tooltip} status={status} disabled={disabled}>
      <span className="settings-select-wrap">
        <select
          className="settings-select"
          aria-label={label}
          value={value}
          disabled={inert}
          onChange={(event) => {
            if (!inert) onChange?.(event.target.value as T)
          }}
        >
          {options.map(renderOption)}
          {groups?.map((group) => (
            <optgroup key={group.label} label={group.label}>
              {group.options.map(renderOption)}
            </optgroup>
          ))}
        </select>
        <ChevronDown size={14} strokeWidth={2} aria-hidden="true" className="settings-select-chevron" />
      </span>
    </SettingsRow>
  )
}

export function SettingsSlider({
  label,
  description,
  tooltip,
  value,
  min,
  max,
  step = 1,
  onChange,
  disabled,
  status,
  lowLabel,
  highLabel,
}: {
  label: string
  description?: ReactNode
  tooltip?: string
  value: number
  min: number
  max: number
  step?: number
  onChange?: (value: number) => void
  disabled?: boolean
  status?: SettingsItemStatus
  lowLabel?: string
  highLabel?: string
}) {
  const inert = settingsItemInert(status, disabled)
  const safeMin = Math.min(min, max)
  const safeMax = Math.max(min, max)
  const clamped = Math.min(safeMax, Math.max(safeMin, value))
  const percent = safeMax === safeMin ? 0 : ((clamped - safeMin) / (safeMax - safeMin)) * 100
  const style = { "--settings-slider-fill": `${percent}%` } as CSSProperties
  return (
    <div
      className="settings-row settings-row--stack"
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <RowCopy title={label} description={description} status={status} tooltip={tooltip} />
      <div className="settings-slider-row">
        {lowLabel ? <span className="settings-slider-end">{lowLabel}</span> : null}
        <input
          type="range"
          className="settings-slider"
          style={style}
          aria-label={label}
          min={safeMin}
          max={safeMax}
          step={step}
          value={clamped}
          disabled={inert}
          onChange={(event) => {
            if (!inert) onChange?.(Number(event.target.value))
          }}
        />
        {highLabel ? <span className="settings-slider-end">{highLabel}</span> : null}
        <output className="settings-slider-value">{clamped}</output>
      </div>
    </div>
  )
}

export interface SettingsColorOption {
  value: string
  label: string
  /** Token or design-specified color value passed by caller; rendered as-is. */
  color: string
}

export function SettingsColorDots({
  label,
  description,
  tooltip,
  value,
  options,
  onChange,
  disabled,
  status,
}: {
  label?: string
  description?: ReactNode
  tooltip?: string
  value: string | null
  options: readonly SettingsColorOption[]
  onChange?: (value: string) => void
  disabled?: boolean
  status?: SettingsItemStatus
}) {
  const inert = settingsItemInert(status, disabled)
  const control = (
    <ColorPicker key={inert ? "disabled" : "enabled"} label={label} value={value}
      options={options} inert={inert} onChange={onChange} />
  )
  if (!label) return control
  return (
    <SettingsRow title={label} description={description} tooltip={tooltip} disabled={disabled} status={status}>
      {control}
    </SettingsRow>
  )
}

function ColorPicker({ label, value, options, inert, onChange }: {
  label?: string
  value: string | null
  options: readonly SettingsColorOption[]
  inert: boolean
  onChange?: (value: string) => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const groupId = useId()
  const dismiss = useCallback(() => {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }, [])
  const activeOption = options.find((option) => option.value === value) ?? options[0]

  useLayoutEffect(() => {
    if (!open) return
    wrapRef.current?.querySelector<HTMLButtonElement>('[role="radio"][tabindex="0"]')?.focus({ preventScroll: true })
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault()
        event.stopPropagation()
        dismiss()
      }
    }
    window.addEventListener("pointerdown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown, true)
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown, true)
    }
  }, [open, dismiss])

  return (
    <span ref={wrapRef} className="settings-color-picker" onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
    }}>
      <button
        ref={trigger}
        type="button"
        className="settings-color-trigger"
        disabled={inert}
        aria-controls={open ? groupId : undefined}
        aria-expanded={open}
        aria-label={label ?? activeOption?.label ?? t("Color")}
        onClick={() => {
          if (!inert) setOpen((prev) => !prev)
        }}
      >
        <span
          className="settings-color-trigger-dot"
          style={{ "--settings-dot-color": activeOption?.color } as CSSProperties}
          aria-hidden="true"
        />
        <span className="settings-color-trigger-label">{activeOption?.label ?? ""}</span>
        <ChevronDown size={14} strokeWidth={1.7} aria-hidden="true" className="settings-color-trigger-chevron" />
      </button>
      {open ? (
        <span
          className="settings-color-menu settings-color-dots"
          id={groupId}
          role="radiogroup"
          aria-label={label ?? t("Color")}
          onKeyDown={(event) => handleRadioArrow(event, options, value, inert, onChange)}
        >
          {options.map((option) => {
            const on = option.value === value
            const style = { "--settings-dot-color": option.color } as CSSProperties
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={on}
                tabIndex={option === activeOption ? 0 : -1}
                aria-label={typeof option.label === "string" ? option.label : undefined}
                title={option.label}
                disabled={inert}
                className={on ? "settings-color-option is-on" : "settings-color-option"}
                onClick={() => {
                  if (!inert) {
                    onChange?.(option.value)
                    dismiss()
                  }
                }}
              >
                <span className="settings-color-dot" style={style} aria-hidden="true" />
                <span className="settings-color-option-label">{option.label}</span>
                {on ? <Check size={14} strokeWidth={2} aria-hidden="true" className="settings-color-option-check" /> : null}
              </button>
            )
          })}
        </span>
      ) : null}
    </span>
  )
}

/* ------------------------------------------------------------------ */
/* Keycaps / shortcut recording                                        */
/* ------------------------------------------------------------------ */

const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS"])

function keycapOf(key: string): string {
  switch (key) {
    case " ":
      return "Space"
    case "Escape":
      return "Esc"
    case "ArrowUp":
      return "↑"
    case "ArrowDown":
      return "↓"
    case "ArrowLeft":
      return "←"
    case "ArrowRight":
      return "→"
    case "Backspace":
      return "⌫"
    case "Delete":
      return "⌦"
    case "CapsLock":
      return "Caps Lock"
    default:
      return key.length === 1 ? key.toUpperCase() : key
  }
}

function chordOf(event: React.KeyboardEvent<HTMLButtonElement>): string[] {
  if (MODIFIER_KEYS.has(event.key)) return []
  const keys: string[] = []
  if (event.metaKey) keys.push("⌘")
  if (event.ctrlKey) keys.push("Ctrl")
  if (event.altKey) keys.push("⌥")
  if (event.shiftKey) keys.push("⇧")
  const key = keycapOf(event.key)
  if (key) keys.push(key)
  return keys.slice(0, 4)
}

export function SettingsKeycaps({ keys }: { keys: readonly string[] }) {
  return (
    <span className="settings-keycaps">
      {keys.map((key, index) => (
        <kbd className="settings-keycap" key={`${key}-${index}`}>
          {key}
        </kbd>
      ))}
    </span>
  )
}

/**
 * Click to start recording, then press a chord to replace; Esc is recorded literally (not cancel);
 * click again or blur to cancel. Events stop propagating to settings or host shortcut layers.
 */
export function SettingsShortcutCapture({
  label,
  keys,
  onChange,
  disabled,
}: {
  label: string
  keys: readonly string[]
  onChange?: (keys: string[]) => void
  disabled?: boolean
}) {
  const [recording, setRecording] = useState(false)
  return (
    <button
      type="button"
      className={recording ? "settings-keycap-capture is-recording" : "settings-keycap-capture"}
      aria-label={recording ? t("Press a new keyboard shortcut") : tpl`${label}, click to change keybinding`}
      aria-pressed={recording}
      disabled={disabled}
      onClick={() => {
        if (!disabled) setRecording((value) => !value)
      }}
      onBlur={() => setRecording(false)}
      onKeyDown={(event) => {
        if (!recording) return
        if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
          setRecording(false)
          return
        }
        event.preventDefault()
        event.stopPropagation()
        const chord = chordOf(event)
        if (chord.length === 0) return
        onChange?.(chord)
        setRecording(false)
      }}
    >
      {recording ? <span className="settings-keycap-recording">{t("Press a new key…")}</span> : <SettingsKeycaps keys={keys} />}
    </button>
  )
}

/* ------------------------------------------------------------------ */
/* Meta                                                                */
/* ------------------------------------------------------------------ */

export function SettingsStatusDot({ tone }: { tone: "online" | "offline" | "waiting" | "error" }) {
  return <span className={`settings-dot settings-dot--${tone}`} aria-hidden="true" />
}

export function SettingsPlaceholder({ page }: { page: SettingsPageId }) {
  const meta = SETTINGS_PAGE_META[page]
  return (
    <div className="settings-page settings-placeholder" data-settings-placeholder={page}>
      <SettingsPageTitle title={meta.label} />
      <SettingsGroup label={t("Implementation status")} first>
        <SettingsRow title={t("This page's skeleton is in place")} description={t("Content will be implemented in later stages according to the design. Components, state, and persistence interfaces are already in place.")} />
      </SettingsGroup>
    </div>
  )
}

export {
  ExtensionResourceModal,
  type ExtensionResourceModalProps,
} from "./ExtensionResourceModal.tsx"

export {
  ProviderConfigModal,
  ModelConfigModal,
  ProviderModelsFetchModal,
  type ModelConfigModel,
  type ModelConfigProvider,
  type UpsertProviderPayload,
  type UpsertModelPayload,
  type FetchedProviderModel,
  type FetchedProviderModelsResult,
  type ProviderConfigModalProps,
  type ModelConfigModalProps,
  type ProviderModelsFetchModalProps,
} from "./ConfigModals.tsx"
