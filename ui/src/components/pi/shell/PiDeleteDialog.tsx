import { useRef, useState } from "react"
import { cn } from "@/lib/utils"
import { PiButton } from "@/components/pi/shared/PiButton"
import { guardDialogClick } from "@/components/pi/shared/dialogClick"
import { PiDialog } from "@/components/pi/shared/PiOverlay"
import type { PiOverlayControl, PiReturnFocus } from "@/components/pi/shared/layers"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { t, tpl } from "../../../i18n/index.ts"

/**
 * Delete confirmation (G13, plan P5.3; replica only had states, starting from #/play lane a): PiDialog danger, Cancel marked data-pi-autofocus
 * (destructive confirm focuses Cancel); active session cannot be deleted (menu item disabled). Returns focus to the row on close, or top bar title ([data-pi-focus-fallback]) if deleted.
 * Keeps dialog open on failure with red error text above the buttons.
 *
 * Copy states the facts accurately (design §1.9 honest data; P9 B, F-R7): matches pi's delete flow - deletes file on device first (moves to Trash if trash exists),
 * then after device confirms, relay purges all server copies (offline room in roster, body cache and room file, session DB body, old index row).
 * Three variants selected by capability:
 *  - relay has session.purge and device has trash: move to Trash (recoverable); server record and copies purged;
 *  - relay has session.purge and device lacks trash: delete files directly (unrecoverable); server record and copies purged;
 *  - legacy relay (no session.purge): R25 behavior - deletes device files only; server copies remain.
 * Both new variants are verified (P9 acceptance B), avoiding inaccurate phrasing like "permanently delete".
 */
export interface PiDeleteDialogProps extends PiOverlayControl {
  viewport: PiLayout
  /** Session title */
  title: string
  /** Device name owning the session; falls back to "This device" */
  deviceName?: string
  /** relay supports session.purge (server clears copies and broadcasts session_removed after delete); defaults to false (legacy relay) */
  serverPurge?: boolean
  /** Device has trash on PATH (moves to Trash instead of deleting directly); defaults to false */
  trash?: boolean
  /** Remove from current browser's list only, without deleting device files on disk */
  targetKey?: string
  disabledReason?: string
  scheduleCount?: number
  localOnly?: boolean
  /** Confirm handler: shows "Deleting..." while Promise is pending; displays error.message in red and stays open on reject */
  onConfirm?: () => void | Promise<void>
  returnFocus?: PiReturnFocus
}

export function PiDeleteDialog({ viewport, title, deviceName, serverPurge = false, trash = false, localOnly = false, targetKey, disabledReason, scheduleCount, onConfirm, returnFocus, open, onOpenChange, static: staticProp }: PiDeleteDialogProps) {
  const binding = JSON.stringify([targetKey, localOnly, serverPurge, trash, localOnly ? null : scheduleCount])
  const [original] = useState(binding)
  const held = useRef(false)
  const blocked = disabledReason || (binding !== original ? t("The session or deletion options changed. Reopen this dialog to review them.") : "")
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const confirm = async () => {
    if (held.current || pending || blocked || !onConfirm) return
    held.current = true
    setPending(true)
    setError("")
    try {
      await onConfirm()
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t("Failed to delete. Please try again."))
      held.current = false
      setPending(false)
    }
  }
  const device = deviceName || t("This device")
  const body = !serverPurge
    ? tpl`The session files for “${title}” will be deleted from ${device}. There is no trash. Cached copies on the server will not be deleted.`
    : trash
      ? tpl`“${title}” will be moved to ${device}’s Trash, just like deleting it in pi. The server record and copies will also be deleted.`
      : tpl`The session files for “${title}” will be deleted from ${device}. This device has no Trash, so they cannot be recovered after deletion. The server record and copies will also be deleted.`
  const copy = localOnly
    ? tpl`“${title}” will be removed from the current browser’s list. The session files and record on ${device} will remain unchanged.`
    : body
  return (
    <PiDialog
      title={localOnly ? t("Remove from this browser") : t("Delete session")}
      danger
      viewport={viewport}
      width={360}
      static={staticProp}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        <>
          <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : undefined} data-pi-autofocus="" onClick={(event) => { guardDialogClick(event); onOpenChange?.(false) }}>{t("Cancel")}</PiButton>
          <PiButton variant={variant} className={phone ? "flex-1" : undefined} disabled={pending || !!blocked} data-cw-id="pi-delete-confirm" onClick={(event) => { guardDialogClick(event); void confirm() }}>
            {localOnly ? (pending ? t("Removing…") : t("Remove")) : pending ? t("Deleting…") : t("Delete")}
          </PiButton>
        </>
      }
    >
      <p className={cn("m-0 text-(--cw-text-2)", phone ? "text-[15px] leading-[22px]" : "text-(length:--cw-text-md) leading-[19px]")}>
        {copy}
      </p>
      {localOnly && (
        <p className="mt-2 mb-0 text-(--cw-text-2)">{t("To show these sessions again, go to Settings → Data & privacy → Show hidden sessions.")}</p>
      )}
      {!localOnly && serverPurge && !!scheduleCount && (
        <p className="mt-2 mb-0 text-(--cw-text-2)">
          {scheduleCount === 1 ? t("This also cancels 1 scheduled message.") : tpl`This also cancels ${scheduleCount} scheduled messages.`}
        </p>
      )}
      {!localOnly && serverPurge && (
        <p className="mt-2 mb-0 text-(--cw-text-2)">{t("Browsers will also clear drafts and queued messages for this session when they reconnect.")}</p>
      )}
      {blocked || error ? (
        <p role="alert" className="mt-2 mb-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
          {blocked || error}
        </p>
      ) : null}
    </PiDialog>
  )
}
