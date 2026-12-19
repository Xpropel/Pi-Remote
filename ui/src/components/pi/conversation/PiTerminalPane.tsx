import { useMemo, useState } from "react"
import { GhostIconButton } from "@/components/kit"
import { ArrowDownToLine, Copy, ListOrdered, Terminal } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { piDuration } from "@/components/pi/shared/format"
import { PiTerminalCard, type PiTerminalStatus } from "./PiTerminalCard"
import { T_SECONDARY, TOUCH_44 } from "./styles"
import type { PiTerminalItem } from "@/components/pi/shared/types"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

export interface PiTerminalPaneProps {
  items: readonly PiTerminalItem[]
  now: number
  variant: "desktop" | "phone"
  /** Expanded command IDs (default: currently running command) */
  openIds?: readonly string[]
  /** Line-number toggle (on by default on desktop, off on phone) */
  lineNumbers?: boolean
  /** Whether to render the built-in toolbar (default true); phone push page passes false and places PiTerminalToolbar in PiPhonePage.subHeader (M-10) */
  toolbar?: boolean
  /** Interactive (P5.4): three actions on the built-in toolbar */
  actions?: PiTerminalActions
  /** Session not yet loaded (only local record selected): local records lack tool calls, so an empty list doesn't mean no commands ran */
  unloaded?: boolean
  className?: string
}

/** Duration after completion: "0.4s", "4.5s", "1m 12s"; while running, elapsed time */
function elapsedOf(t: PiTerminalItem, now: number): string | undefined {
  if (t.state === "running") return t.startedAt != null ? piDuration(now - t.startedAt, { zero: true }) : undefined
  const ms = t.durationMs ?? (t.startedAt != null && t.endedAt != null ? t.endedAt - t.startedAt : null)
  if (ms == null) return undefined
  if (ms < 10_000) return `${(Math.round(ms / 100) / 10).toFixed(1)}s`
  return piDuration(ms, { zero: true })
}

export interface PiTerminalToolbarProps {
  items: readonly PiTerminalItem[]
  variant: "desktop" | "phone"
  /** Whether line numbers are currently enabled */
  lineNumbers: boolean
  /** Interactive (P5.4): three toolbar actions. Omitted = display-only (gallery) */
  actions?: PiTerminalActions
  className?: string
}

/** Toolbar actions for the terminal view (provided by container) */
export interface PiTerminalActions {
  onToggleLineNumbers?: () => void
  onCopyOutput?: () => void
  onJumpLatest?: () => void
  onOpenShell?: () => void
}

/**
 * Terminal view toolbar (PiTerminalToolbar; composed from kit GhostIconButton): "This session N commands · M running" + line numbers / copy / jump to latest.
 * Desktop renders it inside PiTerminalPane; phone push page places it in PiPhonePage.subHeader, pinned under the top bar (M-10).
 */
export function PiTerminalToolbar({ items, variant, lineNumbers, actions, className }: PiTerminalToolbarProps) {
  const phone = variant === "phone"
  const running = items.filter((t) => t.state === "running").length
  return (
    <div
      data-pi-part="terminal-toolbar"
      className={cn(
        "flex shrink-0 items-center gap-1 border-b border-(--cw-divider) bg-(--cw-bg)",
        // Phone: icon centers spaced 52px apart, rightmost icon 22px from screen edge (44x44 hit targets stay onscreen with 8px gap; §4.4, B3, R2-B-m5)
        phone ? "h-11 gap-7 pr-2.5 pl-4" : "h-9 pr-2 pl-3.5",
        className,
      )}
    >
      <span className={cn("min-w-0 flex-1 truncate text-(length:--cw-text-sm)", T_SECONDARY)}>{__piT("This session ")}{items.length}{__piT(" commands")}{running > 0 ? tpl` · ${running} running` : ""}
      </span>
      <GhostIconButton
        label={lineNumbers ? __piT("Hide line numbers") : __piT("Show line numbers")}
        aria-pressed={lineNumbers}
        icon={<ListOrdered />}
        forced={lineNumbers ? "pressed" : undefined}
        className={cn(phone && TOUCH_44)}
        onClick={actions?.onToggleLineNumbers}
      />
      <GhostIconButton label={__piT("Copy output")} icon={<Copy />} className={cn(phone && TOUCH_44)} onClick={actions?.onCopyOutput} />
      <GhostIconButton label={__piT("Jump to latest")} icon={<ArrowDownToLine />} className={cn(phone && TOUCH_44)} onClick={actions?.onJumpLatest} />
      {actions?.onOpenShell && (
        <GhostIconButton
          data-cw-id="pi-terminal-open-shell"
          label="Open interactive shell"
          title="Open interactive shell"
          icon={<Terminal />}
          className={cn(phone && TOUCH_44)}
          onClick={actions.onOpenShell}
        />
      )}
    </div>
  )
}

/**
 * Terminal view (PiTerminalPane; composed from kit GhostIconButton and PiTerminalCard).
 * Commands run in this session are listed chronologically, with the running one at the bottom expanded and followed (§1.8: inline cards collapse by default; this is the one place output expands).
 * Items are decided by the container from session commands (rebuilt from command cards on reload without retention expiry), so the empty state only shows when no commands ran;
 * unloaded sessions have no command cards to rebuild from and show "available after loading".
 * Entries rebuilt from command cards have no start/end timestamps, so no elapsed time is shown. Running/success/failed states are inferred (run-brief ⑦).
 */
export function PiTerminalPane({ items, now, variant, openIds, lineNumbers, toolbar = true, actions, unloaded, className }: PiTerminalPaneProps) {
  const phone = variant === "phone"
  const [toggled, setToggled] = useState<Record<string, boolean>>({})
  const defaultOpenIds = useMemo(() => {
    if (openIds) return new Set(openIds)
    const set = new Set<string>()
    let firstErrorAdded = false
    for (const t of items) {
      if (t.state === "running") {
        set.add(t.id)
      } else if (!firstErrorAdded && (t.state === "failed" || t.state === "timed_out")) {
        set.add(t.id)
        firstErrorAdded = true
      }
    }
    const latest = items[items.length - 1]
    if (latest) set.add(latest.id)
    return set
  }, [openIds, items])
  const numbers = lineNumbers ?? !phone
  if (items.length === 0) {
    return (
      <div
        data-pi-part="terminal-pane"
        data-empty={unloaded ? "unloaded" : ""}
        className={cn("flex min-h-0 flex-1 flex-col items-center justify-center px-6 text-center", className)}
      >
        <div className="text-(length:--cw-text-md) text-(--cw-text-2)">{unloaded ? __piT("Session hasn’t loaded yet") : __piT("No commands run in this session yet")}</div>
        <div className={cn("mt-1 text-(length:--cw-text-sm)", T_SECONDARY)}>
          {unloaded ? __piT("Commands run in this session will appear here after you send the first message and it loads") : __piT("Output will expand here while pi runs commands")}
        </div>
      </div>
    )
  }
  return (
    <div data-pi-part="terminal-pane" className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {toolbar && <PiTerminalToolbar items={items} variant={variant} lineNumbers={numbers} actions={actions} />}
      <div data-pi-terminal-scroll="" className={cn("min-h-0 flex-1 overflow-y-auto", phone ? "px-3 py-2" : "px-3 py-2")}>
        {items.map((t) => (
          <PiTerminalCard
            key={t.id}
            command={t.command}
            status={t.state as PiTerminalStatus}
            exitCode={t.exitCode}
            elapsed={elapsedOf(t, now)}
            output={t.output}
            stderr={t.stderr}
            truncated={t.outputTruncated}
            open={toggled[t.id] ?? defaultOpenIds.has(t.id)}
            onOpenChange={(next) => setToggled((prev) => ({ ...prev, [t.id]: next }))}
            outputMaxHeight={phone ? 420 : 560}
            wrap={phone}
            lineNumbers={numbers}
          />
        ))}
      </div>
    </div>
  )
}
