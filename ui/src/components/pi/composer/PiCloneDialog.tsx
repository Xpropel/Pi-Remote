import { PiDialog, usePiStatic } from "@/components/pi/shared"
import { PiDialogError, PiDialogNote } from "./PiDialogParts"
import { ConfirmFooter, type PiConfirmDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

/**
 * Clone branch (G09, design §2 H: PiDialog confirmation). Desktop PiDialog 360; mobile full-height sheet. Layout inferred.
 * Command clone: duplicates the current branch into a new session without altering the original; the new session appears in the list.
 */
export function PiCloneDialog({ viewport, open, onOpenChange, static: staticProp, returnFocus, subtitle, busy, offline, working, error, onConfirm, onRefresh }: PiConfirmDialogProps & { onRefresh?: () => void }) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  return (
    <PiDialog
      title={t("Clone as new session")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={360}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        <ConfirmFooter
          phone={phone}
          isStatic={isStatic}
          confirm={t("Clone")}
          working={working}
          workingText={t("Cloning…")}
          disabled={busy || !!offline}
          onCancel={() => onOpenChange?.(false)}
          onConfirm={onConfirm}
        />
      }
    >
      <div data-slot="pi-clone-dialog" className="flex flex-col gap-2 pt-1 empty:hidden">
        {busy && <PiDialogNote variant={v}>{t("pi is generating; cloning will be available when it finishes.")}</PiDialogNote>}
        {offline && <PiDialogNote variant={v}>{offline}</PiDialogNote>}
        <PiDialogError>{error}</PiDialogError>
        {onRefresh && <button type="button" onClick={onRefresh} className="min-h-11 self-start underline">{t("Refresh")}</button>}
      </div>
    </PiDialog>
  )
}
