import type { ComponentPropsWithoutRef, MouseEvent, ReactNode } from "react"
import { Checkbox } from "@/components/kit/controls/Checkbox"
import { DiffStat } from "@/components/kit/controls/DiffStat"
import { GhostIconButton } from "@/components/kit/controls/GhostIconButton"
import { ArrowUpRight, Copy, Undo2 } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { FileTypeIcon } from "./FileTypeIcon"
import { fileKindOf, PANE_TEXT, subId } from "./shared"
import type { FileKind, Forced } from "./types"

export type DiffFileRowVariant = "list" | "card"

export interface DiffFileRowProps extends Omit<ComponentPropsWithoutRef<"div">, "children"> {
  /** Full path, expanded without truncation (ellipsizes only when out of space) */
  path: string
  /** Inferred from extension if omitted: .txt -> line, .ts -> "TS", .tsx -> atom, .json -> braces, .html -> code-xml */
  fileKind?: FileKind
  fileIcon?: ReactNode
  added?: number
  removed?: number
  /** Green "New" label (new file, list variant) */
  isNew?: boolean
  /**
   * list = diffs view file row (#5 #12 #13: trailing New / revert / checkbox);
   * card = cloud PR card header (#14 #15: no New / revert / checkbox)
   */
  variant?: DiffFileRowVariant
  /** Small icon after the path: external = arrow-up-right (default); copy = #14; none */
  trailingIcon?: "external" | "copy" | "none"
  /** DiffStat placement: inline = right after icon (default, #12 #13 #14); end = right-aligned (#15) */
  statPlacement?: "inline" | "end"
  /** Revert button undo-2 (shown by default in list) */
  revert?: boolean
  /** Checkbox (shown by default in list; only unchecked state appears in refs) */
  checkbox?: boolean
  checked?: boolean
  defaultChecked?: boolean
  onCheckedChange?: (checked: boolean) => void
  /** When used as DiffFileSection header: omit own border (section draws the outer border) */
  bare?: boolean
  /** Static hover: icon button hover background (file row itself has no hover evidence) */
  forced?: Forced
  /** Accessible names for icon buttons; defaults to existing English (Open file / Copy path / Revert file / Include file; kit-requests pi b) */
  labels?: Partial<Record<"open" | "copy" | "revert" | "include", string>>
  /** Callback when clicking inline trailingIcon (e.g. ↗ open file) */
  onOpen?: () => void
}

const stop = (e: MouseEvent) => e.stopPropagation()

/**
 * Diffs view file row / PR file card header (specs/ch3 §1.8). Collapsed row and expanded header share identical content; only the diff below differs.
 * list: white card --cw-surface-pane, 1px --cw-border, radius 8; glyph left 13.7 -> path 34.5 (13px --cw-text) -> 9px gap -> ↗ (16px, --cw-text-4) -> 10px gap -> DiffStat;
 * right cluster: "New" (12px green) -> undo-2 -> Checkbox, right padding ~12.
 * ↗ / copy / undo-2 are GhostIconButton with hover only and no action (no invented dialogs).
 */
export function DiffFileRow({
  path,
  fileKind,
  fileIcon,
  added,
  removed,
  isNew,
  variant = "list",
  trailingIcon = "external",
  statPlacement = "inline",
  revert,
  checkbox,
  checked,
  defaultChecked,
  onCheckedChange,
  bare,
  forced,
  labels,
  onOpen,
  className,
  ...rest
}: DiffFileRowProps) {
  const showRevert = revert ?? variant === "list"
  const showCheckbox = checkbox ?? variant === "list"
  const hasStat = added != null || removed != null
  const stat = hasStat ? <DiffStat added={added} removed={removed} /> : null
  const hasRight = isNew || showRevert || showCheckbox
  return (
    <div
      data-slot="diff-file-row"
      data-variant={variant}
      className={cn(
        PANE_TEXT,
        "flex items-center pr-3 pl-2.5 whitespace-nowrap",
        // Row height 35.5 (including top/bottom borders); as card header the section owns the border, content height is likewise 33.5
        bare ? "h-[33.5px]" : "h-[35.5px] rounded-[8px] border border-solid border-(--cw-border) bg-(--cw-surface-pane)",
        className,
      )}
      {...rest}
    >
      {fileIcon ?? <FileTypeIcon kind={fileKind ?? fileKindOf(path)} />}
      <span data-slot="diff-file-path" className="ml-2.5 min-w-0 truncate text-(--cw-text)">
        {path}
      </span>
      {trailingIcon !== "none" && (
        <GhostIconButton
          size="sm"
          forced={forced}
          label={trailingIcon === "copy" ? (labels?.copy ?? "Copy path") : (labels?.open ?? "Open file")}
          icon={trailingIcon === "copy" ? <Copy /> : <ArrowUpRight />}
          data-cw-id={subId(rest, trailingIcon === "copy" ? "copy" : "open")}
          onClick={
            onOpen
              ? (e) => {
                  e.stopPropagation()
                  onOpen()
                }
              : stop
          }
          className={cn(
            "ml-1 size-4 text-(--cw-text-4)",
            trailingIcon === "copy" ? "[&>svg]:size-3.5" : "[&>svg]:size-4",
          )}
        />
      )}
      {statPlacement === "inline" && stat && <span className="ml-2 inline-flex">{stat}</span>}
      {(hasRight || (statPlacement === "end" && stat)) && <span className="min-w-2 flex-1" />}
      {statPlacement === "end" && stat}
      {isNew && <span className="text-(length:--cw-text-sm) leading-(--cw-leading-sm) text-(--cw-green)">New</span>}
      {showRevert && (
        <GhostIconButton
          size="sm"
          forced={forced}
          label={labels?.revert ?? "Revert file"}
          icon={<Undo2 />}
          data-cw-id={subId(rest, "revert")}
          onClick={stop}
          className={cn("text-(--cw-text-2)", isNew && "ml-1")}
        />
      )}
      {showCheckbox && (
        <Checkbox
          aria-label={labels?.include ?? "Include file"}
          checked={checked}
          defaultChecked={defaultChecked}
          onCheckedChange={onCheckedChange ? (v) => onCheckedChange(v === true) : undefined}
          data-cw-id={subId(rest, "check")}
          onClick={stop}
          className="ml-2"
        />
      )}
    </div>
  )
}
