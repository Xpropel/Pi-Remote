/**
 * edit tool details.patch (unified diff text) -> kit UnifiedDiff rows (fix K10: patch in diff card).
 * - Single line-number column: context / add use new-file line numbers, del uses old-file line numbers (kit DiffLine convention).
 * - Coloring checks only leading + / -, ignoring hunk header counts (fix U-10: accurate coloring even when counts are off).
 * - Word-level highlight: pairs consecutive deleted lines with following added lines, finds common word prefix/suffix, and highlights the changed middle;
 *   skips highlight when lines differ by more than 70% to avoid solid blocks (inferred, standard diff tool behavior).
 */
import type { DiffFold, DiffLine, DiffRow, SyntaxLang } from "@/components/kit"
import { tpl } from "../../../i18n/index.ts"

/** File extension -> kit tokenizer language */
export function langOf(path: string): SyntaxLang {
  const p = path.toLowerCase()
  if (p.endsWith(".tsx")) return "tsx"
  if (p.endsWith(".ts") || p.endsWith(".mts")) return "ts"
  if (/\.(m?js|cjs)$/.test(p)) return "js"
  if (p.endsWith(".jsx")) return "jsx"
  if (p.endsWith(".json")) return "json"
  if (p.endsWith(".html")) return "html"
  return "text"
}

export interface PatchHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface ParsedPatch {
  hunks: PatchHunk[]
  added: number
  removed: number
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

export function parsePatch(patch: string): ParsedPatch {
  const hunks: PatchHunk[] = []
  let cur: PatchHunk | null = null
  let o = 0
  let n = 0
  let added = 0
  let removed = 0
  for (const raw of patch.split("\n")) {
    const h = HUNK.exec(raw)
    if (h) {
      cur = {
        oldStart: Number(h[1]),
        oldLines: h[2] != null ? Number(h[2]) : 1,
        newStart: Number(h[3]),
        newLines: h[4] != null ? Number(h[4]) : 1,
        lines: [],
      }
      hunks.push(cur)
      o = cur.oldStart
      n = cur.newStart
      continue
    }
    // File headers (diff / index / --- / +++) and "\ No newline at end of file" are not code lines
    if (!cur || raw.startsWith("\\")) continue
    const tag = raw[0]
    if (tag === "+") {
      cur.lines.push({ kind: "add", n: n++, text: raw.slice(1) })
      added++
    } else if (tag === "-") {
      cur.lines.push({ kind: "del", n: o++, text: raw.slice(1) })
      removed++
    } else if (tag === " " || raw === "") {
      // Some tools strip leading space from blank context lines; trailing empty split strings also land here and are dropped past hunk count
      const used = cur.lines.filter((l) => l.kind !== "del").length
      if (raw === "" && used >= cur.newLines) continue
      cur.lines.push({ kind: "context", n: n++, text: raw.slice(1) })
      o++
    }
  }
  for (const hunk of hunks) markWords(hunk.lines)
  return { hunks, added, removed }
}

/** write new file: all lines are additions */
export function contentToRows(content: string): DiffLine[] {
  const lines = content.replace(/\n$/, "").split("\n")
  return lines.map((text, i) => ({ kind: "add" as const, n: i + 1, text }))
}

/** Cell cap for line-level LCS: skip pairing (emit del block then add block) past limit to avoid allocating huge tables on large replacements */
const EDIT_LCS_MAX = 250_000

/**
 * Fallback when edit has no details.patch (failed, stopped, or args still streaming): render intended oldText -> newText changes from args.
 * File line numbers are unknown, so omitted.
 */
export function editsToLines(edits: readonly { oldText: string; newText: string }[]): { rows: DiffLine[]; added: number; removed: number } {
  const rows: DiffLine[] = []
  let added = 0
  let removed = 0
  for (const edit of edits) {
    const a = edit.oldText.split("\n")
    const b = edit.newText.split("\n")
    const lines: DiffLine[] =
      a.length * b.length > EDIT_LCS_MAX
        ? [...a.map((text) => ({ kind: "del" as const, text })), ...b.map((text) => ({ kind: "add" as const, text }))]
        : patchLines(unifiedPatch("", a, b)).rows
    for (const line of lines) {
      rows.push(line.marks ? { kind: line.kind, text: line.text, marks: line.marks } : { kind: line.kind, text: line.text })
      if (line.kind === "add") added++
      else if (line.kind === "del") removed++
    }
  }
  return { rows, added, removed }
}

/**
 * Merge multiple hunks into one row list, inserting "N unmodified lines" fold bars between hunks, before the first hunk, and (when totalNew is given) after the last hunk.
 * All line counts are derived strictly from hunk headers and totalNew.
 */
export function hunksToRows(hunks: readonly PatchHunk[], fold?: Partial<DiffFold>, totalNew?: number): DiffRow[] {
  const rows: DiffRow[] = []
  let next = 1
  const sorted = [...hunks].sort((a, b) => a.newStart - b.newStart)
  const bar = (count: number): DiffFold => ({ kind: "fold", count, label: tpl`${count} unchanged lines`, ...fold })
  for (const hunk of sorted) {
    const gap = hunk.newStart - next
    if (gap > 0) rows.push(bar(gap))
    rows.push(...hunk.lines)
    next = hunk.newStart + hunk.newLines
  }
  if (totalNew != null && totalNew >= next) rows.push(bar(totalNew - next + 1))
  return rows
}

/**
 * Two file versions -> unified patch text (LCS line-level diff, 3 lines of context). Mocks derive edit details.patch,
 * changes summary diff, and read output from the same content so line numbers and counts stay consistent across screens.
 */
export function unifiedPatch(path: string, a: readonly string[], b: readonly string[], context = 3): string {
  const n = a.length
  const m = b.length
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) L[i][j] = a[i] === b[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1])
  type Op = { t: " " | "-" | "+"; text: string; o: number; n: number }
  const ops: Op[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) ops.push({ t: " ", text: a[i], o: ++i, n: ++j })
    else if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) ops.push({ t: "-", text: a[i], o: ++i, n: j })
    else ops.push({ t: "+", text: b[j], o: i, n: ++j })
  }
  // Emit deletions before additions within a hunk (matches git output)
  for (let s = 0; s < ops.length; ) {
    if (ops[s].t === " ") {
      s++
      continue
    }
    let e = s
    while (e < ops.length && ops[e].t !== " ") e++
    const block = ops.slice(s, e)
    ops.splice(s, e - s, ...block.filter((x) => x.t === "-"), ...block.filter((x) => x.t === "+"))
    s = e
  }
  const changed = ops.map((op, k) => (op.t !== " " ? k : -1)).filter((k) => k >= 0)
  if (changed.length === 0) return ""
  const out = [`--- a/${path}`, `+++ b/${path}`]
  let k = 0
  while (k < changed.length) {
    const start = Math.max(0, changed[k] - context)
    let end = Math.min(ops.length - 1, changed[k] + context)
    while (k + 1 < changed.length && changed[k + 1] - context <= end + 1) {
      k++
      end = Math.min(ops.length - 1, changed[k] + context)
    }
    k++
    const slice = ops.slice(start, end + 1)
    const oldCount = slice.filter((x) => x.t !== "+").length
    const newCount = slice.filter((x) => x.t !== "-").length
    const first = slice[0]
    const oldStart = first.t === "+" ? first.o + 1 : first.o
    const newStart = first.t === "-" ? first.n + 1 : first.n
    out.push(`@@ -${oldCount === 0 ? oldStart - 1 : oldStart},${oldCount} +${newCount === 0 ? newStart - 1 : newStart},${newCount} @@`)
    for (const x of slice) out.push(`${x.t}${x.text}`)
  }
  return out.join("\n") + "\n"
}

/** Code lines only (inline diff card: no fold bars) */
export function patchLines(patch: string): { rows: DiffLine[]; added: number; removed: number } {
  const p = parsePatch(patch)
  return { rows: p.hunks.flatMap((h) => h.lines), added: p.added, removed: p.removed }
}

/* ------------------------------------------------------------------ Word-level highlight */

const WORD = /(\s+|[A-Za-z0-9_$]+|[^\sA-Za-z0-9_$])/g

function words(text: string): string[] {
  return text.match(WORD) ?? []
}

function markWords(lines: DiffLine[]) {
  let i = 0
  while (i < lines.length) {
    if (lines[i].kind !== "del") {
      i++
      continue
    }
    const delStart = i
    while (i < lines.length && lines[i].kind === "del") i++
    const addStart = i
    while (i < lines.length && lines[i].kind === "add") i++
    const pairs = Math.min(addStart - delStart, i - addStart)
    for (let k = 0; k < pairs; k++) {
      const del = lines[delStart + k]
      const add = lines[addStart + k]
      const [dm, am] = diffMarks(del.text, add.text)
      if (dm) lines[delStart + k] = { ...del, marks: [dm] }
      if (am) lines[addStart + k] = { ...add, marks: [am] }
    }
  }
}

type Range = readonly [number, number]

function diffMarks(a: string, b: string): [Range | null, Range | null] {
  const wa = words(a)
  const wb = words(b)
  let pre = 0
  while (pre < wa.length && pre < wb.length && wa[pre] === wb[pre]) pre++
  let suf = 0
  while (suf < wa.length - pre && suf < wb.length - pre && wa[wa.length - 1 - suf] === wb[wb.length - 1 - suf]) suf++
  const range = (w: string[]): Range | null => {
    const start = w.slice(0, pre).join("").length
    const end = w.join("").length - w.slice(w.length - suf).join("").length
    if (end <= start) return null
    // Do not highlight when only leading indentation differs
    if (w.slice(pre, w.length - suf).join("").trim() === "") return null
    return [start, end]
  }
  const ra = range(wa)
  const rb = range(wb)
  const ratio = (r: Range | null, s: string) => (r ? (r[1] - r[0]) / Math.max(1, s.trim().length) : 0)
  if (ratio(ra, a) > 0.7 && ratio(rb, b) > 0.7) return [null, null]
  return [ra, rb]
}
