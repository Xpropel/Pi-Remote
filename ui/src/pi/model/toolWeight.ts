/**
 * Present tool activity according to action weight (design §1.5, §10). Pure functions loaded directly by node --test.
 * Lookup rules match toolWeight in replica's b/tools.ts; form field in chat/toolConfigs.ts stays unchanged [test tool-render-config].
 */
import type { Block } from "../../relay/transcript.ts"
import { t, tpl } from "../../i18n/index.ts"

export type PiToolWeight = "line" | "terminal" | "diff" | "tray" | "subagent"
export type PiDensity = "compact" | "balanced" | "detailed"
export type PiToolBlock = Extract<Block, { kind: "tool" }>

const EXPLORE = new Set(["grep", "find", "ls", "glob"])
const READ = new Set(["read", "read_file"])
const TERMINAL = new Set(["bash", "powershell", "shell"])
const DIFF = new Set(["edit", "write", "multi_edit"])
const TODO = new Set(["todo", "todo_write", "todowrite", "todo_read", "todoread", "tasks"])
const SUBAGENT = new Set(["subagent", "task", "agent"])

/**
 * Tool name -> presentation: read / explore / other tools as a gray line (line), bash family as terminal card, edit / write as diff card,
 * todo family in tray, subagent as role row. Density does not change weight: only affects explore merging (mergeExploreRuns) and default terminal card lines (component).
 */
export function toolWeightOf(toolName: string, _density?: PiDensity): PiToolWeight {
  const n = toolName.trim().toLowerCase()
  if (TERMINAL.has(n)) return "terminal"
  if (DIFF.has(n)) return "diff"
  if (TODO.has(n)) return "tray"
  if (SUBAGENT.has(n)) return "subagent"
  return "line"
}

export type PiExploreSummary = { files: number; searches: number; text: string }
export type PiToolRun = { kind: "single"; block: Block } | { kind: "explore"; blocks: PiToolBlock[]; summary: PiExploreSummary }

function explores(block: Block, density: PiDensity): block is PiToolBlock {
  if (block.kind !== "tool") return false
  const n = block.name.trim().toLowerCase()
  return EXPLORE.has(n) || (density === "compact" && READ.has(n))
}

function outputLines(text: string): number {
  return text ? text.replace(/\n$/, "").split("\n").filter(Boolean).length : 0
}

/**
 * Explore run -> "Viewed 3 files, searched 2 times": grep / glob count searches; find / ls count files listed in result; read counts 1 file.
 * Before results arrive (0 files, no searches), show only "Viewed N times".
 */
export function exploreSummaryOf(blocks: readonly PiToolBlock[]): PiExploreSummary {
  let files = 0
  let searches = 0
  for (const b of blocks) {
    const n = b.name.trim().toLowerCase()
    if (n === "grep" || n === "glob") searches++
    else if (READ.has(n)) files++
    else files += outputLines(b.outputText)
  }
  const parts: string[] = []
  if (files > 0) parts.push(tpl`${files} files`)
  if (searches > 0) parts.push(tpl`Searched ${searches} times`)
  const text = parts.length ? tpl`Viewed ${parts.join(t(", "))}` : tpl`Viewed ${blocks.length} times`
  return { files, searches, text }
}

/**
 * Merge 2+ consecutive explore calls into one row (§1.5); non-tool blocks or other tools break the run.
 * Under compact density read also counts as explore ("merge all reads and explores into one row"). Single explore calls stay as-is.
 */
export function mergeExploreRuns(blocks: readonly Block[], density: PiDensity = "balanced"): PiToolRun[] {
  const out: PiToolRun[] = []
  let run: PiToolBlock[] = []
  const flush = () => {
    if (run.length >= 2) out.push({ kind: "explore", blocks: run, summary: exploreSummaryOf(run) })
    else for (const block of run) out.push({ kind: "single", block })
    run = []
  }
  for (const block of blocks) {
    if (explores(block, density)) {
      run.push(block)
      continue
    }
    flush()
    out.push({ kind: "single", block })
  }
  flush()
  return out
}
