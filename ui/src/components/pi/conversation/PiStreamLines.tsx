import { useEffect, useId, useState, type ReactNode } from "react"
import { Collapsible } from "radix-ui"
import { RotateCw, Square } from "lucide-react"
import { InlineLink, ReceiptLine, ThinkingBlock, ToolLine } from "@/components/kit"
import { STREAM_INSET, STREAM_LINE_GAP, STREAM_TEXT } from "@/components/kit/stream/styles"
import { piThinkSeconds } from "@/components/pi/shared/format"
import { usePiStatic } from "@/components/pi/shared/layers"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { ChevronRight, CircleAlert } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { PiDisclosure } from "./PiCard"
import { PiThinkingText } from "./PiProse"
import { T_ERROR, T_SECONDARY, TOUCH_44_TEXT } from "./styles"
import type { ExploreRow } from "./tools"
import "./stream.css"
import { tpl } from "../../../i18n/index.ts"

/** Running text (verb, "Thinking"): sweeps shimmer band when interactive (stream.css), plain color when static */
function Shimmer({ on, children }: { on: boolean; children: ReactNode }) {
  return <span data-pi-shimmer={on ? "" : undefined}>{children}</span>
}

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

/** Running line at stream tail (F01; compose from kit: Spinner, ReceiptLine): "Working 42s"; omits duration when start timestamp is unknown.
 *  When tone="retry", renders a calm single-line monochrome retry status with a trailing icon-only stop button. */
export function PiRunningLine({
  label = "Working",
  elapsed,
  tone = "default",
  detail,
  onCancel,
  cancelLabel = "Stop",
}: {
  label?: string
  elapsed?: string
  tone?: "default" | "retry"
  detail?: string
  onCancel?: () => void
  cancelLabel?: string
}) {
  const isStatic = usePiStatic()
  if (tone === "retry") {
    void detail
    return (
      <div
        data-pi-part="retry-line"
        role="status"
        aria-live="polite"
        className="my-0.5 flex min-w-0 items-center justify-between gap-2 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary,var(--cw-text-3))"
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <RotateCw aria-hidden size={13} strokeWidth={1.75} className="shrink-0 opacity-75" />
          <span className="pi-tabular truncate whitespace-nowrap">{label}</span>
        </span>
        {onCancel ? (
          <button
            type="button"
            data-pi-part="retry-cancel"
            aria-label={cancelLabel}
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={onCancel}
            className="relative inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full border border-solid border-(--cw-border) bg-(--cw-chip-bg) text-(--cw-text-2) transition active:scale-[0.94] hover:border-(--cw-border-strong) hover:text-(--cw-text) after:absolute after:inset-[-9px] after:content-['']"
          >
            <Square aria-hidden size={8} strokeWidth={2} fill="currentColor" />
          </button>
        ) : null}
      </div>
    )
  }
  return (
    <PiReceipt spinner>
      {elapsed != null ? (
        <span className="inline-flex items-baseline gap-1">
          <Shimmer on={!isStatic}>{label}</Shimmer>
          <span className="pi-tabular">{elapsed}</span>
        </span>
      ) : (
        <Shimmer on={!isStatic}>{label}</Shimmer>
      )}
    </PiReceipt>
  )
}

/**
 * Turn error (D18; compose from kit: ReceiptLine, InlineLink): 14px warning icon + red message + muted "Details ›" + "Retry".
 * Wraps without truncation; icon aligns to first line. detail = raw server error, expands below on click (monospace, aligned to prose, scrolls if long), collapsed by default.
 */
export function PiTurnError({
  children,
  detail,
  action = "Regenerate",
  onAction,
}: {
  children: ReactNode
  detail?: string
  action?: string | null
  onAction?: () => void
}) {
  const [open, setOpen] = useState(false)
  const detailId = useId()
  return (
    <div data-pi-part="turn-error">
      <ReceiptLine className="flex items-start gap-1.5 text-(--cw-pi-error,var(--cw-red))">
        <CircleAlert aria-hidden size={14} strokeWidth={1.5} className="mt-[calc((var(--cw-leading-base)_-_14px)/2)] shrink-0" />
        <span className="min-w-0">
          {children}
          {detail && (
            <>
              {" "}
              <button
                type="button"
                aria-expanded={open}
                aria-controls={detailId}
                onClick={() => setOpen((v) => !v)}
                className={cn("group/detail cursor-pointer whitespace-nowrap hover:text-(--cw-text-2)", T_SECONDARY, TOUCH_44_TEXT)}
              >
                Details
                <PiDisclosure open={open} className="ml-0.5 inline-block align-[-2px] group-hover/detail:text-(--cw-text-2)" />
              </button>
            </>
          )}
          {action && (
            <>
              {" "}
              <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)} onClick={onAction}>
                {action}
              </InlineLink>
            </>
          )}
        </span>
      </ReceiptLine>
      {detail && (
        <div id={detailId} hidden={!open} data-pi-part="turn-error-detail" className={cn(STREAM_INSET, "pl-5")}>
          <pre
            tabIndex={0}
            className="mb-(--cw-space-1-5) max-h-60 overflow-y-auto rounded-(--cw-radius-input) bg-(--cw-code-chip-bg) px-2.5 py-2 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) leading-[1.5] whitespace-pre-wrap text-(--cw-text-2) [overflow-wrap:anywhere]"
          >
            {detail}
          </pre>
        </div>
      )}
    </div>
  )
}

/** Single line at stream top: onAction = clicked trailing "Retry / Load" in interactive mode */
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

/** Expand ThinkingBlock header trigger (Radix Collapsible.Trigger, direct child button of root) hit area to 44px height */
const TOUCH_44_TRIGGER =
  "[&>button]:relative [&>button]:after:absolute [&>button]:after:inset-x-0 [&>button]:after:top-1/2 [&>button]:after:h-11 [&>button]:after:-translate-y-1/2 [&>button]:after:content-['']"
/** Elapsed thinking seconds: ticks every second from observed start time (re-renders only this span); hidden under 1s */
function ThinkingElapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  const ms = now - since
  return ms >= 1000 ? <span className={cn("pi-tabular", T_SECONDARY)}>{piThinkSeconds(ms)}</span> : null
}

/** Thinking block (PiThinking: thin wrapper over kit ThinkingBlock). done collapsed = "Thought 6s ›"; no duration = "Thought ›"; live = "Thinking 3s ∨" */
export function PiThinking({
  status,
  duration,
  since,
  phase,
  body,
  open,
  cut,
}: {
  status: "done" | "live"
  /** "6s"; omitted when start/end were not observed live */
  duration?: string
  /** Thinking: observed start timestamp (ms) to display elapsed seconds; omitted if already thinking when page opened */
  since?: number
  phase?: ReactNode
  /** Thinking text: strings render as Markdown (PiThinkingText); nodes render as-is */
  body?: ReactNode
  open?: boolean
  /** Thinking stopped mid-stream (abort / error on final block): close unclosed inline Markdown markers */
  cut?: boolean
}) {
  const isStatic = usePiStatic()
  const live = status === "live"
  const label = live ? <Shimmer on={!isStatic}>Thinking</Shimmer> : duration ? "Thought for" : "Thought"
  // Interactive (P5.4): header toggles open/close. open is the default (expanded while live, collapsed when done); user toggles win
  // until status transitions (live -> done), resetting back to default. Static mode matches frozen frames.
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const [shownStatus, setShownStatus] = useState(status)
  if (shownStatus !== status) {
    setShownStatus(status)
    setUserOpen(null)
  }
  // Completed blocks default to collapsed without waiting for the whole turn to finish (same for pre-completed blocks); static mode follows caller default.
  const effective = userOpen ?? (live || isStatic ? open : false)
  const shownDuration = live ? (since != null && !isStatic ? <ThinkingElapsed since={since} /> : undefined) : duration
  return (
    <ThinkingBlock
      data-pi-part="thinking"
      // Header row is the toggle: single-line visual with 44px hit height (§4.4; B2)
      className={cn(body != null || phase != null ? TOUCH_44_TRIGGER : undefined)}
      status={status}
      label={label}
      // Duration is readable muted text: --cw-pi-text-secondary (§4.6; kit default --cw-text-3)
      duration={typeof shownDuration === "string" ? <span className={cn("pi-tabular", T_SECONDARY)}>{shownDuration}</span> : shownDuration}
      // Also show chevron in collapsed done state (rotated to "›"), ∨ when expanded (kit-requests pi b3)
      collapsedChevron
      phase={phase}
      open={effective}
      defaultOpen={open}
      onOpenChange={setUserOpen}
    >
      {/* Thinking body is model-authored Markdown (paragraphs, bullets, inline/block code): muted compact theme with newlines preserved; stable prefix + active tail while streaming;
          folds long completed thinking ("Show full") and folds long code blocks independently */}
      {typeof body === "string" ? <PiThinkingText text={body} streaming={live} cut={cut} fold={!live} /> : body}
    </ThinkingBlock>
  )
}

/** Expanded detail section (shared by tool rows and thinking blocks): indented one level with thin left rail and smaller text */
export const NESTED =
  "mt-(--cw-space-1) ml-1 border-l border-(--cw-divider) pl-3 text-(length:--cw-text-md) leading-(--cw-leading-base)"

/** Trailing muted/red status ("Denied", "Failed"): 8px from preceding detail (flex gap is 6, add 2) */
function TrailingText({ text, tone, inFlex }: { text: string; tone: "muted" | "error"; inFlex?: boolean }) {
  return <span className={cn("shrink-0", inFlex ? "ml-0.5" : "ml-2", tone === "error" ? T_ERROR : T_SECONDARY)}>{text}</span>
}

/**
 * Light tool row (PiToolLine; compose from kit: ToolLine).
 * Running = shimmering verb ("Reading", matching Cursor; no leading spinner so the row doesn't shift on finish); success = no marker;
 * denied / timed out / cancelled = trailing muted label (inferred, §1.5).
 * - With children (detail): header toggles collapse (› collapsed, ∨ expanded), details indented below. open sets default; user toggles win.
 * - With onOpen: detail segment (filename) is a button that opens the file pane instead of toggling.
 */
export function PiToolLine({
  verb,
  detail,
  running,
  trailing,
  trailingTone = "muted",
  open,
  onOpen,
  openLabel,
  children,
}: {
  verb: ReactNode
  detail?: ReactNode
  running?: boolean
  trailing?: string
  trailingTone?: "muted" | "error"
  open?: boolean
  onOpen?: () => void
  /** Hover tooltip for detail button (full path); visible text is the button label */
  openLabel?: string
  children?: ReactNode
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null)
  const isStatic = usePiStatic()
  const shimmer = !!running && !isStatic
  if (children != null) {
    const effective = userOpen ?? !!open
    return (
      <Collapsible.Root
        data-pi-part="tool-line"
        data-state={running ? "running" : "done"}
        open={effective}
        onOpenChange={setUserOpen}
        className={cn(STREAM_TEXT, STREAM_INSET, STREAM_LINE_GAP, TOUCH_44_TRIGGER)}
      >
        <Collapsible.Trigger className="group/tl inline-flex max-w-full min-w-0 cursor-pointer items-center gap-1.5 text-left">
          <span className="shrink-0 text-(--cw-text-2) group-hover/tl:text-(--cw-text)">
            <Shimmer on={shimmer}>{verb}</Shimmer>
          </span>
          {detail != null && <span className={cn("min-w-0 truncate", T_SECONDARY)}>{detail}</span>}
          {trailing && <TrailingText text={trailing} tone={trailingTone} inFlex />}
          <PiDisclosure open={effective} className="group-hover/tl:text-(--cw-text-2)" />
        </Collapsible.Trigger>
        <Collapsible.Content data-pi-part="tool-detail" className={NESTED}>
          {children}
        </Collapsible.Content>
      </Collapsible.Root>
    )
  }
  return (
    <ToolLine
      data-pi-part="tool-line"
      running={running}
      className="flex items-center gap-1.5"
      verb={<Shimmer on={shimmer}>{verb}</Shimmer>}
      detail={
        <>
          {/* Detail segment is readable muted text ("3 files, 2 searches", "useMobileViewport.ts L1-92"): --cw-pi-text-secondary (§4.6) */}
          {detail != null &&
            (onOpen ? (
              <button
                type="button"
                title={openLabel}
                onClick={onOpen}
                className={cn("cursor-pointer hover:text-(--cw-text-2) hover:underline hover:underline-offset-2", T_SECONDARY, TOUCH_44_TEXT)}
              >
                {detail}
              </button>
            ) : (
              <span className={T_SECONDARY}>{detail}</span>
            ))}
          {trailing && <TrailingText text={trailing} tone={trailingTone} />}
        </>
      }
    />
  )
}

/**
 * Vertical step rail inside an expanded exploration row ("Tool Call Steps"):
 * thin left vertical line connects each tool node (pulsing blue dot + shimmering verb while running, small dot on success, red dot on failure);
 * when running steps > 3, earlier completed steps collapse into "Completed N steps", expanding all details on click to save mobile viewport height.
 */
export function PiExploreRows({ rows, onOpenFile }: { rows: readonly ExploreRow[]; onOpenFile?: (path: string) => void }) {
  const isStatic = usePiStatic()
  const [showAll, setShowAll] = useState(false)
  const hasRunning = rows.some((r) => r.running)
  const shouldFoldEarly = !isStatic && !showAll && hasRunning && rows.length > 3
  const hiddenCount = shouldFoldEarly ? rows.length - 3 : 0
  const visibleRows = shouldFoldEarly ? rows.slice(-3) : rows

  return (
    <div data-pi-tool-steps="" className="relative space-y-1 py-0.5">
      {hiddenCount > 0 && (
        <button
          type="button"
          onClick={() => setShowAll(true)}
          className={cn(
            "mb-1 inline-flex items-center gap-1.5 rounded-full border border-(--cw-divider-soft) bg-(--pi-nested-bg) px-2.5 py-0.5 text-[11px] font-medium transition hover:border-(--cw-border-strong) hover:text-(--cw-text)",
            T_SECONDARY,
          )}
        >
          <span className="pi-tabular">{tpl`Completed ${hiddenCount} steps`}</span>
          <ChevronRight size={11} strokeWidth={1.8} aria-hidden />
        </button>
      )}
      {visibleRows.map((r, idx) => {
        const open = r.path && onOpenFile ? () => onOpenFile(r.path as string) : undefined
        const isLast = idx === visibleRows.length - 1
        return (
          <div key={r.id} data-pi-part="explore-row" className="relative flex min-w-0 items-center gap-2 pl-3.5">
            {!isLast && (
              <span
                aria-hidden
                className="pointer-events-none absolute top-3.5 bottom-[-6px] left-[3.5px] w-[1.5px] bg-(--cw-divider)"
              />
            )}
            <span
              aria-hidden
              className={cn(
                "absolute left-[1px] size-[6px] shrink-0 rounded-full",
                r.running
                  ? "pi-status-pulse bg-(--cw-blue) text-(--cw-blue)"
                  : r.failed
                    ? "bg-(--cw-red)"
                    : "bg-(--cw-green-solid)/75",
              )}
            />
            <span className="shrink-0 text-(--cw-text-2)">
              <Shimmer on={r.running && !isStatic}>{r.verb}</Shimmer>
              {/* Do not phrase the verb in progressive tense here; running state is announced separately */}
              {r.running && <span className="sr-only">(running)</span>}
            </span>
            {open ? (
              <button
                type="button"
                onClick={open}
                className="min-w-0 cursor-pointer truncate text-left text-(--cw-text-2) hover:underline hover:underline-offset-2"
              >
                {r.target}
              </button>
            ) : (
              <span className="min-w-0 truncate font-(family-name:--cw-font-mono) text-(length:--cw-text-code) text-(--cw-text-2)">{r.target}</span>
            )}
            {r.scope && <span className={cn("min-w-0 shrink-[2] truncate", T_SECONDARY)}>{r.scope}</span>}
            {(r.count || r.failed) && (
              <span className={cn("shrink-0 tabular-nums", T_SECONDARY)}>
                ·<span className={cn("ml-1.5", r.failed && T_ERROR)}>{r.failed ? "Failed" : r.count}</span>
              </span>
            )}
          </div>
        )
      })}
    </div>
  )
}
