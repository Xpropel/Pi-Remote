/**
 * Data shapes for the diff family (not components; excluded from catalog).
 * Reference: specs/ch3.md §1.2-§1.4, specs/ch1.md §6.3 D.
 */
import type { ReactNode } from "react"
import type { Forced } from "@/components/kit/types"

export type { Forced }

export type DiffLineKind = "context" | "add" | "del"

/**
 * Word-level highlight range: [start, end) char indices, or a substring (first occurrence in the line).
 * Examples: " with Python's http.server" (#10 card 1 add line), "design " (#10 card 2 add line).
 */
export type DiffMark = readonly [start: number, end: number] | string

export interface DiffLine {
  kind: DiffLineKind
  /**
   * Single-column line number: new-file number for context / add lines, old-file number for del lines
   * (#15 "607 .join(' ');" followed immediately by del lines 607/608/609, specs/ch3 §1.3). InlineDiffCard hides line numbers.
   */
  n?: number | string
  /** Line text including leading spaces; no wrapping, clipped at right edge of card */
  text: string
  /** Word-level highlights (add line --cw-diff-add-word, del line --cw-diff-del-word) */
  marks?: readonly DiffMark[]
  /** "hover": statically show blue "+" at right edge of gutter (#15 line 126) */
  forced?: Forced
}

/**
 * Two fold bar styles (specs/ch3 §1.4):
 * - handles: #14, height 36, horizontal inset 10/9, left 31px light handle housing ∨∧, text 13px
 * - plain: #15, height 26, nearly full-width, no handle, text 12px
 */
export type UnmodifiedLinesBarVariant = "handles" | "plain"

/**
 * Icon inside the handle area:
 * - down-up: stacked chevron-down above chevron-up (#14)
 * - up: single chevron-up (#5 "9 unmodified lines", specs/ch1 §6.3)
 * - down: single chevron-down
 * - fold: single lucide chevrons-down-up (#5 "8 unmodified lines")
 */
export type UnmodifiedLinesHandle = "down-up" | "up" | "down" | "fold"

/** A fold bar inside UnifiedDiff ("N unmodified lines") */
export interface DiffFold {
  kind: "fold"
  count: number
  /** Default "N unmodified lines" */
  label?: ReactNode
  variant?: UnmodifiedLinesBarVariant
  handle?: UnmodifiedLinesHandle
  forced?: Forced
  /** Fine-tune size per frame (e.g. #5 bar height 27 -> "h-[27px] my-1") */
  className?: string
}

export type DiffRow = DiffLine | DiffFold

/** File type icon (FileTypeIcon, specs/ch3 §1.8) */
export type FileKind =
  | "json" | "html" | "ts" | "js" | "tsx" | "txt" | "file"
  | "markdown" | "spreadsheet" | "image" | "pdf" | "document" | "presentation"
  | "config" | "css" | "shell" | "python" | "database" | "code" | "diff" | "archive" | "audio" | "video" | "font"

/** PR status pill */
export type PrStatus = "open" | "draft"
