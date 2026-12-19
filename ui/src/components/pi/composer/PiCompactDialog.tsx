import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiDialogError, PiDialogNote } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { C_SECONDARY, inputText } from "./styles"
import { t } from "../../../i18n/index.ts"

export interface PiCompactDialogProps extends PiFamilyDialogProps {
  /** Optional summary instructions (customInstructions) */
  instructions?: string
  onInstructionsChange?: (value: string) => void
  /** idle = not started; working = compacting (response waits until compaction finishes); done = complete */
  phase?: "idle" | "working" | "done"
  /** Completion summary (compactionResultText from relay/compactionResult.ts: "Compacted: ~X -> Y tokens..."; empty when response has no counts, showing only "Compaction complete") */
  result?: string
  /** pi is streaming output: disable Start compaction and show the reason */
  busy?: boolean
  /** Reason the session is unavailable */
  offline?: string | null
  /** Command failure (e.g. "Compaction failed: pi is busy", shown in red above buttons; dialog stays open and button re-enables) */
  error?: string | null
  onStart?: () => void
}

/**
 * Compact context (G04, design §2 H: PiDialog with optional summary instructions + dark "Start compaction" button; in-stream PiReceipt on completion). Desktop PiDialog 480; phone full-height sheet. Layout inferred.
 * Button shows "Compacting..." while running; completion displays before/after tokens (compactionResultText) + "Done".
 * On phone, PiSheet handles keyboard repositioning of the instructions textarea via sheetLayout (P6.3).
 */
export function PiCompactDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  instructions = "",
  onInstructionsChange,
  phase = "idle",
  result,
  busy,
  offline,
  error,
  onStart,
}: PiCompactDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const done = phase === "done"
  const working = phase === "working"
  const footer = done ? (
    <PiButton variant={v} className={cn(phone && "flex-1")} onClick={isStatic ? undefined : () => onOpenChange?.(false)}>{t("Done")}</PiButton>
  ) : (
    <PiButton variant={v} className={cn(phone && "flex-1")} disabled={working || busy || !!offline} onClick={isStatic ? undefined : onStart}>
      {working ? t("Compacting…") : t("Start compaction")}
    </PiButton>
  )
  return (
    <PiDialog
      title={t("Compact context")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={480}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={footer}
    >
      <div data-slot="pi-compact-dialog" className="flex flex-col gap-3 pt-1">
        {done ? (
          <PiDialogNote variant={v} tone="primary">
            <span role="status">{result || t("Compaction complete")}</span>
          </PiDialogNote>
        ) : (
          <>
            <label className="flex flex-col gap-1.5">
              <span className={cn("text-(length:--cw-text-sm)", C_SECONDARY)}>{t("Summary instructions (optional)")}</span>
              <textarea
                data-cw-id="pi-compact-instructions"
                rows={phone ? 3 : 4}
                value={instructions}
                readOnly={isStatic}
                disabled={working}
                placeholder={t("For example: keep changed files and unresolved issues")}
                onChange={isStatic ? undefined : (event) => onInstructionsChange?.(event.currentTarget.value)}
                className={cn(
                  "w-full resize-none rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-surface) px-3 py-2 text-(--cw-text) outline-none placeholder:text-(--cw-text-4) focus-visible:border-(--cw-pi-field-focus-border)",
                  inputText(v),
                )}
              />
            </label>
            {busy && <PiDialogNote variant={v}>{t("pi is generating; compaction will be available when it finishes.")}</PiDialogNote>}
            {offline && <PiDialogNote variant={v}>{offline}</PiDialogNote>}
          </>
        )}
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
