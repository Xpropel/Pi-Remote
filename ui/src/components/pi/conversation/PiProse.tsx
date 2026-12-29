import { createContext, Fragment, isValidElement, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"
import { AgentProse, CodeChip, FileChip, FileTypeIcon, InlineLink } from "@/components/kit"
import { fileKindOf } from "@/components/kit/diff/shared"
import { usePiStatic } from "@/components/pi/shared/layers"
import { Square, SquareCheck } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { piBaseName } from "@/components/pi/shared/format"
import { middleTruncateText } from "@/components/pi/shared/middleTruncate"
import { hapticSelection } from "@/platform/haptics"
import { parseStreamingTail, splitStreamingMarkdown } from "@/components/ui/streaming-markdown-core"
import { formatFileTarget, looksLikeFilePath, parseFileLinkTarget, parseFileTarget, splitBareFileRefs } from "@/shell/filePreview"
import { FileRefOriginContext, usePiTranscriptActions } from "./actions"
import { PiDisclosure } from "./PiCard"
import { PiCodeBlock } from "./PiCodeBlock"
import { plainList, streamingListGroups } from "./replySections"
import { closeOpenMarkdown, stableChunksOf } from "./streamChunks"
import { T_SECONDARY, TOUCH_44, TOUCH_44_TEXT } from "./styles"
import type { PiInline, PiProseNode } from "@/components/pi/shared/types"

/**
 * Hit target for inline FileChip (R2-B-m2): chip is ~18px tall; ::after expands vertically to match body line height (22 mobile, 21 desktop),
 * filling its own line without overlapping adjacent lines. Cannot reach 44px without covering neighboring text (WCAG 2.5.8 inline exception). Visuals unchanged.
 */
const FILE_CHIP_HIT =
  "relative after:absolute after:inset-x-0 after:top-1/2 after:h-(--cw-leading-base) after:-translate-y-1/2 after:content-['']"

/** When already inside a local-file Markdown link (MdLink -> PiFileChip), inner inline code skips wrapping another button/CodeChip */
const InsideFileLinkContext = createContext(false)

function formatChipLineSuffix(line?: number, endLine?: number): string {
  if (line == null) return ""
  return endLine != null && endLine > line ? `:${line}-${endLine}` : `:${line}`
}

function formatCitationLineBadge(line?: number, endLine?: number): string {
  if (line == null) return ""
  return endLine != null && endLine > line ? `L${line}–${endLine}` : `L${line}`
}

/** File citation pill (opens file pane): leading vector file icon + compact filename + subtle line-number badge, full path in title */
function PiFileChip({ path, line, endLine, label }: { path: string; line?: number; endLine?: number; label?: ReactNode }) {
  const actions = usePiTranscriptActions()
  const nested = useContext(InsideFileLinkContext)
  const isStatic = usePiStatic()
  const open = actions?.openFile
  const origin = useContext(FileRefOriginContext)
  const target = formatFileTarget(path, line, endLine)
  const lineSuffix = formatChipLineSuffix(line, endLine)
  const lineBadge = formatCitationLineBadge(line, endLine)
  // Keep inaccessible references readable. Never turn a nested link label
  // into a second anchor or give a disabled control an actionable appearance.
  if (nested || (!open && !isStatic) || actions?.canOpenFile?.(path) === false) {
    return <>{label ?? (path + lineSuffix)}</>
  }
  const name = piBaseName(path)
  const compact = middleTruncateText(name, 32)
  const ext = compact.lastIndexOf(".")
  const title = lineSuffix ? `${path}${lineSuffix}` : path
  return (
    <FileChip
      tone="blue"
      title={title}
      aria-label={label == null ? name + lineSuffix : undefined}
      data-pi-citation-pill=""
      className={cn("pi-citation-pill", FILE_CHIP_HIT)}
      onClick={
        open
          ? () => {
              hapticSelection()
              open(target, origin)
            }
          : undefined
      }
    >
      <FileTypeIcon kind={fileKindOf(path)} />
      {label == null && ext > 0 && compact.length - ext <= 10 ? (
        <span className="inline-flex min-w-0">
          <span className="truncate">{compact.slice(0, ext)}</span>
          <span className="shrink-0">{compact.slice(ext)}</span>
        </span>
      ) : <span className="truncate">{label ?? compact}</span>}
      {lineBadge && <span className="pi-citation-line">{lineBadge}</span>}
    </FileChip>
  )
}

/** Inline node -> kit primitives: CodeChip / blue FileChip (opens file pane) / InlineLink / bold */
export function PiInlines({ nodes }: { nodes: readonly PiInline[] }) {
  return (
    <>
      {nodes.map((n, i) => {
        if (typeof n === "string") return <Fragment key={i}>{n}</Fragment>
        if ("code" in n) return <CodeChip key={i}>{n.code}</CodeChip>
        if ("file" in n) return <PiFileChip key={i} path={n.file} label={n.label} />
        if ("link" in n) return <InlineLink key={i}>{n.link}</InlineLink>
        return <strong key={i}>{n.b}</strong>
      })}
    </>
  )
}

/** Single task-list row (blue check, rule 2: blue = selected/confirmed; read-only). Shared by node and Markdown renderers */
function TaskRow({ done, children }: { done: boolean; children: ReactNode }) {
  return (
    <div className="flex items-start gap-2">
      <span className="mt-[calc((var(--cw-leading-base)-14px)/2)] inline-flex shrink-0">
        {done ? (
          <SquareCheck aria-label="Completed" size={14} strokeWidth={1.75} className="text-(--cw-blue)" />
        ) : (
          <Square aria-label="Incomplete" size={14} strokeWidth={1.5} className="text-(--cw-text-3)" />
        )}
      </span>
      <span className={cn(done && "text-(--cw-text-2)")}>{children}</span>
    </div>
  )
}

const TASK_LIST = "my-(--cw-space-1-5) space-y-(--cw-space-1-5)"
const TABLE_WRAP = "my-(--cw-space-2-5) overflow-x-auto"
/**
 * Table (O-R2): fills prose width when it fits; otherwise cells wrap (no single-cell horizontal stretch) with min width TABLE_CELL_MIN per column;
 * when total min width exceeds container, the whole block scrolls horizontally in TABLE_WRAP. Long words/paths break anywhere (overflow-wrap:anywhere),
 * protected by column min-width against collapsing to 1 char/line.
 * Inline code / file chips inside cells break only at word boundaries (body chips break anywhere) so filenames don't split like "cart.test.j / s".
 */
const TABLE = "w-full border-collapse text-(length:--cw-text-md)"
const TABLE_CELL_MIN = "min-w-[7em]"
const CELL_CHIP = "[&_[data-stream-chip]]:[word-break:normal] [&_[data-stream-chip]]:[overflow-wrap:break-word]"
const TH = cn("py-1.5 pr-6 text-left font-(--cw-weight-semibold) text-(--cw-text-2) [overflow-wrap:anywhere]", TABLE_CELL_MIN, CELL_CHIP)
const TD = cn("py-1.5 pr-6 align-top [overflow-wrap:anywhere]", TABLE_CELL_MIN, CELL_CHIP)
const QUOTE = "my-(--cw-space-1-5) border-l-2 border-(--cw-border-strong) pl-3 text-(--cw-text-2)"

function Node({ node }: { node: PiProseNode }): ReactNode {
  if ("p" in node) return <p><PiInlines nodes={node.p} /></p>
  if ("h" in node) return <h4><PiInlines nodes={node.h} /></h4>
  if ("ul" in node)
    return <ul>{node.ul.map((li, i) => <li key={i}><PiInlines nodes={li} /></li>)}</ul>
  if ("ol" in node)
    return <ol>{node.ol.map((li, i) => <li key={i}><PiInlines nodes={li} /></li>)}</ol>
  if ("task" in node)
    return (
      <div data-pi-part="task-list" className={TASK_LIST}>
        {node.task.map((t, i) => (
          <TaskRow key={i} done={t.done}>
            <PiInlines nodes={t.text} />
          </TaskRow>
        ))}
      </div>
    )
  if ("table" in node)
    return (
      // Independent horizontal scroll container with horizontal borders only (D05 / session-archived)
      <div data-pi-part="table" className={TABLE_WRAP}>
        <table className={TABLE}>
          <thead>
            <tr className="border-b border-(--cw-border)">
              {node.table.head.map((h, i) => (
                <th key={i} className={TH}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {node.table.rows.map((row, r) => (
              <tr key={r} className="border-b border-(--cw-divider)">
                {row.map((cell, c) => (
                  <td key={c} className={TD}><PiInlines nodes={[cell]} /></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    )
  if ("quote" in node)
    return (
      <blockquote className={QUOTE}>
        <PiInlines nodes={node.quote} />
      </blockquote>
    )
  return <PiCodeBlock code={node.code} lang={node.lang ?? "plain"} />
}

/* ---------------- Markdown (product: react-markdown + remark-gfm mapped to the same primitives, design §6.4 / D05 / D06) ---------------- */

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] }

function hastText(node: HastNode | undefined): string {
  if (!node) return ""
  if (node.type === "text") return node.value ?? ""
  return (node.children ?? []).map(hastText).join("")
}

/** Fence language: "language-xxx" -> xxx (preserving -, +, # in language names); plain text if absent */
function fenceLang(className: unknown): string {
  const text = Array.isArray(className) ? className.join(" ") : typeof className === "string" ? className : ""
  const m = /(?:^|\s)language-(\S+)/.exec(text)
  return m ? m[1] : "plain"
}

/** Allow only http(s) / mailto; render other schemes (javascript:, etc.) as plain text */
function safeHref(href: string | undefined): string | null {
  const raw = (href ?? "").trim()
  if (!raw) return null
  try {
    const url = new URL(raw, "https://pi.invalid/")
    if (url.origin === "https://pi.invalid") return null
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:" ? raw : null
  } catch {
    return null
  }
}

function isInlineCodeFileTarget(children: ReactNode): boolean {
  const text = String(children ?? "")
  const target = parseFileTarget(text)
  return Boolean(target && (/^file:/i.test(text.trim()) || looksLikeFilePath(target.path)))
}

function isLocalFileLink(href: string | undefined): boolean {
  return !safeHref(href) && parseFileLinkTarget(href) != null
}

/** Inline code: file-like paths (shell/filePreview check, matching legacy UI) -> blue FileChip, else CodeChip */
function MdInlineCode({ children }: { children?: ReactNode }) {
  const insideFileLink = useContext(InsideFileLinkContext)
  if (insideFileLink) return <>{children}</>
  if (isInlineCodeFileTarget(children)) {
    const target = parseFileTarget(String(children ?? ""))!
    return <PiFileChip path={target.path} line={target.line} endLine={target.endLine} />
  }
  return <CodeChip>{children}</CodeChip>
}

function MdLink({ href, className, allowFile, children }: { href?: string; className?: string; allowFile?: boolean; children?: ReactNode }) {
  const safe = safeHref(href)
  if (safe) {
    return (
      <InlineLink
        href={safe}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
        onClick={() => window.open(safe, "_blank", "noopener,noreferrer")}
      >
        <InsideFileLinkContext.Provider value>{children}</InsideFileLinkContext.Provider>
      </InlineLink>
    )
  }
  if (allowFile) {
    const fileTarget = parseFileLinkTarget(href)
    if (fileTarget) {
      return (
        <PiFileChip
          path={fileTarget.path}
          line={fileTarget.line}
          endLine={fileTarget.endLine}
          label={children === piBaseName(fileTarget.path) ? undefined
            : <InsideFileLinkContext.Provider value>{children}</InsideFileLinkContext.Provider>}
        />
      )
    }
  }
  return <InsideFileLinkContext.Provider value>{children}</InsideFileLinkContext.Provider>
}

const MdCode: NonNullable<Components["code"]> = ({ children }) => <MdInlineCode>{children}</MdInlineCode>
const MdAnchor: NonNullable<Components["a"]> = ({ href, children }) => (
  <MdLink href={href} allowFile>
    {children}
  </MdLink>
)
const MdStrong: NonNullable<Components["strong"]> = ({ children }) => <strong>{linkifyBareFileChildren(children)}</strong>
const MdEm: NonNullable<Components["em"]> = ({ children }) => <em>{linkifyBareFileChildren(children)}</em>
const MdDel: NonNullable<Components["del"]> = ({ children }) => <del>{linkifyBareFileChildren(children)}</del>

const TRAILING_CITATION_PUNCT = /^[.,;:!?)\]\u2019\u201d\u2026\u3001\u3002\u3009\u300b\u300d\u300f\u3011\uff01\uff09\uff0c\uff1b\uff1a\uff1f\uff3d]+/u

// Match rendered citation elements directly without relying on react-markdown's
// internal `node` prop (which MdCode / MdAnchor intentionally do not forward to DOM).
function isCitationElement(node: ReactNode): boolean {
  if (!isValidElement<{ children?: ReactNode; href?: string }>(node)) return false
  if (node.type === PiFileChip) return true
  if (node.type === MdCode) return isInlineCodeFileTarget(node.props.children)
  if (node.type === MdAnchor) return isLocalFileLink(node.props.href)
  if (node.type === MdStrong || node.type === MdEm || node.type === MdDel) {
    return isCitationOnlyNode(node.props.children)
  }
  return false
}

function isCitationOnlyNode(node: ReactNode): boolean {
  if (typeof node === "string") {
    const parts = splitBareFileRefs(node)
    return parts.length === 1 && parts[0].kind === "file"
  }
  return isCitationElement(node)
}

// An inline-flex link is a single atomic box. Browsers can otherwise
// break immediately after it, leaving a comma or period alone at line start.
// Keep punctuation outside the anchor and out of the file request.
function linkifyBareFileChildren(children: ReactNode): ReactNode {
  const output: ReactNode[] = []
  let changed = false
  for (const child of Array.isArray(children) ? children : [children]) {
    if (typeof child !== "string") {
      output.push(child)
      continue
    }
    for (const part of splitBareFileRefs(child)) {
      if (part.kind === "file") {
        changed = true
        output.push(<PiFileChip key={output.length} {...part.target} />)
        continue
      }
      const last = output.at(-1)
      const punctuation = TRAILING_CITATION_PUNCT.exec(part.text)?.[0]
      if (punctuation && isCitationElement(last)) {
        changed = true
        output[output.length - 1] = <span key={output.length - 1} className="pi-citation-tail">{last}{punctuation}</span>
        if (part.text.length > punctuation.length) output.push(part.text.slice(punctuation.length))
      } else output.push(part.text)
    }
  }
  return changed ? output : children
}

function ReplyTable({ children }: { children?: ReactNode }) {
  return (
    <div data-pi-part="table" className={TABLE_WRAP}>
      <table
        className={cn(
          TABLE,
          "[&_thead_tr]:border-b [&_thead_tr]:border-(--cw-border) [&_tbody_tr]:border-b [&_tbody_tr]:border-(--cw-divider)",
        )}
      >
        {children}
      </table>
    </div>
  )
}

// Streaming a plain table appends rows. Reuse each unchanged row, including
// its file links, while preserving one native table for the full report.
const TableRow = memo(function TableRow({ line, header = false }: { line: string; header?: boolean }) {
  const Cell = header ? "th" : "td"
  return (
    <tr>
      {line.slice(1, -1).split("|").map((value, i) => (
        <Cell key={i} className={header ? TH : TD}>{linkifyBareFileChildren(value.trim())}</Cell>
      ))}
    </tr>
  )
})

export function PlainReplyTable({ rows }: { rows: readonly string[] }) {
  return (
    <AgentProse data-pi-part="prose">
      <ReplyTable>
        <thead><TableRow line={rows[0]} header /></thead>
        <tbody>{rows.slice(2).map((line, i) => <TableRow key={i} line={line} />)}</tbody>
      </ReplyTable>
    </AgentProse>
  )
}

// Match the text nodes between Markdown list items so a selection keeps
// the same offsets if a later item needs the full Markdown renderer.
const PlainListItem = memo(function PlainListItem({ text }: { text: string }) {
  return <><li>{linkifyBareFileChildren(text)}</li>{"\n"}</>
})

function ReplyList({ start, children }: { start?: number; children: ReactNode }) {
  return start === undefined ? <ul>{"\n"}{children}</ul> : <ol start={start === 1 ? undefined : start}>{"\n"}{children}</ol>
}

function PlainReplyList({ rows, start }: NonNullable<ReturnType<typeof plainList>>) {
  return <ReplyList start={start}>{rows.map((text, i) => <PlainListItem key={i} text={text} />)}</ReplyList>
}

// Source line numbers remain stable when a live fence moves between
// Markdown chunks, even when the Markdown parser normalizes CRLF.
const CodeBase = createContext(0)
const hasFence = /\x60{3}|~{3}/
function lineBreaks(text: string) {
  let lines = 0
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lines++
  return lines
}

const MdPre: NonNullable<Components["pre"]> = ({ node }) => {
  const offset = useContext(CodeBase)
  const line = node?.position?.start.line
  const code = node?.children.find(c => c.type === "element" && c.tagName === "code") as HastNode | undefined
  const text = hastText(code).replace(/\n$/, "")
  const sourceLine = line == null ? undefined : offset + line
  return <PiCodeBlock key={sourceLine} code={text} lang={fenceLang(code?.properties?.className)} sourceLine={sourceLine} />
}

/** Reply headings use the same compact sizes as the structured node renderer. */
const MD_COMPONENTS: Components = {
  p: ({ children }) => <p>{linkifyBareFileChildren(children)}</p>,
  h1: ({ children }) => <h3>{linkifyBareFileChildren(children)}</h3>,
  h2: ({ children }) => <h3>{linkifyBareFileChildren(children)}</h3>,
  h3: ({ children }) => <h4>{linkifyBareFileChildren(children)}</h4>,
  h4: ({ children }) => <h4>{linkifyBareFileChildren(children)}</h4>,
  h5: ({ children }) => <h4>{linkifyBareFileChildren(children)}</h4>,
  h6: ({ children }) => <h4>{linkifyBareFileChildren(children)}</h4>,
  strong: MdStrong,
  em: MdEm,
  del: MdDel,
  // Fenced code is handled wholesale inside <pre> (PiCodeBlock draws frame/highlight/copy); remaining <code> elements are inline
  pre: MdPre,
  code: MdCode,
  a: MdAnchor,
  table: ReplyTable,
  th: ({ children }) => <th className={TH}>{linkifyBareFileChildren(children)}</th>,
  td: ({ children }) => <td className={TD}>{linkifyBareFileChildren(children)}</td>,
  blockquote: ({ children }) => <blockquote className={QUOTE}>{linkifyBareFileChildren(children)}</blockquote>,
  ul: ({ className, children }) =>
    typeof className === "string" && className.includes("contains-task-list") ? (
      <div data-pi-part="task-list" className={TASK_LIST}>
        {children}
      </div>
    ) : (
      <ul>{children}</ul>
    ),
  li: ({ className, node, children }) => {
    const linked = linkifyBareFileChildren(children)
    if (typeof className === "string" && className.includes("task-list-item")) {
      const box = (node?.children ?? []).find((c) => c.type === "element" && c.tagName === "input") as HastNode | undefined
      return <TaskRow done={!!box?.properties?.checked}>{linked}</TaskRow>
    }
    return <li>{linked}</li>
  },
  // Task-list checkboxes are rendered by TaskRow
  input: () => null,
  // Do not embed external images in prose (untrusted origins); render alt text only
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
}

/* ---------------- Thinking body: same Markdown pipeline with a muted, compact element mapping ---------------- */

/** Blocks inside thinking: 6px spacing (same cadence as prose, one size smaller), no outer margin bleed */
const THINKING_BLOCK = "my-(--cw-space-1-5) first:mt-0 last:mb-0"
/** Bold / headings in thinking: match thinking phase subheading (600, --cw-thinking-phase), never jumping to full prose brightness */
const THINKING_STRONG = "font-(--cw-weight-semibold) text-(--cw-thinking-phase)"
/** Code in thinking: monospace, softened chip fill, color inherits thinking body */
const THINKING_CODE_BG = "bg-(--cw-code-chip-bg)/60"
const THINKING_LINK = "text-inherit underline decoration-(--cw-text-3) hover:text-(--cw-thinking-phase)"
const THINKING_CELL = "py-1 pr-4 text-left align-top [overflow-wrap:anywhere]"

/** Completed thinking (PiThinkingText fold): collapse long code blocks. Keep expanded while streaming so new lines stay visible without layout jump on close */
const ThinkingFoldContext = createContext(false)
/** Collapse thinking code blocks exceeding this line count (matches reply PiCodeBlock foldAfter) */
const THINKING_CODE_FOLD = 12

/** Thinking fold toggle: muted single line + arrow (no card-footer fold bar since thinking is subdued), >= 44px hit target */
function ThinkingFoldToggle({ open, onToggle, label }: { open: boolean; onToggle: () => void; label: string }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        "group/more mt-(--cw-space-1) flex cursor-pointer items-center gap-0.5 rounded-(--cw-radius-xs) text-(length:--cw-text-sm) leading-(--cw-leading-base) hover:text-(--cw-text-2)",
        T_SECONDARY,
        TOUCH_44_TEXT,
      )}
    >
      {label}
      <PiDisclosure open={open} sideways={false} className="group-hover/more:text-(--cw-text-2)" />
    </button>
  )
}

/** Code block in thinking (also handles unclosed streaming fences): no header, highlighting, or copy button; preserves newlines; collapses >12 lines once done with bottom fade */
function ThinkingCode({ text }: { text: string }) {
  const fold = useContext(ThinkingFoldContext)
  const [open, setOpen] = useState(false)
  const lines = fold ? text.split("\n").length : 0
  const foldable = lines > THINKING_CODE_FOLD
  const clipped = foldable && !open
  const pre = (
    <pre
      data-pi-part="thinking-code"
      className={cn(
        !foldable && THINKING_BLOCK,
        THINKING_CODE_BG,
        "rounded-(--cw-radius-xs) px-2 py-1.5 font-(family-name:--cw-font-mono) text-(length:--cw-text-code) leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere]",
        clipped && "overflow-hidden",
      )}
      // 12 lines + vertical padding (py-1.5); lh = this block's own line height
      style={clipped ? { maxHeight: `calc(${THINKING_CODE_FOLD}lh + 12px)`, maskImage: FOLD_MASK, WebkitMaskImage: FOLD_MASK } : undefined}
    >
      {text}
    </pre>
  )
  if (!foldable) return pre
  return (
    <div data-pi-part="thinking-code-fold" className={THINKING_BLOCK}>
      {pre}
      <ThinkingFoldToggle open={open} onToggle={() => setOpen(!open)} label={open ? "Collapse code" : `Expand code (${lines} lines)`} />
    </div>
  )
}

/** Headings inside thinking are not real headings (excluded from heading navigation); render as bold text */
const ThinkingHeading = ({ children }: { children?: ReactNode }) => <p className={cn(THINKING_BLOCK, THINKING_STRONG)}>{children}</p>

const THINKING_COMPONENTS: Components = {
  p: ({ children }) => <p className={THINKING_BLOCK}>{children}</p>,
  h1: ThinkingHeading,
  h2: ThinkingHeading,
  h3: ThinkingHeading,
  h4: ThinkingHeading,
  h5: ThinkingHeading,
  h6: ThinkingHeading,
  strong: ({ children }) => <strong className={THINKING_STRONG}>{children}</strong>,
  pre: ({ node }) => {
    const code = (node?.children ?? []).find((c) => c.type === "element" && c.tagName === "code") as HastNode | undefined
    return <ThinkingCode text={hastText(code).replace(/\n$/, "")} />
  },
  // Inline code stays plain monospace: no clickable blue file chips inside thinking
  code: ({ children }) => <CodeChip className={cn(THINKING_CODE_BG, "text-inherit")}>{children}</CodeChip>,
  a: ({ href, children }) => (
    <MdLink href={href} className={THINKING_LINK}>
      {children}
    </MdLink>
  ),
  ul: ({ className, children }) => (
    <ul
      className={cn(
        THINKING_BLOCK,
        typeof className === "string" && className.includes("contains-task-list") ? "list-none" : "list-disc pl-4",
      )}
    >
      {children}
    </ul>
  ),
  ol: ({ start, children }) => (
    <ol start={start} className={cn(THINKING_BLOCK, "list-decimal pl-5")}>
      {children}
    </ol>
  ),
  li: ({ className, node, children }) => {
    if (typeof className === "string" && className.includes("task-list-item")) {
      const box = (node?.children ?? []).find((c) => c.type === "element" && c.tagName === "input") as HastNode | undefined
      const done = !!box?.properties?.checked
      return (
        <li className="flex items-start gap-1.5 [&+li]:mt-0.5">
          <span className="mt-[calc((var(--cw-leading-base)-12px)/2)] inline-flex shrink-0 text-(--cw-text-3)">
            {done ? (
              <SquareCheck aria-label="Completed" size={12} strokeWidth={1.75} />
            ) : (
              <Square aria-label="Incomplete" size={12} strokeWidth={1.5} />
            )}
          </span>
          <span className="min-w-0">{children}</span>
        </li>
      )
    }
    return <li className="[&+li]:mt-0.5 [&>:is(ul,ol)]:my-0.5">{children}</li>
  },
  input: () => null,
  blockquote: ({ children }) => <blockquote className={cn(THINKING_BLOCK, "border-l-2 border-(--cw-divider) pl-2")}>{children}</blockquote>,
  hr: () => <hr className="my-(--cw-space-2) border-(--cw-divider) first:mt-0 last:mb-0" />,
  table: ({ children }) => (
    <div className={cn(THINKING_BLOCK, "overflow-x-auto")}>
      <table className="w-full border-collapse text-(length:--cw-text-sm) [&_tr]:border-b [&_tr]:border-(--cw-divider)">{children}</table>
    </div>
  ),
  th: ({ children }) => <th className={cn(THINKING_CELL, "font-(--cw-weight-semibold)")}>{children}</th>,
  td: ({ children }) => <td className={THINKING_CELL}>{children}</td>,
  img: ({ alt }) => (alt ? <span>{alt}</span> : null),
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks]

/** Markdown appearance bundle: element mapping + unclosed streaming fence renderer (lang = fence info string, possibly empty) */
type MarkdownLook = { components: Components; openCode: (text: string, lang: string, line: number) => ReactNode }
// Set header language label from the very start of the fence (avoids jumping "Plain text" -> "TypeScript" on close)
const REPLY_LOOK: MarkdownLook = {
  components: MD_COMPONENTS,
  openCode: (text, lang, line) => <PiCodeBlock key={line} code={text} lang={lang} sourceLine={line} streaming />,
}
// ReplyList owns the single list and its initial newline. Each Markdown
// group supplies normal li elements, including the newline after each one.
function ListItems({ children }: { children?: ReactNode }) {
  return Array.isArray(children) && children[0] === "\n" ? children.slice(1) : children
}
const LIST_LOOK: MarkdownLook = { ...REPLY_LOOK, components: { ...MD_COMPONENTS, ul: ListItems, ol: ListItems } }
const THINKING_LOOK: MarkdownLook = { components: THINKING_COMPONENTS, openCode: (text) => <ThinkingCode text={text} /> }
/** Shared MarkdownBlock / StreamingMarkdown appearance for replies and thinking (defaults to reply) */
const LookContext = createContext<MarkdownLook>(REPLY_LOOK)

// react-markdown normally strips file: and drive-letter protocols before
// MdLink sees them. Only a validated local href can reach the file handler.
// Keep the library's default filtering for every other URL and attribute.
function markdownUrl(url: string, key: string): string {
  return key === "href" && parseFileLinkTarget(url) ? url : defaultUrlTransform(url)
}

/** Single Markdown block (memoized so the stable prefix is not re-parsed while streaming) */
const MarkdownBlock = memo(function MarkdownBlock({ content, lineOffset = 0 }: { content: string; lineOffset?: number }) {
  const { components } = useContext(LookContext)
  const body = (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} urlTransform={markdownUrl}>
      {content}
    </ReactMarkdown>
  )
  return lineOffset && hasFence.test(content) ? <CodeBase.Provider value={lineOffset}>{body}</CodeBase.Provider> : body
})

/**
 * Streaming prose (D06): streaming-markdown-core splits a stable prefix (advancing only at blank-line boundaries) + active tail;
 * unclosed trailing fences render as plain text inside a code frame (handed to normal Markdown once closed) without flashing broken structure [test streaming-markdown]. No caret bar.
 * The stable prefix is further split into top-level blocks (UI perf M-5) so each new blank-line boundary only parses the newly appended block;
 * unchanged blocks hit MarkdownBlock's memo without re-running the whole pipeline.
 * The active tail closes open constructs (closeOpenMarkdown): unclosed inline code / bold / strikethrough / links, separator row for partial tables,
 * and hiding marker-only trailing lines so structure renders cleanly without flashing stray `, **, [, |.
 */
function StreamingMarkdown({ text, lineOffset = 0, settledList }: {
  text: string
  lineOffset?: number
  settledList?: ReturnType<typeof streamingListGroups>
}) {
  const look = useContext(LookContext)
  // A confirmed single list can keep its original nodes. Use the final
  // source directly so any correction replaces its group and unfinished
  // markup is never artificially closed in a completed answer.
  const split = useMemo(() => settledList ? { prefix: "", tail: "" } : splitStreamingMarkdown(text), [text, settledList])
  const chunks = useMemo(() => stableChunksOf(split.prefix), [split.prefix])
  // marked omits whitespace tokens and normalizes line endings. Match
  // chunks in order, including repeated blocks with identical contents.
  const bases = useMemo(() => {
    if (!hasFence.test(split.prefix)) return
    const source = split.prefix.replace(/\r\n?/g, "\n")
    let at = 0, line = lineOffset
    return chunks.map(chunk => {
      const start = source.indexOf(chunk, at)
      if (start < 0) return 0
      const base = line + lineBreaks(source.slice(at, start))
      at = start + chunk.length
      line = base + lineBreaks(chunk)
      return hasFence.test(chunk) ? base : 0
    })
  }, [chunks, split.prefix, lineOffset])
  const activeBase = useMemo(() => lineOffset + lineBreaks(split.prefix), [lineOffset, split.prefix])
  const tail = useMemo(() => {
    // Only open code needs a special frame here. All other Markdown goes
    // through the normal renderer once, even for short per-token updates.
    const nodes = hasFence.test(split.tail) ? parseStreamingTail(split.tail) : []
    const last = [...nodes].reverse().find((n) => n.kind !== "space")
    if (last?.kind === "open-code" && split.tail.endsWith(last.raw)) {
      const head = split.tail.slice(0, split.tail.length - last.raw.length)
      // Fence header line (```ts) is still incomplete: wait before rendering code frame so label doesn't flash "t" -> "TypeScript"
      if (!last.raw.includes("\n")) return { head, open: null, lang: "plain" }
      // Matches closed react-markdown language-xxx: first token of the info string
      const lang = last.lang?.trim().split(/\s+/)[0] || "plain"
      // Partial closing fence (` / ``): not code text, hide it so backticks don't flash then disappear on close
      const open = last.text.replace(last.raw.trimStart().startsWith("~") ? /(?:^|\n) {0,3}~+$/ : /(?:^|\n) {0,3}`+$/, "")
      return { head, open, lang }
    }
    return { head: closeOpenMarkdown(split.tail), open: null, lang: "plain" }
  }, [split.tail])
  const list = settledList ?? (look === REPLY_LOOK && tail.open === null && streamingListGroups(tail.head))
  return (
    <>
      {chunks.map((chunk, index) => {
        const body = <MarkdownBlock key={index} content={chunk} />
        return bases?.[index] ? <CodeBase.Provider key={index} value={bases[index]}>{body}</CodeBase.Provider> : body
      })}
      {list ? (
        <ReplyList start={list.start}>
          <LookContext.Provider value={LIST_LOOK}>
            {list.parts.map((content, index) => <MarkdownBlock key={index} content={content} />)}
          </LookContext.Provider>
        </ReplyList>
      ) : tail.head.trim() && <MarkdownBlock content={tail.head} lineOffset={activeBase} />}
      {tail.open != null && look.openCode(tail.open, tail.lang, activeBase + lineBreaks(tail.head) + 1)}
    </>
  )
}

/**
 * Thinking text (PiThinking body): same Markdown pipeline as replies (stable prefix + active tail while streaming, no flicker),
 * using a muted compact mapping: size/color inherit --cw-thinking-body, bold/headings match phase subheads,
 * inline/block code is monospace with dimmed fill, no header, copy button, or blue file chips. Preserves newlines (remark-breaks).
 * cut: applies closeOpenMarkdown when thinking stopped mid-stream (abort / error).
 * fold: completed thinking (omitted while streaming): collapses past THINKING_FOLD_PX with bottom fade and "Show full", and folds >12-line code blocks.
 */
export function PiThinkingText({ text, streaming, cut, fold }: { text: string; streaming?: boolean; cut?: boolean; fold?: boolean }) {
  const body = streaming ? <StreamingMarkdown text={text} /> : <MarkdownBlock content={cut ? closeOpenMarkdown(text) : text} />
  return (
    <LookContext.Provider value={THINKING_LOOK}>
      <div data-pi-part="thinking-text" className="min-w-0 [overflow-wrap:anywhere]">
        {fold ? (
          <ThinkingFoldContext.Provider value>
            <PiFold maxHeight={THINKING_FOLD_PX} auto toggle={(open, onToggle) => <ThinkingFoldToggle open={open} onToggle={onToggle} label={open ? "Show less" : "Show more"} />}>
              <div>{body}</div>
            </PiFold>
          </ThinkingFoldContext.Provider>
        ) : (
          body
        )}
      </div>
    </LookContext.Provider>
  )
}

export interface PiProseProps {
  /** Node-based body (gallery mock: replica does not parse Markdown, design §3.4) */
  nodes?: readonly PiProseNode[]
  /** Raw Markdown (product: text block's text); ignores nodes when supplied */
  markdown?: string
  /** Number of lines before this section of the reply. */
  lineOffset?: number
  /** Currently streaming (isLiveText): unclosed fences render as plain text */
  streaming?: boolean
  /** Truncated reply tail (abort / error / max tokens): run closeOpenMarkdown like streaming tail to hide stray ` / ** / [ */
  cut?: boolean
  /**
   * Long reply folding (D16): collapses past maxHeight with bottom fade + centered chevron (inferred).
   * auto: measure prose height first and fold only if clearly taller (>40px extra), leaving short replies as-is (product; gallery names folded blocks explicitly).
   */
  fold?: { maxHeight: number; auto?: boolean }
  className?: string
}

/** Extra height required before auto-folding (not worth hiding 1-2 extra lines) */
const FOLD_SLACK = 40
/** 56px bottom fade when collapsed */
const FOLD_MASK = "linear-gradient(to bottom, black calc(100% - 56px), transparent)"
/** Max collapsed height for completed thinking (~12 lines); folds when exceeding by FOLD_SLACK */
const THINKING_FOLD_PX = 240

/**
 * Long content fold container (reply prose D16, completed thinking): collapses past maxHeight with bottom fade and toggle button.
 * auto: measures height first and folds only if >FOLD_SLACK taller; without auto, always folds (explicit gallery blocks).
 * Measures in layout phase (folded before first paint, no flash of full text) and tracks growth via ResizeObserver on single child element.
 */
function PiFold({
  maxHeight,
  auto,
  toggle,
  children,
}: {
  maxHeight: number
  auto: boolean
  toggle: (open: boolean, onToggle: () => void) => ReactNode
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const bodyRef = useRef<HTMLDivElement>(null)
  const [tall, setTall] = useState(false)
  useLayoutEffect(() => {
    if (!auto) return
    const el = bodyRef.current
    if (!el) return
    const measure = () => setTall(el.scrollHeight > maxHeight + FOLD_SLACK)
    measure()
    if (typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(measure)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [auto, maxHeight])
  const folding = !auto || tall
  const clipped = folding && !open
  return (
    <>
      <div
        ref={bodyRef}
        data-pi-fold={clipped ? "clipped" : folding ? "open" : undefined}
        className={cn(clipped && "overflow-hidden")}
        style={clipped ? { maxHeight, maskImage: FOLD_MASK, WebkitMaskImage: FOLD_MASK } : undefined}
      >
        {children}
      </div>
      {folding && toggle(open, () => setOpen(!open))}
    </>
  )
}

/** Assistant prose (D05 / D06; compose from kit: AgentProse, CodeChip, FileChip, InlineLink). No caret bar while streaming. */
export function PiProse({ nodes, markdown, lineOffset = 0, streaming, cut, fold, className }: PiProseProps) {
  const list = markdown && !cut ? plainList(markdown, streaming) : null
  // A history opened at rest has no live rows to reuse. Parsing its
  // entire list once is cheaper than mounting multiple Markdown trees.
  const [startedLive] = useState(!!streaming)
  const settledList = startedLive && !streaming && markdown && !cut && !list ? streamingListGroups(markdown) : null
  const prose = (
    <AgentProse>
      {list ? <PlainReplyList {...list} /> : markdown != null ? (
        streaming || settledList ? (
          <StreamingMarkdown text={markdown} lineOffset={lineOffset} settledList={settledList} />
        ) : (
          <MarkdownBlock content={cut ? closeOpenMarkdown(markdown) : markdown} lineOffset={lineOffset} />
        )
      ) : (
        nodes?.map((n, i) => <Node key={i} node={n} />)
      )}
    </AgentProse>
  )
  return (
    <div data-pi-part="prose" className={cn("relative", className)}>
      {fold ? (
        <PiFold maxHeight={fold.maxHeight} auto={fold.auto === true} toggle={proseFoldToggle}>
          {prose}
        </PiFold>
      ) : (
        <div>{prose}</div>
      )}
    </div>
  )
}

/** Collapse/expand toggle for reply prose: centered chevron (D16) */
function proseFoldToggle(open: boolean, onToggle: () => void) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-label={open ? "Show less" : "Show more"}
      onClick={onToggle}
      // Visual 40x24 unchanged, hit target 44x44 (§4.4; B4). z-[1]: bottom edge extends onto the next prose block (next PiProse root is relative and later in DOM,
      // so it would cover ::after otherwise; ui-device E8 caught the bottom edge hitting a heading after table wrap), matching PiCodeBlock's toggle
      className={cn("group/fold z-[1] mx-auto -mt-1 flex h-6 w-10 cursor-pointer items-center justify-center", TOUCH_44)}
    >
      <PiDisclosure open={open} sideways={false} className="group-hover/fold:text-(--cw-text-2)" />
    </button>
  )
}
