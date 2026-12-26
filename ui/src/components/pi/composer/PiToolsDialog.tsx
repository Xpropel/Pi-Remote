import { Checkbox, MENU_ROW_HL_HOVER } from "@/components/kit"
import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiDialogError, PiDialogNote, PiDialogStatus, type PiDialogPhase } from "./PiDialogParts"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { C_SECONDARY, ROW_FOCUS_WITHIN, TOUCH_44 } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiToolsDialogProps extends PiFamilyDialogProps {
  /** Full tool list + active flags (`dialogsData.toolRowsOf`). */
  rows?: { name: string; description?: string }[]
  /** Checked tool names. */
  selected?: string[]
  /** Full list unavailable; showing active tools only. */
  fallback?: boolean
  phase?: PiDialogPhase
  loadError?: string | null
  onRetry?: () => void
  /** Selection differs from currently active tools. */
  dirty?: boolean
  working?: boolean
  readOnly?: boolean
  error?: string | null
  onToggle?: (name: string) => void
  onSave?: () => void
}

/**
 * Tools dialog (G16, design §2 H: PiDialog + checkbox rows using kit Checkbox variant=menu + Save). `get_active_tools` + `get_all_tools` -> `set_active_tools`.
 * Updates currently enabled tools, not the host registry. Desktop PiDialog 560; phone full-height sheet. Layout inferred.
 */
export function PiToolsDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  rows = [],
  selected = [],
  fallback,
  phase = "ready",
  loadError,
  onRetry,
  dirty,
  working,
  readOnly,
  error,
  onToggle,
  onSave,
}: PiToolsDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  return (
    <PiDialog
      title={t("Tools")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        <PiButton variant={v} className={cn(phone && "flex-1")} disabled={readOnly || !dirty || working || phase !== "ready"} onClick={isStatic ? undefined : onSave}>
          {working ? t("Saving…") : t("Save")}
        </PiButton>
      }
    >
      <div data-slot="pi-tools-dialog" className="flex flex-col gap-3 pt-1">
        <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry} empty={phase === "ready" && rows.length === 0 ? t("No manageable tools") : null}>
          {fallback && <PiDialogNote variant={v}>{t("Showing enabled tools only.")}</PiDialogNote>}
          <div role="group" aria-label={t("Enabled tools")} className="-mx-2 flex flex-col">
            {rows.map((row) => {
              const on = selected.includes(row.name)
              return (
                <label
                  key={row.name}
                  className={cn("flex min-w-0 items-start gap-3 rounded-[var(--cw-menu-item-radius,6px)] px-2", MENU_ROW_HL_HOVER, ROW_FOCUS_WITHIN, phone ? "min-h-12 py-2.5" : "min-h-8 py-1.5")}
                >
                  <Checkbox
                    variant="menu"
                    checked={on}
                    disabled={readOnly || working}
                    // Tool names are English identifiers: prefix with an action label (a11y §4.7).
                    aria-label={tpl`Enable ${row.name}`}
                    onCheckedChange={isStatic ? undefined : () => onToggle?.(row.name)}
                    // Phone: entire row label is clickable; checkbox expands hit area to 44px (§4.4, ui-a11y measures per element).
                    className={cn("mt-[3px]", phone && cn("mt-1 size-4", TOUCH_44))}
                  />
                  <span className="flex min-w-0 flex-col">
                    <span className={cn("min-w-0 truncate text-(--cw-text)", phone ? "text-[15px]" : "text-(length:--cw-text-md)")}>{row.name}</span>
                    {row.description && <span className={cn("min-w-0 text-(length:--cw-text-sm) leading-(--cw-leading-sm)", C_SECONDARY)}>{row.description}</span>}
                  </span>
                </label>
              )
            })}
          </div>
        </PiDialogStatus>
        <PiDialogError>{error}</PiDialogError>
      </div>
    </PiDialog>
  )
}
