import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { hapticImpact, hapticSuccess } from "@/platform/haptics"
import { PiSpinner } from "./PiSpinner"
import { t } from "../../../i18n/index.ts"

export interface PiHoldConfirmButtonProps {
  /** Idle label (e.g. "Remove" / "Revoke device"). */
  label: ReactNode
  /** Label displayed while holding (e.g. "Keep holding to confirm..."). */
  holdingLabel?: ReactNode
  /** Duration in milliseconds required to confirm (default 750ms). */
  holdMs?: number
  disabled?: boolean
  loading?: boolean
  onConfirm: () => void
  className?: string
  title?: string
  ariaLabel?: string
}

/**
 * High-risk destructive action guard (`Hold to Confirm` + `Destructive Action`).
 * Stays calm/neutral at rest; holding fills a semantic red progress bar smoothly across `holdMs`,
 * fires Haptics on engage & completion, and springs back immediately if released early.
 * Supports pointer, touch, and keyboard (`Enter` / `Space`) hold.
 */
export function PiHoldConfirmButton({
  label,
  holdingLabel = t("Hold to confirm"),
  holdMs = 750,
  disabled = false,
  loading = false,
  onConfirm,
  className,
  title,
  ariaLabel,
}: PiHoldConfirmButtonProps) {
  const [holding, setHolding] = useState(false)
  const [progress, setProgress] = useState(0)
  const rafRef = useRef<number | null>(null)
  const startRef = useRef(0)
  const triggeredRef = useRef(false)

  const cancelHold = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
    setHolding(false)
    setProgress(0)
  }, [])

  useEffect(() => cancelHold, [cancelHold])

  const startHold = () => {
    if (disabled || loading || holding) return
    triggeredRef.current = false
    startRef.current = performance.now()
    setHolding(true)
    hapticImpact("medium")

    const tick = (now: number) => {
      const elapsed = now - startRef.current
      const pct = Math.min(1, elapsed / Math.max(250, holdMs))
      setProgress(pct)
      if (pct >= 1) {
        rafRef.current = null
        triggeredRef.current = true
        setHolding(false)
        setProgress(0)
        hapticSuccess()
        onConfirm()
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
  }

  return (
    <button
      type="button"
      disabled={disabled || loading}
      title={title}
      aria-label={ariaLabel}
      aria-busy={loading || undefined}
      data-pi-hold-confirm=""
      data-holding={holding ? "" : undefined}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        e.currentTarget.setPointerCapture?.(e.pointerId)
        startHold()
      }}
      onContextMenu={(e) => e.preventDefault()}
      onPointerUp={cancelHold}
      onPointerCancel={cancelHold}
      onPointerLeave={cancelHold}
      onKeyDown={(e) => {
        if ((e.key === "Enter" || e.key === " ") && !e.repeat) {
          e.preventDefault()
          startHold()
        }
      }}
      onKeyUp={(e) => {
        if (e.key === "Enter" || e.key === " ") cancelHold()
      }}
      onBlur={cancelHold}
      className={cn(
        "relative inline-flex h-8 shrink-0 touch-none select-none items-center justify-center overflow-hidden rounded-full border px-3 text-(length:--cw-text-xs) font-medium transition focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--cw-blue) disabled:cursor-not-allowed disabled:opacity-45",
        holding
          ? "border-(--cw-red) bg-(--pi-tint-red) text-(--cw-red) scale-[0.98]"
          : "border-(--cw-border) bg-(--cw-surface) text-(--cw-text-2) hover:border-(--pi-tint-red-border) hover:bg-(--pi-tint-red) hover:text-(--cw-red)",
        className,
      )}
    >
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 bg-(--cw-red)/22"
        style={{
          width: "100%",
          transform: `scaleX(${progress})`,
          transformOrigin: "left center",
          transition: holding ? "none" : "transform 180ms var(--pi-spring-snappy, ease)",
        }}
      />
      <span className={cn("relative inline-flex items-center gap-1.5", loading && "opacity-0")}>
        {holding ? holdingLabel : label}
      </span>
      {loading && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <PiSpinner size={12} />
        </span>
      )}
    </button>
  )
}
