import { MENU_ROW_HL_HOVER } from "@/components/kit"
import { PiButton, PiDialog, usePiStatic } from "@/components/pi/shared"
import { cn } from "@/lib/utils"
import { PiDialogNote, PiDialogStatus, PiTextBlock } from "./PiDialogParts"
import type { PiJsonDialogData } from "./PiHostSettingsDialog"
import type { PiFamilyDialogProps } from "./PiRegenerateDialog"
import { t } from "../../../i18n/index.ts"

export interface PiInspectDialogProps extends PiFamilyDialogProps, PiJsonDialogData {
  /** Category tabs (dialogsData.INSPECT_PAGES: full tools list, Provider auth, MCP...) */
  pages?: readonly { id: string; label: string }[]
  active?: string
  onActiveChange?: (id: string) => void
  /** Supplemental note for the active tab (extension flags are read by name) */
  note?: string | null
  onRefresh?: () => void
}

/**
 * Local information inspector (G18, design §2 H: PiDialog + category tabs + JSON; developer-oriented, opened via the command palette).
 * Tabs use a row of pill buttons with role=tablist (design mentions kit PaneTabBar, which is meant for the right pane with + / split controls and does not fit here).
 * Desktop PiDialog 560; phone full-height sheet with horizontally scrolling tabs.
 */
export function PiInspectDialog({
  viewport,
  open,
  onOpenChange,
  static: staticProp,
  returnFocus,
  subtitle,
  pages = [],
  active,
  onActiveChange,
  note,
  json = "",
  clipped,
  phase = "ready",
  loadError,
  onRetry,
  onRefresh,
}: PiInspectDialogProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = viewport === "phone"
  const v = phone ? "phone" : "desktop"
  const current = active ?? pages[0]?.id
  return (
    <PiDialog
      title={t("Local information")}
      subtitle={subtitle ?? undefined}
      viewport={viewport}
      width={560}
      static={isStatic}
      open={open}
      onOpenChange={onOpenChange}
      returnFocus={returnFocus}
      footer={
        <PiButton kind="outline" variant={v} className={cn(phone && "flex-1")} disabled={phase === "loading"} onClick={isStatic ? undefined : onRefresh}>{t("Refresh")}</PiButton>
      }
    >
      <div data-slot="pi-inspect-dialog" className="flex flex-col gap-3 pt-1">
        {/* Phone: horizontally scrolling tab bar; tabs are 44px tall (§4.4; scroll container clips ::after expansion, so skip it) */}
        <div role="tablist" aria-label={t("Inspect categories")} className={cn("flex gap-1.5", phone ? "-mx-4 overflow-x-auto px-4" : "flex-wrap")}>
          {pages.map((p) => {
            const on = p.id === current
            return (
              <button
                key={p.id}
                type="button"
                role="tab"
                aria-selected={on}
                onClick={isStatic ? undefined : () => onActiveChange?.(p.id)}
                className={cn(
                  "inline-flex shrink-0 items-center rounded-(--cw-radius-pill) border border-solid px-2.5 whitespace-nowrap",
                  phone ? "h-11 px-3 text-[13px]" : "h-7 text-(length:--cw-text-sm)",
                  on ? "border-transparent bg-(--cw-row-selected) font-(--cw-weight-medium) text-(--cw-text)" : cn("border-(--cw-border) text-(--cw-text-2)", MENU_ROW_HL_HOVER),
                )}
              >
                {p.label}
              </button>
            )
          })}
        </div>
        {note && <PiDialogNote variant={v}>{note}</PiDialogNote>}
        <div role="tabpanel" aria-label={pages.find((p) => p.id === current)?.label ?? t("Inspect")}>
          <PiDialogStatus variant={v} phase={phase} error={loadError} onRetry={onRetry}>
            <PiTextBlock variant={v} text={json} clipped={clipped} label={t("Local information (JSON)")} maxHeight={phone ? 440 : 320} />
          </PiDialogStatus>
        </div>
      </div>
    </PiDialog>
  )
}
