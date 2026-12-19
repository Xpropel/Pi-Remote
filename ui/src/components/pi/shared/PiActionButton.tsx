import { useEffect, useRef, useState, type ComponentProps, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { ChevronDown } from "@/components/kit/icons"
import { hapticImpact, hapticSelection } from "@/platform/haptics"
import { PiSpinner } from "./PiSpinner"
import { t } from "../../../i18n/index.ts"

export type PiActionButtonTier = "primary" | "secondary" | "ghost" | "destructive"

export interface PiActionButtonProps extends Omit<ComponentProps<"button">, "children"> {
  tier?: PiActionButtonTier
  size?: "sm" | "md" | "lg"
  loading?: boolean
  loadingLabel?: string
  icon?: ReactNode
  children: ReactNode
}

/**
 * 4-tier button hierarchy (`Button Hierarchy` + `Loading Button` + `Press State`).
 * When `loading` is true, original content remains mounted at opacity-0 so the button
 * width NEVER jumps while the spinner animates in place.
 */
export function PiActionButton({
  tier = "secondary",
  size = "md",
  loading = false,
  loadingLabel = t("Working"),
  icon,
  children,
  disabled,
  className,
  onClick,
  type = "button",
  ...rest
}: PiActionButtonProps) {
  const isDisabled = Boolean(disabled || loading)
  return (
    <button
      type={type}
      disabled={isDisabled}
      aria-busy={loading || undefined}
      data-pi-action-button={tier}
      data-pi-press={size === "sm" ? "sm" : "md"}
      onClick={(e) => {
        if (isDisabled) return
        if (tier === "primary") hapticImpact("light")
        else hapticSelection()
        onClick?.(e)
      }}
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center rounded-full font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--cw-blue) disabled:cursor-not-allowed disabled:opacity-45",
        size === "sm" && "h-8 px-3 text-(length:--cw-text-xs)",
        size === "md" && "h-9 px-3.5 text-(length:--cw-text-sm)",
        size === "lg" && "h-10 px-4 text-(length:--cw-text-md)",
        tier === "primary" && "bg-(--cw-primary) text-(--cw-primary-fg) hover:opacity-90",
        tier === "secondary" &&
          "border border-(--cw-border) bg-(--cw-surface) text-(--cw-text-2) shadow-(--cw-shadow-card) hover:border-(--cw-border-strong) hover:bg-(--cw-row-hover) hover:text-(--cw-text)",
        tier === "ghost" && "bg-transparent text-(--cw-text-2) hover:bg-(--cw-row-hover) hover:text-(--cw-text)",
        tier === "destructive" &&
          "border border-(--pi-tint-red-border) bg-(--pi-tint-red) text-(--cw-red) hover:border-(--cw-red)",
        className,
      )}
      {...rest}
    >
      <span className={cn("inline-flex items-center justify-center gap-1.5", loading && "opacity-0")}>
        {icon}
        <span>{children}</span>
      </span>
      {loading && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <PiSpinner size={size === "sm" ? 13 : 14} label={loadingLabel} />
        </span>
      )}
    </button>
  )
}

export interface PiSplitButtonItem {
  id: string
  label: string
  description?: string
  icon?: ReactNode
  disabled?: boolean
  onSelect: () => void
}

export interface PiSplitButtonProps {
  label: ReactNode
  icon?: ReactNode
  onPrimaryClick: () => void
  items: readonly PiSplitButtonItem[]
  disabled?: boolean
  loading?: boolean
  tier?: "primary" | "secondary"
  size?: "sm" | "md"
  menuAriaLabel?: string
  menuPlacement?: "up" | "down"
  className?: string
}

/**
 * Primary pill + chevron secondary menu (`Split Button`), keeping a single clear primary CTA
 * while giving instant access to closely related secondary actions (e.g. Queue vs Steer, Copy Link vs URL Only).
 */
export function PiSplitButton({
  label,
  icon,
  onPrimaryClick,
  items,
  disabled = false,
  loading = false,
  tier = "primary",
  size = "sm",
  menuAriaLabel = t("More options"),
  menuPlacement = "down",
  className,
}: PiSplitButtonProps) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    window.addEventListener("pointerdown", onDown)
    window.addEventListener("keydown", onKey)
    return () => {
      window.removeEventListener("pointerdown", onDown)
      window.removeEventListener("keydown", onKey)
    }
  }, [open])

  const primaryTone =
    tier === "primary"
      ? "bg-(--cw-primary) text-(--cw-primary-fg) hover:opacity-90"
      : "border border-(--cw-border) bg-(--cw-surface) text-(--cw-text-2) hover:bg-(--cw-row-hover) hover:text-(--cw-text)"

  return (
    <div ref={wrapRef} data-pi-split-button="" className={cn("relative inline-flex items-stretch", className)}>
      <button
        type="button"
        disabled={disabled || loading}
        data-pi-press="sm"
        onClick={() => {
          hapticImpact("light")
          onPrimaryClick()
        }}
        className={cn(
          "relative inline-flex items-center justify-center gap-1.5 rounded-l-full font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--cw-blue) disabled:cursor-not-allowed disabled:opacity-45",
          size === "md" ? "h-9 pl-3.5 pr-2.5 text-(length:--cw-text-sm)" : "h-8 pl-3 pr-2.5 text-(length:--cw-text-xs)",
          primaryTone,
        )}
      >
        <span className={cn("inline-flex items-center gap-1.5", loading && "opacity-0")}>
          {icon}
          <span>{label}</span>
        </span>
        {loading && (
          <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <PiSpinner size={13} />
          </span>
        )}
      </button>
      <button
        type="button"
        disabled={disabled || loading || items.length === 0}
        aria-label={menuAriaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        data-pi-press="sm"
        onClick={() => {
          hapticSelection()
          setOpen((v) => !v)
        }}
        className={cn(
          "inline-flex items-center justify-center rounded-r-full border-l px-2 transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--cw-blue) disabled:cursor-not-allowed disabled:opacity-45",
          size === "md" ? "h-9" : "h-8",
          tier === "primary"
            ? "border-(--cw-primary-fg)/20 bg-(--cw-primary) text-(--cw-primary-fg) hover:opacity-90"
            : "border border-l-(--cw-divider-soft) border-(--cw-border) bg-(--cw-surface) text-(--cw-text-2) hover:bg-(--cw-row-hover) hover:text-(--cw-text)",
        )}
      >
        <ChevronDown
          size={13}
          strokeWidth={1.9}
          aria-hidden
          className={cn("transition-transform duration-150", open && "rotate-180")}
        />
      </button>

      {open && (
        <div
          role="menu"
          aria-label={menuAriaLabel}
          className={cn(
            "pi-anim-panel pi-elev-2 absolute right-0 z-(--cw-pi-z-popover) min-w-[180px] rounded-[14px] border border-(--cw-border) bg-(--cw-surface) p-1.5",
            menuPlacement === "up" ? "bottom-full mb-1.5" : "top-full mt-1.5",
          )}
        >
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setOpen(false)
                hapticSelection()
                item.onSelect()
              }}
              className="flex w-full items-start gap-2 rounded-[9px] px-2.5 py-2 text-left text-(length:--cw-text-xs) text-(--cw-text) transition hover:bg-(--cw-row-hover) disabled:cursor-not-allowed disabled:opacity-45"
            >
              {item.icon && <span className="mt-0.5 shrink-0 text-(--cw-pi-text-secondary)">{item.icon}</span>}
              <span className="min-w-0 flex-1">
                <span className="block font-medium">{item.label}</span>
                {item.description && (
                  <span className="mt-0.5 block text-[11px] text-(--cw-pi-text-secondary)">{item.description}</span>
                )}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
