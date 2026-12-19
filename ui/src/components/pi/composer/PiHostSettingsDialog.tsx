import { PiDialog, usePiStatic } from "@/components/pi/shared"
import { PiDialogStatus, PiTextBlock, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

export interface PiJsonDialogData {
  /** Full JSON text (<= 200k chars, dialogsData.jsonTextOf) */
  json?: string
  clipped?: boolean
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
}

/**
 * Local settings (G14, design §2 H: PiDialog + JSON; sensitive keys remain ***). Displays the redacted get_settings response read-only.
 * Desktop PiDialog 560; phone full-height sheet. Layout note: design mentions PiCodeBlock(json), but we use a selectable monospace text block without highlighting to avoid loading shiki for it.
 */
export function PiHostSettingsDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  json = "",
  clipped,
  phase = "ready",
  loadError,
  onRetry,
}: PiFamilyDialogProps & PiJsonDialogData) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  return (
    <PiDialog
      title={t("Local settings")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-host-settings-dialog" className="flex flex-col gap-3 pt-1">
        <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry}>
          <PiTextBlock variant={v} text={json} clipped={clipped} label={t("Local settings (JSON)")} maxHeight={phone ? 480 : 360} />
        </PiDialogStatus>
      </div>
    </PiDialog>
  )
}
