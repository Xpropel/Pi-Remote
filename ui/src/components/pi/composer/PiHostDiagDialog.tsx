import type { ReactNode } from "react"
import { MENU_DIVIDER_BORDER } from "@/components/kit"
import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { hostDiagSectionsOf, type HostDiagViewState } from "@/pi/model/hostDiag"
import { PiDialogNote, PiDialogStatus, PiKVRows, PiTextBlock } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { C_SECONDARY, type CVariant } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiHostDiagDialogProps extends PiFamilyDialogProps {
  /** Dialog state (`hostDiagViewOf` in model/hostDiag.ts): offline / loading / unsupported / error / ready. */
  view: HostDiagViewState
  /** "Retry" action on error. */
  onRetry?: () => void
  /** Footer "Refresh" (re-sends `get_host_diag`). */
  onRefresh?: () => void
  /** Footer "Copy diagnostics" (allowlisted fields only via `formatHostDiag` in model/hostDiag.ts). */
  onCopy?: () => void
  copyNote?: string
}

function Section({ variant, title, children }: { variant: CVariant; title: string; children: ReactNode }) {
  return (
    <section className="flex min-w-0 flex-col">
      <h3 className={cn("m-0 mb-1 font-normal", variant === "phone" ? "text-[13px] leading-[18px]" : "text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>
        {title}
      </h3>
      {children}
    </section>
  )
}

/** Ready: four sections (Versions / Attach / Recent errors / Log tail), matching legacy HostDiagView; missing fields show "Not provided". */
function DiagBody({ variant, view }: { variant: CVariant; view: Extract<HostDiagViewState, { kind: "ready" }> }) {
  const phone = variant === "phone"
  const s = hostDiagSectionsOf(view.diag)
  const text = phone ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-(--cw-leading-base)"
  return (
    <div data-slot="pi-host-diag-body" className="flex flex-col gap-4">
      {view.note && (
        <p role="status" className={cn("m-0", text, C_SECONDARY)}>
          {view.note}
        </p>
      )}
      <PiDialogNote variant={variant}>{t("The copied summary omits names, IDs, paths, logs and message text.")}</PiDialogNote>
      <Section variant={variant} title={t("Version")}>
        <PiKVRows variant={variant} rows={s.version} />
      </Section>
      <Section variant={variant} title="Attach">
        <PiKVRows variant={variant} rows={s.attach} />
      </Section>
      <Section variant={variant} title={tpl`Recent errors (${s.errors.length})`}>
        {s.errors.length ? (
          <ul data-slot="pi-host-diag-errors" className="m-0 flex list-none flex-col p-0">
            {s.errors.map((e) => (
              <li key={e.key} className={cn("flex min-w-0 flex-col gap-0.5 border-b border-solid py-2 last:border-b-0", MENU_DIVIDER_BORDER, text)}>
                <span className="min-w-0 break-words text-(--cw-text)">
                  {e.code && <code className={cn("mr-2 font-(family-name:--cw-font-mono) text-(length:--cw-text-code)", C_SECONDARY)}>{e.code}</code>}
                  {e.message}
                </span>
                {e.time && (
                  <time dateTime={e.iso} className={cn("text-(length:--cw-text-xs) leading-[16px] tabular-nums", C_SECONDARY)}>
                    {e.time}
                  </time>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <PiDialogNote variant={variant}>{t("No errors")}</PiDialogNote>
        )}
      </Section>
      <Section variant={variant} title={t("Log tail")}>
        <PiTextBlock variant={variant} text={s.logTail} label={t("Log tail")} maxHeight={phone ? 320 : 200} />
      </Section>
    </div>
  )
}

/**
 * Host diagnostics (design B07 "Settings > Devices > device > Diagnostics"; PLAN §7.3 settings / dialog family, P5 round 2).
 * Content matches legacy conversation/HostDiagView.tsx (pure helpers in pi/model/hostDiag.ts): allowlisted `get_host_diag` fields in four groups,
 * scrollable selectable monospace log tail; copy includes allowlisted fields only. Non-data states are shown distinctly: offline / loading / unsupported (old extension) / error (red + retry), never inventing fields (§1.9).
 * Desktop PiDialog 560 (gray subtitle = device name); phone full-height sheet. Layout inferred from PiDialogParts.
 */
export function PiHostDiagDialog({ viewport, open, onOpenChange, static: staticProp, returnFocus, subtitle, view, onRetry, onRefresh, onCopy, copyNote }: PiHostDiagDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v: CVariant = phone ? "phone" : "desktop"
  const busy = view.kind === "loading" || (view.kind === "ready" && view.refreshing)
  const footer = (
    <div className="flex w-full min-w-0 flex-col gap-1">
      <span role="status" aria-atomic="true" className={cn("empty:hidden text-center text-sm break-words", C_SECONDARY)}>
        {copyNote}
      </span>
      <div className={phone ? "grid grid-cols-2 gap-2" : "flex flex-wrap justify-end gap-2"}>
        <PiButton kind="outline" variant={v} className={cn(phone && "col-span-2 h-auto min-h-11 whitespace-normal")} disabled={view.kind !== "ready" || busy} onClick={isStatic ? undefined : onCopy}>{t("Copy diagnostics")}</PiButton>
        <PiButton kind="outline" variant={v} className={cn(phone && "h-auto min-h-11 px-2 whitespace-normal")} disabled={view.kind === "offline" || busy} onClick={isStatic ? undefined : onRefresh}>{t("Refresh")}</PiButton>
        <PiButton variant={v} className={cn(phone && "h-auto min-h-11 px-2 whitespace-normal")} onClick={isStatic ? undefined : () => onOpenChange?.(false)}>{t("Done")}</PiButton>
      </div>
    </div>
  )
  return (
    <PiDialog
      title={t("Host diagnostics")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      footer={footer}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-host-diag-dialog" data-state={view.kind} aria-busy={busy || undefined} className="flex flex-col gap-3 pt-1">
        {view.kind === "ready" ? (
          <DiagBody variant={v} view={view} />
        ) : view.kind === "loading" ? (
          <PiDialogStatus variant={v} phase="loading" />
        ) : view.kind === "error" ? (
          <PiDialogStatus variant={v} phase="error" error={view.text} onRetry={onRetry} />
        ) : (
          // Offline or unsupported: one-line gray reason (not an error, no retry button).
          <PiDialogStatus variant={v} phase="ready" empty={view.text} />
        )}
      </div>
    </PiDialog>
  )
}
