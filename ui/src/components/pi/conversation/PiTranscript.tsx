import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react"
import { SubagentRow } from "@/components/kit/stream/SubagentRow"
import { AgentProse, ChatColumn, InlineLink } from "@/components/kit"
import { cn } from "@/lib/utils"
import { piAgoEn, piDuration, piThinkSeconds, piTokens } from "@/components/pi/shared/format"
import { usePiStatic } from "@/components/pi/shared/layers"
import { earlierPage, newerPage, pageSettled, positionedPage, rejoinLoadedTail, type ReadingPage } from "@/pi/model/readingPage"
import { useBranchRead, type BranchSource } from "@/pi/hooks/useBranchRead"
import { usePiMotion } from "@/pi/hooks/useReducedMotion"
import { usePiStickToBottom } from "@/pi/hooks/usePiStickToBottom"
import { isOwnSendAppended, lastKeyOf, newItemsAfter, PI_TRANSCRIPT_WINDOW, showEarlierText, showNewerText, transcriptWindowOf } from "@/pi/model/transcriptWindow"
import { FileRefOriginContext, PiTranscriptActionsContext, usePiTranscriptActions, type PiTranscriptActions } from "./actions"
import { DeferredCodeHighlight } from "./useCachedHighlightLines"
import { PiDiffCard } from "./PiDiffCard"
import { PiProse } from "./PiProse"
import { LiveReplyBody } from "./LiveReplyBody"
import { PiReply } from "./PiReply"
import { REPLY_SECTION_THRESHOLD } from "./replySections"
import { PiSelectionToolbar } from "./PiSelectionToolbar"
import { PiExploreRows, PiReceipt, PiRunningLine, PiStreamTopLine, PiThinking, PiToolLine, PiTurnError, type PiStreamTopLineItem } from "./PiStreamLines"
import { PiTerminalCard } from "./PiTerminalCard"
import { PiImageGrid, PiReplyActions, PiUserTurn, PreviewNotice } from "./PiTurnParts"
import { T_SECONDARY, TOUCH_44_TEXT } from "./styles"
import {
  bashPhrase,
  diffLineOf,
  editsOf,
  exploreRowOf,
  exploreSummary,
  otherDetail,
  readDetail,
  splitExitTrailer,
  splitThinking,
  stopReasonText,
  stoppedEnd,
  streamToolStatus,
  timeoutSeconds,
  toolCommand,
  toolNameOf,
  toolPath,
  toolWeight,
} from "./tools"
import { itemEndOf, lastAssistantOf, retryTurnOf, runningTurnOf, splitTurns, turnDurationOf, turnViewsOf, type Turn } from "./turns"
import type { PiAssistantItem, PiBlock, PiDensity, PiImagePart, PiItem, PiSubagent, PiToolBlock } from "@/components/pi/shared/types"
import { t, tpl } from "../../../i18n/index.ts"

/** Imperative handle for PiTranscript (interactive mode via ref): tray "Scroll to bottom" button calls scrollToBottom. */
export interface PiTranscriptHandle {
  scrollToBottom: () => void
}

/** Stick-to-bottom state (interactive mode, onStickChange callback): atBottom = pinned to bottom; newCount = items arrived while scrolled up (D21). */
export interface PiStickChange {
  atBottom: boolean
  newCount: number
}

/** Clicked an image in the transcript: images = gallery group, index = clicked index, el = clicked element (focus return target, design §4.7). */
export type PiOpenImage = (images: readonly PiImagePart[], index: number, el: HTMLElement) => void

export interface PiTranscriptProps {
  items: readonly PiItem[]
  variant: "desktop" | "phone"
  density?: PiDensity
  /** Stream top notice line (PiStreamTopLine: backfill error, offline read-only, unloaded hint...). */
  topLine?: ReactNode
  /** Only offer a network read after all locally available items are visible. */
  history?: BranchSource
  /**
   * Turn in progress: hides elapsed duration and action row; shows "Working 42s" at stream tail.
   * line: false = turn still active without rendering running row (while awaiting user reply, state lives on the approval card only, §5).
   * since: null = start time unknown (no timestamp), so running row omits elapsed duration (§1.9, P5.4).
   */
  running?: { since: number | null; line?: boolean } | null
  /** Subagents reported by `agent_state` (omit when none so no subagent row renders). */
  subagents?: readonly PiSubagent[]
  now: number
  /* ---- Optional fields added by lane b (§6.4: optional fields only) ---- */
  /** Expanded block keys: tool block id, thinking block "<item.key>:<blockIndex>", or folded text block with the same format. */
  expanded?: readonly string[]
  /** Interactive: active thinking block key ("<item.key>:<blockIndex>") -> observed start timestamp (ms) for elapsed seconds; omitted if start wasn't observed. */
  thinkingSince?: ReadonlyMap<string, number>
  /** Initial scroll position: defaults to pinned at bottom. */
  scroll?: "bottom" | number
  /** centered = conversation column centered with 768px max width; pane = fills available width with 24px side padding when right pane is open. */
  layout?: "centered" | "pane"
  /** Long reply folding (D16): text block keys ("<item.key>:<blockIndex>") collapsed past maxHeight. */
  folded?: readonly string[]
  /** Whether to auto-scroll to bottom as responses stream or grow; when false, jumps to bottom only on session switch or user send (default true). */
  autoScroll?: boolean
  /** Running row label (default "Working"; "Waiting for approval" for tool approval, "Waiting for answer" for prompts/dialogs). */
  runningLabel?: string
  /** Optional visual tone for the running row ("retry" renders a dedicated amber retry indicator). */
  runningTone?: "default" | "retry"
  /** Optional concise secondary reason shown alongside the retry status text. */
  runningDetail?: string
  /** Optional cancel/stop callback rendered at the trailing edge of the retry indicator. */
  onCancelRunning?: () => void
  /** Accessible + visible label for the trailing cancel/stop button. */
  cancelRunningLabel?: string
  className?: string
  /* ---- P4 (PLAN 4.3; R2/p4-lanes.md §1) ---- */
  /** Static mode (gallery screenshots): matches frozen output pixel-for-pixel with no scroll listeners. Defaults to PiStaticProvider (stage = true, app / #/play = false). */
  static?: boolean
  /** Session identifier: changing switches session (resets render window to 300, scrolls to bottom, fades in). */
  sessionKey?: string
  evicted?: number
  onDetached?: (rows: readonly PiItem[] | null) => void
  /** Interactive: called when stick-to-bottom state changes (fires once on mount). Container forwards scrollDown / newCount to tray. */
  onStickChange?: (state: PiStickChange) => void
  /** Interactive: clicked an image inside a user card or read result (opens lightbox). */
  onOpenImage?: PiOpenImage
  /** Interactive: scrollToBottom() ("Scroll to bottom" button). */
  ref?: Ref<PiTranscriptHandle>
  /* ---- P5.4 (container wired to live data) ---- */
  /** Interactive: click handlers across the transcript (file chip, send retry, regenerate, copy reply, load full image), see ./actions.ts. Omitted = inert. */
  actions?: PiTranscriptActions
  /** Auto-collapse text blocks without pre-parsed prose nodes (raw Markdown in production) when taller than maxHeight (D16; enabled for read-only local logs). */
  foldLong?: boolean
}

/** Folds retried failed turns into a single row under the retry user card ("Previous attempt failed, retried >"); expands to show that attempt (no "Regenerate" on the error row). */
function RetriedAttempts({ attempts, retrying, renderItem }: { attempts: readonly Turn[]; retrying: boolean; renderItem: (item: PiItem) => ReactNode }) {
  const verb = `${attempts.length > 1 ? `Failed ${attempts.length} times` : "Previous attempt failed"}, ${retrying ? "retrying" : "retried"}`
  return (
    <div data-pi-part="retried-attempts">
      <PiToolLine verb={verb}>
        {attempts.map((attempt, i) => (
          <div key={attempt.user?.key ?? i} data-pi-part="retried-attempt" className={cn(i > 0 && "mt-(--cw-space-3)")}>
            {attempt.rest.map(renderItem)}
          </div>
        ))}
      </PiToolLine>
    </div>
  )
}

/**
 * Transcript stream (PiTranscript; owned by lane b, used by lanes a/c). Wrapped in kit ChatColumn (scroll container + bottom fade).
 * Layout: user card -> "Worked for 2m 14s" -> thinking -> light tool rows / terminal card / diff card -> prose -> action row (§3.4 conversation).
 * Long sessions mount only the latest 300 items (D01, "Show earlier N" at top).
 * Interactive mode (PLAN 4.3) adds stick-to-bottom tracking, detach on scroll up (onStickChange reports atBottom / newCount, D21), ref.scrollToBottom(),
 * fade-in on session switch, and image lightbox click handling. Static mode (gallery) keeps L1 pixels identical to frozen output.
 */
export function PiTranscript(props: PiTranscriptProps) {
  const isStatic = usePiStatic(props.static)
  const body = isStatic ? <PiTranscriptStatic {...props} /> : <PiTranscriptLive {...props} />
  return props.actions ? <PiTranscriptActionsContext.Provider value={props.actions}>{body}</PiTranscriptActionsContext.Provider> : body
}

/** Static mode: frozen appearance (render window still applies; gallery streams are under 300 items so "Show earlier" never appears); image clicks disabled. */
function PiTranscriptStatic(props: PiTranscriptProps) {
  const { items, variant, scroll = "bottom", layout = "centered", className } = props
  const win = transcriptWindowOf(items, PI_TRANSCRIPT_WINDOW)
  const content = <TranscriptContent src={props} items={win.visible} hidden={win.hidden} nextPage={win.nextPage} />
  if (variant === "phone") {
    // Phone: PiPhonePage children already sit inside the single scroll container (shared-ready.md); lay out directly without nesting another scroller.
    return (
      <div data-pi-part="transcript" data-variant="phone" className={cn(PHONE_ROOT, className)} style={PHONE_STYLE}>
        {content}
      </div>
    )
  }
  return (
    <ChatColumn data-pi-part="transcript" data-variant="desktop" {...desktopColumn(layout)} scrollTop={scroll} className={className}>
      {content}
    </ChatColumn>
  )
}

const PHONE_ROOT = "flow-root px-4 pt-1 pb-3"
const PHONE_STYLE = { "--stream-inset": "4px" } as CSSProperties
/** Session-switch fade-in duration (inferred; skipped when reduced motion is preferred). */
const SWITCH_FADE_MS = 160

/** Desktop: PiDesktopShell body is a full-height relative box that scrolls internally; width/padding track --cw-pi-chat-w / --cw-pi-chat-gutter. */
function desktopColumn(layout: "centered" | "pane") {
  return {
    layout: "centered" as const,
    maxWidth: layout === "pane" ? "100%" : "var(--cw-pi-chat-w, 768px)",
    fade: 32,
    // Horizontal padding (kit-requests pi b4): 24px inside right pane; main column tracks PiDesktopShell --cw-pi-chat-gutter (40 / 24).
    gutter: layout === "pane" ? 24 : "var(--cw-pi-chat-gutter, 40px)",
    contentClassName: "pb-6",
  }
}

/**
 * Interactive mode (PLAN 4.3):
 * - Reuses existing scroll containers: desktop = ChatColumn [data-cw-scroller], phone = single PiPhonePage [data-pi-scroller] (no extra wrapper;
 *   overscroll-behavior is already contain, design §4.5). usePiStickToBottom owns both the scroller and the content box.
 * - Root exposes data-pi-stick="bottom" | "free" and data-pi-new-count for ui-interact assertions.
 */
function PiTranscriptLive(props: PiTranscriptProps) {
  const { items, variant, scroll = "bottom", layout = "centered", autoScroll = true, className, sessionKey, onStickChange, ref } = props
  const phone = variant === "phone"
  const [page, setPage] = useState<ReadingPage | null>(null)
  const win = useMemo(() => positionedPage(items, page), [items, page])
  const { onDetached, evicted = 0 } = props
  useLayoutEffect(() => { onDetached?.(win.detached ? win.visible : null) }, [onDetached, win.detached, win.visible])
  const { earlier, newer, cancel, read } = useBranchRead(sessionKey, props.history, page, win, setPage)
  const follow = autoScroll && !win.ahead
  const stick = usePiStickToBottom(follow)
  const atBottom = !win.ahead && stick.atBottom
  const { pageTransitionMs } = usePiMotion()
  const [mark, setMark] = useState<{ key: string; at: number } | null>(null)
  const [shownKey, setShownKey] = useState(sessionKey)
  const switched = sessionKey !== shownKey
  const joined = rejoinLoadedTail(page, items)
  if (switched) {
    setShownKey(sessionKey)
    setPage(null)
    setMark(null)
  } else if (joined !== page) {
    setPage(joined)
  } else if (page && pageSettled(page, win.visible)) {
    setPage({ ...page, visible: win.visible })
  }
  // Leaving the tail freezes the start of the visible range, even if new
  // messages arrive. Only a real return to the latest page releases it.
  const lastKey = lastKeyOf(items)
  if (!switched && !atBottom && mark == null && lastKey != null) {
    setMark({ key: lastKey, at: evicted + items.length - 1 })
    if (!page) setPage({ visible: win.visible, root: !win.hidden && !props.history?.history.truncated })
  }
  if (atBottom && mark != null) {
    setMark(null)
    setPage(null)
  }
  const newCount = atBottom ? 0 : newItemsAfter(items, mark?.key ?? null, mark?.at, evicted)

  /** Phone = root node; desktop = empty tail anchor (ChatColumn does not expose scroll ref, so search upward from anchor). */
  const anchorRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLElement | null>(null)
  const contentRef = useRef<HTMLElement | null>(null)
  const initialScroll = useRef(scroll)
  const { attach, release, scrollToBottom } = stick
  const autoScrollRef = useRef(autoScroll)
  useLayoutEffect(() => {
    autoScrollRef.current = autoScroll
  }, [autoScroll])
  useLayoutEffect(() => {
    const el = anchorRef.current
    const scroller = el?.closest<HTMLElement>(phone ? "[data-pi-scroller]" : "[data-cw-scroller]") ?? null
    const content = phone ? el : (el?.parentElement ?? null)
    scrollerRef.current = scroller
    contentRef.current = content
    if (scroller) {
      // Land directly at target offset before paint (no flash at top); numeric value stays parked without sticking.
      const at = initialScroll.current
      scroller.scrollTop = at === "bottom" ? scroller.scrollHeight : at
    }
    attach(scroller, content)
    if (typeof initialScroll.current === "number") release()
    return () => {
      attach(null, null)
      scrollerRef.current = null
      contentRef.current = null
    }
  }, [phone, attach, release])

  // After session switch: jump to bottom and re-stick (or detach immediately if autoScroll is off), then fade in (unless reduced motion). Runs only when shownKey changes (ignores StrictMode double mount).
  const prevShown = useRef(shownKey)
  useLayoutEffect(() => {
    if (prevShown.current === shownKey) return
    prevShown.current = shownKey
    const scroller = scrollerRef.current
    if (scroller) scroller.scrollTop = scroller.scrollHeight
    if (autoScrollRef.current) scrollToBottom(true)
    else release()
    if (pageTransitionMs > 0) contentRef.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: SWITCH_FADE_MS, easing: "ease-out" })
  }, [shownKey, scrollToBottom, release, pageTransitionMs])

  const jumping = useRef(false)
  const jumpToLatest = useCallback(() => {
    cancel()
    if (!win.ahead) return scrollToBottom()
    jumping.current = true
    setPage(null)
  }, [win.ahead, scrollToBottom, cancel])
  useLayoutEffect(() => {
    if (!jumping.current || page != null) return
    jumping.current = false
    scrollToBottom(true)
  }, [page, scrollToBottom])
  const sentLast = useRef(lastKey)
  useLayoutEffect(() => {
    const prev = sentLast.current
    sentLast.current = lastKey
    if (isOwnSendAppended(items, prev)) jumpToLatest()
  }, [items, lastKey, jumpToLatest])

  // A page can come from the local render window or from the computer.
  // Keep the same visible turn in place unless the reader moved meanwhile.
  const restore = useRef<{ node: Element | null; y: number; top: number; distance: number; session: typeof sessionKey; remote: boolean } | null>(null)
  const remember = useCallback((direction: "earlier" | "newer" | "remote") => {
    const el = scrollerRef.current
    if (!el) return
    const turns = el.querySelectorAll('[data-pi-part="turn"]')
    const node = turns[direction === "newer" ? turns.length - 1 : 0] ?? null
    restore.current = { node, y: node?.getBoundingClientRect().top ?? 0, top: el.scrollTop, distance: el.scrollHeight - el.scrollTop, session: sessionKey, remote: direction === "remote" }
  }, [sessionKey])
  const showEarlier = useCallback(() => {
    cancel()
    remember("earlier")
    setPage(earlierPage(items, win))
  }, [cancel, remember, items, win])
  const stayedAtEdge = () => {
    const prior = restore.current
    const root = scrollerRef.current
    return !!root && !!prior && Math.abs(root.scrollTop - prior.top) < 64
  }
  const showNewer = () => {
    if (win.remoteAhead && (page?.leaf || !props.history)) return jumpToLatest()
    remember("newer")
    if (win.remoteAhead) void read("newer", stayedAtEdge)
    else {
      cancel()
      setPage(newerPage(items, win))
    }
  }
  const requestEarlier = () => {
    remember("remote")
    void read("history", stayedAtEdge)
  }
  // A Load click can beat the scroll event that freezes the live tail.
  // Freezing keeps the same rows on screen, so retain the request's
  // anchor until the displayed range actually changes.
  const firstKey = win.visible[0]?.key
  const finalKey = win.visible.at(-1)?.key
  useLayoutEffect(() => {
    const s = scrollerRef.current
    const old = restore.current
    restore.current = null
    if (!old || !s || old.session !== sessionKey || (old.remote && Math.abs(old.top - s.scrollTop) > 2)) return
    s.scrollTop = old.node?.isConnected ? s.scrollTop + old.node.getBoundingClientRect().top - old.y : s.scrollHeight - old.distance
  }, [firstKey, finalKey, sessionKey])

  // Store callback in a ref so inline functions from containers do not re-trigger reporting every render.
  const onStick = useRef(onStickChange)
  useLayoutEffect(() => {
    onStick.current = onStickChange
  })
  useEffect(() => {
    onStick.current?.({ atBottom, newCount })
  }, [atBottom, newCount])
  useImperativeHandle(ref, () => ({ scrollToBottom: jumpToLatest }), [jumpToLatest])

  const stickData = { "data-pi-stick": atBottom ? "bottom" : "free", "data-pi-new-count": String(newCount) }
  const content = (
    <TranscriptContent
      src={props}
      items={win.visible}
      hidden={win.hidden}
      nextPage={win.nextPage}
      onShowEarlier={showEarlier}
      newer={win.remoteAhead ? 1 : win.nextNewer}
      newerLabel={win.remoteAhead ? (page?.leaf || !props.history ? t("Scroll to bottom") : t("Load newer messages")) : undefined}
      newerStatus={newer ?? undefined}
      earlierStatus={earlier ?? undefined}
      onShowNewer={showNewer}
      onRequestEarlier={requestEarlier}
      beforeAppend={stick.beforeAppend}
      onOpenImage={props.onOpenImage}
    />
  )
  if (phone) {
    return (
      <div ref={anchorRef} data-pi-part="transcript" data-variant="phone" {...stickData} className={cn(PHONE_ROOT, className)} style={PHONE_STYLE}>
        {content}
      </div>
    )
  }
  return (
    <ChatColumn data-pi-part="transcript" data-variant="desktop" {...stickData} {...desktopColumn(layout)} className={className}>
      {content}
      <PiSelectionToolbar key={sessionKey} containerRef={scrollerRef} onQuote={props.actions?.quoteSelection} />
      <div ref={anchorRef} aria-hidden data-pi-part="stream-end" />
    </ChatColumn>
  )
}

interface TranscriptContentProps {
  /** Props passed to PiTranscript (content fields only). */
  src: PiTranscriptProps
  /** Slice currently inside the render window. */
  items: readonly PiItem[]
  /** Count of earlier items outside the render window. */
  hidden: number
  /** N in "Show earlier N". */
  nextPage: number
  /** Interactive: click handler for "Show earlier N". */
  onShowEarlier?: () => void
  newer?: number
  newerLabel?: string
  earlierStatus?: PiStreamTopLineItem
  newerStatus?: PiStreamTopLineItem
  onShowNewer?: () => void
  onRequestEarlier?: () => void
  beforeAppend?: () => void
  /** Interactive: click handler for images (omitted in static mode). */
  onOpenImage?: PiOpenImage
}

/**
 * Default empty ref when expanded/folded collections are omitted: **must** be a module-level constant.
 * Using `= []` creates a new array every render, invalidating open/fold useMemo and breaking ItemView memoization.
 */
const NO_BLOCK_KEYS: readonly string[] = []
const TurnTextContext = createContext<boolean | null>(null)

// A new assistant fragment does not change the user's question.
const Question = memo(PiUserTurn)

/** Stream content (shared by static and interactive): top line -> "Show earlier N" -> turns -> running row. */
function TranscriptContent({ src, items, hidden, nextPage, newer = 0, newerLabel, earlierStatus, newerStatus, onShowNewer, onShowEarlier, onRequestEarlier, beforeAppend, onOpenImage: openImage }: TranscriptContentProps) {
  const {
    variant,
    density = "balanced",
    topLine,
    running,
    subagents,
    now,
    expanded = NO_BLOCK_KEYS,
    folded = NO_BLOCK_KEYS,
    thinkingSince,
    runningLabel,
    runningTone,
    runningDetail,
    onCancelRunning,
    cancelRunningLabel,
    foldLong = false,
  } = src
  const turns = splitTurns(items)
  // Memoize expanded/folded Sets by prop identity so 1s clock ticks and 50ms stream batches stop creating new Sets
  // and breaking ItemView memoization (UI perf med-1).
  const open = useMemo(() => new Set(expanded), [expanded])
  const fold = useMemo(() => new Set(folded), [folded])
  const runningTurn = runningTurnOf(turns, running != null, newer)
  const retryTurn = retryTurnOf(turns, running != null, newer)
  const display = useMemo(() => ({
    sessionKey: src.sessionKey, beforeAppend, variant, density, open, fold, foldLong, openImage,
  }), [src.sessionKey, beforeAppend, variant, density, open, fold, foldLong, openImage])
  return (
    <>
      {topLine}
      {!hidden && earlierStatus && <PiStreamTopLine lines={[{ ...earlierStatus, onAction: onRequestEarlier }]} />}
      {hidden > 0 && (
        <div data-pi-part="show-earlier" data-hidden={hidden} className="pb-(--cw-space-2)">
          <PiReceipt>
            <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)} onClick={onShowEarlier}>
              {showEarlierText(nextPage)}
            </InlineLink>
          </PiReceipt>
        </div>
      )}
      {turnViewsOf(turns).map(({ turn, index: ti, attempts }, vi) => {
        const isRunningTurn = ti === runningTurn
        // Turn duration start/end rules live in turnDurationOf (turns.ts): when a queued message interrupts, the previous turn ends at injection time.
        const duration = isRunningTurn ? null : turnDurationOf(turns, ti)
        const lastAssistant = lastAssistantOf(turn)
        return (
          // Pass the gap instead of the row index. When the window
          // shifts, only the first visible turn loses its top margin.
          <TranscriptTurn
            key={turn.user?.key ?? `t${ti}`}
            src={display}
            user={turn.user}
            body={turn.rest.length === 1 ? turn.rest[0] : turn.rest}
            attempts={attempts.length ? attempts : undefined}
            gap={vi > 0 && "mt-(--cw-space-6)"}
            duration={duration}
            deferred={!!onShowEarlier && ti < turns.length - 8}
            showRetry={ti === retryTurn}
            lastAssistant={lastAssistant}
            meta={!isRunningTurn && lastAssistant ? replyMeta(lastAssistant, now) : null}
            active={isRunningTurn ? { subagents, now, thinkingSince } : undefined}
          />
        )
      })}
      {newerStatus ? <PiStreamTopLine lines={[{ ...newerStatus, onAction: onShowNewer }]} /> : newer > 0 ? (
        <div data-pi-part="show-newer" data-newer={newer} className="pt-(--cw-space-2)">
          <PiReceipt>
            <InlineLink className={cn("whitespace-nowrap", TOUCH_44_TEXT)} onClick={onShowNewer}>
              {newerLabel ?? showNewerText(newer)}
            </InlineLink>
          </PiReceipt>
        </div>
      ) : running && running.line !== false && (
        <PiRunningLine
          label={runningLabel}
          tone={runningTone}
          detail={runningDetail}
          onCancel={onCancelRunning}
          cancelLabel={cancelRunningLabel}
          elapsed={running.since != null ? piDuration(now - running.since, { zero: true }) : undefined}
        />
      )}
    </>
  )
}

interface TranscriptTurnProps {
  src: Pick<ItemViewProps, "beforeAppend" | "variant" | "density" | "open" | "fold" | "foldLong"> & {
    sessionKey?: string
    openImage?: PiOpenImage
  }
  user?: Turn["user"]
  body: PiItem | PiItem[]
  attempts?: readonly Turn[]
  gap: string | false
  duration: number | null
  deferred: boolean
  showRetry: boolean
  lastAssistant?: PiAssistantItem
  meta: string | null
  active?: Pick<PiTranscriptProps, "subagents" | "now" | "thinkingSince">
}

// A usual turn is one question and one reply. Passing those original
// objects separately lets memo skip the complete row during editing and
// streaming. Recompute multi-item turns, retries and the active row.
const TranscriptTurn = memo(function TranscriptTurn({
  src, user, body, attempts = [], gap, duration, deferred, showRetry, lastAssistant, meta, active,
}: TranscriptTurnProps) {
  const { beforeAppend, variant, density, open, fold, foldLong, openImage } = src
  const isRunningTurn = !!active
  const rest = Array.isArray(body) ? body : [body]
  const renderAttemptItem = (item: PiItem) => (
    <ItemView
      key={item.key}
      item={item}
      variant={variant}
      density={density}
      open={open}
      fold={fold}
      foldLong={foldLong}
      subagentSlot={null}
      replyMeta={null}
      showRetry={false}
      onOpenImage={openImage}
    />
  )
  const hasTurnText = !rest.some(it => it.kind === "assistant" && it.truncated) && rest.some(
    (it) => it.kind === "assistant" && it.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0),
  )
  // Show live subagents at the first assistant item, or below a
  // question that is still waiting for the first assistant fragment.
  const agents = active?.subagents?.length ? <SubagentRows subagents={active.subagents} now={active.now} /> : null
  const firstAssistant = agents ? rest.findIndex(item => item.kind === "assistant") : -1
  return (
    <div data-pi-part="turn" className={cn("group/turn", gap)}>
      {user && <Question item={user} imageHeight={variant === "phone" ? 120 : 160} onOpenImage={openImage} />}
      {duration != null && duration > 0 && <PiReceipt>Worked for {piDuration(duration, { zero: true })}</PiReceipt>}
      {attempts.length > 0 && <RetriedAttempts attempts={attempts} retrying={isRunningTurn} renderItem={renderAttemptItem} />}
      <DeferredCodeHighlight.Provider value={deferred}>
        <TurnTextContext.Provider value={hasTurnText}>
          {rest.map((item, index) => (
            <ItemView
              key={item.key}
              item={item}
              scope={src.sessionKey}
              beforeAppend={beforeAppend}
              variant={variant}
              density={density}
              open={open}
              fold={fold}
              foldLong={foldLong}
              subagentSlot={index === firstAssistant ? agents : null}
              replyMeta={item === lastAssistant ? meta : null}
              thinkingSince={item === lastAssistant ? active?.thinkingSince : undefined}
              showRetry={showRetry}
              onOpenImage={openImage}
            />
          ))}
        </TurnTextContext.Provider>
      </DeferredCodeHighlight.Provider>
      {firstAssistant < 0 && agents}
    </div>
  )
})

function replyMeta(item: PiAssistantItem, now: number): string {
  const end = itemEndOf(item)
  return end != null ? piAgoEn(end, now) : ""
}

function SubagentRows({ subagents, now }: { subagents: readonly PiSubagent[]; now: number }) {
  return (
    <>
      {subagents.map((s) => (
        <div key={s.name + s.startedAt} data-pi-part="subagent" className="flex min-w-0 items-baseline">
          <SubagentRow
            role={s.name}
            description={s.task}
            tone={s.name.toLowerCase() === "designer" ? "designer" : "explorer"}
            // Task description is readable gray text: secondary (§4.6; B5). Role colors live in the shared theme layer.
            className="min-w-0 flex-1 [&_[data-slot=subagent-description]]:text-(--cw-pi-text-secondary,var(--cw-text-3))"
          />
          <span className={cn("mr-(--stream-inset) shrink-0 pl-3 text-(length:--cw-text-sm) tabular-nums", T_SECONDARY)}>
            {piDuration(now - s.startedAt, { zero: true })}
          </span>
        </div>
      ))}
    </>
  )
}

interface ItemViewProps {
  item: PiItem
  scope?: string
  beforeAppend?: () => void
  variant: "desktop" | "phone"
  density: PiDensity
  open: Set<string>
  fold: Set<string>
  foldLong: boolean
  subagentSlot: ReactNode
  replyMeta: string | null
  /** Passed only to the last assistant message of the active turn (undefined on all other items so memo holds). */
  thinkingSince?: ReadonlyMap<string, number>
  showRetry: boolean
  onOpenImage?: PiOpenImage
}

// A cut can join a code fence, file link or shell command to unrelated text.
// Show the excerpt as selectable text without constructing actions from it.
function Excerpt({ text }: { text: string }) {
  return <div data-pi-part="excerpt" className="mx-(--stream-inset) whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</div>
}

/**
 * Memoized single transcript item (UI perf med-1): 1s ticks (now only flows to the last reply via replyMeta) and 50ms stream batches
 * no longer re-render all 300 items. Props are compared by reference:
 * - item: streaming only replaces the last item's ref; static items keep theirs and skip;
 * - open / fold: cached by TranscriptContent on expanded / folded identity so ticks do not allocate new Sets;
 * - subagentSlot: non-null only on the first assistant message of an active turn (already updates every second for elapsed time);
 * - replyMeta: computed only for the last assistant reply, updating only on minute boundaries.
 */
const ItemView = memo(function ItemView({ item, scope, beforeAppend, variant, density, open, fold, foldLong, subagentSlot, replyMeta, thinkingSince, showRetry, onOpenImage }: ItemViewProps) {
  if ((item.kind === "custom" || item.kind === "summary" || item.kind === "bash") && item.truncated) {
    return (
      <div>
        <PiReceipt>{item.kind === "summary" ? item.title : item.label}</PiReceipt>
        <Excerpt text={item.kind === "bash" ? [item.command, item.output].filter(Boolean).join("\n") : item.text} />
        <PiReceipt><PreviewNotice /></PiReceipt>
      </div>
    )
  }
  switch (item.kind) {
    case "user":
      return <PiUserTurn item={item} onOpenImage={onOpenImage} />
    case "summary": {
      const delta =
        item.tokensBefore != null && item.tokensAfter != null
          ? ` · ${piTokens(item.tokensBefore)} → ${piTokens(item.tokensAfter)}`
          : ""
      return (
        <PiReceipt more>
          {item.title}
          {delta}
        </PiReceipt>
      )
    }
    case "bash":
      // Terminal !cmd (D19): same terminal card with verb phrase in label (e.g. "You ran").
      return (
        <PiTerminalCard
          phrase={item.label}
          command={item.command}
          status="succeeded"
          output={item.output}
          open={open.has(item.key)}
          wrap={variant === "phone"}
        />
      )
    case "custom":
      return (
        <div data-pi-part="custom">
          <PiReceipt>{item.label}</PiReceipt>
          <AgentProse>
            {item.text.split("\n\n").map((p, i) => (
              <p key={i} className="whitespace-pre-wrap">
                {p}
              </p>
            ))}
          </AgentProse>
        </div>
      )
    case "receipt":
      return (
        <PiReceipt tone={item.tone} spinner={item.spinner} action={item.action}>
          {item.text}
        </PiReceipt>
      )
    case "assistant":
      return (
        <AssistantView
          item={item}
          scope={scope}
          beforeAppend={beforeAppend}
          variant={variant}
          density={density}
          open={open}
          fold={fold}
          foldLong={foldLong}
          subagentSlot={subagentSlot}
          replyMeta={replyMeta}
          thinkingSince={thinkingSince}
          showRetry={showRetry}
          onOpenImage={onOpenImage}
        />
      )
  }
})

function isLiveTail(blocks: readonly PiBlock[], index: number, live: boolean | undefined): boolean {
  if (!live) return false
  for (let k = index + 1; k < blocks.length; k++) {
    const b = blocks[k]
    if ((b.kind === "text" || b.kind === "thinking") && !b.text.trim()) continue
    return false
  }
  return true
}

/** Replies ending for these reasons stopped mid-stream; the final block may break inside inline code or bold markers. */
const CUT_STOPS = new Set(["aborted", "error", "length"])

/** Index of the block cut off mid-stream (last non-empty text/thinking block; none if tool was last); -1 when not cut off. */
function cutBlockOf(item: PiAssistantItem): number {
  if (item.live || !CUT_STOPS.has(item.stopReason ?? "")) return -1
  for (let k = item.blocks.length - 1; k >= 0; k--) {
    const b = item.blocks[k]
    if (b.kind !== "text" && b.kind !== "thinking") return -1
    if (b.text.trim()) return k
  }
  return -1
}

/** A file link belongs to a specific text block, independent of the
 * number of tokens that have arrived since the link was displayed. */
function ReplyOrigin({ itemKey, blockIndex, children }: { itemKey: string; blockIndex: number; children: ReactNode }) {
  const value = useMemo(() => ({ itemKey, blockIndex }), [itemKey, blockIndex])
  return <FileRefOriginContext.Provider value={value}>{children}</FileRefOriginContext.Provider>
}

function AssistantView({
  item,
  scope,
  beforeAppend,
  variant,
  density,
  open,
  fold,
  foldLong,
  subagentSlot,
  replyMeta,
  thinkingSince,
  showRetry,
  onOpenImage,
}: Omit<ItemViewProps, "item"> & { item: PiAssistantItem }) {
  const phone = variant === "phone"
  const actions = usePiTranscriptActions()
  const [keepOpening, onRead] = useState(false)
  const turnTextCtx = useContext(TurnTextContext)
  const turnHasText = !item.truncated && (turnTextCtx ?? item.blocks.some((b) => b.kind === "text" && b.text.trim().length > 0))
  const out: ReactNode[] = []
  const blocks = item.blocks
  let partial = item.truncated
  const cutAt = cutBlockOf(item)
  const stopped = !item.live && stoppedEnd(item.stopReason, item.errorMessage)
  let placed = subagentSlot == null
  const placeSub = () => {
    if (!placed) {
      placed = true
      out.push(<div key="sub">{subagentSlot}</div>)
    }
  }
  let i = 0
  while (i < blocks.length) {
    const b = blocks[i]
    const key = `${item.key}:${i}`
    if (item.truncated && (b.kind === "text" || b.kind === "thinking")) {
      placeSub()
      if (b.text && b.kind === "thinking") {
        out.push(<PiToolLine key={key} verb={t("Thinking")}><Excerpt text={b.text} /></PiToolLine>)
      } else if (b.text) {
        out.push(<Excerpt key={key} text={b.text} />)
      }
      i++
      continue
    }
    if (b.kind === "thinking") {
      if (!b.text.trim()) {
        i++
        continue
      }
      const live = isLiveTail(blocks, i, item.live)
      const { phase, body } = splitThinking(b.text)
      out.push(
        <PiThinking
          key={key}
          status={live ? "live" : "done"}
          duration={!live && b.observedMs != null ? piThinkSeconds(b.observedMs) : undefined}
          since={live ? thinkingSince?.get(key) : undefined}
          phase={phase}
          body={body}
          open={live || open.has(key)}
          cut={i === cutAt}
        />,
      )
      placeSub()
      i++
      continue
    }
    if (b.kind === "text") {
      if (!b.text.trim()) {
        i++
        continue
      }
      placeSub()
      const maxHeight = phone ? 220 : 180
      out.push(
        // History replacement can reuse item keys. Give its code disclosures
        // a fresh origin before mounting the replacement text.
        <ReplyOrigin key={scope ? scope + ":" + key : key} itemKey={item.key} blockIndex={i}>
          {b.prose ? (
            <PiProse nodes={b.prose} fold={fold.has(key) ? { maxHeight } : undefined} />
          ) : i !== cutAt && !fold.has(key) && !foldLong && b.text.length > REPLY_SECTION_THRESHOLD ? (
            <PiReply text={b.text} streaming={isLiveTail(blocks, i, item.live)} keepOpening={keepOpening} />
          ) : (
            <PiProse
              markdown={b.text}
              streaming={isLiveTail(blocks, i, item.live)}
              cut={i === cutAt}
              fold={fold.has(key) ? { maxHeight } : foldLong ? { maxHeight, auto: true } : undefined}
            />
          )}
        </ReplyOrigin>,
      )
      i++
      continue
    }
    placeSub()
    if (b.truncated) {
      partial = true
      const images = b.images
      const status = streamToolStatus(b, stopped)
      out.push(
        <div key={key} data-pi-part="partial-tool">
          <PiToolLine
            verb={t("Partial tool details")}
            detail={b.name}
            trailing={status === "failed" ? "Failed" : undefined}
            trailingTone={status === "failed" ? "error" : "muted"}
          >
            {b.outputText ? <Excerpt text={b.outputText} /> : null}
          </PiToolLine>
          {images?.length ? (
            <PiImageGrid
              images={images}
              height={phone ? 120 : 160}
              onOpen={onOpenImage ? (index, el) => onOpenImage(images, index, el) : undefined}
            />
          ) : null}
        </div>,
      )
      i++
      continue
    }
    const w = toolWeight(b.name)
    const mergeRead = density === "compact"
    if (w === "explore" || (mergeRead && w === "read")) {
      const group: PiToolBlock[] = []
      let j = i
      while (j < blocks.length) {
        const nb = blocks[j]
        if (nb.kind !== "tool" || nb.truncated) break
        const nw = toolWeight(nb.name)
        if (!(nw === "explore" || (mergeRead && nw === "read"))) break
        group.push(nb)
        j++
      }
      const runningNow = group.some((g) => streamToolStatus(g, stopped) === "running")
      const reads = group.filter((g) => toolWeight(g.name) === "read").length
      const summary = exploreSummary(group.filter((g) => toolWeight(g.name) === "explore"))
      const detail = reads > 0 ? mergeReads(summary, reads) : summary
      // Collapsed = one-line summary; expanded = one row per call (query, path, match count). Detailed density expands by default.
      out.push(
        <PiToolLine
          key={key}
          verb={runningNow ? "Exploring" : "Explored"}
          detail={detail}
          running={runningNow}
          open={density === "detailed" || open.has(group[0].id)}
        >
          <PiExploreRows rows={group.map((g) => exploreRowOf(g, stopped))} onOpenFile={actions?.openFile} />
        </PiToolLine>,
      )
      i = j
      continue
    }
    const status = streamToolStatus(b, stopped)
    if (w === "read") {
      const path = toolPath(b)
      const openFile = actions?.openFile
      out.push(
        <PiToolLine
          key={key}
          verb={status === "running" ? "Reading" : "Read"}
          detail={readDetail(b)}
          running={status === "running"}
          onOpen={openFile && path && status !== "failed" ? () => openFile(path) : undefined}
          openLabel={`Open ${path}`}
          trailing={status === "failed" ? "Failed" : status === "aborted" ? "Cancelled" : undefined}
          trailingTone={status === "failed" ? "error" : "muted"}
        />,
      )
      // `read` tool results for images carry `images` (oversized ones show a placeholder only, D15).
      const images = b.images
      if (images && images.length > 0)
        out.push(
          <div key={`${key}:img`} className="mx-(--stream-inset) my-(--cw-space-2-5)">
            <PiImageGrid
              images={images}
              height={phone ? 120 : 160}
              onOpen={onOpenImage ? (index, el) => onOpenImage(images, index, el) : undefined}
            />
          </div>,
        )
    } else if (w === "terminal") {
      const command = toolCommand(b)
      if (status === "denied" || status === "timed_out" || status === "aborted") {
        // Commands that never produced output: one gray line + trailing reason.
        const sec = timeoutSeconds(b)
        out.push(
          <PiToolLine
            key={key}
            verb={bashPhrase(command)}
            // Monospace raw command matching terminal card header styling.
            detail={<span className="font-(family-name:--cw-font-mono) text-(length:--cw-text-code)">{command}</span>}
            trailing={status === "denied" ? "Denied" : status === "aborted" ? "Cancelled" : sec != null ? `Timed out (${sec}s)` : "Timed out"}
          />,
        )
      } else {
        const result = splitExitTrailer(b.outputText, b.exitCode)
        out.push(
          <PiTerminalCard
            key={key}
            phrase={bashPhrase(command)}
            command={command}
            status={status}
            exitCode={result.exitCode}
            output={result.output}
            stderr={b.stderr}
            open={density !== "compact" && (open.has(b.id) || density === "detailed")}
            // Running card shows only the last 4 lines inline (stick-to-bottom); full output lives in the terminal pane (§1.8: one expanded view per command).
            tailLines={status === "running" ? 4 : open.has(b.id) ? undefined : 10}
            outputMaxHeight={phone ? 160 : 180}
            wrap={phone}
          />,
        )
      }
    } else if (w === "diff") {
      const path = toolPath(b)
      const patch = b.details?.patch
      const content = typeof b.input?.content === "string" ? b.input.content : undefined
      const edits = patch || content != null ? undefined : editsOf(b)
      if (patch || content != null || edits) {
        out.push(
          <PiDiffCard
            key={key}
            path={path}
            patch={patch}
            content={patch ? undefined : content}
            edits={edits}
            variant={variant}
            defaultOpen={open.has(b.id)}
            failed={status === "failed"}
            cancelled={status === "aborted"}
          />,
        )
      } else {
        // No drawable diff (stopping mid-argument-stream drops partial args so stored arguments are {}): show one line instead of an empty diff card.
        const line = diffLineOf(b, status === "running")
        out.push(
          <PiToolLine
            key={key}
            verb={line.verb}
            detail={line.detail}
            running={status === "running"}
            trailing={status === "failed" ? "Failed" : status === "denied" ? "Denied" : status === "aborted" ? "Cancelled" : undefined}
            trailingTone={status === "failed" ? "error" : "muted"}
          />,
        )
      }
    } else if (w === "other") {
      const name = toolNameOf(b)
      out.push(
        <PiToolLine
          key={key}
          verb={name == null ? "Calling tool" : status === "running" ? `Calling ${name}` : `Called ${name}`}
          detail={otherDetail(b)}
          running={status === "running"}
          trailing={status === "failed" ? "Failed" : status === "denied" ? "Denied" : status === "aborted" ? "Cancelled" : undefined}
          trailingTone={status === "failed" ? "error" : "muted"}
        />,
      )
    }
    // `todo` tool stays out of the transcript (shown in tray "Tasks" pill and task panel).
    i++
  }
  placeSub()
  if (partial) out.push(<PiReceipt key="preview"><PreviewNotice live={item.live} /></PiReceipt>)
  const end = stopReasonText(item.stopReason, item.errorMessage)
  // Turns that errored mid-way and auto-retried do not show "Regenerate": attach only to the final reply of the turn (replyMeta is passed only there).
  const retry = showRetry && replyMeta != null
  if (end)
    out.push(
      end.error ? (
        <PiTurnError key="stop" detail={end.detail} action={retry ? "Regenerate" : null} onAction={retry ? actions?.regenerate : undefined}>
          {end.text}
        </PiTurnError>
      ) : (
        <PiReceipt key="stop">{end.text}</PiReceipt>
      ),
    )
  if (replyMeta != null && (!end?.error || turnHasText)) {
    const el = (
      <PiReplyActions
        key={turnHasText ? "actions" : undefined}
        meta={replyMeta}
        retry={end?.error ? false : showRetry}
        variant={variant}
        item={actions ? item : undefined}
      />
    )
    out.push(
      turnHasText ? (
        el
      ) : (
        <div key="actions" className="[&_[data-cw-id=pi-reply-copy]]:hidden">
          {actions ? (
            <PiTranscriptActionsContext.Provider value={{ ...actions, copyReply: undefined }}>{el}</PiTranscriptActionsContext.Provider>
          ) : (
            el
          )}
        </div>
      ),
    )
  }
  return <LiveReplyBody item={item} scope={scope} beforeAppend={beforeAppend} onRead={onRead}>{out}</LiveReplyBody>
}

function mergeReads(summary: string, reads: number): string {
  // Compact density: merge read calls into the explore row and sum file counts.
  const m = /^(\d+) files?(.*)$/.exec(summary)
  if (m) {
    const total = Number(m[1]) + reads
    return `${total} ${total === 1 ? "file" : "files"}${m[2]}`
  }
  const prefix = tpl`${reads} ${reads === 1 ? "file" : "files"}`
  return summary ? `${prefix}, ${summary}` : prefix
}
