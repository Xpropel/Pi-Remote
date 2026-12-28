import { Fragment, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { GhostIconButton, SyntaxHighlight } from "@/components/kit"
import { Check, Copy } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { usePiStatic } from "@/components/pi/shared/layers"
import { canHighlightSource, highlightLabelOf, highlightRouteOf, type HighlightLine } from "@/pi/model/highlight"
import type { FileRefOrigin } from "@/shell/filePreview"
import { FileRefOriginContext } from "./actions"
import { observeTranscript } from "./observeTranscript"
import { DeferredCodeHighlight, useCachedHighlightLines, useCodeColors } from "./useCachedHighlightLines"
import { piCopyText, PI_COPIED_MS } from "./clipboard"
import { CARD, CARD_DIVIDER, CARD_GAP, CARD_HEAD, CARD_HEAD_H, CARD_PEEK, PiCardFoot, PiCardPeekFade } from "./PiCard"
import { T_SECONDARY } from "./styles"
import { translate as __piT } from "../../../i18n/index.ts"

export interface PiCodeBlockProps {
  code: string
  /** Opening line within the original assistant text block. */
  sourceLine?: number
  /**
   * Fence language (PLAN 4.4, D12): the 6 languages known by kit tokenizer (ts/tsx/js/jsx/json/html + aliases) stay on kit;
   * others (python, bash, go...) lazy-load shiki and render plain text until loaded or unknown; "plain" / empty = no highlighting.
   */
  lang?: string
  /** Collapse when exceeding this line count: bottom fade + centered chevron (D07, default 12). */
  foldAfter?: number
  /** Statically reproduce "Copied" state (check for 1.2s). */
  copied?: boolean
  /** P4: static mode (gallery screenshots). Defaults to PiStaticProvider; skips 44px hit-target expansion on copy button (see COPY_HIT_44). */
  static?: boolean
  /**
   * Streaming with an unclosed fence: skip shiki (async re-highlighting per chunk flickers between plain and highlighted),
   * highlight after closing; kit-known languages still highlight synchronously and header keeps the language label.
   */
  streaming?: boolean
  className?: string
}

const PLAIN_CODE =
  "block font-(family-name:--cw-font-mono) text-(length:--cw-text-code-block) leading-(--cw-leading-code) whitespace-pre text-[color:var(--cw-pi-stream-fg,var(--cw-text))]"

/**
 * Copy button is 20x20 visually with a 44x44 hit target (§4.4): invisible ::after extends down-left from the top-right corner (not centered, since card is overflow-hidden and would clip 6px).
 * Added only in interactive mode: the overflow shifts Chrome's icon rasterization by 1 level (session-archived 1440 had 6 pixels off by delta=1),
 * while static gallery mode must match frozen screenshots pixel-for-pixel.
 */
const COPY_HIT_44 = "after:absolute after:top-0 after:right-0 after:size-11 after:content-['']"

/** Horizontal scroll wrapper for code (O-R3): keeps 12px side padding so first-line comments and scrolled lines do not slip under the header copy button. */
const CODE_SCROLL = "overflow-x-auto py-2 px-3 [scrollbar-width:thin]"

/** One shiki token line: colors use `var(--cw-syntax-*)` (tracks light/dark theme vars); uncolored tokens inherit container text color. */
export function PiHighlightTokens({ line }: { line: HighlightLine }) {
  return (
    <>
      {line.map((t, i) =>
        t.color == null && !t.italic ? (
          <Fragment key={i}>{t.text}</Fragment>
        ) : (
          <span key={i} style={{ color: t.color, fontStyle: t.italic ? "italic" : undefined }}>
            {t.text}
          </span>
        ),
      )}
    </>
  )
}

// Stop scanning at the peek line. A long streaming fence can append thousands
// of hidden lines while its entire visible prefix stays unchanged.
function foldedCode(text: string, rows: number): string | null {
  let start = 0
  for (let i = 0; i < rows; i++) {
    const line = text.indexOf("\n", start)
    if (line < 0) return null
    start = line + 1
  }
  if (start >= text.length) return null
  const end = text.indexOf("\n", start)
  return end < 0 ? text : text.slice(0, end)
}

// The live fence, stable prefix and final Markdown have different React
// parents. Only an explicit expansion creates a record. The existing origin
// object belongs to a single mounted text block and owns no source text.
const expanded = new WeakMap<FileRefOrigin, Map<number, number>>()

type CodeBox = RefObject<HTMLDivElement | null>

function useNearCode(box: CodeBox, useful: boolean) {
  const deferred = useContext(DeferredCodeHighlight)
  const [ready, setReady] = useState(() => !deferred || typeof IntersectionObserver === "undefined")
  useEffect(() => {
    const el = box.current
    if (!el || ready || !useful) return
    const root = el.closest<HTMLElement>("[data-pi-scroller],[data-cw-scroller]") ?? el.ownerDocument.documentElement
    return observeTranscript(root, el, near => { if (near) setReady(true) })
  }, [box, ready, useful])
  return ready
}

const CodeLines = memo(function CodeLines({ box, text, lang, streaming }: { box: CodeBox; text: string; lang: string; streaming?: boolean }) {
  const route = highlightRouteOf(lang)
  // Minified files and very large expanded fences are still selectable and
  // searchable. Avoid creating a DOM element for every token on a phone.
  const eligible = canHighlightSource(text, lang)
  const near = useNearCode(box, eligible && route.via !== "plain")
  const highlight = near && eligible
  const viaShiki = route.via === "shiki" && !streaming && highlight
  const shiki = useCachedHighlightLines(viaShiki ? text : null, viaShiki ? route.lang : null)
  const paint = useCodeColors(box, highlight && (route.via === "kit" || !!shiki))
  if (eligible && route.via === "kit") {
    if (paint) return <SyntaxHighlight block code={text} lang={route.lang} />
    return (
      <code className={cn(PLAIN_CODE, "text-[length:var(--cw-diff-code-size,var(--cw-text-code-block))] leading-[var(--cw-diff-row-h,var(--cw-leading-code))]")}>
        {text}
      </code>
    )
  }
  if (!paint || !shiki) return <code className={PLAIN_CODE}>{text}</code>
  return (
    <code data-highlight="shiki" className={PLAIN_CODE}>
      {shiki.map((line, i) => (
        <Fragment key={i}>
          {i > 0 && "\n"}
          <PiHighlightTokens line={line} />
        </Fragment>
      ))}
    </code>
  )
})

/**
 * Fenced code block inside replies (D07; composed from kit SyntaxHighlight and GhostIconButton).
 * Card geometry matches diff and terminal cards (PiCard): header = language label + copy button; collapses past 12 lines with expand chevron strip at bottom (inferred).
 * Code never wraps and scrolls horizontally (on phone too, preserving exact layout).
 */
export function PiCodeBlock({ code: text, sourceLine, lang = "plain", foldAfter = 12, copied: copiedProp, static: staticProp, streaming, className }: PiCodeBlockProps) {
  const isStatic = usePiStatic(staticProp)
  const box = useRef<HTMLDivElement>(null)
  const peek = foldedCode(text, foldAfter)
  const foldable = peek !== null
  const origin = useContext(FileRefOriginContext)
  const [open, setOpen] = useState(() => !!origin && sourceLine != null && !!expanded.get(origin)?.has(sourceLine))
  useLayoutEffect(() => {
    const node = box.current
    if (!node || !origin || sourceLine == null) return
    const existing = expanded.get(origin)
    if (!open) {
      existing?.delete(sourceLine)
      if (existing?.size === 0) expanded.delete(origin)
      return
    }
    const positions = existing ?? new Map<number, number>()
    if (!existing) expanded.set(origin, positions)
    const left = positions.get(sourceLine)
    if (left) node.scrollLeft = left
    positions.set(sourceLine, node.scrollLeft)
    // Read once before this renderer detaches, even if a scroll event is
    // still queued. Horizontal panning needs no React scroll listener.
    return () => { positions.set(sourceLine, node.scrollLeft) }
  }, [open, origin, sourceLine])
  const clipped = foldable && !open
  const route = highlightRouteOf(lang)
  // Interactive: copy writes to clipboard (P5.4, P4 handoff) with checkmark for 1.2s; static reads `copied` prop only.
  const [copiedNow, setCopiedNow] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copied = copiedProp || copiedNow
  const copy = isStatic
    ? undefined
    : () => {
        void piCopyText(text).then((ok) => {
          if (!ok) return
          setCopiedNow(true)
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => setCopiedNow(false), PI_COPIED_MS)
        })
      }
  // Header language label: display name for known langs (TypeScript, Shell...), raw fence string for unknown, "Plain text" when omitted so header is never empty.
  const label = highlightLabelOf(lang) ?? lang
  const shownLabel = label === __piT("Plain text") ? "Plain text" : label
  return (
    <div data-pi-part="code-block" data-lang={route.via === "plain" ? undefined : route.lang} className={cn("group/code", CARD, CARD_GAP, className)}>
      <div data-pi-part="code-head" className={cn(CARD_HEAD, CARD_DIVIDER, CARD_HEAD_H, "pl-3 in-data-[pi-layout=phone]:h-9")}>
        <span className={cn("min-w-0 flex-1 truncate text-(length:--cw-text-sm)", T_SECONDARY)}>{shownLabel}</span>
        <GhostIconButton
          size="sm"
          label={copied ? "Copied" : "Copy code"}
          icon={copied ? <Check /> : <Copy />}
          onClick={copy}
          className={cn("-mr-0.5", !isStatic && COPY_HIT_44, copied && "text-(--cw-blue)")}
        />
      </div>
      <div className="relative">
        <div
          className={CODE_SCROLL}
          ref={box}
          style={clipped ? { maxHeight: `calc(8px + ${foldAfter} * var(--cw-leading-code) + ${CARD_PEEK}px)`, overflowY: "hidden" } : undefined}
        >
          <CodeLines box={box} text={clipped ? peek : text} lang={lang} streaming={streaming} />
        </div>
        {clipped && <PiCardPeekFade />}
      </div>
      {foldable && (
        <PiCardFoot open={open} onToggle={() => setOpen(!open)} label={open ? "Collapse code" : "Expand code"} />
      )}
    </div>
  )
}
