import type { ReactNode } from "react"
import type { PiLayout } from "@/components/pi/shared/viewport"
import {
  PiButton,
  PiContextRing,
  PiDialog,
  piPercent,
  piTokens,
  usePiStatic,
  type PiOverlayControl,
  type PiReturnFocus,
  type PiUsageState,
} from "@/components/pi/shared"
import { MENU_DIVIDER_BORDER } from "@/components/kit"
import { cn } from "@/lib/utils"
import { C_ERROR, C_SECONDARY } from "./styles"
import { translate as __piT, tpl } from "../../../i18n/index.ts"

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="flex min-w-0 flex-1 flex-col rounded-(--cw-radius-card) border border-solid border-(--cw-border) px-3 py-2.5">
      <span className={cn("text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>{label}</span>
      <span className="mt-1 text-[20px] leading-[26px] font-semibold text-(--cw-text) tabular-nums">{value}</span>
      {sub && <span className={cn("text-(length:--cw-text-xs) leading-[16px]", C_SECONDARY)}>{sub}</span>}
    </div>
  )
}

function KV({ label, value, mono }: { label: ReactNode; value: ReactNode; mono?: boolean }) {
  return (
    <div className={cn("flex min-h-8 min-w-0 items-center justify-between gap-4 border-b border-solid last:border-b-0", MENU_DIVIDER_BORDER)}>
      <span className={cn("min-w-0 truncate text-(length:--cw-text-md)", C_SECONDARY, mono && "font-(family-name:--cw-font-mono) text-(length:--cw-text-code)")}>
        {label}
      </span>
      <span className="shrink-0 text-(length:--cw-text-md) text-(--cw-text) tabular-nums">{value}</span>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-4">
      <h3 className={cn("m-0 mb-1 text-(length:--cw-text-sm) leading-(--cw-leading-sm) font-normal", C_SECONDARY)}>{title}</h3>
      <div className="flex flex-col">{children}</div>
    </section>
  )
}

export interface PiUsageDialogProps extends PiOverlayControl {
  viewport: PiLayout
  usage: PiUsageState
  /** Count fields from get_session_stats (data-interface §4.11.2); P5: null = pending or failed (three cells show "—") */
  stats: { userMessages: number; assistantMessages: number; toolCalls: number; toolResults: number; totalMessages: number } | null
  /** P4 interactive: "Refresh" (re-fetch get_session_stats / usage_state) */
  onRefresh?: () => void
  /** P4 interactive: where focus returns after close (default = element focused before opening) */
  returnFocus?: PiReturnFocus
  /** P5: gray subtitle line under title (session name); omitted or null = hidden (gallery passes a sample session name) */
  subtitle?: ReactNode | null
  /** P5: load failure message shown in red above button row (design states "Load failed · Retry"); dialog stays open */
  error?: string | null
}


/**
 * Session usage (G05 G06, /stats + /usage merged): three stat cells ->
 * context ring -> token rows -> refresh / done.
 * Data: get_session_stats (totalMessages, userMessages / assistantMessages,
 * toolCalls / toolResults) + usage_state (tokens, contextUsage). Fees are
 * never shown on any usage surface (owner's ruling): the cost fields the
 * protocol still carries are deliberately not rendered here.
 * Desktop = PiDialog 480 centered; phone = PiDialog becomes a full-height PiSheet.
 * P4 interactive: focus lands on the primary "done" button, Tab stays inside,
 * Esc / backdrop / x / done closes and returns focus to the opener.
 */
export function PiUsageDialog({
  viewport,
  usage,
  stats,
  open,
  onOpenChange,
  static: staticProp,
  onRefresh,
  returnFocus,
  subtitle,
  error,
}: PiUsageDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const t = usage.tokens ?? {}
  const ctx = usage.contextUsage
  const percent = ctx?.percent ?? null
  const trusted = ctx?.contextWindow != null && percent != null
  const hit =
    t.cacheRead != null && t.input != null && t.input + t.cacheRead > 0
      ? Math.round((t.cacheRead / (t.input + t.cacheRead)) * 100)
      : null
  const phone = viewport === "phone"
  const footer = (
    <>
      {error && (
        // Keep dialog open on failure: red text line above button row (M-04); buttons stay clickable
        <p role="alert" data-slot="pi-dialog-error" className={cn("m-0 mr-auto min-w-0 self-center truncate text-(length:--cw-text-sm)", C_ERROR)}>
          {error}
        </p>
      )}
      <PiButton kind="outline" variant={phone ? "phone" : "desktop"} className={cn(phone && "flex-1")} onClick={isStatic ? undefined : onRefresh}>{__piT("Refresh")}</PiButton>
      <PiButton variant={phone ? "phone" : "desktop"} className={cn(phone && "flex-1")} onClick={isStatic ? undefined : () => onOpenChange?.(false)}>{__piT("Done")}</PiButton>
    </>
  )
  const count = (n: number | undefined) => (n != null ? String(n) : "—")
  return (
    <PiDialog
      title={__piT("Usage")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={480}
      footer={footer}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-usage-dialog" className={cn("flex flex-col pt-1", phone && "[&_.min-h-8]:min-h-11")}>
        <div className="flex gap-2">
          <Stat label={__piT("Message")} value={count(stats?.totalMessages)} sub={stats ? tpl`You ${stats.userMessages} · pi ${stats.assistantMessages}` : undefined} />
          <Stat label={__piT("Tool call")} value={count(stats?.toolCalls)} sub={stats ? tpl`Result ${stats.toolResults}` : undefined} />
          <Stat label={__piT("Cache hit")} value={hit != null ? `${hit}%` : "—"} sub={t.cacheRead != null ? tpl`Cache read ${piTokens(t.cacheRead)}` : undefined} />
        </div>
        <Section title={__piT("Context")}>
          <div className="flex min-h-11 items-center gap-3">
            <PiContextRing percent={percent} trusted={trusted} tokens={ctx?.tokens} size={28} />
            <span className="text-(length:--cw-text-md) text-(--cw-text) tabular-nums">
              {trusted && ctx?.tokens != null && ctx.contextWindow != null
                ? tpl`${piTokens(ctx.tokens)} / ${piTokens(ctx.contextWindow)} (${piPercent(percent ?? 0)}%)`
                : ctx?.tokens != null
                  ? `${piTokens(ctx.tokens)} tokens`
                  : "—"}
            </span>
          </div>
        </Section>
        <Section title="Token">
          <KV label={__piT("Input")} value={t.input != null ? piTokens(t.input) : "—"} />
          <KV label={__piT("Output")} value={t.output != null ? piTokens(t.output) : "—"} />
          <KV label={__piT("Cache read")} value={t.cacheRead != null ? piTokens(t.cacheRead) : "—"} />
          <KV label={__piT("Cache write")} value={t.cacheWrite != null ? piTokens(t.cacheWrite) : "—"} />
          <KV label={__piT("Total")} value={t.total != null ? piTokens(t.total) : "—"} />
        </Section>
      </div>
    </PiDialog>
  )
}
