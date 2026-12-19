import type { ComponentProps } from "react"
import { DiffStat, Pill, RoundIconButton } from "@/components/kit"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { usePiStatic } from "@/components/pi/shared/layers"
import { cn } from "@/lib/utils"
import type { CVariant } from "./styles"

/** One pill in the feature tray (design section 6.4 PiTrayItem, cross-area contract: optional fields only) */
export interface PiTrayItem {
  kind: "tasks" | "subagents" | "queue" | "terminal" | "changes"
  /** Pill text: "Tasks 2/4", "Subagent 1", "Queued 2", "Scheduled 1", "Queued 2 · Scheduled 1", "Queued 1 · Reconnecting", "Terminal 1" */
  label: string
  /** Native tooltip (title attr): says what clicking the pill does (F4 --
   *  the queue pill gave no hint it was clickable at all). */
  title?: string
  /** Leading semicircle spinner (terminal running) */
  running?: boolean
  /** +N / -M on changes pill (same layout as Review +54 -5, full-window-idle-cloud#7) */
  added?: number
  removed?: number
  /** Corresponding panel open: active state (light-gray fill + dark text, inferred) */
  active?: boolean
}

export interface PiTrayProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  items: PiTrayItem[]
  /** Rightmost circular outlined "scroll to bottom" button (shown only after scrolling up, hunt-og-render#8) */
  scrollDown?: boolean
  /** New-message count beside the scroll-to-bottom button (e.g. "3 new", inferred) */
  newCount?: number
  /** P4: true = static mode; defaults to PiStaticContext */
  static?: boolean
  /** P4: pill click (tasks/queue toggle panel above tray; terminal/changes open right pane) */
  onItemClick?: (kind: PiTrayItem["kind"]) => void
  /** P4: click "scroll to bottom" */
  onScrollDown?: () => void
}

/** Opens a panel above the tray (tasks, queue): pill is a disclosure trigger (aria-expanded); terminal and changes open a pane (aria-pressed) */
const PANEL_KINDS: ReadonlySet<PiTrayItem["kind"]> = new Set(["tasks", "queue"])

/**
 * Feature tray (design section 1.7, rule 5): a row of pills opening panels on demand; pills appear only when non-empty.
 * Desktop row 36 / pill 30; mobile row 44 / pill 32 (expanded vertically to 44 tap target), horizontally scrollable.
 * Composed from kit: ActionPillRow layout (arranged here to push scroll-to-bottom right), Pill, Spinner, DiffStat, RoundIconButton(scroll-down).
 */
export function PiTray({ variant, items, scrollDown, newCount, static: staticProp, onItemClick, onScrollDown, className, ...rest }: PiTrayProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  if (items.length === 0 && !scrollDown) return null
  return (
    <div
      data-slot="pi-tray"
      className={cn("flex min-w-0 items-center gap-2", phone ? "h-11" : "h-9", className)}
      {...rest}
    >
      <div
        className={cn(
          "flex min-w-0 flex-1 items-center gap-2",
          // Scroll container fills full 44px tray height (self-stretch): overflow-x-auto also clips y, cutting off expanded tap targets if container were only 32px tall
          phone && "-mx-4 self-stretch overflow-x-auto px-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        )}
      >
        {items.map((item) => (
          <Pill
            key={item.kind}
            variant="outline"
            data-cw-id={`pi-tray-${item.kind}`}
            data-active={item.active ? "" : undefined}
            title={item.title}
            aria-pressed={isStatic || !PANEL_KINDS.has(item.kind) ? item.active : undefined}
            aria-expanded={!isStatic && PANEL_KINDS.has(item.kind) ? !!item.active : undefined}
            onClick={isStatic ? undefined : () => onItemClick?.(item.kind)}
            icon={item.running ? <PiSpinner size={phone ? 14 : 12} arc={0.5} tone="muted" label="Running" /> : undefined}
            className={cn(
              "shrink-0",
              // 44px tap target: absolute ::after measures from padding box and pill has 1px border, so expand 7px vertically (= 6 + 1px border)
              phone ? "relative h-8 px-3.5 text-[14px] after:absolute after:inset-x-0 after:-inset-y-[7px] after:content-['']" : "h-[30px]",
              // Panel-toggle pills are buttons: give them a visibly stronger
              // hover border so they read as clickable (F4).
              PANEL_KINDS.has(item.kind) && "hover:border-(--cw-border-strong) hover:text-(--cw-text)",
              item.active && "border-(--cw-border-strong) bg-(--cw-row-selected) text-(--cw-text)",
            )}
          >
            <span className="inline-flex items-center gap-1.5">
              {item.label}
              {(item.added != null || item.removed != null) && (
                <DiffStat added={item.added} removed={item.removed} minusSign="−" />
              )}
            </span>
          </Pill>
        ))}
      </div>
      {scrollDown && (
        <span className="ml-auto inline-flex shrink-0 items-center gap-2">
          {newCount ? (
            <span className="text-(length:--cw-text-sm) text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]">
              {newCount} new
            </span>
          ) : null}
          <RoundIconButton
            variant="scroll-down"
            aria-label="Scroll to bottom"
            data-cw-id="pi-tray-scroll-down"
            size={phone ? 36 : "md"}
            onClick={isStatic ? undefined : onScrollDown}
          />
        </span>
      )}
    </div>
  )
}
