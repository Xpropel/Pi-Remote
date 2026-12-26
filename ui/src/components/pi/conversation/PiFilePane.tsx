import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { GhostIconButton, MenuSearch, SyntaxTokens, tokenizeLines } from "@/components/kit"
import { Check, ChevronRight, ClipboardCopy, Code2, Copy, Download, Eye, FileText, FolderOpen, RefreshCw } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { piBaseName, piBytes } from "@/components/pi/shared/format"
import { PiSegmentedControl } from "@/components/pi/shared/PiSegmentedControl"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { canHighlightSource, fileLangLabelOf, highlightLangOfPath, highlightRouteOf } from "@/pi/model/highlight"
import { resolveRelativeFilePath } from "@/shell/filePreview"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "./actions"
import { piCopyText, PI_COPIED_MS } from "./clipboard"
import { PiHighlightTokens } from "./PiCodeBlock"
import { PiProse } from "./PiProse"
import { useCachedHighlightLines, useCodeColors } from "./useCachedHighlightLines"
import { T_SECONDARY, TOUCH_44 } from "./styles"
import type { PiFileResult } from "@/components/pi/shared/types"
import { t } from "../../../i18n/index.ts"

export interface PiCodeHighlightRange {
  /** 1-based start line (inclusive) */
  start: number
  /** 1-based end line (inclusive) */
  end: number
}

export interface PiCodeViewProps {
  text: string
  /**
   * Language name (PLAN 4.4): file view passes highlightLangOfPath(path). The 6 languages known to kit use tokenizeLines (keeps gallery L1 unchanged);
   * others use shiki (lazy-loaded, plain text until ready); text / empty = plain text. Line count and numbers are unaffected.
   */
  lang: string
  /** Phone: soft-wrap while keeping line numbers aligned; desktop: no wrap, horizontal scroll */
  wrap?: boolean
  /** 1-based highlight line range (passed when clicking file links with `:10-20` / `#L10-L20`) */
  highlightRange?: PiCodeHighlightRange
  /** Changes on each jump so clicking different lines in the same file always scrolls to target */
  focusKey?: string
  className?: string
}

/**
 * Read-only code view (PiCodeView; composed from kit SyntaxTokens / tokenizeLines, modeled on ch5/CodeViewer).
 * Light gray line numbers, muted highlighting; no minimap, LSP, or blame (§8).
 */
export function PiCodeView({ text, lang, wrap, highlightRange, focusKey, className }: PiCodeViewProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n"), [text])
  const route = highlightRouteOf(lang)
  const eligible = useMemo(() => canHighlightSource(text, lang ?? ""), [text, lang])
  const kitLang = eligible && route.via === "kit" ? route.lang : null
  const tokens = useMemo(() => kitLang ? tokenizeLines(lines, kitLang) : null, [lines, kitLang])
  const shikiLang = eligible && route.via === "shiki" ? route.lang : null
  const shiki = useCachedHighlightLines(shikiLang ? lines.join("\n") : null, shikiLang)
  const gutter = `${Math.max(2, String(lines.length).length) + 1}ch`
  // Ignore shiki output if line count disagrees with lines (should not happen) to avoid misaligned line numbers
  const paint = useCodeColors(rootRef, shiki?.length === lines.length)
  const shikiLines = paint ? shiki : null
  const highlightStart = highlightRange?.start
  const highlightEnd = highlightRange?.end
  useEffect(() => {
    if (!highlightStart || highlightStart < 1) return
    const clamped = Math.min(highlightStart, lines.length)
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-pi-line="${clamped}"]`)
    row?.scrollIntoView?.({ block: "center", behavior: "auto" })
  }, [focusKey, highlightStart, highlightEnd, lines.length])
  // Render a single space on empty lines to preserve line height (matching token-count check)
  const lineNode = (i: number): ReactNode => {
    if (shikiLines) return shikiLines[i].length > 0 ? <PiHighlightTokens line={shikiLines[i]} /> : " "
    if (!tokens) return lines[i] || " "
    const kit = tokens[i] ?? []
    return kit.length > 0 ? <SyntaxTokens tokens={kit} /> : " "
  }
  return (
    <div
      ref={rootRef}
      data-pi-part="code-view"
      data-lang={route.via === "plain" ? undefined : route.lang}
      data-highlight={shikiLines ? "shiki" : undefined}
      className={cn(
        "font-(family-name:--cw-font-mono) text-(length:--cw-text-code-block) leading-(--cw-leading-code) text-[color:var(--cw-pi-stream-fg,var(--cw-text))]",
        wrap ? "" : "overflow-x-auto",
        className,
      )}
    >
      <div className={cn(wrap ? "" : "w-max min-w-full")}>
        {lines.map((_, i) => {
          const lineNo = i + 1
          const highlighted = highlightStart != null && lineNo >= highlightStart && lineNo <= (highlightEnd ?? highlightStart)
          return (
            <div
              key={i}
              data-pi-line={lineNo}
              data-highlighted={highlighted ? "true" : undefined}
              className={cn(
                "flex",
                highlighted && "bg-[color-mix(in_srgb,var(--cw-blue)_14%,transparent)] shadow-[inset_2px_0_0_var(--cw-blue)]",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "shrink-0 pr-3 text-right tabular-nums select-none",
                  highlighted ? "font-medium text-(--cw-blue)" : "text-(--cw-diff-lineno)",
                )}
                style={{ width: gutter, boxSizing: "content-box" }}
              >
                {lineNo}
              </span>
              <span className={cn("min-w-0 flex-1", wrap ? "break-all whitespace-pre-wrap" : "whitespace-pre")}>{lineNode(i)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

/** Touch hit target for phone file toolbar buttons (32x44: generous vertical area without overlapping across 6 buttons) */
const TOOLBAR_TOUCH =
  "relative after:absolute after:top-1/2 after:left-1/2 after:h-11 after:w-8 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"

export interface PiFileToolbarProps {
  file: PiFileResult
  variant: "desktop" | "phone"
  /** Interactive (P5.4): download button (generated locally in browser, never sent to server) */
  onDownload?: () => void
  /** Interactive: open/switch file inline */
  onOpenPath?: (path: string) => void
  /** Interactive: bypass 5-minute temporary cache and re-fetch latest file from device */
  onRefresh?: () => void
  /** Whether Markdown file is currently in rendered preview mode */
  markdownPreview?: boolean
  /** Toggle Markdown preview / source (passed only for .md/.markdown text files) */
  onToggleMarkdownPreview?: () => void
  className?: string
}

/**
 * File view toolbar (PiFileToolbar; composed from kit GhostIconButton, ChevronRight):
 * Breadcrumb "ui > src > mobile > useMobileViewport.ts" (dark final segment) + trailing muted "3 KB · TypeScript" + open/copy/download;
 * on phone, breadcrumbs scroll horizontally and "size · language" moves to a second row. Pushed phone pages mount it in PiPhonePage.subHeader (M-10).
 */
export function PiFileToolbar({
  file,
  variant,
  onDownload,
  onOpenPath,
  onRefresh,
  markdownPreview,
  onToggleMarkdownPreview,
  className,
}: PiFileToolbarProps) {
  const phone = variant === "phone"
  const rawSegments = file.path.replace(/\\/g, "/").split("/").filter(Boolean)
  const segments = rawSegments.length > 0 ? rawSegments : [file.path]
  const [openForm, setOpenForm] = useState(false)
  const [draftPath, setDraftPath] = useState("")
  const [copiedPath, setCopiedPath] = useState(false)
  const [copiedContent, setCopiedContent] = useState(false)
  const pathTimerRef = useRef<number | undefined>(undefined)
  const contentTimerRef = useRef<number | undefined>(undefined)
  useEffect(
    () => () => {
      window.clearTimeout(pathTimerRef.current)
      window.clearTimeout(contentTimerRef.current)
    },
    [],
  )
  const copyFeedback = (text: string, which: "path" | "content") => {
    if (!text) return
    void piCopyText(text).then((ok) => {
      if (!ok) return
      hapticSuccess()
      if (which === "path") {
        setCopiedPath(true)
        window.clearTimeout(pathTimerRef.current)
        pathTimerRef.current = window.setTimeout(() => setCopiedPath(false), PI_COPIED_MS)
      } else {
        setCopiedContent(true)
        window.clearTimeout(contentTimerRef.current)
        contentTimerRef.current = window.setTimeout(() => setCopiedContent(false), PI_COPIED_MS)
      }
    })
  }
  const binary = file.encoding === "base64"
  // "3 KB · TypeScript": specific MIME matches the table first; generic types (e.g. text/plain) fall back to file extension ("Python", "Go", "Shell", PLAN 4.4)
  const meta = `${piBytes(file.size)} · ${fileLangLabelOf(file.mime, file.path)}`
  return (
    <div data-pi-part="file-toolbar" className={cn("shrink-0 bg-(--cw-bg)", className)}>
      <div
        className={cn(
          "flex items-center gap-1 border-b border-(--cw-divider)",
          // Phone: trailing button center sits 22px from screen edge so 44x44 hit target stays onscreen (§4.4; B3)
          phone ? "h-11 pr-2.5 pl-4" : "h-9 pr-2 pl-3.5",
        )}
      >
        <nav
          aria-label={t("File path")}
          className={cn(
            "flex min-w-0 flex-1 items-center overflow-hidden whitespace-nowrap",
            phone ? "text-(length:--cw-text-md)" : "text-(length:--cw-text-sm)",
          )}
        >
          {(() => {
            const parents = segments.slice(0, -1)
            const fileName = segments[segments.length - 1] ?? file.path
            const compactParents =
              parents.length > 2
                ? [
                    { label: parents[0], pathPrefix: parents[0] },
                    { label: "…", pathPrefix: "" },
                    { label: parents[parents.length - 1], pathPrefix: parents.join("/") },
                  ]
                : parents.map((seg, idx) => ({ label: seg, pathPrefix: parents.slice(0, idx + 1).join("/") }))
            return (
              <>
                {compactParents.length > 0 && (
                  <span className="flex min-w-0 shrink items-center overflow-hidden">
                    {compactParents.map((item, idx) => (
                      <Fragment key={`${item.label}-${idx}`}>
                        {idx > 0 && <ChevronRight aria-hidden size={12} strokeWidth={1.5} className="mx-0.5 shrink-0 text-(--cw-text-4)" />}
                        {item.pathPrefix && onOpenPath ? (
                          <button
                            type="button"
                            onClick={() => {
                              setOpenForm(true)
                              setDraftPath(`${item.pathPrefix}/`)
                            }}
                            className={cn("min-w-0 truncate bg-transparent p-0 transition-colors hover:text-(--cw-text)", T_SECONDARY)}
                          >
                            {item.label}
                          </button>
                        ) : (
                          <span className={cn("min-w-0 truncate", T_SECONDARY)}>{item.label}</span>
                        )}
                      </Fragment>
                    ))}
                    <ChevronRight aria-hidden size={12} strokeWidth={1.5} className="mx-0.5 shrink-0 text-(--cw-text-4)" />
                  </span>
                )}
                {/* Filename is shrink-0 so AGENTS.md / deep file names are NEVER truncated to AGEN */}
                <span
                  aria-current="page"
                  title={file.path}
                  className="shrink-0 font-medium text-(--cw-text)"
                >
                  {fileName}
                </span>
              </>
            )
          })()}
        </nav>
        {!phone && <span className={cn("pi-tabular mr-1 shrink-0 text-(length:--cw-text-sm)", T_SECONDARY)}>{meta}</span>}
        <span className={cn("flex shrink-0 items-center", phone ? "gap-2" : "gap-1")}>
          {onToggleMarkdownPreview && !binary && (
            phone ? (
              <GhostIconButton
                data-cw-id="pi-file-markdown-toggle"
                aria-pressed={markdownPreview}
                label={markdownPreview ? t("View source") : t("Preview Markdown")}
                title={markdownPreview ? t("View source") : t("Preview Markdown")}
                icon={markdownPreview ? <Code2 /> : <Eye />}
                className={cn(TOOLBAR_TOUCH, markdownPreview && "text-(--cw-blue) hover:text-(--cw-blue)")}
                onClick={() => {
                  hapticSelection()
                  onToggleMarkdownPreview()
                }}
              />
            ) : (
              <span data-cw-id="pi-file-markdown-toggle" className="mr-0.5 inline-flex">
                <PiSegmentedControl
                  ariaLabel={t("Preview mode")}
                  size="sm"
                  value={markdownPreview ? "preview" : "source"}
                  onChange={(next) => {
                    if ((next === "preview") !== Boolean(markdownPreview)) onToggleMarkdownPreview()
                  }}
                  options={[
                    { value: "preview", label: t("Preview") },
                    { value: "source", label: t("Source") },
                  ]}
                />
              </span>
            )
          )}
          {onRefresh && (
            <GhostIconButton
              data-cw-id="pi-file-refresh"
              label={t("Reload file from device")}
              title={t("Reload file from device")}
              icon={<RefreshCw />}
              className={cn(phone && TOOLBAR_TOUCH)}
              onClick={onRefresh}
            />
          )}
          {onOpenPath && (
            <GhostIconButton
              data-cw-id="pi-file-switch"
              label={t("Open file…")}
              title={t("Open file…")}
              aria-expanded={openForm}
              icon={<FolderOpen />}
              className={cn(phone && TOOLBAR_TOUCH)}
              onClick={() => {
                setOpenForm((v) => !v)
                setDraftPath("")
              }}
            />
          )}
          <GhostIconButton
            data-cw-id="pi-file-copy-path"
            data-copied={copiedPath ? "true" : undefined}
            label={copiedPath ? t("Path copied") : t("Copy path")}
            title={copiedPath ? t("Path copied") : t("Copy path")}
            icon={copiedPath ? <Check /> : <Copy />}
            className={cn(phone && TOOLBAR_TOUCH, copiedPath && "text-(--cw-green) hover:text-(--cw-green)")}
            onClick={() => copyFeedback(file.path, "path")}
          />
          <GhostIconButton
            data-cw-id="pi-file-copy-content"
            data-copied={copiedContent ? "true" : undefined}
            label={copiedContent ? t("Content copied") : t("Copy content")}
            title={binary ? t("Copying text from binary or image files is not supported") : copiedContent ? t("Content copied") : t("Copy content")}
            disabled={binary}
            icon={copiedContent ? <Check /> : <ClipboardCopy />}
            className={cn(phone && TOOLBAR_TOUCH, copiedContent && "text-(--cw-green) hover:text-(--cw-green)")}
            onClick={() => copyFeedback(file.text, "content")}
          />
          <GhostIconButton label={t("Download file")} title={t("Download file")} icon={<Download />} className={cn(phone && TOOLBAR_TOUCH)} onClick={onDownload} />
        </span>
      </div>
      {openForm && onOpenPath && (
        <form
          data-pi-part="file-open"
          className={cn("flex items-center gap-1.5 border-b border-(--cw-divider) bg-(--cw-bg)", phone ? "px-4 py-2" : "px-3 py-1.5")}
          onSubmit={(event) => {
            event.preventDefault()
            const nextPath = draftPath.trim()
            if (!nextPath) return
            setOpenForm(false)
            setDraftPath("")
            onOpenPath(nextPath)
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation()
              setOpenForm(false)
            }
          }}
        >
          <MenuSearch
            autoFocus
            aria-label={t("Open file")}
            placeholder={t("Open file…")}
            enterKeyHint="go"
            value={draftPath}
            onValueChange={setDraftPath}
            className={cn("mb-0 min-w-0 flex-1", phone && "h-11 text-[16px]")}
          />
          <button
            type="submit"
            disabled={!draftPath.trim()}
            className={cn(
              "shrink-0 rounded-(--cw-radius-button) bg-(--cw-primary) px-2.5 text-(length:--cw-text-sm) font-medium text-(--cw-primary-fg) disabled:opacity-40",
              phone ? "h-11 px-3.5 text-[15px]" : "h-7",
            )}
          >{t("Open")}</button>
          <button
            type="button"
            onClick={() => setOpenForm(false)}
            className={cn(
              "shrink-0 rounded-(--cw-radius-button) border border-(--cw-border) px-2 text-(length:--cw-text-sm) text-(--cw-text-2) hover:bg-(--cw-row-hover)",
              phone ? "h-11 px-3 text-[15px]" : "h-7",
            )}
          >{t("Cancel")}</button>
        </form>
      )}
      {phone && (
        <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1">
          <span className={cn("text-(length:--cw-text-sm) tabular-nums", T_SECONDARY)}>{meta}</span>
          {onToggleMarkdownPreview && !binary && (
            <div
              role="tablist"
              aria-label={t("Preview mode")}
              data-cw-id="pi-file-markdown-seg"
              className="inline-flex shrink-0 items-center rounded-[10px] border border-(--cw-divider-soft) bg-(--cw-chip-bg) p-[2px]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={!markdownPreview}
                onClick={() => {
                  if (markdownPreview) {
                    hapticSelection()
                    onToggleMarkdownPreview()
                  }
                }}
                className={cn(
                  "h-6 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors",
                  !markdownPreview ? "bg-(--cw-surface) text-(--cw-text) shadow-(--cw-shadow-card)" : "text-(--cw-pi-text-secondary)",
                )}
              >{t("Source")}</button>
              <button
                type="button"
                role="tab"
                aria-selected={!!markdownPreview}
                onClick={() => {
                  if (!markdownPreview) {
                    hapticSelection()
                    onToggleMarkdownPreview()
                  }
                }}
                className={cn(
                  "h-6 rounded-[8px] px-2.5 text-[12px] font-medium transition-colors",
                  markdownPreview ? "bg-(--cw-surface) text-(--cw-text) shadow-(--cw-shadow-card)" : "text-(--cw-pi-text-secondary)",
                )}
              >{t("Preview")}</button>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export interface PiFilePaneProps {
  file: PiFileResult
  variant: "desktop" | "phone"
  /** Whether to render the built-in toolbar (default true); pushed phone pages pass false and mount PiFileToolbar in PiPhonePage.subHeader (M-10) */
  toolbar?: boolean
  /** Truncation note (defaults to "Showing only the first 256 KB"; app passes the real get_file limit, P5.4 / G10) */
  truncatedNote?: string
  /** Interactive (P5.4): download button in built-in toolbar */
  onDownload?: () => void
  /** Interactive: open/switch file callback for built-in toolbar */
  onOpenPath?: (path: string) => void
  /** Interactive: refresh callback for built-in toolbar */
  onRefresh?: () => void
  /** 1-based line highlight range */
  highlightRange?: PiCodeHighlightRange
  /** Scroll-jump refresh key */
  focusKey?: string
  /** Markdown rendered preview state */
  markdownPreview?: boolean
  /** Toggle Markdown preview / source */
  onToggleMarkdownPreview?: () => void
  className?: string
}

/**
 * File viewer (PiFilePane; PiFileToolbar + PiCodeView).
 * P5.4: base64 images from get_file (png / jpeg / gif / webp) render as <img> (bordered rounded card matching MediaImage, not upscaled past natural size);
 * other base64 responses are binary and show "Binary file; preview unavailable · Download".
 */
export function PiFilePane({
  file,
  variant,
  toolbar = true,
  truncatedNote = t("Showing only the first 256 KB"),
  onDownload,
  onOpenPath,
  onRefresh,
  highlightRange,
  focusKey,
  markdownPreview,
  onToggleMarkdownPreview,
  className,
}: PiFilePaneProps) {
  const phone = variant === "phone"
  const image = file.encoding === "base64" && /^image\//i.test(file.mime)
  const previewActions = useMemo<PiTranscriptActions | null>(
    () =>
      onOpenPath
        ? {
            openFile: (target) => onOpenPath(resolveRelativeFilePath(file.path, target)),
          }
        : null,
    [file.path, onOpenPath],
  )
  return (
    <div data-pi-part="file-pane" className={cn("flex min-h-0 flex-1 flex-col", className)}>
      {toolbar && (
        <PiFileToolbar
          file={file}
          variant={variant}
          onDownload={onDownload}
          onOpenPath={onOpenPath}
          onRefresh={onRefresh}
          markdownPreview={markdownPreview}
          onToggleMarkdownPreview={onToggleMarkdownPreview}
        />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {image ? (
          <div data-pi-part="file-image" className="flex justify-center p-4">
            <img
              src={`data:${file.mime};base64,${file.text}`}
              alt={file.path}
              className="block h-auto max-w-full rounded-(--cw-radius-card) border border-(--cw-border)"
            />
          </div>
        ) : file.encoding === "base64" ? (
          <div className={cn("px-4 py-6 text-(length:--cw-text-md)", T_SECONDARY)}>{t("Binary file; preview unavailable")}{onDownload && (
              <>
                {" "}
                ·{" "}
                <button type="button" className={cn("text-(--cw-link) hover:underline", TOUCH_44)} onClick={onDownload}>{t("Download")}</button>
              </>
            )}
          </div>
        ) : markdownPreview ? (
          <div data-pi-part="file-markdown" className={phone ? "px-4 py-3" : "px-5 py-4"}>
            <PiTranscriptActionsContext.Provider value={previewActions}>
              <PiProse markdown={file.text} />
            </PiTranscriptActionsContext.Provider>
          </div>
        ) : (
          <PiCodeView
            text={file.text}
            lang={highlightLangOfPath(file.path)}
            wrap={phone}
            highlightRange={highlightRange}
            focusKey={focusKey}
            className={phone ? "px-2 py-2" : "px-1 py-2"}
          />
        )}
        {file.truncated && <div className={cn("px-4 py-2 text-(length:--cw-text-sm)", T_SECONDARY)}>{truncatedNote}</div>}
      </div>
    </div>
  )
}

const FILE_LOADING_SKELETON_LINES: readonly { indent: number; width: string }[] = [
  { indent: 0, width: "36%" },
  { indent: 0, width: "62%" },
  { indent: 1, width: "54%" },
  { indent: 1, width: "74%" },
  { indent: 2, width: "46%" },
  { indent: 2, width: "68%" },
  { indent: 1, width: "32%" },
  { indent: 0, width: "24%" },
  { indent: 0, width: "58%" },
  { indent: 1, width: "70%" },
  { indent: 2, width: "52%" },
  { indent: 2, width: "64%" },
  { indent: 1, width: "40%" },
  { indent: 0, width: "28%" },
]

export interface PiFileLoadingProps {
  /** Path of the file being opened or fetched */
  path: string
  variant: "desktop" | "phone"
  className?: string
}

/**
 * Loading animation inside the file viewer (PiFileLoading):
 * Enters the file view immediately on click with breadcrumb and streaming bar at top, code skeleton in body, and centered status card;
 * after 350ms still fetching (e.g. 5-min cache expired, pulling live from device), shows the "Fetching file from your computer" hint.
 */
export function PiFileLoading({ path, variant, className }: PiFileLoadingProps) {
  const phone = variant === "phone"
  const rawSegments = path.replace(/\\/g, "/").split("/").filter(Boolean)
  const segments = rawSegments.length > 0 ? rawSegments : [path]
  const [slowPath, setSlowPath] = useState<string | null>(null)
  const slowPull = slowPath === path
  useEffect(() => {
    const timer = window.setTimeout(() => setSlowPath(path), 350)
    return () => window.clearTimeout(timer)
  }, [path])

  return (
    <div data-pi-part="file-loading" className={cn("flex min-h-0 flex-1 flex-col bg-(--cw-bg)", className)}>
      <div className="relative shrink-0 bg-(--cw-bg)">
        <div
          className={cn(
            "flex items-center gap-2 border-b border-(--cw-divider)",
            phone ? "h-11 pr-4 pl-4" : "h-9 pr-3 pl-3.5",
          )}
        >
          <nav
            aria-label={t("File path")}
            className={cn(
              "flex min-w-0 flex-1 items-center whitespace-nowrap",
              phone ? "overflow-x-auto text-(length:--cw-text-md) [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" : "overflow-hidden text-(length:--cw-text-sm)",
            )}
          >
            {segments.map((seg, i) => {
              const last = i === segments.length - 1
              return (
                <Fragment key={i}>
                  {i > 0 && <ChevronRight aria-hidden size={12} strokeWidth={1.5} className="mx-0.5 shrink-0 text-(--cw-text-4)" />}
                  <span aria-current={last ? "page" : undefined} className={cn(last ? "text-(--cw-text)" : T_SECONDARY, last && !phone && "truncate")}>
                    {seg}
                  </span>
                </Fragment>
              )
            })}
          </nav>
          <span className={cn("inline-flex shrink-0 items-center gap-1.5 text-(length:--cw-text-sm)", T_SECONDARY)}>
            <PiSpinner size={12} className="text-(--cw-blue)" label={t("Loading")} />
            <span>{t("Loading…")}</span>
          </span>
        </div>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-(--cw-divider)/60">
          <div className="pi-file-loading-bar h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-(--cw-blue) to-transparent" />
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {/* Code view skeleton background with smooth line-by-line wave pulse */}
        <div
          aria-hidden
          className={cn(
            "pointer-events-none select-none font-(family-name:--cw-font-mono) text-(length:--cw-text-code-block) leading-(--cw-leading-code)",
            phone ? "px-3 py-3" : "px-2 py-3",
          )}
        >
          {FILE_LOADING_SKELETON_LINES.map((line, i) => (
            <div key={i} className="flex items-center py-[3px]">
              <span className="w-[3ch] shrink-0 pr-3 text-right text-(--cw-diff-lineno)/55 tabular-nums">{i + 1}</span>
              <span
                className="pi-file-skeleton-line block h-2.5 rounded-full bg-(--cw-pi-skeleton)"
                style={{
                  marginLeft: `${line.indent * 16}px`,
                  width: line.width,
                  animationDelay: `${(i % 7) * 110}ms`,
                }}
              />
            </div>
          ))}
        </div>

        {/* Centered loading status card */}
        <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-b from-(--cw-bg)/35 via-(--cw-bg)/70 to-(--cw-bg)/85 p-5">
          <div
            role="status"
            aria-live="polite"
            data-pi-part="file-loading-card"
            className="flex w-full max-w-[300px] flex-col items-center rounded-(--cw-radius-card) border border-(--cw-border) bg-(--cw-surface)/95 px-5 py-5 text-center shadow-(--cw-shadow-card) backdrop-blur-sm"
          >
            <div className="relative mb-3 flex size-11 items-center justify-center rounded-2xl bg-(--cw-pi-hub-icon-bg) text-(--cw-blue)">
              <FileText aria-hidden size={20} strokeWidth={1.6} />
              <span className="absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full border border-(--cw-border) bg-(--cw-surface) shadow-xs">
                <PiSpinner size={12} className="text-(--cw-blue)" label={t("Loading file")} />
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-(length:--cw-text-md) font-semibold text-(--cw-text)">
              <span>{t("Loading file")}</span>
              <span aria-hidden className="inline-flex items-center gap-0.5 pt-0.5">
                <span className="pi-file-loading-dot size-1 rounded-full bg-(--cw-blue)" style={{ animationDelay: "0ms" }} />
                <span className="pi-file-loading-dot size-1 rounded-full bg-(--cw-blue)" style={{ animationDelay: "160ms" }} />
                <span className="pi-file-loading-dot size-1 rounded-full bg-(--cw-blue)" style={{ animationDelay: "320ms" }} />
              </span>
            </div>
            <div className={cn("mt-1 max-w-full truncate text-(length:--cw-text-sm)", T_SECONDARY)} title={path}>
              {piBaseName(path) || path}
            </div>
            <div className="mt-2 text-(length:--cw-text-xs) text-(--cw-text-3)">
              {slowPull ? t("Fetching file from your computer, please wait…") : t("Preparing file preview…")}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface PiFileOpenRowProps {
  variant: "desktop" | "phone"
  /** Submit: open this path (relative to session working directory, read by host extension) */
  onOpen: (path: string) => void
  className?: string
}

/**
 * "Open file..." input row at top of file view (design B09, MenuSearch style): enter a path manually and press Enter to load.
 * Phone uses 16px font (prevents iOS focus zoom) and 44px height.
 */
export function PiFileOpenRow({ variant, onOpen, className }: PiFileOpenRowProps) {
  const phone = variant === "phone"
  const [value, setValue] = useState("")
  return (
    <form
      data-pi-part="file-open"
      className={cn("flex shrink-0 items-center gap-1.5 px-2 pt-2", className)}
      onSubmit={(event) => {
        event.preventDefault()
        const path = value.trim()
        if (path) onOpen(path)
      }}
    >
      <MenuSearch
        aria-label={t("Open file")}
        placeholder={t("Open file…")}
        enterKeyHint="go"
        value={value}
        onValueChange={setValue}
        className={cn("mb-0 min-w-0 flex-1", phone && "h-11 text-[16px]")}
      />
      <button
        type="submit"
        disabled={!value.trim()}
        className={cn(
          "shrink-0 rounded-(--cw-radius-button) bg-(--cw-primary) px-2.5 text-(length:--cw-text-sm) font-medium text-(--cw-primary-fg) disabled:opacity-40",
          phone ? "h-11 px-3.5 text-[15px]" : "h-8",
        )}
      >{t("Open")}</button>
    </form>
  )
}
