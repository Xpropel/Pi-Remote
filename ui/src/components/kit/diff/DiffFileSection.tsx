import { useState, type ComponentPropsWithoutRef, type KeyboardEvent } from "react"
import { cn } from "@/lib/utils"
import { DiffFileRow, type DiffFileRowProps, type DiffFileRowVariant } from "./DiffFileRow"
import { subId } from "./shared"
import type { SyntaxLang } from "./syntax"
import type { DiffRow } from "./types"
import { UnifiedDiff, type UnifiedDiffProps } from "./UnifiedDiff"

type RowProps = Pick<
  DiffFileRowProps,
  | "path"
  | "fileKind"
  | "fileIcon"
  | "added"
  | "removed"
  | "isNew"
  | "trailingIcon"
  | "statPlacement"
  | "revert"
  | "checkbox"
  | "checked"
  | "defaultChecked"
  | "onCheckedChange"
  | "forced"
  | "labels"
  | "onOpen"
>

export interface DiffFileSectionProps extends RowProps, Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** list = diffs view (#5 #12 #13); card = cloud PR card stack (#14 #15) */
  variant?: DiffFileRowVariant
  /** Diff body (lines and fold bars) */
  rows: readonly DiffRow[]
  lang?: SyntaxLang
  /** Controlled expanded state */
  open?: boolean
  /** Uncontrolled initial state, default true (file cards in frames start expanded; #12 file 1 uses false) */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** Passed through to UnifiedDiff (hoverMarker, style overrides for column width vars, etc.) */
  diffProps?: Omit<UnifiedDiffProps, "rows" | "lang">
  /** Extra classes for the card header. Measured header heights vary per frame (#15 33.6, #14 36.3, #13 37.3); screens can pass "h-[36px]" to tune */
  headerClassName?: string
}

/**
 * File row + unified diff (specs/ch3 §1.8). Click the header to expand/collapse; when collapsed only the file row remains, matching DiffFileRow.
 * The header's ↗ / undo / checkbox act independently and do not toggle expansion.
 * Outer frame: white card --cw-surface-pane, 1px --cw-border, radius 8 (estimated); when expanded, a 1px --cw-divider separates header and diff.
 */
export function DiffFileSection({
  variant = "list",
  rows,
  lang = "tsx",
  open: openProp,
  defaultOpen = true,
  onOpenChange,
  diffProps,
  headerClassName,
  path,
  fileKind,
  fileIcon,
  added,
  removed,
  isNew,
  trailingIcon,
  statPlacement,
  revert,
  checkbox,
  checked,
  defaultChecked,
  onCheckedChange,
  forced,
  labels,
  onOpen,
  className,
  ...rest
}: DiffFileSectionProps) {
  const [openState, setOpenState] = useState(defaultOpen)
  const open = openProp ?? openState
  const toggle = () => {
    const next = !open
    if (openProp === undefined) setOpenState(next)
    onOpenChange?.(next)
  }
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.target !== e.currentTarget) return
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault()
      toggle()
    }
  }
  return (
    <div
      data-slot="diff-file-section"
      data-variant={variant}
      data-state={open ? "open" : "closed"}
      className={cn(
        "shrink-0 overflow-hidden rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface-pane)",
        className,
      )}
      {...rest}
    >
      <DiffFileRow
        bare
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={onKeyDown}
        data-cw-id={subId(rest, "header")}
        className={cn(
          "cursor-default outline-none focus-visible:bg-[color:var(--cw-pi-menu-hl,var(--cw-row-hover))]",
          open && "border-b border-solid border-(--cw-divider)",
          headerClassName,
        )}
        variant={variant}
        path={path}
        fileKind={fileKind}
        fileIcon={fileIcon}
        added={added}
        removed={removed}
        isNew={isNew}
        trailingIcon={trailingIcon}
        statPlacement={statPlacement}
        revert={revert}
        checkbox={checkbox}
        checked={checked}
        defaultChecked={defaultChecked}
        onCheckedChange={onCheckedChange}
        forced={forced}
        labels={labels}
        onOpen={onOpen}
      />
      {open && <UnifiedDiff rows={rows} lang={lang} data-cw-id={subId(rest, "diff")} {...diffProps} />}
    </div>
  )
}
