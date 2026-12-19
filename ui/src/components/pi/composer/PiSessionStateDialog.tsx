import { PiDialog, usePiStatic } from "@/components/pi/shared"
import { PiDialogStatus, PiKVRows, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

export interface PiSessionStateDialogProps extends PiFamilyDialogProps {
  /** Key-value rows from get_state (dialogsData.sessionStateRowsOf) */
  rows?: readonly (readonly [string, string])[]
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
}

/**
 * Current state (G17, /session; design §2 H: PiDialog key-value rows, gray label / right-aligned dark value). Read-only get_state response.
 * Desktop PiDialog 480; phone full-height sheet. Layout inferred.
 */
export function PiSessionStateDialog({ viewport, open, onOpenChange, static: staticProp, returnFocus, subtitle, rows = [], phase = "ready", loadError, onRetry }: PiSessionStateDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  return (
    <PiDialog
      title={t("Current status")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={480}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-session-state-dialog" className="flex flex-col pt-1">
        <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry}>
          <PiKVRows variant={v} rows={rows} />
        </PiDialogStatus>
      </div>
    </PiDialog>
  )
}
