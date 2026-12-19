import { useState } from "react"
import { DiffStat, FileTypeIcon, UnifiedDiff, type SyntaxLang } from "@/components/kit"
import { Check, Copy, ExternalLink } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { piBaseName } from "@/components/pi/shared/format"
import { middleTruncateText } from "@/components/pi/shared/PiMiddleTruncate"
import { usePiStatic } from "@/components/pi/shared/layers"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { usePiTranscriptActions } from "./actions"
import { piCopyText, PI_COPIED_MS } from "./clipboard"
import { CARD, CARD_DIVIDER, CARD_GAP, CARD_HEAD, CARD_HEAD_H, CARD_HEAD_H_PHONE, CARD_PEEK, PiCardFoot, PiCardPeekFade } from "./PiCard"
import { contentToRows, editsToLines, patchLines } from "./patch"
import { T_ERROR, T_SECONDARY } from "./styles"
import { t } from "../../../i18n/index.ts"

export interface PiDiffCardProps {
  /** File path (card header shows basename only; title holds full path) */
  path: string
  /** edit tool's details.patch (unified diff) */
  patch?: string
  /** write tool's input.content (new file, all added lines) */
  content?: string
  /** Replacements from edit arguments when no patch is present (failed, stopped, streaming args): shows intended lines without line numbers */
  edits?: readonly { oldText: string; newText: string }[]
  variant: "desktop" | "phone"
  /** Visible row count when collapsed (default 6, design §3.4 conversation: "6 lines + bottom chevron") */
  collapsedRows?: number
  defaultOpen?: boolean
  /** Edit failed (tool output-error): red "Failed" label at the right end of the header */
  failed?: boolean
  /** Interrupted on stop / streaming stopped mid-args: gray "Cancelled" label at header end (shows intended content, not written to disk) */
  cancelled?: boolean
  className?: string
}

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

/** Phone: narrow line-number gutter to 36 and soft-wrap code by character (matches PHONE_DIFF in PiChangesPane); wrapped lines stay in the code column */
const PHONE_GUTTER = { ["--cw-diff-gutter-w" as string]: "36px", ["--cw-diff-lineno-pad" as string]: "8px", ["--cw-diff-code-pad" as string]: "8px" }

function writeLines(content: string) {
  if (!content) return { rows: [], added: 0, removed: 0 }
  return { rows: contentToRows(content), added: content.replace(/\n$/, "").split("\n").length, removed: 0 }
}

/**
 * Inline diff card (PiDiffCard; D12 / K10: uses details.patch for edit and input.content for write; composed from kit FileTypeIcon, DiffStat, UnifiedDiff).
 * Geometry matches PiCard: icon + filename + green +N red -N header, paired add/remove rows with word-level highlights, soft-wrapping when narrow.
 * When collapsed, shows collapsedRows full rows starting from the line before the first change plus a peek fade; expand chevron sits on its own footer bar (desktop 24, phone 32 + 44 hit target)
 * so neither the fade nor chevron overlaps the last line of code. Phone includes line numbers (design §3.4: "diff cards soft-wrap with line numbers on phone").
 */
export function PiDiffCard({ path, patch, content, edits, variant, collapsedRows = 6, defaultOpen, failed, cancelled, className }: PiDiffCardProps) {
  const isStatic = usePiStatic()
  const actions = usePiTranscriptActions()
  const lang = langOf(path)
  const { rows, added, removed } = patch
    ? patchLines(patch)
    : edits
      ? editsToLines(edits)
      : writeLines(content ?? "")
  const phone = variant === "phone"
  const [open, setOpen] = useState(!!defaultOpen)
  const [copied, setCopied] = useState(false)
  const copyPayload = patch ?? content ?? ""
  const displayPath = !isStatic && !phone && path.includes("/") ? middleTruncateText(path, 42) : piBaseName(path)
  // Show all rows when only one extra line overflows instead of rendering an expand bar for a single line
  const overflowing = rows.length > collapsedRows + 1
  const clipped = overflowing && !open
  const firstChange = rows.findIndex((r) => r.kind !== "context")
  const shown = clipped && firstChange > 1 ? rows.slice(firstChange - 1) : rows
  return (
    <div data-pi-part="diff-card" data-state={open ? "open" : "closed"} title={path} className={cn(CARD, CARD_GAP, className)}>
      <div className={cn(CARD_HEAD, CARD_DIVIDER, phone ? CARD_HEAD_H_PHONE : CARD_HEAD_H)}>
        <FileTypeIcon kind={kindOf(path)} />
        <span className="min-w-0 truncate text-(--cw-text)">{displayPath}</span>
        <DiffStat added={added} removed={removed > 0 || added === 0 ? removed : undefined} />
        {!isStatic && actions && !failed && !cancelled && (
          <div className="ml-auto flex shrink-0 items-center gap-1 pl-2">
            {actions.openFile && (
              <button
                type="button"
                aria-label={t("Open full file")}
                title={t("Open full file")}
                data-pi-press="sm"
                onClick={() => {
                  hapticSelection()
                  actions.openFile?.(path)
                }}
                className="pi-diff-icon-btn"
              >
                <ExternalLink size={13} strokeWidth={1.7} aria-hidden />
              </button>
            )}
            {copyPayload && (
              <button
                type="button"
                aria-label={copied ? t("Patch copied") : t("Copy patch")}
                title={copied ? t("Patch copied") : t("Copy patch")}
                data-pi-press="sm"
                onClick={() => {
                  void piCopyText(copyPayload).then((ok) => {
                    if (!ok) return
                    hapticSuccess()
                    setCopied(true)
                    window.setTimeout(() => setCopied(false), PI_COPIED_MS)
                  })
                }}
                className="pi-diff-icon-btn"
              >
                {copied ? <Check size={13} strokeWidth={2} aria-hidden /> : <Copy size={13} strokeWidth={1.7} aria-hidden />}
              </button>
            )}
          </div>
        )}
        {(failed || cancelled) && (
          <span className={cn("ml-auto shrink-0 pl-2 text-(length:--cw-text-sm)", failed ? T_ERROR : T_SECONDARY)}>{failed ? "Failed" : "Cancelled"}</span>
        )}
      </div>
      {rows.length > 0 && (
        <div
          className={cn("relative overflow-hidden pt-[3px]", !overflowing && "pb-[3px]")}
          style={clipped ? { maxHeight: `calc(3px + ${collapsedRows} * var(--cw-diff-row-h, var(--cw-leading-code)) + ${CARD_PEEK}px)` } : undefined}
        >
          <UnifiedDiff
            rows={shown}
            lang={lang}
            lineNumbers={phone}
            wrap
            className={cn(phone && "[&_[data-slot=diff-code]]:break-all")}
            style={phone ? PHONE_GUTTER : undefined}
          />
          {clipped && <PiCardPeekFade />}
        </div>
      )}
      {overflowing && <PiCardFoot open={open} onToggle={() => setOpen(!open)} label={open ? "Collapse diff" : "Expand diff"} />}
    </div>
  )
}

function kindOf(path: string) {
  const p = path.toLowerCase()
  if (p.endsWith(".json")) return "json" as const
  if (p.endsWith(".html")) return "html" as const
  if (p.endsWith(".tsx") || p.endsWith(".jsx")) return "tsx" as const
  if (/\.(ts|mts|cts)$/.test(p)) return "ts" as const
  if (/\.(js|mjs|cjs)$/.test(p)) return "js" as const
  if (/\.(txt|md|log|csv)$/.test(p)) return "txt" as const
  return "file" as const
}
