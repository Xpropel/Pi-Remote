import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { GhostIconButton, MenuSearch, SyntaxTokens, tokenizeLines } from "@/components/kit"
import { Check, ChevronRight, ClipboardCopy, Code2, Copy, Download, Eye, FileText, FolderOpen, RefreshCw } from "@/components/kit/icons"
import { cn } from "@/lib/utils"
import { piBaseName, piBytes } from "@/components/pi/shared/format"
import { PiSegmentedControl } from "@/components/pi/shared/PiSegmentedControl"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { fileLangLabelOf, highlightLangOfPath, highlightRouteOf } from "@/pi/model/highlight"
import { resolveRelativeFilePath } from "@/shell/filePreview"
import { PiTranscriptActionsContext, type PiTranscriptActions } from "./actions"
import { piCopyText, PI_COPIED_MS } from "./clipboard"
import { PiHighlightTokens } from "./PiCodeBlock"
import { PiProse } from "./PiProse"
import { useCachedHighlightLines } from "./useCachedHighlightLines"
import { T_SECONDARY, TOUCH_44 } from "./styles"
import type { PiFileResult } from "@/components/pi/shared/types"

export interface PiCodeHighlightRange {
  /** 1-based 起始行（含） */
  start: number
  /** 1-based 结束行（含） */
  end: number
}

export interface PiCodeViewProps {
  text: string
  /**
   * 语言名（PLAN 4.4）：文件视图传 highlightLangOfPath(路径)。kit 认的 6 种走 kit 分词器（tokenizeLines，画廊 L1 不变）；
   * 其余走 shiki（按需加载，回来之前按纯文本）；text / 空 = 纯文本。行数和行号不受分流影响。
   */
  lang: string
  /** 手机：软换行、保留行号（续行留在代码列里）；桌面：不折行、横向滚动 */
  wrap?: boolean
  /** 1-based 行号高亮范围（点击带 `:10-20` / `#L10-L20` 的文件引用时传入） */
  highlightRange?: PiCodeHighlightRange
  /** 每次定位变化时改变该键，确保重复点同一文件的不同行也能滚到位 */
  focusKey?: string
  className?: string
}

/**
 * 只读代码视图（PiCodeView；compose from kit: SyntaxTokens / tokenizeLines；参照 ch5/CodeViewer 的版式）。
 * 行号浅灰、低饱和高亮；没有 minimap、LSP、blame（§8）。
 */
export function PiCodeView({ text, lang, wrap, highlightRange, focusKey, className }: PiCodeViewProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const lines = useMemo(() => text.replace(/\n$/, "").split("\n"), [text])
  const route = highlightRouteOf(lang)
  const kitLang = route.via === "kit" ? route.lang : "text"
  const tokens = useMemo(() => tokenizeLines(lines, kitLang), [lines, kitLang])
  const shiki = useCachedHighlightLines(route.via === "shiki" ? lines.join("\n") : null, route.via === "shiki" ? route.lang : null)
  const gutter = `${Math.max(2, String(lines.length).length) + 1}ch`
  // shiki 结果的行数和 lines 对不上（不应该发生）时不用它，免得行号错位
  const shikiLines = shiki && shiki.length === lines.length ? shiki : null
  const highlightStart = highlightRange?.start
  const highlightEnd = highlightRange?.end
  useEffect(() => {
    if (!highlightStart || highlightStart < 1) return
    const clamped = Math.min(highlightStart, lines.length)
    const row = rootRef.current?.querySelector<HTMLElement>(`[data-pi-line="${clamped}"]`)
    row?.scrollIntoView?.({ block: "center", behavior: "auto" })
  }, [focusKey, highlightStart, highlightEnd, lines.length])
  // 空行写一个空格撑住行高（和原来一样按记号数判断）
  const lineNode = (i: number): ReactNode => {
    if (shikiLines) return shikiLines[i].length > 0 ? <PiHighlightTokens line={shikiLines[i]} /> : " "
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

/** 手机端文件工具栏按钮触控热区（32×44，保留足够纵向点击范围且 6 枚按钮横向互不重叠） */
const TOOLBAR_TOUCH =
  "relative after:absolute after:top-1/2 after:left-1/2 after:h-11 after:w-8 after:-translate-x-1/2 after:-translate-y-1/2 after:content-['']"

export interface PiFileToolbarProps {
  file: PiFileResult
  variant: "desktop" | "phone"
  /** 可交互（P5.4）：下载钮（浏览器本地生成文件，不回传服务端） */
  onDownload?: () => void
  /** 可交互：内联打开/切换文件 */
  onOpenPath?: (path: string) => void
  /** 可交互：绕过 5 分钟临时缓存，重新从本机拉取最新文件 */
  onRefresh?: () => void
  /** Markdown 文件当前是否处于渲染预览态 */
  markdownPreview?: boolean
  /** 切换 Markdown 预览 / 源码（仅 .md/.markdown 文本文件传入） */
  onToggleMarkdownPreview?: () => void
  className?: string
}

/**
 * 文件视图的工具行（PiFileToolbar；compose from kit: GhostIconButton, ChevronRight）：
 * 面包屑 "ui › src › mobile › useMobileViewport.ts"（末段深色）+ 右端灰字"3 KB · TypeScript"+ 打开/复制/下载；
 * 手机面包屑可横滑，"大小 · 语言"挪到第二行。手机推入页放进 PiPhonePage.subHeader，钉在顶栏下（M-10）。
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
  // "3 KB · TypeScript"：具体的 mime 先查表，笼统的（text/plain 等）按扩展名认（"Python""Go""Shell"，PLAN 4.4）
  const meta = `${piBytes(file.size)} · ${fileLangLabelOf(file.mime, file.path)}`
  return (
    <div data-pi-part="file-toolbar" className={cn("shrink-0 bg-(--cw-bg)", className)}>
      <div
        className={cn(
          "flex items-center gap-1 border-b border-(--cw-divider)",
          // 手机：右端按钮中心离屏幕边 22，44×44 点击区不出屏（§4.4；B3）
          phone ? "h-11 pr-2.5 pl-4" : "h-9 pr-2 pl-3.5",
        )}
      >
        <nav
          aria-label="文件路径"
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
                label={markdownPreview ? "查看源码" : "预览 Markdown"}
                title={markdownPreview ? "查看源码" : "预览 Markdown"}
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
                  ariaLabel="预览模式"
                  size="sm"
                  value={markdownPreview ? "preview" : "source"}
                  onChange={(next) => {
                    if ((next === "preview") !== Boolean(markdownPreview)) onToggleMarkdownPreview()
                  }}
                  options={[
                    { value: "preview", label: "预览" },
                    { value: "source", label: "源码" },
                  ]}
                />
              </span>
            )
          )}
          {onRefresh && (
            <GhostIconButton
              data-cw-id="pi-file-refresh"
              label="重新拉取文件"
              title="重新拉取文件"
              icon={<RefreshCw />}
              className={cn(phone && TOOLBAR_TOUCH)}
              onClick={onRefresh}
            />
          )}
          {onOpenPath && (
            <GhostIconButton
              data-cw-id="pi-file-switch"
              label="打开文件…"
              title="打开文件…"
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
            label={copiedPath ? "已复制路径" : "复制路径"}
            title={copiedPath ? "已复制路径" : "复制路径"}
            icon={copiedPath ? <Check /> : <Copy />}
            className={cn(phone && TOOLBAR_TOUCH, copiedPath && "text-(--cw-green) hover:text-(--cw-green)")}
            onClick={() => copyFeedback(file.path, "path")}
          />
          <GhostIconButton
            data-cw-id="pi-file-copy-content"
            data-copied={copiedContent ? "true" : undefined}
            label={copiedContent ? "已复制内容" : "复制内容"}
            title={binary ? "二进制或图片文件不支持复制文本" : copiedContent ? "已复制内容" : "复制内容"}
            disabled={binary}
            icon={copiedContent ? <Check /> : <ClipboardCopy />}
            className={cn(phone && TOOLBAR_TOUCH, copiedContent && "text-(--cw-green) hover:text-(--cw-green)")}
            onClick={() => copyFeedback(file.text, "content")}
          />
          <GhostIconButton label="下载文件" title="下载文件" icon={<Download />} className={cn(phone && TOOLBAR_TOUCH)} onClick={onDownload} />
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
            aria-label="打开文件"
            placeholder="打开文件…"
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
          >
            打开
          </button>
          <button
            type="button"
            onClick={() => setOpenForm(false)}
            className={cn(
              "shrink-0 rounded-(--cw-radius-button) border border-(--cw-border) px-2 text-(length:--cw-text-sm) text-(--cw-text-2) hover:bg-(--cw-row-hover)",
              phone ? "h-11 px-3 text-[15px]" : "h-7",
            )}
          >
            取消
          </button>
        </form>
      )}
      {phone && (
        <div className="flex items-center justify-between gap-2 px-4 pt-2 pb-1">
          <span className={cn("text-(length:--cw-text-sm) tabular-nums", T_SECONDARY)}>{meta}</span>
          {onToggleMarkdownPreview && !binary && (
            <div
              role="tablist"
              aria-label="预览模式"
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
              >
                源码
              </button>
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
              >
                预览
              </button>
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
  /** 画不画自带的工具行（默认画）；手机推入页传 false，改把 PiFileToolbar 放进 PiPhonePage.subHeader（M-10） */
  toolbar?: boolean
  /** 截断时的说明（默认"只显示前 256 KB"；产品按 get_file 的真实上限写，P5.4 / G10） */
  truncatedNote?: string
  /** 可交互（P5.4）：自带工具行的下载钮 */
  onDownload?: () => void
  /** 可交互：自带工具行的打开/切换文件回调 */
  onOpenPath?: (path: string) => void
  /** 可交互：自带工具行的重新拉取回调 */
  onRefresh?: () => void
  /** 1-based 行号高亮范围 */
  highlightRange?: PiCodeHighlightRange
  /** 定位刷新键 */
  focusKey?: string
  /** Markdown 渲染预览态 */
  markdownPreview?: boolean
  /** 切换 Markdown 预览 / 源码 */
  onToggleMarkdownPreview?: () => void
  className?: string
}

/**
 * 文件视图（PiFilePane；工具行 PiFileToolbar + PiCodeView）。
 * P5.4：get_file 回 base64 的图片（png / jpeg / gif / webp）画图（MediaImage 那一档的描边圆角，不放大超过原尺寸）；
 * 其余 base64 是二进制，写"二进制文件，不能预览 · 下载"。
 */
export function PiFilePane({
  file,
  variant,
  toolbar = true,
  truncatedNote = "只显示前 256 KB",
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
          <div className={cn("px-4 py-6 text-(length:--cw-text-md)", T_SECONDARY)}>
            二进制文件，不能预览
            {onDownload && (
              <>
                {" "}
                ·{" "}
                <button type="button" className={cn("text-(--cw-link) hover:underline", TOUCH_44)} onClick={onDownload}>
                  下载
                </button>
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
  /** 正在打开或拉取的文件路径 */
  path: string
  variant: "desktop" | "phone"
  className?: string
}

/**
 * 文件展示窗口里的加载动画（PiFileLoading）：
 * 点击文件后立刻进入文件视图，顶部保留面包屑与流动传输条，正文铺代码骨架并居中浮现加载状态卡；
 * 超过 350ms 仍在拉取（例如 5 分钟临时缓存已过期，正在从电脑实时回拉）时给出“正在从电脑拉取文件”提示。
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
            aria-label="文件路径"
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
            <PiSpinner size={12} className="text-(--cw-blue)" label="正在加载" />
            <span>加载中…</span>
          </span>
        </div>
        <div aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-[2px] overflow-hidden bg-(--cw-divider)/60">
          <div className="pi-file-loading-bar h-full w-1/3 rounded-full bg-gradient-to-r from-transparent via-(--cw-blue) to-transparent" />
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {/* 代码视图骨架背景，呈现平滑的逐行波浪脉动 */}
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

        {/* 居中浮现的加载状态卡 */}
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
                <PiSpinner size={12} className="text-(--cw-blue)" label="正在加载文件" />
              </span>
            </div>
            <div className="flex items-center gap-1.5 text-(length:--cw-text-md) font-semibold text-(--cw-text)">
              <span>正在加载文件</span>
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
              {slowPull ? "正在从电脑拉取文件，请稍候…" : "正在准备文件预览…"}
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export interface PiFileOpenRowProps {
  variant: "desktop" | "phone"
  /** 回车：打开这个路径（相对会话的工作目录，由本机扩展读） */
  onOpen: (path: string) => void
  className?: string
}

/**
 * 文件视图顶部的"打开文件…"输入行（design B09，MenuSearch 样式）：手动输入路径，回车读取。
 * 手机 16px 字号（iOS 聚焦不放大）、44 高。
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
        aria-label="打开文件"
        placeholder="打开文件…"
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
      >
        打开
      </button>
    </form>
  )
}
