/**
 * Mobile settings · touch primitives.
 *
 * Shares status contract (◐ read-only + "Bridge required" / ◌ unavailable + "Reserved") and select primitives
 * (SettingsStatusBadge / SettingsStatusDot / SettingsKeycaps / SettingsShortcutCapture) with desktop,
 * rebuilt for mobile: single full-width column, row height >=44, touch-sized switches/segments/options.
 *
 * Uses `sm-` class prefix throughout; colors consume --st-* only, never hardcoded.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { Check, ChevronDown, ChevronRight, ChevronUp } from "lucide-react"
import { hapticSelection } from "@/platform/haptics"
import { settingsItemInert, type SettingsItemStatus } from "../types.ts"
import { SettingsHoverTitle, SettingsStatusBadge, SettingsStatusDot } from "../ui.tsx"
import { t } from "../../../i18n/index.ts"

/* ------------------------------------------------------------------ */
/* Structure                                                           */
/* ------------------------------------------------------------------ */

export function MobilePageBody({ children, page }: { children: ReactNode; page: string }) {
  return (
    <div className="sm-page" data-sm-page={page}>
      {children}
    </div>
  )
}

/** Section: title outside card; card itself is a single-column rounded-14 container. */
export function MobileGroup({
  label,
  headerActions,
  description,
  tooltip,
  footnote,
  badge,
  children,
  stacked = false,
}: {
  label?: string
  headerActions?: ReactNode
  description?: ReactNode
  tooltip?: string
  footnote?: ReactNode
  /** Show badge once beside the section title when all rows share the same status (read-only/reserved). */
  badge?: SettingsItemStatus
  children: ReactNode
  /** When true, omit outer card wrapper so children act as cards (e.g. style cards / index groups). */
  stacked?: boolean
}) {
  return (
    <section className="sm-group">
      {label && headerActions ? (
        <div className="sm-group-header">
          <h2 className="sm-group-label">
            <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
            <SettingsStatusBadge status={badge} />
          </h2>
          <div className="sm-group-actions">{headerActions}</div>
        </div>
      ) : label ? (
        <h2 className="sm-group-label">
          <SettingsHoverTitle tooltip={tooltip}>{label}</SettingsHoverTitle>
          <SettingsStatusBadge status={badge} />
        </h2>
      ) : null}
      {description ? <p className="sm-group-description">{description}</p> : null}
      {stacked ? <div className="sm-group-stack">{children}</div> : <div className="sm-card">{children}</div>}
      {footnote ? <p className="sm-group-footnote">{footnote}</p> : null}
    </section>
  )
}

/** Standalone card (same style as section card, used for index / stats / notice boxes). */
export function MobileCard({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={className ? `sm-card ${className}` : "sm-card"}>{children}</div>
}

export function MobileNote({ children }: { children: ReactNode }) {
  return <p className="sm-note">{children}</p>
}

/** Bordered callout box (top of shortcuts page / approval policy box). */
export function MobileBanner({ children }: { children: ReactNode }) {
  return <div className="sm-banner">{children}</div>
}

/* ------------------------------------------------------------------ */
/* Rows                                                                */
/* ------------------------------------------------------------------ */

function RowTitle({ title, status, tooltip }: { title: ReactNode; status?: SettingsItemStatus; tooltip?: string }) {
  return (
    <span className="sm-row-title">
      <SettingsHoverTitle tooltip={tooltip} className="sm-row-title-text">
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
    <span className="sm-row-copy">
      <RowTitle title={title} status={status} tooltip={tooltip} />
      {description ? <span className="sm-row-description">{description}</span> : null}
    </span>
  )
}

export interface MobileRowProps {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  status?: SettingsItemStatus
  disabled?: boolean
  children?: ReactNode
  className?: string
}

/** Standard row: title/desc left, control right; ◐ / ◌ auto-set inert and show badge. */
export function MobileRow({ title, description, tooltip, status, disabled, children, className }: MobileRowProps) {
  const inert = settingsItemInert(status, disabled)
  return (
    <div
      className={className ? `sm-row ${className}` : "sm-row"}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <RowCopy title={title} description={description} status={status} tooltip={tooltip} />
      {children ? (
        <span className="sm-row-control" inert={inert || undefined}>
          {children}
        </span>
      ) : null}
    </div>
  )
}

/** Read-only info row (● display / ◐ read-only value). */
export function MobileReadOnlyRow({
  title,
  description,
  tooltip,
  value,
  status,
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  value: ReactNode
  status?: SettingsItemStatus
}) {
  return (
    <MobileRow title={title} description={description} tooltip={tooltip} status={status}>
      <span className="sm-value">{value}</span>
    </MobileRow>
  )
}

/** Full-row action (chevron). */
export function MobileActionRow({
  title,
  description,
  tooltip,
  status,
  disabled,
  onClick,
  value,
  leading,
  danger,
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  status?: SettingsItemStatus
  disabled?: boolean
  onClick?: () => void
  value?: ReactNode
  leading?: ReactNode
  danger?: boolean
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <button
      type="button"
      className={danger ? "sm-row sm-row--action sm-row--danger" : "sm-row sm-row--action"}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
      disabled={inert}
      onClick={() => {
        if (!inert) onClick?.()
      }}
    >
      {leading ? <span className="sm-row-leading">{leading}</span> : null}
      <RowCopy title={title} description={description} status={status} tooltip={tooltip} />
      <span className="sm-row-control">
        {value ? <span className="sm-value">{value}</span> : null}
        <ChevronRight size={16} strokeWidth={2} aria-hidden="true" className="sm-chevron" />
      </span>
    </button>
  )
}

export interface MobileActionButtonProps {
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

/** Single touch button inside a compact mobile multi-button bar (keeps 44px hit target). */
export function MobileActionButton({
  title,
  label,
  hint,
  disabled,
  tone = "default",
  leading,
  dataOp,
  ariaExpanded,
  onClick,
}: MobileActionButtonProps) {
  const toneClass = tone === "primary" ? " is-primary" : tone === "danger" ? " is-danger" : ""
  return (
    <button
      type="button"
      className={`sm-device-action${toneClass}`}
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

/** Compact mobile multi-button bar: groups related action buttons on one row. */
export function MobileActionBar({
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
  return (
    <div className="sm-action-bar">
      {hasCopy ? (
        <div className="sm-action-bar-copy">
          {title ? (
            <span className="sm-row-title">
              <SettingsHoverTitle tooltip={tooltip} className="sm-row-title-text">
                {title}
              </SettingsHoverTitle>
            </span>
          ) : null}
          {description ? <span className="sm-row-description">{description}</span> : null}
        </div>
      ) : null}
      <div className="sm-action-bar-btns">{children}</div>
    </div>
  )
}

/** Full-row tappable switch row (switch itself keeps role=switch semantics). */
export function MobileSwitchRow({
  title,
  description,
  tooltip,
  checked,
  onChange,
  status,
  disabled,
  switchLabel,
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  checked: boolean
  onChange?: (checked: boolean) => void
  status?: SettingsItemStatus
  disabled?: boolean
  switchLabel?: string
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <MobileRow title={title} description={description} tooltip={tooltip} status={status} disabled={disabled}>
      <MobileSwitch
        checked={checked}
        disabled={inert}
        label={switchLabel ?? (typeof title === "string" ? title : t("Toggle"))}
        onChange={inert ? undefined : onChange}
      />
    </MobileRow>
  )
}

/* ------------------------------------------------------------------ */
/* Controls                                                            */
/* ------------------------------------------------------------------ */

export function MobileSwitch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean
  onChange?: (checked: boolean) => void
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
      className={checked ? "sm-switch is-on" : "sm-switch"}
      onClick={() => {
        if (!disabled) {
          hapticSelection()
          onChange?.(!checked)
        }
      }}
    >
      <span className="sm-switch-track" aria-hidden="true">
        <span className="sm-switch-thumb" />
      </span>
    </button>
  )
}

export interface MobileOption<T extends string> {
  value: T
  label: ReactNode
  disabled?: boolean
}

/** Full-width segmented control (theme / font size / density / send key / archive window...). */
export function MobileSegmented<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  compact = false,
}: {
  label: string
  value: T
  options: readonly MobileOption<T>[]
  onChange?: (value: T) => void
  disabled?: boolean
  compact?: boolean
}) {
  return (
    <div className={compact ? "sm-segmented sm-segmented--compact" : "sm-segmented"} role="radiogroup" aria-label={label}>
      {options.map((option) => {
        const on = option.value === value
        const off = disabled || option.disabled
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={on}
            aria-label={typeof option.label === "string" ? option.label : undefined}
            disabled={off}
            className={on ? "sm-segment is-on" : "sm-segment"}
            onClick={() => {
              if (!off && !on) {
                hapticSelection()
                onChange?.(option.value)
              }
            }}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/** Field row: title/desc + control; when given value + options without children, renders ChatGPT-style "Title   Value ∨" anchored dropdown. */
export function MobileField<T extends string>({
  title,
  description,
  tooltip,
  status,
  disabled,
  value,
  options,
  onChange,
  stacked,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  tooltip?: string
  status?: SettingsItemStatus
  disabled?: boolean
  value?: T
  options?: readonly MobileOption<T>[]
  onChange?: (value: T) => void
  /** Stack control below title (default true); false for short inline fields. */
  stacked?: boolean
  children?: ReactNode
}) {
  const inert = settingsItemInert(status, disabled)
  if (children === undefined && value !== undefined && options && typeof title === "string") {
    return (
      <MobileSelect
        label={title}
        description={description}
        tooltip={tooltip}
        status={status}
        disabled={disabled}
        value={value}
        options={options.map((opt) => ({
          value: opt.value,
          label: typeof opt.label === "string" ? opt.label : String(opt.value),
          disabled: opt.disabled,
        }))}
        onChange={onChange}
      />
    )
  }
  return (
    <div
      className={stacked === false ? "sm-field sm-field--inline" : "sm-field"}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
    >
      <RowCopy title={title} description={description} status={status} tooltip={tooltip} />
      <div className="sm-field-control" inert={inert || undefined}>
        {children}
      </div>
    </div>
  )
}

/** Option list (single full-row tappable items; check or radio dot marker). */
export function MobileOptionList<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  status,
  marker = "check",
}: {
  label: string
  value: T | null
  options: readonly { value: T; title: ReactNode; description?: ReactNode; disabled?: boolean }[]
  onChange?: (value: T) => void
  disabled?: boolean
  status?: SettingsItemStatus
  marker?: "check" | "radio"
}) {
  const inert = settingsItemInert(status, disabled)
  return (
    <div
      className={marker === "radio" ? "sm-options sm-options--radio" : "sm-options"}
      role="radiogroup"
      aria-label={label}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      aria-disabled={inert || undefined}
      inert={inert || undefined}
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
            className={on ? "sm-option is-on" : "sm-option"}
            onClick={() => {
              if (!off && !on) {
                hapticSelection()
                onChange?.(option.value)
              }
            }}
          >
            <span className="sm-option-copy">
              <span className="sm-option-title">{option.title}</span>
              {option.description ? <span className="sm-option-description">{option.description}</span> : null}
            </span>
            {marker === "radio" ? (
              <span className="sm-option-radio" aria-hidden="true">
                <span />
              </span>
            ) : on ? (
              <Check size={18} strokeWidth={2.2} aria-hidden="true" className="sm-option-check" />
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

interface MobileDropdownOption<T extends string> {
  value: T
  label: string
  disabled?: boolean
}

/** ChatGPT-style anchored dropdown row: "Title   Current value ∨", flips to ∧ when open with ✓ on selected item. */
export function MobileSelect<T extends string>({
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
  options: readonly MobileDropdownOption<T>[]
  /** Optional grouped options (e.g. default-model picker grouped by provider). */
  groups?: readonly { label: string; options: readonly MobileDropdownOption<T>[] }[]
  onChange?: (value: T) => void
  disabled?: boolean
  status?: SettingsItemStatus
}) {
  const inert = settingsItemInert(status, disabled)
  const [portalTarget, setPortalTarget] = useState<Element | null>(null)
  const open = portalTarget !== null
  const [menuStyle, setMenuStyle] = useState<CSSProperties | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)

  const allOptions: MobileDropdownOption<T>[] = [...options]
  if (groups) {
    for (const g of groups) allOptions.push(...g.options)
  }
  const currentLabel = allOptions.find((o) => o.value === value)?.label ?? String(value)

  useLayoutEffect(() => {
    if (!open || !triggerRef.current) return
    const rect = triggerRef.current.getBoundingClientRect()
    const vw = window.innerWidth
    const vh = window.innerHeight
    const right = Math.max(16, vw - rect.right)
    const spaceBelow = vh - rect.bottom - 20
    const openUp = spaceBelow < 180 && rect.top > spaceBelow
    const maxH = Math.max(160, Math.min(340, openUp ? rect.top - 24 : spaceBelow))
    setMenuStyle(
      openUp
        ? { right, bottom: vh - rect.top + 8, maxHeight: maxH }
        : { right, top: rect.bottom + 8, maxHeight: maxH },
    )
  }, [open])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      setPortalTarget(null)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation()
        setPortalTarget(null)
        triggerRef.current?.focus()
      }
    }
    const anchor = triggerRef.current?.getBoundingClientRect()
    const onScroll = (event: Event) => {
      const target = event.target as Node | null
      if (menuRef.current?.contains(target)) return
      // Scrolling the trigger into view can dispatch a queued scroll after
      // the tap. Dismiss only if the menu has actually moved off its anchor.
      const rect = triggerRef.current?.getBoundingClientRect()
      if (rect && anchor && rect.top === anchor.top && rect.left === anchor.left) return
      setPortalTarget(null)
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    document.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("scroll", onScroll, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true)
      document.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("scroll", onScroll, true)
    }
  }, [open])

  const pick = (option: MobileDropdownOption<T>) => {
    if (option.disabled) return
    hapticSelection()
    setPortalTarget(null)
    if (option.value !== value) onChange?.(option.value)
  }

  return (
    <button
      ref={triggerRef}
      type="button"
      className={open ? "sm-row sm-row--action sm-select-trigger is-open" : "sm-row sm-row--action sm-select-trigger"}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={label}
      data-settings-status={status}
      data-settings-inert={inert ? "true" : undefined}
      disabled={inert}
      onClick={event => {
        if (inert) return
        hapticSelection()
        setPortalTarget(open ? null : event.currentTarget.closest("[data-pi-settings-mobile]") ?? document.body)
      }}
    >
      <RowCopy title={label} description={description} status={status} tooltip={tooltip} />
      <span className="sm-select-value-wrap">
        <span className="sm-select-value">{currentLabel}</span>
        {open ? (
          <ChevronUp size={18} strokeWidth={2} aria-hidden="true" className="sm-select-chevron" />
        ) : (
          <ChevronDown size={18} strokeWidth={2} aria-hidden="true" className="sm-select-chevron" />
        )}
      </span>
      {open && menuStyle && portalTarget
        ? createPortal(
            <div
              ref={menuRef}
              className="sm-dropdown-menu"
              role="listbox"
              aria-label={label}
              style={menuStyle}
              onClick={(event) => event.stopPropagation()}
            >
              {options.map((option) => {
                const selected = option.value === value
                return (
                  <button
                    key={option.value}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    disabled={option.disabled}
                    className={selected ? "sm-dropdown-item is-selected" : "sm-dropdown-item"}
                    onClick={() => pick(option)}
                  >
                    <span className="sm-dropdown-label">{option.label}</span>
                    {selected ? <Check size={18} strokeWidth={2.2} aria-hidden="true" className="sm-dropdown-check" /> : null}
                  </button>
                )
              })}
              {groups?.map((group) => (
                <div key={group.label} className="sm-dropdown-group" role="group" aria-label={group.label}>
                  <div className="sm-dropdown-group-label">{group.label}</div>
                  {group.options.map((option) => {
                    const selected = option.value === value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        disabled={option.disabled}
                        className={selected ? "sm-dropdown-item is-selected" : "sm-dropdown-item"}
                        onClick={() => pick(option)}
                      >
                        <span className="sm-dropdown-label">{option.label}</span>
                        {selected ? <Check size={18} strokeWidth={2.2} aria-hidden="true" className="sm-dropdown-check" /> : null}
                      </button>
                    )
                  })}
                </div>
              ))}
            </div>,
            portalTarget,
          )
        : null}
    </button>
  )
}

/* ------------------------------------------------------------------ */
/* Misc                                                                */
/* ------------------------------------------------------------------ */

export function MobileTag({ children }: { children: ReactNode }) {
  return <span className="sm-tag">{children}</span>
}

export function MobileValue({ children }: { children: ReactNode }) {
  return <span className="sm-value">{children}</span>
}

export function MobileStatusLine({ tone, children }: { tone: "online" | "offline" | "waiting" | "error"; children: ReactNode }) {
  return (
    <span className="sm-status-line">
      <SettingsStatusDot tone={tone} />
      {children}
    </span>
  )
}

/** Usage activity / stats card (two columns). */
export function MobileStatCard({
  label,
  value,
  unit,
  aside,
  delta,
}: {
  label: string
  value: ReactNode
  unit?: ReactNode
  aside?: ReactNode
  delta?: { text: string; dir: "up" | "down" | "flat" }
}) {
  return (
    <div className="sm-stat">
      <div className="sm-stat-head">
        <span className="sm-stat-label">{label}</span>
      </div>
      <div className="sm-stat-value">
        <span className="sm-stat-number">{value}</span>
        {unit ? <span className="sm-stat-unit">{unit}</span> : null}
      </div>
      {(aside || delta?.text) && (
        <div className="sm-stat-aside">
          {delta?.text && <span className={`sm-delta sm-delta--${delta.dir}`}>{delta.text} </span>}
          {aside}
        </div>
      )}
    </div>
  )
}

/** Empty state: honest copy, no placeholder numbers. */
export function MobileEmpty({ title, body }: { title: string; body?: ReactNode }) {
  return (
    <div className="sm-empty" role="status">
      <div className="sm-empty-title">{title}</div>
      {body ? <div className="sm-empty-body">{body}</div> : null}
    </div>
  )
}

/** Destructive action (remove device / clear cache): red text without built-in confirm. */
export function MobileDangerAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className="sm-danger-action" onClick={onClick}>
      {children}
    </button>
  )
}
