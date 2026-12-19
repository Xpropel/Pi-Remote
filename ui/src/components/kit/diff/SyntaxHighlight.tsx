import { Fragment, useMemo, type ComponentPropsWithoutRef, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import { resolveMarks, SYNTAX_COLOR, tokenize, type SyntaxLang, type SyntaxLine, type TokenizeOptions } from "./syntax"
import type { DiffMark } from "./types"

export { resolveMarks, SYNTAX_COLOR, tokenize, tokenizeLines } from "./syntax"
export type { SyntaxKind, SyntaxLang, SyntaxLine, SyntaxToken, TokenizeOptions } from "./syntax"

export interface SyntaxTokensProps {
  /** Tokens for one line (an item from tokenize / tokenizeLines) */
  tokens: SyntaxLine
  /** Word-level highlight range (index or substring, see DiffMark) */
  marks?: readonly DiffMark[]
  /** Styling for highlighted span, e.g. "bg-(--cw-diff-add-word)" */
  markClassName?: string
}

interface Segment {
  kind: SyntaxLine[number]["kind"]
  text: string
  mark: number
}

/**
 * Render one line of tokens; wrap tokens falling inside word-level highlight ranges in an inline span (~1em tall, radius 2, specs/ch3 §1.2).
 * Used by UnifiedDiff and line-by-line rendering in ch5 CodeViewer.
 */
export function SyntaxTokens({ tokens, marks, markClassName }: SyntaxTokensProps) {
  const text = tokens.map((t) => t.text).join("")
  const ranges = marks && marks.length > 0 ? resolveMarks(text, marks) : []

  const segments: Segment[] = []
  let pos = 0
  for (const t of tokens) {
    const end = pos + t.text.length
    let s = pos
    while (s < end) {
      const inside = ranges.findIndex((r) => r[0] <= s && s < r[1])
      let e: number
      if (inside >= 0) e = Math.min(end, ranges[inside][1])
      else {
        const next = ranges.find((r) => r[0] > s)
        e = Math.min(end, next ? next[0] : end)
      }
      segments.push({ kind: t.kind, text: text.slice(s, e), mark: inside })
      s = e
    }
    pos = end
  }

  const out: ReactNode[] = []
  let i = 0
  while (i < segments.length) {
    const mark = segments[i].mark
    let j = i
    while (j < segments.length && segments[j].mark === mark) j++
    const group = segments.slice(i, j).map((seg, k) => renderSegment(seg, `${i}-${k}`))
    if (mark >= 0) {
      out.push(
        <span key={`m${i}`} data-slot="diff-word" className={cn("rounded-[2px]", markClassName)}>
          {group}
        </span>,
      )
    } else {
      out.push(<Fragment key={`p${i}`}>{group}</Fragment>)
    }
    i = j
  }
  return <>{out}</>
}

function renderSegment(seg: Segment, key: string): ReactNode {
  const color = SYNTAX_COLOR[seg.kind]
  if (!color) return <Fragment key={key}>{seg.text}</Fragment>
  return (
    <span key={key} style={{ color, fontStyle: seg.kind === "comment" ? "italic" : undefined }}>
      {seg.text}
    </span>
  )
}

export interface SyntaxHighlightProps extends Omit<ComponentPropsWithoutRef<"code">, "children"> {
  /** Raw source code, may include newlines */
  code: string
  lang?: SyntaxLang
  /** Block display (one line per row, preserve whitespace, 13px/21px); defaults to inline inheriting font size */
  block?: boolean
  tokenizeOptions?: TokenizeOptions
}

/**
 * Read-only syntax highlighting (ts / tsx / json / html; italic comments; colors in syntax.ts and specs/ch3 §0.4).
 * Also exported as Code (plan §5.3 "utility + <Code>").
 */
export function SyntaxHighlight({ code, lang = "tsx", block, tokenizeOptions, className, ...rest }: SyntaxHighlightProps) {
  const lines = useMemo(() => tokenize(code, lang, tokenizeOptions), [code, lang, tokenizeOptions])
  return (
    <code
      data-slot="syntax-highlight"
      data-lang={lang}
      className={cn(
        // Match conversation body fg (--cw-pi-stream-fg, slightly dimmed in dark mode, see kit/stream/styles STREAM_FG), fallback to --cw-text without Pi theme
        "font-(family-name:--cw-font-mono) whitespace-pre text-[color:var(--cw-pi-stream-fg,var(--cw-text))]",
        block &&
          "block text-[length:var(--cw-diff-code-size,var(--cw-text-code-block))] leading-[var(--cw-diff-row-h,var(--cw-leading-code))]",
        className,
      )}
      {...rest}
    >
      {lines.map((line, i) => (
        <Fragment key={i}>
          {i > 0 && "\n"}
          <SyntaxTokens tokens={line} />
        </Fragment>
      ))}
    </code>
  )
}

export { SyntaxHighlight as Code }
