import type { ReactNode } from "react"
import { InlineLink, ReceiptLine } from "@/components/kit"
import { ChevronRight } from "@/components/kit/icons"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { cn } from "@/lib/utils"
import { TOUCH_44_TEXT } from "./styles"

/** Trailing "›": expandable hint (always visible since mobile lacks hover; inferred). Replaced by each component's own ∨ when expanded */
export function PiMore({ className }: { className?: string }) {
  return (
    <ChevronRight
      aria-hidden
      size={14}
      strokeWidth={1.5}
      className={cn("ml-0.5 inline-block align-[-2px] text-(--cw-text-3)", className)}
    />
  )
}

/** Muted receipt line (PiReceipt; kit ReceiptLine): "Took 2m 14s", "Auto-retry 2/3 · in 5s", "Context compacted · 132k -> 18k ›" */
export function PiReceipt({
  children,
  spinner,
  more,
  tone = "muted",
  action,
  onAction,
  className,
}: {
  children: ReactNode
  spinner?: boolean
  more?: boolean
  tone?: "muted" | "error"
  /** Trailing text button (InlineLink): "Retry" */
  action?: string
  /** Interactive (P5.4): clicked the trailing text button */
  onAction?: () => void
  className?: string
}) {
  return (
    <ReceiptLine
      data-pi-part="receipt"
      className={cn(
        "flex items-center gap-1.5 text-(--cw-pi-text-secondary,var(--cw-text-3))",
        tone === "error" && "text-(--cw-pi-error,var(--cw-red))",
        className,
      )}
    >
      {spinner && <PiSpinner size={12} tone="muted" label="Working" />}
      <span className="min-w-0">
        {children}
        {more && <PiMore />}
      </span>
      {action && (
        <>
          <span aria-hidden>·</span>
          <InlineLink className={cn("shrink-0", TOUCH_44_TEXT)} onClick={onAction}>
            {action}
          </InlineLink>
        </>
      )}
    </ReceiptLine>
  )
}

export type PiStreamTopLineItem = { text: ReactNode; action?: string; onAction?: () => void; tone?: "muted" | "error"; spinner?: boolean }

/** Muted stream-top line (D02 / PiStreamTopLine): "Failed to load earlier messages · Retry", "ThinkPad not connected, history only" */
export function PiStreamTopLine({ lines }: { lines: PiStreamTopLineItem[] }) {
  return (
    <div data-pi-part="stream-top" className="pb-(--cw-space-2)">
      {lines.map((l, i) => (
        <PiReceipt key={i} tone={l.tone} spinner={l.spinner} action={l.action} onAction={l.onAction}>
          {l.text}
        </PiReceipt>
      ))}
    </div>
  )
}
