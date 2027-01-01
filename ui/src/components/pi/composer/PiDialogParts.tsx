import type { ReactNode } from "react"
import { MENU_DIVIDER_BORDER, MENU_ROW_HL_HOVER } from "@/components/kit"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { cn } from "@/lib/utils"
import { C_ERROR, C_SECONDARY, ROW_FOCUS, TOUCH_44, type CVariant } from "./styles"
import { t } from "../../../i18n/index.ts"

/*
 * Shared primitives for the dialog family (P5.5, design §2 H: G03 G04 G08-G10 G12 G14-G18): loading state, red error line above buttons, key-value row, JSON block, list row.
 * Layout inferred: replica only described these dialogs in c/dialog-usage states without building components (plan 5.5 marked inferred).
 * Colors use only kit / Pi tokens (both light and dark themes derive from tokens).
 */

export type PiDialogPhase = "loading" | "error" | "ready"

/** Body load state: loading (Spinner + gray text) / error (red text + Retry) / empty (gray text) / ready (children) */
export function PiDialogStatus({
  variant,
  phase,
  error,
  refreshOnly,
  empty,
  onRetry,
  children,
}: {
  variant: CVariant
  phase: PiDialogPhase
  error?: string | null
  refreshOnly?: boolean
  empty?: string | null
  onRetry?: () => void
  children?: ReactNode
}) {
  const text = variant === "phone" ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-(--cw-leading-base)"
  if (phase === "loading") {
    return (
      <div data-slot="pi-dialog-status" data-phase="loading" className={cn("flex min-h-11 items-center gap-2", text, C_SECONDARY)}>
        <PiSpinner className="size-3.5" label={t("Reading")} />{t("Reading…")}</div>
    )
  }
  if (phase === "error") {
    return (
      <div data-slot="pi-dialog-status" data-phase="error" role="alert" className={cn("flex min-h-11 flex-wrap items-center gap-x-2", text, C_ERROR)}>
        <span className="min-w-0">{refreshOnly && error ? error : t("Read failed") + (error ? ` · ${error}` : "")}</span>
        {onRetry && (
          <button type="button" onClick={onRetry} className={cn("shrink-0 font-(--cw-weight-medium) underline", variant === "phone" && TOUCH_44)}>{refreshOnly ? t("Refresh") : t("Retry")}</button>
        )}
      </div>
    )
  }
  if (empty) {
    return (
      <p data-slot="pi-dialog-status" data-phase="empty" className={cn("m-0 flex min-h-11 items-center", text, C_SECONDARY)}>
        {empty}
      </p>
    )
  }
  return <>{children}</>
}

/** Command failure: red line above button row, dialog stays open (M-04, e.g. "Compact failed: pi is busy"); placed at end of body */
export function PiDialogError({ children }: { children?: ReactNode }) {
  if (children == null || children === "") return null
  return (
    <p role="alert" data-slot="pi-dialog-error" className={cn("m-0 mt-3 text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_ERROR)}>
      {children}
    </p>
  )
}

/** Description text: tone primary = body foreground (main dialog copy), secondary = gray (helper copy, default) */
export function PiDialogNote({ variant, tone = "secondary", children, className }: { variant: CVariant; tone?: "primary" | "secondary"; children?: ReactNode; className?: string }) {
  return (
    <p
      className={cn(
        "m-0",
        variant === "phone" ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-(--cw-leading-base)",
        tone === "primary" ? "text-(--cw-text)" : C_SECONDARY,
        className,
      )}
    >
      {children}
    </p>
  )
}

/** Key-value row (gray label, right-aligned foreground value; empty renders "-") */
export function PiKVRows({ variant, rows }: { variant: CVariant; rows: readonly (readonly [string, string])[] }) {
  const phone = variant === "phone"
  return (
    <dl data-slot="pi-kv-rows" className="m-0 flex flex-col">
      {rows.map(([label, value]) => (
        <div
          key={label}
          className={cn(
            "flex min-w-0 items-baseline justify-between gap-4 border-b border-solid py-2 last:border-b-0",
            MENU_DIVIDER_BORDER,
            phone ? "min-h-11 text-[15px]" : "min-h-8 text-(length:--cw-text-md)",
          )}
        >
          <dt className={cn("shrink-0", C_SECONDARY)}>{label}</dt>
          <dd className="m-0 min-w-0 text-right break-all text-(--cw-text) tabular-nums">{value || "—"}</dd>
        </div>
      ))}
    </dl>
  )
}

/** JSON / long text block: monospace, selectable, scrolls inside box; gray line above when truncated */
export function PiTextBlock({ variant, text, clipped, clippedNote, label, maxHeight = 320 }: { variant: CVariant; text: string; clipped?: boolean; clippedNote?: string; label: string; maxHeight?: number }) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {clipped && (
        <p className={cn("m-0", variant === "phone" ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>
          {clippedNote ?? t("Content truncated; showing the beginning only.")}
        </p>
      )}
      <pre
        tabIndex={0}
        aria-label={label}
        data-slot="pi-text-block"
        className={cn(
          "m-0 min-w-0 overflow-auto rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-bg) p-3 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) leading-[18px] whitespace-pre-wrap break-words text-(--cw-text) select-text",
        )}
        style={{ maxHeight }}
      >
        {text}
      </pre>
    </div>
  )
}

/** List row (forkable user messages, session tree nodes): full-row button; mark = trailing gray text ("Current leaf" / "Forking...") */
export function PiDialogListRow({
  variant,
  title,
  subtitle,
  mark,
  indent = 0,
  current,
  disabled,
  onClick,
}: {
  variant: CVariant
  title: ReactNode
  subtitle?: ReactNode
  mark?: ReactNode
  indent?: number
  current?: boolean
  disabled?: boolean
  onClick?: () => void
}) {
  const phone = variant === "phone"
  return (
    <button
      type="button"
      disabled={disabled}
      aria-current={current ? "true" : undefined}
      onClick={onClick}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 rounded-[var(--cw-menu-item-radius,6px)] px-2 text-left disabled:hover:bg-transparent",
        MENU_ROW_HL_HOVER,
        ROW_FOCUS,
        phone ? "min-h-12 py-1.5 text-[15px]" : "min-h-8 py-1 text-(length:--cw-text-md)",
      )}
      style={indent ? { paddingLeft: 8 + Math.min(indent, 12) * 14 } : undefined}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("min-w-0 truncate text-(--cw-text)", current && "font-(--cw-weight-semibold)")}>{title}</span>
        {subtitle != null && <span className={cn("min-w-0 truncate text-(length:--cw-text-xs) leading-[16px]", C_SECONDARY)}>{subtitle}</span>}
      </span>
      {mark != null && <span className={cn("shrink-0 text-(length:--cw-text-sm)", C_SECONDARY)}>{mark}</span>}
    </button>
  )
}
