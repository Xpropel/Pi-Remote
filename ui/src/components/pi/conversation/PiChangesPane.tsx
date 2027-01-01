import { memo, useState, type KeyboardEvent } from "react"
import { ChangesSummaryRow, DiffFileRow, DiffFileSection, DiffStat, type DiffRow } from "@/components/kit"
import { cn } from "@/lib/utils"
import { hapticSelection } from "@/platform/haptics"
import { langOf } from "./patch"
import { T_ERROR, T_SECONDARY, TOUCH_44_CHILD_BUTTON } from "./styles"
import { t, tpl } from "../../../i18n/index.ts"

export interface PiChangedFile {
  path: string
  added: number
  removed: number
  isNew: boolean
  /** Number of edits made in this session */
  edits: number
  rows: DiffRow[]
  /** Last edit did not apply (tool output-error) */
  failed?: boolean
  /** P5.4 (G5): an edit patch exceeded 200k chars and was truncated; counts are a lower bound */
  truncated?: boolean
}

export interface PiChangesPaneProps {
  files: readonly PiChangedFile[]
  total: { added: number; removed: number }
  variant: "desktop" | "phone"
  /** Initially expanded file (defaults to first) */
  openPaths?: readonly string[]
  /** Session not loaded yet (only local record selected): local records lack edit history, so an empty list does not mean no edits */
  unloaded?: boolean
  /** Callback when clicking the open button (↗) at the top-right of a file row */
  onOpenFile?: (path: string) => void
  className?: string
}

/**
 * Mobile: soft-wrap diff lines (kit UnifiedDiff wrap) so continuations stay in the code column; narrowed line-number gutter (inferred).
 * Mobile breaks mid-character (break-all, frozen-version wrapping); kit wrap defaults to overflow-wrap:anywhere (breaks at spaces first)
 */
const PHONE_DIFF = {
  wrap: true,
  className: "[&_[data-slot=diff-code]]:break-all",
  style: {
    ["--cw-diff-gutter-w" as string]: "36px",
    ["--cw-diff-lineno-pad" as string]: "8px",
    ["--cw-diff-code-pad" as string]: "8px",
  },
}

/** Desktop: pane is only 460px wide, so soft-wrap long lines (continuations stay in code column, matching mobile) instead of hard clipping (B1). Gutter matches Cursor */
const DESKTOP_DIFF = { wrap: true }
/** Fold bar "30 unmodified lines" is readable gray text: over --cw-diff-unmodified-bg (light #EAEAEA), secondary is only 4.43, so use --cw-text-2 (R2-B-02) */
/** Localized names for kit icon buttons (previously replaced English aria-labels in DOM via kitLabels.ts) */
const ROW_LABELS = { toggle: t("List of changed files") }
const FILE_LABELS = { open: t("Open file"), copy: t("Copy path") }
const UNMODIFIED_SECONDARY = "[&_[data-slot=unmodified-lines-bar]]:text-(--cw-text-2)"
/**
 * Changes view (PiChangesPane; composed from kit: DiffStat, ChangesSummaryRow, DiffFileRow, DiffFileSection, UnifiedDiff, UnmodifiedLinesBar).
 * Same grammar as Cursor diffs view (rule 7): three-tier summary -> file row -> single-column unified diff (one gutter) + unmodified fold bar.
 * Data comes from this session's edit / write records, not git status; so there are no checkboxes, undo, or Commit & Push (§8).
 */
export const PiChangesPane = memo(function PiChangesPane({ files, total, variant, openPaths, unloaded, onOpenFile, className }: PiChangesPaneProps) {
  const phone = variant === "phone"
  const defaultOpenSet = new Set(openPaths ?? (files[0] ? [files[0].path] : []))
  const [toggled, setToggled] = useState(() => new Map<string, boolean>())
  const isOpen = (path: string) => toggled.get(path) ?? defaultOpenSet.has(path)
  const allOpen = files.length > 0 && files.every((f) => isOpen(f.path))
  const toggleAll = () => {
    hapticSelection()
    const next = !allOpen
    setToggled(new Map(files.map(f => [f.path, next])))
  }
  if (files.length === 0) {
    // No changes (design changes-pane states): no successful edit / write yet in this session; unloaded sessions cannot show edit history yet
    return (
      <div data-pi-part="changes-pane" data-empty={unloaded ? "unloaded" : ""} className={cn("flex min-h-0 flex-1 flex-col items-center justify-center px-6", className)}>
        <div className="text-(length:--cw-text-md) text-(--cw-text-2)">{unloaded ? t("Session hasn’t loaded yet") : t("No files edited in this session yet")}</div>
        {unloaded && (
          <div className={cn("mt-1 text-(length:--cw-text-sm) leading-(--cw-leading-sm)", T_SECONDARY)}>{t("Edit history for this session will appear here after you send the first message and it loads")}</div>
        )}
      </div>
    )
  }
  return (
    <div data-pi-part="changes-pane" className={cn("flex min-h-0 flex-1 flex-col", className)}>
      <div className={cn("shrink-0", phone ? "px-4 pt-3 pb-2" : "px-3.5 pt-3 pb-2.5")}>
        <DiffStat
          added={total.added}
          removed={total.removed}
          className={cn("pi-tabular font-(--cw-weight-semibold)", phone ? "text-[17px]" : "text-(length:--cw-text-lg)")}
        />
      </div>
      <ChangesSummaryRow
        variant="uncommitted"
        label={tpl`${files.length} file changes`}
        added={total.added}
        removed={total.removed}
        open={allOpen}
        onToggle={toggleAll}
        revert={false}
        checkbox={false}
        // Localized names for kit icon buttons (§4.7 D-04; kit-requests pi b6)
        labels={ROW_LABELS}
        // Mobile: Toggle changes visual 12, hit area 44x44 (§4.4; B3)
        className={cn("shrink-0 border-t border-(--cw-divider)", phone ? cn("h-11 pr-4 pl-4", TOUCH_44_CHILD_BUTTON) : "pr-3.5")}
      />
      <div
        data-diff-scroll=""
        className={cn(
          "min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:thin]",
          UNMODIFIED_SECONDARY,
          phone ? "space-y-2 px-3 py-3" : "space-y-2 p-3",
        )}
      >
        {files.map((f) =>
          isOpen(f.path) ? (
            <DiffFileSection
              key={f.path}
              path={f.path}
              added={f.added}
              removed={f.removed > 0 ? f.removed : undefined}
              isNew={f.isNew}
              rows={f.rows}
              lang={langOf(f.path)}
              revert={false}
              checkbox={false}
              open
              onOpenChange={(next) => {
                hapticSelection()
                setToggled(prev => new Map(prev).set(f.path, next))
              }}
              onOpen={onOpenFile ? () => {
                hapticSelection()
                onOpenFile(f.path)
              } : undefined}
              labels={FILE_LABELS}
              // Mobile: file row height 44, Open file ↗ visual 16, hit area 44x44 (B3)
              headerClassName={phone ? cn("h-11", TOUCH_44_CHILD_BUTTON) : undefined}
              diffProps={phone ? PHONE_DIFF : DESKTOP_DIFF}
            />
          ) : (
            <DiffFileRow
              key={f.path}
              path={f.path}
              added={f.added}
              removed={f.removed > 0 ? f.removed : undefined}
              isNew={f.isNew}
              revert={false}
              checkbox={false}
              role="button"
              tabIndex={0}
              aria-expanded={false}
              onClick={() => {
                hapticSelection()
                setToggled(prev => new Map(prev).set(f.path, true))
              }}
              onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
                if (e.target !== e.currentTarget) return
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault()
                  setToggled(prev => new Map(prev).set(f.path, true))
                }
              }}
              onOpen={onOpenFile ? () => onOpenFile(f.path) : undefined}
              labels={FILE_LABELS}
              className={cn(
                "cursor-pointer outline-none focus-visible:bg-[color:var(--cw-pi-menu-hl,var(--cw-row-hover))]",
                phone && cn("h-11", TOUCH_44_CHILD_BUTTON),
              )}
            />
          ),
        )}
        {files.some((f) => f.failed) && (
          <div className={cn("px-1 text-(length:--cw-text-sm)", T_ERROR)}>{t("Some edits have not taken effect; the current file contents are shown")}</div>
        )}
        {files.some((f) => f.truncated) && (
          <div data-pi-part="changes-truncated" className={cn("px-1 text-(length:--cw-text-sm)", T_SECONDARY)}>{t("Some changes are too long (over 200k characters), so only the beginning is shown; the count is lower than the actual number")}</div>
        )}
      </div>
    </div>
  )
})
