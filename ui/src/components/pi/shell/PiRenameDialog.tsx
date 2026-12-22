import { useState, type KeyboardEvent } from "react"
import { cn } from "@/lib/utils"
import { PiButton } from "@/components/pi/shared/PiButton"
import { guardDialogClick } from "@/components/pi/shared/dialogClick"
import { PiDialog } from "@/components/pi/shared/PiOverlay"
import type { PiOverlayControl, PiReturnFocus } from "@/components/pi/shared/layers"
import type { PiLayout } from "@/components/pi/shared/viewport"
import { t } from "../../../i18n/index.ts"

/**
 * Rename dialog (G11, plan P5.3; replica specifies states only, starting from #/play section a version): desktop PiDialog 360, mobile full-height sheet
 * (laid out via sheetLayout when keyboard is open, P6.3). Input + black "Save": enabled only when trimmed non-empty, Enter = Save, focus enters input and returns to row on close.
 * On save failure, dialog stays open with red text above button row (M-04 convention).
 */
export interface PiRenameDialogProps extends PiOverlayControl {
  viewport: PiLayout
  /** Current name (initial input value) */
  title: string
  /** Save: when returning a Promise, button shows "Saving...", and rejecting with an Error shows error.message in red while keeping dialog open */
  onSave?: (name: string) => void | Promise<void>
  /** Gray text line above input (unloaded session: "Written directly to this session file without loading it first") */
  note?: string
  /** Where focus returns after close (default = element focused before opening, else top bar title) */
  returnFocus?: PiReturnFocus
}

const FIELD =
  "h-(--cw-pi-field-h) w-full min-w-0 rounded-(--cw-radius-input) border border-solid border-(--cw-border-strong) bg-(--cw-surface) px-2.5 text-(--cw-text) outline-none focus-visible:border-(--cw-pi-field-focus-border)"

export function PiRenameDialog({ viewport, title, onSave, note, returnFocus, open, onOpenChange, static: staticProp }: PiRenameDialogProps) {
  const [value, setValue] = useState(title)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  const phone = viewport === "phone"
  const variant = phone ? "phone" : "desktop"
  const next = value.trim()
  const save = async () => {
    if (!next || saving || !onSave) return
    setSaving(true)
    setError("")
    try {
      await onSave(next)
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t("Rename failed. Please try again."))
      setSaving(false)
    }
  }
  return (
    <PiDialog
      title={t("Rename session")}
      viewport={viewport}
      width={360}
      static={staticProp}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        <>
          <PiButton kind="outline" variant={variant} className={phone ? "flex-1" : undefined} onClick={(event) => { guardDialogClick(event); onOpenChange?.(false) }}>{t("Cancel")}</PiButton>
          <PiButton variant={variant} className={phone ? "flex-1" : undefined} disabled={!next || saving} data-cw-id="pi-rename-save" onClick={(event) => { guardDialogClick(event); void save() }}>
            {saving ? t("Saving…") : t("Save")}
          </PiButton>
        </>
      }
    >
      {note ? <p className="mt-0 mb-2 text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-pi-text-secondary)">{note}</p> : null}
      <input
        data-cw-id="pi-rename-input"
        aria-label={t("Session name")}
        value={value}
        spellCheck={false}
        disabled={saving}
        onChange={(event) => {
          setValue(event.target.value)
          setError("")
        }}
        onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return
          event.preventDefault()
          void save()
        }}
        onFocus={(event) => event.currentTarget.select()}
        className={cn(FIELD, phone ? "text-[16px]" : "text-(length:--cw-text-md)")}
      />
      {error ? (
        <p role="alert" className="mt-2 mb-0 text-(length:--cw-text-md) leading-[18px] text-(--cw-pi-error)">
          {error}
        </p>
      ) : null}
    </PiDialog>
  )
}
