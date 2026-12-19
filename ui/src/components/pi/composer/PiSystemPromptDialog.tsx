import { PiDialog, usePiStatic } from "@/components/pi/shared"
import { PiDialogNote, PiDialogStatus, PiTextBlock, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t, tpl, getLanguage } from "../../../i18n/index.ts"

export interface PiSystemPromptDialogProps extends PiFamilyDialogProps {
  /** prompt = full text (possibly truncated); reason = why it could not be read (unsupported / missing) */
  view?: { kind: "prompt"; text: string; truncated: boolean; chars: number | null } | { kind: "reason"; text: string }
  /** Character count (full length even when truncated) */
  chars?: number | null
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
}

/**
 * System prompt (G15, design §2 H: PiDialog + monospace full text + character count + truncation flag). Read-only response from get_system_prompt.
 * Desktop PiDialog 560; phone full-height sheet. Layout inferred.
 */
export function PiSystemPromptDialog({ viewport, open, onOpenChange, static: staticProp, returnFocus, subtitle, view, chars, phase = "ready", loadError, onRetry }: PiSystemPromptDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  return (
    <PiDialog
      title={t("System prompt")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
    >
      <div data-slot="pi-system-prompt-dialog" className="flex flex-col gap-3 pt-1">
        <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry}>
          {view?.kind === "reason" ? (
            <PiDialogNote variant={v} tone="primary">
              <span role="status">{view.text}</span>
            </PiDialogNote>
          ) : view ? (
            <>
              {(chars != null || view.truncated) && (
                <PiDialogNote variant={v}>
                  {chars != null ? tpl`${chars.toLocaleString(getLanguage())} characters total` : ""}
                  {view.truncated ? tpl`${chars != null ? " · " : ""} truncated` : ""}
                </PiDialogNote>
              )}
              <PiTextBlock variant={v} text={view.text} label={t("Full system prompt")} maxHeight={phone ? 480 : 380} />
            </>
          ) : null}
        </PiDialogStatus>
      </div>
    </PiDialog>
  )
}
