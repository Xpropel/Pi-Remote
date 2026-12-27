import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { cn } from "@/lib/utils"
import type { DiffRow } from "./types"

const SECTION_ROWS = 64
const SECTION = "[data-diff-section]"

type RowView = (row: DiffRow, index: number) => ReactNode

/** Offscreen code stays in the document for native Find, selection and
 * copying. Match the visible code column and preserve real blank lines,
 * so wrapping and scroll offsets do not depend on syntax decoration. */
function compactRows(rows: readonly DiffRow[], start: number, lineNumbers: boolean, render: RowView) {
  const parts: ReactNode[] = []
  let text: string[] = []
  const flush = () => {
    if (!text.length) return
    parts.push(
      <div key={parts.length} className="flex">
        {lineNumbers && <span aria-hidden className="w-[var(--cw-diff-gutter-w,45px)] shrink-0" />}
        <span data-slot="diff-code" className={cn(
          "min-w-0 flex-1 overflow-hidden whitespace-pre-wrap [overflow-wrap:anywhere]",
          lineNumbers ? "pl-[var(--cw-diff-code-pad,13.5px)]" : "pl-[var(--cw-diff-code-pad,12px)]",
        )}>
          {text.join("\n")}{!text.at(-1) && <br />}
        </span>
      </div>,
    )
    text = []
  }
  rows.forEach((row, index) => {
    if (row.kind !== "fold") text.push(row.text)
    else {
      flush()
      parts.push(<div key={parts.length}>{render(row, start + index)}</div>)
    }
  })
  flush()
  return parts
}

// A scroll should update just the sections crossing the boundary, not
// rebuild the packed text of every other section in a long review.
const Section = memo(function Section({ chunk, index, visible, lineNumbers, render }: {
  chunk: readonly DiffRow[]; index: number; visible: boolean; lineNumbers: boolean; render: RowView
}) {
  const start = index * SECTION_ROWS
  return (
    <div data-diff-section={index}>
      {visible ? chunk.map((row, i) => render(row, start + i)) : compactRows(chunk, start, lineNumbers, render)}
    </div>
  )
})

/** Keep the editor's continuous scroll surface, but mount token spans,
 * line numbers and markers only for the current viewport and its buffer. */
export function DiffSections({ rows, lineNumbers, render }: {
  rows: readonly DiffRow[]; lineNumbers: boolean; render: RowView
}) {
  const root = useRef<HTMLDivElement>(null)
  const chunks = useMemo(() => {
    const result = []
    for (let at = 0; at < rows.length; at += SECTION_ROWS) result.push(rows.slice(at, at + SECTION_ROWS))
    return result
  }, [rows])
  const [visible, setVisible] = useState(() => new Set([0]))
  useLayoutEffect(() => {
    const box = root.current!
    const nearby = new Set<number>()
    const doc = box.ownerDocument
    const refresh = () => {
      const selection = doc.getSelection()
      if (selection && !selection.isCollapsed && selection.containsNode(box, true)) {
        // Replacing even part of a selected text node would shrink a native
        // range. Catch up once the selection leaves this file.
        doc.addEventListener("selectionchange", refresh)
        return
      }
      doc.removeEventListener("selectionchange", refresh)
      const next = new Set(nearby)
      setVisible(previous => previous.size === next.size && [...next].every(i => previous.has(i)) ? previous : next)
    }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.diffSection)
        if (entry.isIntersecting) nearby.add(index)
        else nearby.delete(index)
      }
      refresh()
    }, { root: box.closest("[data-diff-scroll]"), rootMargin: "640px 0px" })
    for (const chunk of box.querySelectorAll(SECTION)) observer.observe(chunk)
    return () => {
      observer.disconnect()
      doc.removeEventListener("selectionchange", refresh)
    }
  }, [chunks.length])
  return (
    <div ref={root}>
      {chunks.map((chunk, index) => (
        <Section key={index} chunk={chunk} index={index} visible={visible.has(index)}
          lineNumbers={lineNumbers} render={render} />
      ))}
    </div>
  )
}
