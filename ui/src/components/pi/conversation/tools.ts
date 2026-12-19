/**
 * Tool block -> presentation mapping (§1.5 "present tool activity by action weight"). Pure table lookup and field extraction; never guesses missing fields.
 * Mirrors the form field in product toolConfigs.ts (one-line / collapsible / plan / panel) with unchanged lookup logic.
 */
import type { PiTerminalStatus } from "./PiTerminalCard"
import { abortedToolResult } from "@/chat/capsules/terminalModel"
import { piBaseName } from "@/components/pi/shared/format"
import { turnErrorEnOf, turnErrorOf, type PiTurnEnd } from "@/pi/model/turnError"
import type { PiToolBlock } from "@/components/pi/shared/types"
import { tpl } from "../../../i18n/index.ts"

export type ToolWeight = "explore" | "read" | "terminal" | "diff" | "todo" | "subagent" | "other"

const EXPLORE = new Set(["grep", "find", "ls", "glob"])
const TERMINAL = new Set(["bash", "powershell", "shell"])
const TODO = new Set(["todo", "todo_write", "todowrite", "todo_read", "todoread", "tasks"])
const SUBAGENT = new Set(["subagent", "task", "agent"])

export function toolWeight(name: string): ToolWeight {
  const n = name.trim().toLowerCase()
  if (EXPLORE.has(n)) return "explore"
  if (n === "read" || n === "read_file") return "read"
  if (TERMINAL.has(n)) return "terminal"
  if (n === "edit" || n === "write" || n === "multi_edit") return "diff"
  if (TODO.has(n)) return "todo"
  if (SUBAGENT.has(n)) return "subagent"
  return "other"
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

/** While arguments are still streaming (input absent), argsText is partial JSON: extract the arrived prefix of a string field ("command", "path"), or undefined */
function partialArg(b: PiToolBlock, key: string): string | undefined {
  if (b.input != null) return undefined
  const m = new RegExp('"' + key + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)').exec(b.argsText)
  if (!m) return undefined
  try {
    return JSON.parse(`"${m[1]}"`) as string
  } catch {
    return m[1]
  }
}

/** Fallback text when structured args are absent: hide partial JSON */
function argsFallback(b: PiToolBlock): string {
  return b.input == null && b.argsText.trimStart().startsWith("{") ? "" : b.argsText
}

export function toolCommand(b: PiToolBlock): string {
  return str(b.input?.command) ?? partialArg(b, "command") ?? argsFallback(b)
}

export function toolPath(b: PiToolBlock): string {
  return str(b.input?.path) ?? str(b.input?.file_path) ?? partialArg(b, "path") ?? partialArg(b, "file_path") ?? ""
}

export type EditPair = { oldText: string; newText: string }

function isEditPair(v: unknown): v is EditPair {
  return typeof v === "object" && v != null && typeof (v as EditPair).oldText === "string" && typeof (v as EditPair).newText === "string"
}

/** Write/edit with no renderable diff (args missing or dropped on stop): single-line verb + filename, or "Wrote file" / "Writing file" when path is unknown */
export function diffLineOf(b: PiToolBlock, running: boolean): { verb: string; detail?: string } {
  const path = toolPath(b)
  const write = b.name.toLowerCase() === "write"
  const verb = `${running ? (write ? "Writing" : "Editing") : write ? "Wrote" : "Edited"}${path ? "" : " file"}`
  return path ? { verb, detail: piBaseName(path) } : { verb }
}

/** Paired replacements from edit args (pi uses edits[]; older versions used top-level oldText/newText); only complete pairs while streaming */
export function editsOf(b: PiToolBlock): EditPair[] | undefined {
  const input = b.input
  const list: unknown[] = input && Array.isArray(input.edits) ? input.edits : [input]
  const pairs = list.filter(isEditPair).map(({ oldText, newText }) => ({ oldText, newText }))
  return pairs.length ? pairs : undefined
}

/** Tool name: empty before the model names it (legacy placeholder "tool" while args stream) maps to null */
export function toolNameOf(b: PiToolBlock): string | null {
  return !b.name || (b.name === "tool" && b.input == null) ? null : b.name
}

/**
 * Human-readable phrase for bash. pi's bash args only carry command / timeout with no description field,
 * so match the command prefix (inferred); default to "Run command".
 */
export function bashPhrase(command: string): string {
  const c = command
    .trim()
    // Strip leading cd (e.g. "cd D:/proj && node --test") to classify the actual command
    .replace(/^(cd\s+("[^"]*"|'[^']*'|\S+)\s*(&&|;)\s*)+/, "")
    .replace(/^(sudo|env \S+=\S+)\s+/, "")
  const rules: [RegExp, string][] = [
    [/^(npm|pnpm|yarn) (run )?test\b|^npx (vitest|jest)\b|^node --test\b/, "Run tests"],
    [/^(npm|pnpm|yarn) run lint\b|^npx eslint\b/, "Run lint"],
    [/^npx tsc\b|^(npm|pnpm|yarn) run typecheck\b/, "Typecheck"],
    [/^(npm|pnpm|yarn) run build\b/, "Build project"],
    [/^git diff\b/, "Check git diff"],
    [/^git status\b/, "Check git status"],
    [/^git log\b/, "View git log"],
    [/^git\b/, "Run git"],
    [/^node\b/, "Run script"],
    [/^rm\b/, "Remove files"],
    [/^psql\b/, "Run SQL"],
    [/^nginx -t\b/, "Check nginx config"],
    [/^(ls|find|cat|head|tail|wc)\b/, "Inspect files"],
    [/^(grep|rg)\b/, "Search text"],
  ]
  for (const [re, phrase] of rules) if (re.test(c)) return phrase
  return "Run command"
}

/**
 * pi's bash result appends non-zero exit codes on the last line ("Command exited with code 1", readyUI/data-interface.md).
 * Extract it when no structured exitCode is provided so the header can show "Failed · exit 1", and strip the trailer from output.
 */
export function splitExitTrailer(output: string | undefined, exitCode: number | undefined): { output: string | undefined; exitCode: number | undefined } {
  const m = output ? /\n*Command exited with code (\d+)\s*$/.exec(output) : null
  if (!output || !m) return { output, exitCode }
  return { output: output.slice(0, m.index), exitCode: exitCode ?? Number(m[1]) }
}

/** Object text for a read row: "useMobileViewport.ts L1-128" (range from offset/limit or result line count) */
export function readDetail(b: PiToolBlock): string {
  const name = piBaseName(toolPath(b)) || argsFallback(b)
  const offset = num(b.input?.offset)
  const limit = num(b.input?.limit)
  if (offset != null && limit != null) return `${name} L${offset}-${offset + limit - 1}`
  if (b.state === "output-available" && b.outputText) {
    const n = b.outputText.replace(/\n$/, "").split("\n").length
    return `${name} L${offset ?? 1}-${(offset ?? 1) + n - 1}`
  }
  return name
}

/** Summary of consecutive explore calls -> "3 files, 2 searches" */
export function exploreSummary(blocks: readonly PiToolBlock[]): string {
  if (blocks.length === 0) return ""
  let searches = 0
  let files = 0
  for (const b of blocks) {
    const n = b.name.trim().toLowerCase()
    if (n === "grep") searches++
    else if (n === "read" || n === "read_file") files++
    else files += b.outputText ? b.outputText.replace(/\n$/, "").split("\n").filter(Boolean).length : 0
  }
  const parts: string[] = []
  if (files > 0) parts.push(tpl`${files} ${files === 1 ? "file" : "files"}`)
  if (searches > 0) parts.push(tpl`${searches} ${searches === 1 ? "search" : "searches"}`)
  if (parts.length === 0) return tpl`${blocks.length} ${blocks.length === 1 ? "call" : "calls"}`
  return files > 0 ? parts.join(", ") : parts[0]
}

/** Single expanded explore row (one call): verb + target + scope + result count */
export type ExploreRow = { id: string; verb: string; target: string; scope?: string; count?: string; path?: string; running: boolean; failed: boolean }

export function exploreRowOf(b: PiToolBlock, stopped = false): ExploreRow {
  const n = b.name.toLowerCase()
  const status = streamToolStatus(b, stopped)
  const done = status === "succeeded"
  const lines = b.outputText ? b.outputText.replace(/\n$/, "").split("\n").filter(Boolean).length : 0
  const base = { id: b.id, running: status === "running", failed: status === "failed" }
  const scope = str(b.input?.path)
  if (n === "grep") return { ...base, verb: "Search", target: str(b.input?.pattern) ?? partialArg(b, "pattern") ?? argsFallback(b), scope, count: done ? (lines > 0 ? tpl`${lines} ${lines === 1 ? "match" : "matches"}` : "no matches") : undefined }
  if (n === "read" || n === "read_file") return { ...base, verb: "Read", target: readDetail(b), path: toolPath(b) || undefined }
  if (n === "ls") return { ...base, verb: "List", target: scope ?? partialArg(b, "path") ?? argsFallback(b), count: done ? tpl`${lines} ${lines === 1 ? "item" : "items"}` : undefined }
  const target = str(b.input?.pattern) ?? str(b.input?.glob) ?? str(b.input?.name) ?? partialArg(b, "pattern") ?? argsFallback(b)
  return { ...base, verb: "Find", target, scope, count: done ? (lines > 0 ? tpl`${lines} ${lines === 1 ? "file" : "files"}` : "no matches") : undefined }
}

/** Terminal / compact row status for a tool block (matches toolDisplayState + outcome) */
export function toolStatus(b: PiToolBlock): PiTerminalStatus {
  if (b.state === "denied" || (b.state === "output-error" && b.outcome === "denied")) return "denied"
  if (b.state === "output-error" && b.outcome === "timeout") return "timed_out"
  switch (b.state) {
    case "output-error":
      return "failed"
    case "output-available":
      return "succeeded"
    case "cancelled":
      return "aborted"
    // The two states below have no protocol source yet (see transcript.ts); mapped only when real data arrives
    case "waiting_approval":
      return "waiting"
    case "queued":
      return "queued"
    default:
      return "running"
  }
}

/** Turn stopped on this message: user abort (pi sometimes records interrupted model calls as error + AbortSignal text, matching turnErrorOf) */
export function stoppedEnd(stopReason: string | undefined, errorMessage: string | undefined): boolean {
  return stopReason === "aborted" || (stopReason === "error" && turnErrorOf("error", errorMessage)?.error === false)
}

/**
 * Tool status inside the stream. Calls interrupted on turn stop (pi's abort boilerplate) count as cancelled, not failed, matching terminal view;
 * unfinished calls when a message stopped mid-way (partial args, never ran) also count as cancelled so they do not stay "running" or make write/edit cards look applied.
 */
export function streamToolStatus(b: PiToolBlock, stopped: boolean): PiTerminalStatus {
  const status = toolStatus(b)
  if (status === "failed" && abortedToolResult(b.outputText)) return "aborted"
  return stopped && status === "running" ? "aborted" : status
}

/** Timeout in seconds: check boilerplate "Command timed out after N seconds" first, then timeout arg (seconds) */
export function timeoutSeconds(b: PiToolBlock): number | undefined {
  const m = /timed out after (\d+) seconds/i.exec(`${b.errorText ?? ""}\n${b.outputText}`)
  if (m) return Number(m[1])
  return num(b.input?.timeout)
}

/** Detail line for other tools (e.g. "fetch · example.com") */
export function otherDetail(b: PiToolBlock): string {
  const url = str(b.input?.url)
  if (url) {
    try {
      return new URL(url).host
    } catch {
      return url
    }
  }
  const first = b.input ? Object.values(b.input).find((v) => typeof v === "string") : undefined
  return typeof first === "string" ? first : argsFallback(b)
}

/** Thinking body -> optional phase heading (leading **...**) + body */
export function splitThinking(text: string): { phase?: string; body: string } {
  const m = /^\s*\*\*(.+?)\*\*\s*\n+([\s\S]*)$/.exec(text)
  if (m) return { phase: m[1], body: m[2].trim() }
  return { body: text.trim() }
}

/** Turn stop reason -> one-line label (D18): defined in pi/model/turnError.ts */
export function stopReasonText(stopReason: string | undefined, errorMessage: string | undefined): PiTurnEnd | null {
  return turnErrorEnOf(stopReason, errorMessage)
}
