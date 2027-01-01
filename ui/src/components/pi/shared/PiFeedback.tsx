import { useEffect, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { AgentStatusMarker } from "@/components/kit/sidebar/AgentStatusMarker"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"
import { InlineLink } from "@/components/kit/stream/InlineLink"
import { usePiMotion } from "@/pi/hooks/useReducedMotion"
import { hapticSuccess } from "@/platform/haptics"
import { PiSpinner } from "./PiSpinner"
import { Check, CircleAlert, CircleCheck, Info, TriangleAlert, X } from "@/components/kit/icons"
import { t, tpl } from "../../../i18n/index.ts"

/* ======================= Connection Status Line ======================= */

export interface PiStatusLineProps {
  /**
   * waiting = disconnected, awaiting next reconnect (countdown); reconnecting = attempting reconnect; offline = disconnected >= 30s ("Disconnected");
   * restored = just reconnected ("Reconnected", fades out after 1s in product)
   */
  state: "waiting" | "reconnecting" | "offline" | "restored"
  /** waiting: seconds until next reconnect attempt */
  seconds?: number
  /** Reconnect attempt number (accessibility label only) */
  attempt?: number
  /** Failed on first connect (LinkView.first): copy changes to "Unable to connect to server; retrying in N seconds" */
  first?: boolean
  /**
   * P4.5: ready to dismiss ("Reconnected" dwell finished). Fades out under normal motion (container unmounts afterward);
   * hidden immediately under reduced motion (design section 4.7: "Reconnected" fade replaced by instant removal).
   */
  leaving?: boolean
  /** Click "Reconnect now" */
  onReconnect?: () => void
  className?: string
}

/**
 * Connection status line beneath the topbar (design section 5, A03 / A04 / K02): shown only when abnormal, renders nothing when healthy.
 * Height --cw-pi-status-line-h (desktop 32, mobile 36), bg --cw-pi-status-line-bg, text --cw-pi-text-secondary; "Reconnect now" tap target 44 on mobile. Inferred.
 * Screen readers (design section 4.7, P4.5): role="status" announces only visually hidden text updated on state / first changes --
 * countdown seconds stay out of the live region so "reconnecting in 4 seconds" is read once when entering waiting; visible seconds still tick (aria-hidden).
 */
export function PiStatusLine({ state, seconds = 0, attempt, first = false, leaving = false, onReconnect, className }: PiStatusLineProps) {
  const { fadeOut } = usePiMotion()
  let lead: ReactNode
  let text: string
  let action: string | null = t("Reconnect now")
  switch (state) {
    case "waiting":
      lead = <AgentStatusMarker variant="hollow-circle" />
      text = first ? tpl`Unable to connect to server; retrying in ${seconds} seconds` : tpl`Disconnected from server; reconnecting in ${seconds} seconds`
      break
    case "reconnecting":
      lead = <PiSpinner size={12} tone="muted" label={t("Reconnecting")} />
      text = t("Reconnecting…")
      action = null
      break
    case "offline":
      lead = <AgentStatusMarker variant="hollow-circle" />
      text = t("Disconnected")
      break
    case "restored":
      lead = <Check aria-hidden size={14} strokeWidth={2} className="text-(--cw-blue)" />
      text = t("Reconnected")
      action = null
      break
  }
  // Capture announcement text once per state transition (React "adjusting state during render" pattern); countdown ticks won't update it
  const announceKey = `${state}:${first ? 1 : 0}`
  const [announced, setAnnounced] = useState({ key: announceKey, text })
  if (announced.key !== announceKey) setAnnounced({ key: announceKey, text })
  if (leaving && !fadeOut) return null
  return (
    <div
      role="status"
      data-pi-status-line={state}
      data-leaving={leaving ? "" : undefined}
      className={cn(
        // Visual review round 1 (A6): bg = chip gray (#E6E6E6), where secondary is only 4.3:1 -> body uses --cw-text-2 (5.7); --cw-link is darkened in pi-theme (4.9)
        "flex h-(--cw-pi-status-line-h) shrink-0 items-center justify-center gap-2 bg-(--cw-pi-status-line-bg) px-4 text-(length:--cw-text-md) leading-(--cw-leading-tight) text-(--cw-text-2)",
        leaving && "opacity-0 transition-opacity duration-300",
        className,
      )}
    >
      {/* Absolutely positioned sr-only text stays out of flex layout so visual geometry is unchanged */}
      <span className="sr-only">{attempt ? tpl`${announced.text} (reconnect attempt ${attempt})` : announced.text}</span>
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">
        {lead}
      </span>
      <span aria-hidden className="min-w-0 truncate">
        {text}
      </span>
      {action && (
        // 44px tap target (-my-3 py-3) exceeds status line (mobile 36); raise z-index so topbar / transcript won't cover it (design section 4.4)
        <InlineLink
          className="relative z-(--cw-pi-z-raised) -my-3 inline-flex shrink-0 items-center py-3 font-medium"
          href="#reconnect"
          onClick={onReconnect}
        >
          {action}
        </InlineLink>
      )}
    </div>
  )
}

/* ======================= Notice Card ======================= */

export interface PiNoticeAction {
  label: string
  primary?: boolean
}

export interface PiNoticeCardProps {
  level: "info" | "success" | "warning" | "error"
  title: string
  body?: string
  actions?: PiNoticeAction[]
  /** Number of notices queued behind this one (top-right gray "+N") */
  count?: number
  /** Merge count for the same key (gray "xN" after title) */
  merged?: number
  /** desktop = width 420, text button height 28 (default); phone = full width, text button and close tap targets 44 (design section 4.4) */
  variant?: "desktop" | "phone"
  /** Full width (parent supplies width); defaults to full width on phone, 420 on desktop */
  fullWidth?: boolean
  className?: string
  /** Interactive (P5): clicked text button at index; omitted = buttons have no handler (gallery, DOM unchanged) */
  onAction?: (index: number) => void
  /** Interactive (P5): clicked close x; omitted = no handler */
  onDismiss?: () => void
}

const NOTICE_ICON = {
  info: <Info aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-text-2)" />,
  success: <CircleCheck aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-blue)" />,
  warning: <TriangleAlert aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-text)" />,
  error: <CircleAlert aria-hidden size={16} strokeWidth={1.75} className="text-(--cw-pi-error)" />,
} as const

/**
 * Notice card (design F10): white card + popover shadow; icon + title + body + text actions + close x, top-right "+N".
 * Color encodes status only: warning black triangle, error red circle, success blue check, info gray i. Inferred (no notice cards in Cursor frames).
 */
export function PiNoticeCard({
  level,
  title,
  body,
  actions = [],
  count,
  merged,
  variant = "desktop",
  fullWidth,
  className,
  onAction,
  onDismiss,
}: PiNoticeCardProps) {
  const phone = variant === "phone"
  const wide = fullWidth ?? phone
  return (
    <div
      // design section 4.7: only error uses alert (assertive); info / success / warning use status (polite)
      role={level === "error" ? "alert" : "status"}
      data-pi-notice={level}
      data-variant={variant}
      className={cn(
        "relative flex gap-3 rounded-(--cw-radius-card) bg-(--cw-surface) text-left shadow-(--cw-shadow-popover)",
        // Mobile: 44px text buttons carry vertical padding, so tighten bottom padding to 4 when actions exist
        phone && actions.length > 0 ? "pt-3 pr-3 pb-1 pl-3.5" : "py-3 pr-3 pl-3.5",
        wide ? "w-full" : "w-[420px] max-w-full",
        className,
      )}
    >
      <span className="mt-0.5 flex size-4 shrink-0 items-center justify-center">{NOTICE_ICON[level]}</span>
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={cn("flex items-baseline gap-1.5", phone ? "pr-[76px]" : "pr-14")}>
          {/* Single-line notices stop at medium instead of semibold: a bold floating line is too loud */}
          <span className={cn("text-(length:--cw-text-base) leading-[20px] text-(--cw-text)", body ? "font-semibold" : "font-medium")}>{title}</span>
          {merged ? <span className="text-(length:--cw-text-sm) text-(--cw-pi-text-secondary)">×{merged}</span> : null}
        </div>
        {body && <p className="mt-0.5 mb-0 text-(length:--cw-text-md) leading-[19px] text-(--cw-text-2)">{body}</p>}
        {actions.length > 0 && (
          <div className={cn("flex items-center", phone ? "mt-0.5 -ml-2 gap-0.5" : "mt-2 -ml-1.5 gap-1")}>
            {actions.map((a, index) => (
              <button
                key={a.label}
                type="button"
                onClick={onAction ? () => onAction(index) : undefined}
                className={cn(
                  "inline-flex items-center rounded-(--cw-radius-button) text-(length:--cw-text-md) outline-none select-none hover:bg-(--cw-text)/5",
                  phone ? "h-11 px-2" : "h-7 px-1.5",
                  a.primary ? "font-medium text-(--cw-text)" : "text-(--cw-pi-text-secondary)",
                )}
              >
                {a.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className={cn("absolute flex items-center gap-1", phone ? "top-0 right-0" : "top-2 right-2")}>
        {count ? (
          <span data-pi-notice-count="" className="text-(length:--cw-text-sm) leading-5 text-(--cw-pi-text-secondary) tabular-nums">
            +{count}
          </span>
        ) : null}
        <GhostIconButton
          size="sm"
          label={t("Dismiss notification")}
          icon={<X />}
          onClick={onDismiss}
          className={phone ? "size-11 rounded-full [&>svg]:size-4" : undefined}
        />
      </div>
    </div>
  )
}

/* ======================= Centered State Block ======================= */

export interface PiCenteredStateProps {
  icon?: ReactNode
  spinner?: boolean
  title: ReactNode
  body?: ReactNode
  actions?: ReactNode
  /** Class for action row (pass "w-full" for full-width stacked buttons on mobile) */
  actionsClassName?: string
  className?: string
}

/** Centered empty / loading / error block (design A06, J08, checklist error boundary) */
export function PiCenteredState({ icon, spinner, title, body, actions, actionsClassName, className }: PiCenteredStateProps) {
  return (
    <div data-pi-centered="" className={cn("flex flex-col items-center px-6 text-center", className)}>
      {spinner ? <PiSpinner size={18} tone="muted" label={t("Loading")} className="mb-3" /> : null}
      {icon != null ? <div className="mb-4 flex items-center justify-center">{icon}</div> : null}
      <div className="text-(length:--cw-text-lg) leading-[22px] font-semibold text-(--cw-text)">{title}</div>
      {body != null ? (
        <div className="pi-balance mt-1.5 max-w-[440px] text-(length:--cw-text-md) leading-[20px] text-(--cw-pi-text-secondary)">{body}</div>
      ) : null}
      {actions != null ? (
        <div className={cn("mt-5 flex flex-wrap items-center justify-center gap-2", actionsClassName)}>{actions}</div>
      ) : null}
    </div>
  )
}

/* ======================= Cross-Area Placeholder ======================= */

export interface PiSlotProps {
  label: string
  height?: number | string
  className?: string
}

/** Neutral placeholder for pending cross-area exports (design section 6.6): dashed border + label. Must not appear in final screenshots */
export function PiSlot({ label, height, className }: PiSlotProps) {
  return (
    <div
      data-pi-slot={label}
      className={cn(
        "flex items-center justify-center rounded-(--cw-radius-card) border border-dashed border-(--cw-border-strong) text-(length:--cw-text-sm) text-(--cw-text-3)",
        className,
      )}
      style={{ height: height ?? 96 }}
    >
      {label}
    </div>
  )
}

/* ======================= Undo Toast ======================= */

export interface PiUndoToastProps {
  message: string
  undoLabel?: string
  durationMs?: number
  onUndo: () => void
  onDismiss: () => void
  className?: string
}

/**
 * 4-second reversible floating Undo Toast (`Undo Toast` + `Exit Motion`).
 * Keeps destructive-adjacent actions instant without blocking confirmation dialogs.
 */
export function PiUndoToast({
  message,
  undoLabel = t("Revoke"),
  durationMs = 4000,
  onUndo,
  onDismiss,
  className,
}: PiUndoToastProps) {
  useEffect(() => {
    if (durationMs <= 0) return
    const timer = window.setTimeout(onDismiss, durationMs)
    return () => window.clearTimeout(timer)
  }, [durationMs, onDismiss])

  return (
    <div
      role="status"
      aria-live="polite"
      data-pi-undo-toast=""
      className={cn(
        "pi-anim-panel fixed right-4 bottom-[calc(var(--cw-pi-safe-bottom,0px)+20px)] left-4 z-(--cw-pi-z-popover) mx-auto flex max-w-[420px] flex-col overflow-hidden rounded-[14px] border border-(--cw-pi-hairline-strong) bg-(--cw-surface) shadow-(--cw-shadow-popover)",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-3 px-4 py-2.5">
        <span className="min-w-0 truncate text-(length:--cw-text-md) font-medium text-(--cw-text)">{message}</span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-cw-id="pi-undo-toast-action"
            data-pi-press="sm"
            onClick={() => {
              hapticSuccess()
              onUndo()
            }}
            className="inline-flex h-8 items-center rounded-[9px] bg-(--cw-pi-accent-soft) px-3 text-(length:--cw-text-sm) font-semibold text-(--cw-pi-accent-text) transition active:scale-[0.97]"
          >
            {undoLabel}
          </button>
          <GhostIconButton size="sm" label={t("Close")} icon={<X />} onClick={onDismiss} />
        </div>
      </div>
      <div aria-hidden className="h-[2px] w-full bg-(--cw-divider-soft)">
        <div
          className="h-full origin-left bg-(--cw-pi-accent)"
          style={{
            animation: `pi-undo-countdown ${durationMs}ms linear forwards`,
          }}
        />
      </div>
    </div>
  )
}
