import type { ReactNode } from "react"
import { PiButton, PiDialog, usePiStatic, type PiOverlayControl, type PiReturnFocus } from "@/components/pi/shared"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { cn } from "@/lib/utils"
import { PiDialogError, PiDialogNote } from "./PiDialogParts"
import type { PiRegenerateTarget } from "./regenerateTarget"
import { t } from "../../../i18n/index.ts"

/** Shared outer props for the dialog family (P5.5) */
export interface PiFamilyDialogProps extends PiOverlayControl {
  viewport: PiLayout
  /** Focus target on close (defaults to element focused before opening) */
  returnFocus?: PiReturnFocus
  /** Muted subtitle line below the title (session name); omit to hide */
  subtitle?: ReactNode
}

/** Props for confirmation dialogs (Regenerate G03 / Clone G09) */
export interface PiConfirmDialogProps extends PiFamilyDialogProps {
  /** pi is streaming output: disable Confirm and show the reason */
  busy?: boolean
  /** Session unavailable (disconnected / not loaded): disable Confirm and show the reason */
  offline?: string | null
  /** Confirm clicked, waiting for response */
  working?: boolean
  /** Command failure (red text above buttons; dialog stays open) */
  error?: string | null
  onConfirm?: () => void
}

/** Footer buttons for confirmation dialogs: Cancel (outline) + Confirm (primary) */
export function ConfirmFooter({
  phone,
  isStatic,
  confirm,
  working,
  workingText,
  disabled,
  onCancel,
  onConfirm,
}: {
  phone: boolean
  isStatic: boolean
  confirm: string
  working?: boolean
  workingText: string
  disabled?: boolean
  onCancel?: () => void
  onConfirm?: () => void
}) {
  const v = phone ? "phone" : "desktop"
  return (
    <>
      <PiButton kind="outline" variant={v} className={cn(phone && "flex-1")} disabled={working} onClick={isStatic ? undefined : onCancel}>{t("Cancel")}</PiButton>
      <PiButton variant={v} className={cn(phone && "flex-1")} disabled={disabled || working} onClick={isStatic ? undefined : onConfirm}>
        {working ? workingText : confirm}
      </PiButton>
    </>
  )
}

/**
 * Regenerate answer (G03, design §2 H: PiReplyActions retry + PiDialog confirmation, disabled when busy). Desktop PiDialog 360; phone full-height sheet. Layout inferred.
 * Command regenerate (extension cmdRegenerate): resends the text of the last user message (images omitted) so pi generates another turn; the original reply stays in history.
 * resend: the target message (the subtitle is the session name, often the first message, so quote the actual resent text); omit for description only.
 */
export function PiRegenerateDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  busy,
  offline,
  working,
  error,
  onConfirm,
  resend,
}: PiConfirmDialogProps & { resend?: PiRegenerateTarget | null }) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const noText = !!resend && !resend.text
  return (
    <PiDialog
      title={t("Regenerate answer")}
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
          confirm={t("Regenerate answer")}
          working={working}
          workingText={t("Regenerating answer…")}
          disabled={busy || !!offline || noText}
          onCancel={() => onOpenChange?.(false)}
          onConfirm={onConfirm}
        />
      }
    >
      <div data-slot="pi-regenerate-dialog" className="flex flex-col gap-2 pt-1">
        <PiDialogNote variant={v} tone="primary">{t("Resend the text of the previous message. pi will generate another response afterward; the original response will remain in the conversation.")}</PiDialogNote>
        {resend?.text && (
          <blockquote
            aria-label={t("Message to resend")}
            data-slot="pi-regenerate-quote"
            className={cn(
              "m-0 line-clamp-3 rounded-(--cw-radius-card) border border-solid border-(--cw-border) bg-(--cw-bg) px-3 py-2 break-words whitespace-pre-wrap text-(--cw-text)",
              phone ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-(--cw-leading-base)",
            )}
          >
            {resend.text}
          </blockquote>
        )}
        {resend?.text && resend.images > 0 && <PiDialogNote variant={v}>{t("Images in this message won't be resent; only the text will be sent.")}</PiDialogNote>}
        {noText && <PiDialogNote variant={v}>{t("The previous message contains only an image, with no text to resend.")}</PiDialogNote>}
        {busy && <PiDialogNote variant={v}>{t("pi is generating a response. Wait for this turn to finish before regenerating.")}</PiDialogNote>}
        {offline && <PiDialogNote variant={v}>{offline}</PiDialogNote>}
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
