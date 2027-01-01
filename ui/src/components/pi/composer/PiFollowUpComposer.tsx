import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type ComponentProps,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { FileChip, GhostIconButton, MediaImage, RoundIconButton, TextSelector } from "@/components/kit"
import { ChevronDown, Mic, Square, X } from "@/components/kit/icons"
import { usePiFrame } from "@/components/pi/shared/frame"
import { usePiControllableOpen, usePiLayer, usePiStatic } from "@/components/pi/shared/layers"
import { PiSpinner } from "@/components/pi/shared/PiSpinner"
import { hapticImpact, hapticSelection, hapticWarning } from "@/platform/haptics"
import { isVoiceInputSupported, startVoiceRecognition, type VoiceSession } from "@/platform/voice"
import { cn } from "@/lib/utils"
import { composerBlockOf, composerButtonLabel } from "@/pi/model/composerButton"
import { useComposerEnter } from "@/pi/headless/useComposerEnter"
import { PiMenuCloseContext } from "./menuClose"
import { BLOCKED_PLACEHOLDER, FOLLOW_UP_PLACEHOLDER, nextComposerTextOverflow } from "./options"
import { PiCMenu } from "./PiCMenu"
import { PiComposerAssistMenu } from "./PiComposerMenu"
import { ProviderIcon } from "./ProviderIcon"
import type { CImage, SlashGroup, SlashRow } from "./types"
import { C_SECONDARY, inputText, SEND_MUTED_STILL, TOUCH_44_BOX, TOUCH_44_SELECTOR, type CVariant } from "./styles"
import { inlineMentionRanges } from "./mentionInline"
import { useComposerAssist } from "./useComposerAssist"
import { t, tpl } from "../../../i18n/index.ts"

export type { PiComposerButton } from "@/pi/model/composerButton"

/** Backing pill for inline @ mentions (text is drawn by the textarea above, this layer only draws the bg; 2px outward via box-shadow without shifting glyphs) */
const MENTION_PILL = "rounded-[4px] bg-(--cw-link-chip-bg) text-transparent shadow-[0_0_0_2px_var(--cw-link-chip-bg)] [box-decoration-break:clone]"

/**
 * Override TextSelector label segments (model name, "· thinking level") to readable gray (the two spans set their own color, overriding the button's kit secondary color);
 * because they set their own color, kit's "darker on hover/open" can't reach them, so mirror kit secondary here (--cw-text-2).
 */
const C_SECONDARY_LABEL = cn(
  "[&>[data-slot=text-selector-label]]:text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))] [&>[data-slot=text-selector-detail]]:text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]",
  "hover:[&>[data-slot^=text-selector-]]:text-(--cw-text-2) [&:is([data-state=open],[data-open],[data-forced=hover],[data-forced=pressed])>[data-slot^=text-selector-]]:text-(--cw-text-2)",
)

/**
 * Mobile mention chip tap target (section 4.4 >= 44, N8): visual height ~25, ::after height 44 aligned to the chip's bottom edge, expanding ~19 upward only (between top padding 12 and row above);
 * never expands downward so it won't overlap image badges or the input below (P6 checklist E12, option b: 8px gap between adjacent targets, design section 4.4).
 * Chips narrower than 44 are centered horizontally up to 44.
 * ::after uses -z-10 beneath all chips in the isolated chip row: when wrapped onto multiple lines, expansion occupies only inter-row whitespace.
 */
const CHIP_TOUCH_44 =
  "relative after:absolute after:left-1/2 after:bottom-0 after:-z-10 after:h-11 after:w-full after:min-w-11 after:-translate-x-1/2 after:content-['']"

/** Composer state machine S0-S7 (design section 1.6; composerMachine.ts in product) */
export type PiComposerState = "S0" | "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7"

/** Max input height (ComposerCard.tsx INPUT_MAX_HEIGHT_PHONE / INPUT_MAX_HEIGHT); scrolls inside beyond this */
const INPUT_MAX_PHONE = 132
const INPUT_MAX_DESKTOP = 200
const NATIVE_AUTO_SIZE = typeof CSS !== "undefined" && CSS.supports("field-sizing", "content")
/** Max slash / @ menu height: 288 inside visual viewport with mobile keyboard open, 360 on desktop (design slash-menu) */
const ASSIST_MAX_PHONE = 288
const ASSIST_MAX_DESKTOP = 360
/** Gap between composer top edge and popover bottom edge (mb-2 on menu anchor) */
const MENU_GAP = 8
/** Enter animation for popovers above the input: matches Radix menus (pi-overlay-in in motion.css; disabled globally under reduced motion) */
const MENU_ENTER = "animate-[pi-overlay-in_var(--pi-motion-in)_var(--pi-ease-out)_both]"
/** Don't steal focus from the input on press (mobile: keep keyboard open, design section 4.2 items 6-7) */
const keepFocus = (event: { preventDefault(): void }) => event.preventDefault()
/** Inside keyboard popovers, only non-input elements keep focus on the composer; embedded search inputs still focus normally */
const keepPopoverFocus = (event: { target: EventTarget | null; preventDefault(): void }) => {
  if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true']")) return
  event.preventDefault()
}
/** Delay before swapping the ↑ arrow in the black circle button to a spinner while waiting for ack (same threshold as "Sending..." below, so fast sends don't flash) */
const SENDING_SPINNER_DELAY = 200

/** Returns true only after `on` stays true for more than `ms` */
function useLate(on: boolean, ms: number): boolean {
  const [late, setLate] = useState(false)
  useEffect(() => {
    if (!on) return
    const timer = window.setTimeout(() => setLate(true), ms)
    return () => {
      window.clearTimeout(timer)
      setLate(false)
    }
  }, [on, ms])
  return on && late
}
/** Mobile topbar content height (fallback when unmeasurable: safe area + 52 = stage 99) */
const PHONE_TOPBAR_H = 52

/**
 * Available height for popovers above the mobile composer (P6.3, design section 4.2 item 7: bounded to 99...(visual viewport height - dock - 8)):
 * from topbar bottom edge to composer top edge - 8. Remeasures on visual viewport changes (keyboard, visualViewport resize/scroll via frame) or composer growth.
 * When the keyboard opens after the menu, the composer moves up without resizing so ResizeObserver won't fire -- listen to viewport directly while active.
 * The mobile topbar isn't necessarily inside the composer's [data-pi-shell], so query the full document.
 * Returns null when inactive (no popover open).
 */
function useMenuRoom(rootRef: RefObject<HTMLDivElement | null>, active: boolean): number | null {
  const frame = usePiFrame()
  const [room, setRoom] = useState<number | null>(null)
  const { vvHeight, vvOffsetTop, safeTop, keyboardOpen } = frame
  useLayoutEffect(() => {
    const el = rootRef.current
    if (!active || !el) {
      setRoom(null)
      return
    }
    const measure = () => {
      const bar = document.querySelector("[data-pi-topbar]")
      const limit = bar ? bar.getBoundingClientRect().bottom : (window.visualViewport?.offsetTop ?? vvOffsetTop) + safeTop + PHONE_TOPBAR_H
      const next = Math.max(0, Math.floor(el.getBoundingClientRect().top - MENU_GAP - limit))
      setRoom((prev) => (prev === next ? prev : next))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    const vv = window.visualViewport
    window.addEventListener("resize", measure)
    vv?.addEventListener("resize", measure)
    vv?.addEventListener("scroll", measure)
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", measure)
      vv?.removeEventListener("resize", measure)
      vv?.removeEventListener("scroll", measure)
    }
  }, [rootRef, active, vvHeight, vvOffsetTop, safeTop, keyboardOpen])
  return room
}

/**
 * + / model menu while the mobile keyboard is open (P6.3, design section 4.2 item 7): popover above the input (width = composer width), not a sheet --
 * a sheet would be covered by the keyboard or dismiss it on open. Pressing anywhere inside won't steal focus (keyboard stays open);
 * clicking outside the popover and + / model button closes it (registered as a menu layer so Esc closes it when layered Esc is active).
 * Content (PiAttachMenu bare, mobile PiModelMenu) closes via PiMenuCloseContext on selection.
 */
function KeyboardMenu({ kind, maxHeight, onClose, children }: { kind: "plus" | "model"; maxHeight: number | null; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const close = useRef(onClose)
  useLayoutEffect(() => {
    close.current = onClose
  })
  usePiLayer(true, "menu", () => close.current())
  useEffect(() => {
    const onDown = (event: PointerEvent) => {
      const target = event.target as Element | null
      if (
        !target ||
        ref.current?.contains(target) ||
        target.closest('[data-cw-id="pi-composer-plus"],[data-cw-id="pi-composer-model"],[data-pi-sheet-card],[data-pi-overlay-layer]')
      ) {
        return
      }
      close.current()
    }
    document.addEventListener("pointerdown", onDown, true)
    return () => document.removeEventListener("pointerdown", onDown, true)
  }, [])
  return (
    <div data-slot="pi-composer-menu-anchor" className={cn("absolute inset-x-0 bottom-full z-(--cw-pi-z-popover) mb-2", MENU_ENTER)}>
      <div
        ref={ref}
        data-pi-composer-popover={kind}
        className="overflow-y-auto overscroll-contain rounded-[12px] bg-(--cw-surface) p-2 shadow-(--cw-shadow-menu) [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        style={maxHeight != null ? { maxHeight } : undefined}
        onPointerDown={keepPopoverFocus}
        onMouseDown={keepPopoverFocus}
      >
        <PiMenuCloseContext.Provider value={() => close.current()}>{children}</PiMenuCloseContext.Provider>
      </div>
    </div>
  )
}

export interface PiFollowUpComposerProps extends Omit<ComponentProps<"div">, "children"> {
  variant: CVariant
  state: PiComposerState
  draft?: string
  images?: CImage[]
  /** @ mentioned paths (shown as filename chips in the box) */
  mentions?: string[]
  model: { name: string; thinking: string; provider?: string; modelId?: string }
  /** Two-layer layout (focused or multiline); auto-enables on draft newline, images, or mentions */
  layered?: boolean
  placeholder?: string
  /** Static caret at end of text (focused state) */
  caret?: boolean
  /** Model menu open (static: selector appears open; interactive: controlled state with onModelOpenChange) */
  modelOpen?: boolean
  /** + menu open (static: + appears pressed; interactive: controlled state with onPlusOpenChange) */
  plusOpen?: boolean
  /** Replace model selector (e.g. wrapped in a menu trigger externally) */
  modelSlot?: ReactNode
  /** Trailing helper button such as dictation (P4 interactive; zero DOM change when omitted) */
  voiceSlot?: ReactNode
  voiceLanguage?: string
  /** v1.2 (D-08): answerable approval card waiting for response (see PiComposerDock.blockedBy) */
  blockedBy?: "approval" | null
  /** v1.2 (D-02): reason shown when keyboard is open; placed on the first line of the upper layer (13px, secondary, single-line truncate, above mention chips) */
  topNote?: string
  /* ---------- P4 interactive (ignored in static mode) ---------- */
  /** true = static mode (gallery screenshot, pixel-identical to frozen version); defaults to PiStaticContext (gallery stage = true, #/play and product = false) */
  static?: boolean
  /** Draft setter (controlled when provided: input value = draft; otherwise manages internal state) */
  onDraftChange?: (draft: string) => void
  /** Send: desktop Enter (⇧Enter newline) or black circle button; mobile uses black circle button only (design section 4.2 item 8) */
  sendBlocked?: boolean
  onSend?: () => void
  /** Stop generation: black circle stop (S3) or bare stop icon (S4) */
  onStop?: () => void
  /** Content of + menu: desktop renders inside anchored PiMenu (PiAttachMenu); mobile with keyboard open renders in popover above input (PiAttachMenu phone bare) */
  plusMenu?: ReactNode
  onPlusOpenChange?: (open: boolean) => void
  /** Content of model menu (PiModelMenu): anchored menu on desktop; popover above input when mobile keyboard is open */
  modelMenu?: ReactNode
  onModelOpenChange?: (open: boolean) => void
  /**
   * When true, container opens a bottom PiSheet for + / model (mobile keyboard closed, design section 4.2 item 7) and this only fires on...OpenChange; defaults to phone.
   * Passing false on mobile (keyboard open) renders + / model as a popover above the input (plusMenu / modelMenu) without stealing focus.
   */
  menusAsSheet?: boolean
  /** Slash menu: browse groups for empty query; omitted = disabled */
  slashGroups?: SlashGroup[]
  /** Select a slash command; omitted = fills "/command " into the input */
  onSlashCommand?: (row: SlashRow) => void
  /** @ candidate pool (files seen in this session); omitted = disabled */
  mentionPool?: readonly string[]
  /** Update mentions (select @ candidate or backspace last chip on empty input); manages internal state if omitted */
  onMentionsChange?: (paths: string[]) => void
  /** Click remove button on mention chip (or backspace to delete mention); falls back to onMentionsChange if omitted */
  onRemoveMention?: (path: string) => void
  /** Remove pending image at index i */
  onRemoveImage?: (index: number) => void
  /** Import pasted screenshots or dropped files (images, text/code files, etc.) */
  onImportFiles?: (files: readonly File[]) => void
  /** Optional callback for files dropped on the input (used by direct callers; defaults to onImportFiles) */
  onDropFiles?: (files: FileList | File[]) => void
  /** Compat for other callers: invokes onAddFiles on drop/paste when only onAddFiles is supplied */
  onAddFiles?: (files: FileList) => void
  /**
   * P5 desktop ↑ / ↓ prompt history (design K04): fires only on desktop, outside IME composition, no modifiers, input editable (not S7 or approval-readonly),
   * and when slash / @ menu didn't intercept; return true = draft replaced (suppresses default caret move and puts caret at end). Never fires on mobile.
   */
  onHistoryKey?: (key: { direction: "older" | "newer"; value: string; selectionStart: number | null; selectionEnd: number | null }) => boolean
}

/** Static caret: 1px vertical bar following end of text */
function Caret() {
  return <span aria-hidden data-slot="pi-composer-caret" className="ml-px inline-block h-[1.1em] w-px bg-(--cw-text) align-[-0.18em]" />
}

const INTERACTIVE_TARGET = "button, a, input, textarea, select, [role='option'], [role='menuitem'], [contenteditable='true']"

/**
 * Follow-up composer (design section 1.6): single-line pill when idle, expands to two layers when focused or multiline.
 * Fixed inner slots: left +, then "model · thinking ∨", right black circle button (plus bare stop icon on its left in S4).
 * Visual sizes: desktop single 46 / two-layer >= 98, circle 26; mobile single 52 / two-layer >= 92, circle 40 (tap 48), + 32 (tap 44).
 * 20px radius in two-layer mode is inferred (Cursor frames only show single-line pill and empty-state box).
 * Black circle state and label follow composerBlockOf (pi/model/composerButton.ts): "Send / Stop / Send (disabled)" (section 4.7).
 *
 * P4 interactive (non-static): real textarea (data-cw-id="pi-composer-input", 16px on mobile, Enter for newline);
 * expands to two layers on focus (children carry keys so textarea isn't remounted and keeps focus/caret);
 * slash / @ menu attaches to the textarea (useComposerAssist); + / model are anchored menus on desktop (PiCMenu) and sheets via container on mobile.
 * P6.3 (design section 4.2 item 7): with mobile keyboard open, + / model render as a popover above the input (KeyboardMenu), same spot as slash / @ menu;
 * all popovers are bounded between topbar bottom and composer top - 8 (useMenuRoom). Tap targets tighten to match neighbor gaps (TOUCH_44_BOX / SELECTOR, checklist E12).
 */
export function PiFollowUpComposer({
  variant,
  state,
  draft = "",
  images = [],
  mentions = [],
  model,
  layered,
  placeholder,
  caret,
  modelOpen,
  plusOpen,
  modelSlot,
  voiceSlot,
  voiceLanguage,
  blockedBy,
  topNote,
  static: staticProp,
  onDraftChange,
  sendBlocked,
  onSend,
  onStop,
  plusMenu,
  onPlusOpenChange,
  modelMenu,
  onModelOpenChange,
  menusAsSheet,
  slashGroups,
  onSlashCommand,
  mentionPool,
  onMentionsChange,
  onRemoveMention,
  onRemoveImage,
  onImportFiles,
  onDropFiles,
  onAddFiles,
  onHistoryKey,
  className,
  ...rest
}: PiFollowUpComposerProps) {
  const isStatic = usePiStatic(staticProp)
  const phone = variant === "phone"
  const sheetMenus = menusAsSheet ?? phone

  /* ---------- Draft, caret, mentions (interactive: controlled or local; static: read-only props) ---------- */
  const [innerDraft, setInnerDraft] = useState(draft)
  const value = isStatic || onDraftChange ? draft : innerDraft
  const [innerMentions, setInnerMentions] = useState(mentions)
  const mentionList = isStatic || onMentionsChange ? mentions : innerMentions
  const setMentions = (next: string[]) => (onMentionsChange ? onMentionsChange(next) : setInnerMentions(next))
  const removeMention = (path: string) => {
    if (onRemoveMention) onRemoveMention(path)
    else setMentions(mentionList.filter((p) => p !== path))
  }
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [caretAt, setCaretAt] = useState(value.length)
  const pendingCaret = useRef<number | null>(null)
  const setDraftValue = (next: string, nextCaret: number) => {
    if (onDraftChange) onDraftChange(next)
    else setInnerDraft(next)
    setCaretAt(nextCaret)
    pendingCaret.current = nextCaret
  }
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el || pendingCaret.current == null) return
    const at = Math.min(pendingCaret.current, el.value.length)
    pendingCaret.current = null
    el.setSelectionRange(at, at)
  })

  const hasContent = value.trim().length > 0 || images.length > 0
  const disabled = state === "S7"
  // v1.2 D-08: approval block is not S7. Input is read-only (draft kept), + / / / @ disabled; stop is unaffected
  const blocked = blockedBy === "approval"
  const block = composerBlockOf(state, blockedBy ?? null, hasContent)
  const btn = block.button
  const canSend = btn.variant === "send" && !btn.disabled && !sendBlocked
  // S2 sending (awaiting ack): interactive spins only after delay threshold; static (gallery) spins immediately
  const sending = btn.variant === "send" && btn.disabled
  const sendingLate = useLate(!isStatic && sending, SENDING_SPINNER_DELAY)
  const spinning = sending && (isStatic || sendingLate)
  const hint = blocked ? BLOCKED_PLACEHOLDER : (placeholder ?? FOLLOW_UP_PLACEHOLDER)
  // Non-default short placeholders (section 1.6 "Queue while busy", "Input disabled", "Load on send") use readable gray (section 4.6)
  const reasonHint = !value && hint !== FOLLOW_UP_PLACEHOLDER
  // Mobile S7 and approval block: input unavailable so model selector is useless; hide it and keep pill single-line (section 1.6)
  const hideModel = phone && block.hideModelOnPhone && modelSlot == null
  const hintColor = reasonHint ? C_SECONDARY : "text-(--cw-text-4)"

  /* ---------- Menus ---------- */
  const [plusIsOpen, setPlusOpen] = usePiControllableOpen(isStatic ? undefined : plusOpen, onPlusOpenChange)
  const [modelIsOpen, setModelOpen] = usePiControllableOpen(isStatic ? undefined : modelOpen, onModelOpenChange)
  const plusPressed = (isStatic ? plusOpen : plusIsOpen) && !blocked
  const modelPressed = isStatic ? modelOpen : modelIsOpen
  const assist = useComposerAssist({
    enabled: !isStatic && block.menusEnabled,
    phone,
    draft: value,
    caret: Math.min(caretAt, value.length),
    setDraft: setDraftValue,
    slashGroups,
    onSlashCommand,
    mentionPool,
    mentions: mentionList,
    addMention: (path) => setMentions([...mentionList, path]),
  })
  // Inline @ mentions: transparent mirror layer beneath textarea draws pills only under mentions; scrolls in sync with textarea
  const inlineMentions = useMemo(() => (isStatic ? [] : inlineMentionRanges(value, mentionPool ?? [])), [isStatic, value, mentionPool])
  const pillsRef = useRef<HTMLDivElement>(null)
  const syncPills = () => {
    const el = inputRef.current
    const under = pillsRef.current
    if (!el || !under) return
    under.scrollTop = el.scrollTop
    under.scrollLeft = el.scrollLeft
  }
  // P6.3 (design section 4.2 item 7): with mobile keyboard open (menusAsSheet false), + / model render as a popover above input (KeyboardMenu) without stealing focus;
  // when keyboard closes, return to container sheet. Desktop stays anchored menu (PiCMenu).
  const popoverMenus = !isStatic && phone && !sheetMenus
  const plusPopover = popoverMenus && !assist.open && plusIsOpen && plusMenu != null && !disabled && !blocked
  const modelPopover = popoverMenus && !assist.open && !plusPopover && modelIsOpen && modelMenu != null && !disabled && !hideModel
  // When keyboard closes (popover -> sheet) or slash / @ menu opens while keyboard is open (same slot): close only + / model popovers that were actually open (never sheets)
  const lastMode = useRef({ popover: popoverMenus, assist: assist.open, plusPopover, modelPopover })
  useEffect(() => {
    const was = lastMode.current
    lastMode.current = { popover: popoverMenus, assist: assist.open, plusPopover, modelPopover }
    const leftPopover = was.popover && !popoverMenus
    const assistOpened = popoverMenus && assist.open && !was.assist
    if (!leftPopover && !assistOpened) return
    if (was.plusPopover && plusIsOpen) setPlusOpen(false)
    if (was.modelPopover && modelIsOpen) setModelOpen(false)
  }, [popoverMenus, assist.open, plusPopover, modelPopover, plusIsOpen, modelIsOpen, setPlusOpen, setModelOpen])

  /* ---------- Overflow to two layers (standalone single-line probe + IME / hysteresis anti-jitter) ---------- */
  const rootRef = useRef<HTMLDivElement>(null)
  // Available height for popovers above mobile composer (slash / @, + / model with keyboard open): topbar bottom to composer top - 8
  const menuRoom = useMenuRoom(rootRef, !isStatic && phone && (assist.open || plusPopover || modelPopover))
  const measureRef = useRef<HTMLSpanElement>(null)
  const composingRef = useRef(false)
  const singleControlsReserveRef = useRef(260)
  const [textOverflow, setTextOverflow] = useState(false)
  const multiline = value.includes("\n")
  const probeText = multiline ? null : value
  const contentTwoLayer = multiline || images.length > 0 || mentionList.length > 0
  // Mobile stays two-layer (same as Cursor mobile): on 390px, a single-line pill with "model · thinking" leaves room for only two chars of placeholder;
  // only S7 / approval block (model selector hidden, empty bottom row) stays single-line.
  // Desktop expands to two layers only when text overflows single-line width, contains newlines, or has attachments/mentions -- focusing alone never expands.
  const twoLayer = (phone && !hideModel) || layered || contentTwoLayer || (!isStatic && textOverflow)
  const valueRef = useRef(value)
  const twoLayerRef = useRef(twoLayer)
  useLayoutEffect(() => {
    valueRef.current = value
    twoLayerRef.current = twoLayer
  }, [value, twoLayer])
  useLayoutEffect(syncPills, [inlineMentions.length, twoLayer, value])

  // Observe a stable set of nodes across keystrokes. Snapshot both the DOM
  // and the committed draft before queuing the state updater.
  const syncOverflow = useCallback(() => {
    if (isStatic || phone) return
    const root = rootRef.current
    const el = inputRef.current
    const probe = measureRef.current
    if (!root || !el || !probe) {
      setTextOverflow(false)
      return
    }
    // A multi-line draft is already expanded. Keep that state while the
    // first single-line measurement after deleting a newline is pending.
    const text = valueRef.current
    if (!text || text.includes("\n")) {
      setTextOverflow(!!text)
      return
    }
    const single = !twoLayerRef.current
    const rootWidth = root.clientWidth
    if (single && rootWidth > 0 && el.clientWidth > 0) {
      singleControlsReserveRef.current = rootWidth - el.clientWidth
    }
    const singleSlotWidth =
      single && el.clientWidth > 0
        ? el.clientWidth
        : Math.max(80, rootWidth - singleControlsReserveRef.current)
    const textWidth = probe.scrollWidth
    const composing = composingRef.current
    setTextOverflow((prev) =>
      nextComposerTextOverflow({ prev, value: text, textWidth, singleSlotWidth, composing }),
    )
  }, [isStatic, phone])

  useLayoutEffect(() => {
    // Both empty and multi-line drafts keep the probe empty, so changing
    // between them need not produce a resize event.
    if (typeof ResizeObserver === "undefined" || !probeText) syncOverflow()
  }, [syncOverflow, probeText, twoLayer, model.name, model.thinking, btn.ghostStop])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (isStatic || phone || !root || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => {
      syncOverflow()
      const el = inputRef.current
      if (!NATIVE_AUTO_SIZE && el && twoLayerRef.current) {
        const prevScroll = el.scrollTop
        el.style.height = ""
        el.style.height = `${el.scrollHeight}px`
        if (prevScroll) el.scrollTop = prevScroll
      }
    })
    ro.observe(root)
    if (measureRef.current) ro.observe(measureRef.current)
    if (inputRef.current) ro.observe(inputRef.current)
    return () => ro.disconnect()
  }, [isStatic, phone, syncOverflow])

  // Desktop + / model anchored menus float MENU_GAP above the box top like slash / @ menus instead of overlapping border or input:
  // Radix measures sideOffset from the trigger, so add the trigger-top to box-top distance (in two-layer mode the trigger is in the lower row).
  const [triggerDrop, setTriggerDrop] = useState(0)
  const anchoredOpen = !isStatic && !sheetMenus && !popoverMenus && (plusIsOpen || modelIsOpen)
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!anchoredOpen || !root) return
    const trigger = root.querySelector<HTMLElement>(plusIsOpen ? '[data-cw-id="pi-composer-plus"]' : '[data-cw-id="pi-composer-model"]')
    if (!trigger) return
    const next = Math.max(0, Math.round(trigger.getBoundingClientRect().top - root.getBoundingClientRect().top))
    setTriggerDrop((prev) => (prev === next ? prev : next))
  }, [anchoredOpen, plusIsOpen, twoLayer])

  // Two-layer mode auto-grows with content (max 132 / 200, scrolls inside beyond that); single-line mode stays one row
  useLayoutEffect(() => {
    const el = inputRef.current
    if (isStatic || !el || NATIVE_AUTO_SIZE) return
    const prevScroll = el.scrollTop
    el.style.height = ""
    if (twoLayer) {
      el.style.height = `${el.scrollHeight}px`
      if (prevScroll) el.scrollTop = prevScroll
    }
  }, [isStatic, twoLayer, value])

  const [dragActive, setDragActive] = useState(false)
  const [voiceActive, setVoiceActive] = useState(false)
  const [voiceInterim, setVoiceInterim] = useState("")
  const [voiceLevel, setVoiceLevel] = useState<number | null>(null)
  const [voiceError, setVoiceError] = useState("")
  const voiceSessionRef = useRef<VoiceSession | null>(null)
  const voiceErrorTimerRef = useRef<number | null>(null)
  const voiceSupported = useMemo(() => !isStatic && isVoiceInputSupported(), [isStatic])

  useEffect(() => {
    return () => {
      voiceSessionRef.current?.abort()
      voiceSessionRef.current = null
      if (voiceErrorTimerRef.current !== null) {
        window.clearTimeout(voiceErrorTimerRef.current)
        voiceErrorTimerRef.current = null
      }
    }
  }, [])

  const showVoiceError = (code: string) => {
    const message =
      code === "not-allowed"
        ? t("Microphone permission is off")
        : code === "service-not-allowed"
          ? t("No system speech service installed — configure Cloud STT in Settings › General")
          : code === "no-speech"
            ? t("No speech detected, please try again")
            : t("Voice input is currently unavailable")
    setVoiceError(message)
    hapticWarning()
    if (voiceErrorTimerRef.current !== null) window.clearTimeout(voiceErrorTimerRef.current)
    voiceErrorTimerRef.current = window.setTimeout(() => {
      setVoiceError("")
      voiceErrorTimerRef.current = null
    }, 3500)
  }

  const toggleVoice = () => {
    if (voiceActive) {
      voiceSessionRef.current?.stop()
      voiceSessionRef.current = null
      setVoiceActive(false)
      setVoiceInterim("")
      setVoiceLevel(null)
      hapticSelection()
      return
    }
    setVoiceError("")
    hapticImpact("light")
    const session = startVoiceRecognition({
      lang: voiceLanguage,
      onInterim: (interim) => setVoiceInterim(interim),
      onLevel: (level) => setVoiceLevel(Math.max(0, Math.min(1, level))),
      onError: (code) => showVoiceError(code),
      onFinal: (spoken) => {
        const base = valueRef.current
        const sep = base && !/\s$/.test(base) ? " " : ""
        const next = `${base}${sep}${spoken}`
        setDraftValue(next, next.length)
      },
      onEnd: () => {
        voiceSessionRef.current = null
        setVoiceActive(false)
        setVoiceInterim("")
        setVoiceLevel(null)
      },
    })
    if (session) {
      voiceSessionRef.current = session
      setVoiceActive(true)
    }
  }

  const rootInteractive = isStatic
    ? {}
    : {
        ref: rootRef,
        // Clicking blank area inside the box focuses the textarea
        onMouseDown: (event: MouseEvent<HTMLDivElement>) => {
          if ((event.target as HTMLElement).closest(INTERACTIVE_TARGET)) return
          event.preventDefault()
          inputRef.current?.focus()
        },
        onDragEnter: (event: DragEvent<HTMLDivElement>) => {
          const hasFiles = Boolean(event.dataTransfer?.types?.includes("Files")) || Boolean(event.dataTransfer?.files?.length)
          if (!hasFiles || disabled || blocked || (!onDropFiles && !onImportFiles && !onAddFiles)) return
          event.preventDefault()
          setDragActive(true)
        },
        onDragLeave: (event: DragEvent<HTMLDivElement>) => {
          if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
          setDragActive(false)
        },
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          const hasFiles = Boolean(event.dataTransfer?.types?.includes("Files")) || Boolean(event.dataTransfer?.files?.length)
          if (!hasFiles) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) {
            event.dataTransfer.dropEffect = disabled || blocked || (!onDropFiles && !onImportFiles && !onAddFiles) ? "none" : "copy"
          }
          if (!disabled && !blocked && (onDropFiles || onImportFiles || onAddFiles)) setDragActive(true)
        },
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          setDragActive(false)
          const rawFiles = event.dataTransfer?.files
          const hasFiles = (rawFiles?.length ?? 0) > 0 || Boolean(event.dataTransfer?.types?.includes("Files"))
          if (!hasFiles) return
          event.preventDefault()
          event.stopPropagation()
          if (disabled || blocked || !rawFiles?.length) return
          hapticImpact("light")
          const files = Array.from(rawFiles)
          if (onDropFiles) onDropFiles(files)
          else if (onImportFiles) onImportFiles(files)
          else if (onAddFiles) onAddFiles(rawFiles)
        },
      }

  /* ---------- Parts ---------- */
  // Popover mode (mobile keyboard open): pressing + / model keeps input focus and keyboard open (same as black circle button); clicking toggles popover
  const keepInputFocus = popoverMenus ? { onPointerDown: keepFocus, onMouseDown: keepFocus } : {}
  const plusButton = (
    <RoundIconButton
      variant="plus"
      data-cw-id="pi-composer-plus"
      aria-label={t("Add an image, file, or command")}
      aria-haspopup={!isStatic && sheetMenus ? "dialog" : "menu"}
      aria-expanded={plusPressed ? true : false}
      disabled={disabled || blocked}
      forced={plusPressed ? "pressed" : undefined}
      size={phone ? 32 : "md"}
      className={cn(phone && TOUCH_44_BOX, phone && "[&>svg]:size-[18px]")}
      onClick={!isStatic && (sheetMenus || popoverMenus || plusMenu == null) ? () => setPlusOpen(!plusIsOpen) : undefined}
      {...keepInputFocus}
    />
  )
  const plus =
    !isStatic && !sheetMenus && !popoverMenus && plusMenu != null && !disabled && !blocked ? (
      <PiCMenu trigger={plusButton} open={plusIsOpen} onOpenChange={setPlusOpen} side="top" align="start" sideOffset={triggerDrop + MENU_GAP}>
        {plusMenu}
      </PiCMenu>
    ) : (
      plusButton
    )
  const phoneControls = (
    <button
      type="button"
      data-cw-id="pi-composer-model"
      aria-label={model.thinking ? tpl`Model ${model.name}, reasoning level ${model.thinking}, switch model` : tpl`Model ${model.name}, switch model`}
      title={model.thinking ? `${model.name} · ${model.thinking}` : model.name}
      aria-haspopup={!isStatic && sheetMenus ? "dialog" : "menu"}
      aria-expanded={modelPressed ? true : false}
      data-open={modelPressed ? "" : undefined}
      disabled={disabled}
      className={cn(
        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-(--cw-chip-bg) pr-2 pl-2 text-(--cw-text) transition-colors",
        twoLayer ? "w-[164px] max-w-[52vw]" : "w-[132px] max-w-[40vw]",
        "active:bg-(--cw-row-hover) disabled:opacity-45",
        TOUCH_44_SELECTOR,
      )}
      onClick={!isStatic && (sheetMenus || popoverMenus || modelMenu == null) ? () => setModelOpen(!modelIsOpen) : undefined}
      {...keepInputFocus}
    >
      <ProviderIcon provider={model.provider} model={model.modelId || model.name} size={16} className="shrink-0" />
      <span
        data-slot="pi-composer-model-label"
        className="min-w-0 flex-1 truncate text-left text-[12.5px] leading-[16px] font-medium text-(--cw-text-2)"
      >
        {model.name}
      </span>
      <ChevronDown aria-hidden size={12} strokeWidth={2} className="shrink-0 text-(--cw-text-3)" />
    </button>
  )
  const selector = phone ? (
    phoneControls
  ) : (
    <TextSelector
      data-cw-id="pi-composer-model"
      tone="secondary"
      size="md"
      icon={<ProviderIcon provider={model.provider} model={model.modelId || model.name} size={14} className="shrink-0" />}
      // P5: omit thinking detail when model doesn't support it (empty thinking). Keep thinking non-shrinking so model name truncates first and level stays visible
      label={model.name}
      detail={model.thinking ? `· ${model.thinking}` : undefined}
      title={model.thinking ? `${model.name} · ${model.thinking}` : model.name}
      aria-label={model.thinking ? tpl`Model ${model.name}, reasoning level ${model.thinking}, switch model` : tpl`Model ${model.name}, switch model`}
      aria-haspopup={!isStatic && sheetMenus ? "dialog" : "menu"}
      aria-expanded={modelPressed ? true : false}
      open={modelPressed}
      disabled={disabled}
      // C6: model name is the sole visible cue for the active model, so use --cw-pi-text-secondary (kit secondary --cw-text-3 is 3.8:1)
      className={cn("min-w-0 max-w-[240px]", C_SECONDARY_LABEL)}
      onClick={!isStatic && (sheetMenus || popoverMenus || modelMenu == null) ? () => setModelOpen(!modelIsOpen) : undefined}
      {...keepInputFocus}
    />
  )
  const modelNode = hideModel
    ? null
    : (modelSlot ??
      (!isStatic && !sheetMenus && !popoverMenus && modelMenu != null && !disabled ? (
        <PiCMenu trigger={selector} open={modelIsOpen} onOpenChange={setModelOpen} side="top" align="end" sideOffset={triggerDrop + MENU_GAP}>
          {modelMenu}
        </PiCMenu>
      ) : (
        selector
      )))
  const ghostStop = btn.ghostStop ? (
    <GhostIconButton
      data-cw-id="pi-composer-ghost-stop"
      label={t("Stop generating")}
      icon={<Square />}
      className={cn(phone && cn(TOUCH_44_BOX, "size-8 [&>svg]:size-5"))}
      onClick={isStatic ? undefined : onStop}
    />
  ) : null
  const action = (
    <RoundIconButton
      variant={btn.variant}
      data-cw-id={`pi-composer-${btn.variant}`}
      aria-label={composerButtonLabel(btn)}
      disabled={(btn.disabled && btn.variant !== "send-muted") || (!!sendBlocked && btn.variant === "send")}
      aria-disabled={btn.disabled || (!!sendBlocked && btn.variant === "send") || undefined}
      size={phone ? 40 : "md"}
      icon={spinning ? <PiSpinner size={phone ? 16 : 12} strokeWidth={phone ? 2 : 1.75} label={t("Sending")} className="text-(--cw-primary-fg)" /> : undefined}
      className={cn(
        btn.variant === "send-muted" && SEND_MUTED_STILL,
        // Keep black circle opaque while spinning: it means "sending", not "disabled"; hover doesn't recolor either
        spinning && "disabled:opacity-100 disabled:hover:bg-(--cw-primary)",
        phone && "relative after:absolute after:inset-[-4px] after:content-['']",
        phone && btn.variant !== "stop" && "[&>svg]:size-[18px]",
        phone && btn.variant === "stop" && "[&>span]:size-[12px] [&>span]:rounded-[3px]",
      )}
      {...(isStatic
        ? {}
        : {
            // Tapping send must not steal input focus (mobile: keep keyboard open, design section 4.2 item 6)
            onPointerDown: (event: { preventDefault(): void }) => event.preventDefault(),
            onClick: () => {
              hapticImpact("light")
              if (btn.variant === "stop") onStop?.()
              else if (canSend) onSend?.()
            },
          })}
    />
  )

  // Send key preference (Enter / Ctrl+Enter): same decision as settings v2 prefs.sendKey;
  // caret is restored by this component's pendingCaret, so restoreCaret=false.
  const onComposerEnter = useComposerEnter({
    value,
    setValue: (next, caret) => setDraftValue(next, caret),
    send: () => onSend?.(),
    canSend,
    mobile: phone,
    disabled,
    readOnly: blocked,
    restoreCaret: false,
  })

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (assist.onKeyDown(event)) return
    if (onComposerEnter(event)) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
    const el = event.currentTarget
    // K04 desktop ↑ / ↓ prompt history: container decides whether to intercept (caret on first/last line) via chat/promptHistory.ts; move caret to end on swap
    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && plain && !phone && onHistoryKey && !disabled && !blocked) {
      const handled = onHistoryKey({
        direction: event.key === "ArrowUp" ? "older" : "newer",
        value: el.value,
        selectionStart: el.selectionStart,
        selectionEnd: el.selectionEnd,
      })
      if (handled) {
        event.preventDefault()
        setCaretAt(Number.MAX_SAFE_INTEGER)
        pendingCaret.current = Number.MAX_SAFE_INTEGER
        return
      }
    }
    // Backspace at start of empty input removes the last mention chip
    if (event.key === "Backspace" && plain && mentionList.length > 0 && el.selectionStart === 0 && el.selectionEnd === 0) {
      event.preventDefault()
      removeMention(mentionList[mentionList.length - 1]!)
    }
  }

  const text = isStatic ? (
    <div
      role="textbox"
      aria-multiline={twoLayer}
      aria-label={hint}
      aria-disabled={disabled || undefined}
      aria-readonly={blocked || undefined}
      data-cw-id="pi-composer-input"
      className={cn(
        "min-w-0 break-words whitespace-pre-wrap",
        inputText(variant),
        draft ? "text-(--cw-text)" : hintColor,
        // Single-line pill: truncate normal placeholders; mobile S7 reason placeholder wraps up to 2 lines (pill grows with it)
        !twoLayer && (hideModel && reasonHint ? "line-clamp-2" : "truncate whitespace-nowrap"),
        // Input max height (INPUT_MAX_HEIGHT: mobile 132, desktop 200) applies to text only; mention chips and thumbnails excluded
        twoLayer && (phone ? "max-h-[132px]" : "max-h-[200px]"),
        twoLayer && "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
      )}
    >
      {draft || (caret ? null : hint)}
      {caret && <Caret />}
      {!draft && caret && <span className={hintColor}>{hint}</span>}
    </div>
  ) : (
    <div data-slot="pi-composer-field" className="relative min-w-0">
      {inlineMentions.length > 0 && (
        <div
          ref={pillsRef}
          aria-hidden
          data-slot="pi-composer-mention-pills"
          className={cn(
            "pointer-events-none absolute inset-0 overflow-hidden text-transparent",
            inputText(variant),
            // Match textarea wrapping: soft wrap in two-layer; single-line unwraps with 11px top/bottom padding (negative margin on input aligns layers)
            twoLayer ? "break-words whitespace-pre-wrap" : "py-[11px] whitespace-pre",
          )}
        >
          {inlineMentions.map((r, i) => (
            <Fragment key={r.start}>
              {value.slice(i === 0 ? 0 : inlineMentions[i - 1]!.end, r.start)}
              <mark className={MENTION_PILL}>{value.slice(r.start, r.end)}</mark>
            </Fragment>
          ))}
          {value.slice(inlineMentions[inlineMentions.length - 1]!.end)}
          {value.endsWith("\n") ? "\u200b" : null}
        </div>
      )}
      <textarea
        ref={inputRef}
        data-cw-id="pi-composer-input"
        rows={1}
        wrap={twoLayer ? "soft" : "off"}
        value={value}
        placeholder={hint}
        aria-label={hint}
        readOnly={blocked}
        aria-readonly={blocked || undefined}
        disabled={disabled}
        enterKeyHint={phone ? "enter" : "send"}
        spellCheck={false}
        onChange={(event) => {
          const el = event.currentTarget
          if (onDraftChange) onDraftChange(el.value)
          else setInnerDraft(el.value)
          setCaretAt(el.selectionStart ?? el.value.length)
        }}
        onSelect={(event) => setCaretAt(event.currentTarget.selectionStart ?? 0)}
        onFocus={(event) => {
          // Draft may have been updated externally (slash command fill, "command..."): sync caret to real input selection on focus
          setCaretAt(event.currentTarget.selectionStart ?? value.length)
        }}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
          syncOverflow()
        }}
        onKeyDown={onKeyDown}
        onPaste={(event: ClipboardEvent<HTMLTextAreaElement>) => {
          if (disabled || blocked || !onImportFiles) return
          const items = event.clipboardData?.items
          if (!items) return
          const files: File[] = []
          for (const item of Array.from(items)) {
            if (item.kind !== "file") continue
            if (item.type && !item.type.startsWith("image/")) continue
            const file = item.getAsFile()
            if (file && (!file.type || file.type.startsWith("image/"))) files.push(file)
          }
          if (files.length === 0) return
          event.preventDefault()
          onImportFiles(files)
        }}
        onScroll={syncPills}
        {...assist.inputAria}
        className={cn(
          // relative: paint above the pill layer (absolute)
          "relative block w-full min-w-0 resize-none border-0 bg-transparent p-0 text-(--cw-text)",
          inputText(variant),
          reasonHint ? "placeholder:text-[color:var(--cw-pi-text-secondary,var(--cw-text-3))]" : "placeholder:text-(--cw-text-4)",
          // Single-line pill input is only one line high (22): add 11px top/bottom padding offset by negative margin for a 44px tap target (section 4.4) without changing pill height or text position
          twoLayer ? "[field-sizing:content] min-h-[1lh] overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" : "-my-[11px] overflow-hidden py-[11px]",
          disabled && "cursor-not-allowed",
        )}
        style={{ maxHeight: twoLayer ? (phone ? INPUT_MAX_PHONE : INPUT_MAX_DESKTOP) : undefined }}
      />
      {!phone && (
        <span aria-hidden="true" className="pointer-events-none invisible absolute top-0 left-0 block h-0 w-0 overflow-hidden">
          <span ref={measureRef} data-slot="pi-composer-measure"
            className={cn("block w-max p-0 whitespace-pre", inputText(variant))}>
            {probeText}
          </span>
        </span>
      )}
    </div>
  )

  // All children carry keys so `top` (containing the textarea) stays mounted across single <-> two-layer switches, preserving focus and caret
  const top = (
    <div
      key="top"
      data-slot={twoLayer ? "pi-composer-top" : undefined}
      className={twoLayer ? "flex min-w-0 flex-col gap-2 px-3.5 pt-3" : "min-w-0 flex-1"}
    >
      {twoLayer && topNote && (
        <div role="status" data-slot="pi-composer-top-note" className={cn("min-w-0 truncate text-[13px] leading-[18px]", C_SECONDARY)}>
          {topNote}
        </div>
      )}
      {twoLayer && mentionList.length > 0 && (
        <div data-slot="pi-composer-mentions" className={cn("flex min-w-0 flex-wrap items-center gap-1.5", phone && "isolate")}>
          {mentionList.map((path) => {
            const name = path.split(/[\\/]/).pop() || path
            if (isStatic || disabled) {
              return (
                <FileChip key={path} tone="blue" title={path} className={cn(phone && cn("text-[13px]", CHIP_TOUCH_44))}>
                  {name}
                </FileChip>
              )
            }
            return (
              <span
                key={path}
                data-slot="pi-composer-mention-chip"
                className={cn(
                  "inline-flex max-w-full items-center gap-0.5 rounded-(--cw-radius-xs) bg-(--cw-link-chip-bg) pr-1",
                  phone && "text-[13px]",
                )}
              >
                <FileChip tone="blue" title={path} className={cn("bg-transparent hover:no-underline", phone && "text-[13px]")}>
                  {name}
                </FileChip>
                <button
                  type="button"
                  aria-label={tpl`Remove ${name}`}
                  className={cn(
                    "inline-flex size-4 shrink-0 items-center justify-center rounded-full text-(--cw-link) opacity-70 hover:bg-(--cw-link)/10 hover:opacity-100",
                    phone && CHIP_TOUCH_44,
                  )}
                  onPointerDown={keepFocus}
                  onMouseDown={keepFocus}
                  onClick={() => removeMention(path)}
                >
                  <X aria-hidden size={10} strokeWidth={2.5} />
                </button>
              </span>
            )
          })}
        </div>
      )}
      {twoLayer && images.length > 0 && (
        <div data-slot="pi-composer-images" className="flex min-w-0 items-center gap-2">
          {images.map((img, i) => (
            <div key={i} className="relative size-12 shrink-0">
              <MediaImage
                placeholder="screenshot"
                aria-label={tpl`Queued image ${i + 1} (${img.mimeType.replace("image/", "")})`}
                className="m-0 size-12 aspect-auto rounded-[10px] border-(--cw-border)"
              >
                {/* P5: render thumbnail when real pixels exist; use placeholder otherwise (gallery screens, fixtures) */}
                {img.src ? <img src={img.src} alt="" className="absolute inset-0 size-full object-cover" /> : undefined}
              </MediaImage>
              <button
                type="button"
                aria-label={t("Remove this image")}
                className={cn(
                  "absolute inline-flex size-[18px] items-center justify-center rounded-full bg-(--cw-primary) text-(--cw-primary-fg) shadow-(--cw-shadow-float)",
                  // Desktop matches frozen layout overlapping top by 6. Mobile (P6 checklist E12, option b): badge sits inside top-right corner instead of sticking out
                  // (previously only 2px from mention chip row above); 44x44 tap target expands left/down only so it never enters the chip row.
                  // Cannot use TOUCH_44 because its relative would override absolute here.
                  phone ? "top-1 right-1 after:absolute after:top-0 after:right-0 after:size-11 after:content-['']" : "-top-1.5 -right-1.5",
                )}
                onClick={isStatic ? undefined : () => onRemoveImage?.(i)}
              >
                <X aria-hidden size={11} strokeWidth={2.5} />
              </button>
            </div>
          ))}
        </div>
      )}
      {text}
    </div>
  )
  // Slash / @ menu: floats above composer top edge (width = composer width) without taking layout height; mobile caps below topbar (menuRoom)
  const assistMenu = assist.open ? (
    <div key="assist" data-slot="pi-composer-menu-anchor" className={cn("absolute inset-x-0 bottom-full z-(--cw-pi-z-popover) mb-2", MENU_ENTER)}>
      <PiComposerAssistMenu
        assist={assist}
        variant={variant}
        pool={mentionPool}
        selected={mentionList}
        maxHeight={phone ? Math.min(ASSIST_MAX_PHONE, menuRoom ?? ASSIST_MAX_PHONE) : ASSIST_MAX_DESKTOP}
      />
    </div>
  ) : null
  // + / model popover when mobile keyboard is open (same slot, mutually exclusive with slash / @ menu)
  const keyboardMenu = plusPopover ? (
    <KeyboardMenu key="keyboard-menu" kind="plus" maxHeight={menuRoom} onClose={() => setPlusOpen(false)}>
      {plusMenu}
    </KeyboardMenu>
  ) : modelPopover ? (
    <KeyboardMenu key="keyboard-menu" kind="model" maxHeight={menuRoom} onClose={() => setModelOpen(false)}>
      {modelMenu}
    </KeyboardMenu>
  ) : null

  const builtInVoiceNode =
    voiceSlot === undefined && voiceSupported && !disabled && !blocked && (phone || voiceActive) ? (
      <button
        type="button"
        data-cw-id="pi-composer-voice"
        aria-label={voiceActive ? t("Stop voice input") : t("Voice input")}
        title={voiceActive ? t("Stop voice input") : t("Voice input")}
        aria-pressed={voiceActive}
        data-pi-press="sm"
        onPointerDown={keepFocus}
        onMouseDown={keepFocus}
        onClick={toggleVoice}
        className={cn(
          "inline-flex size-8 shrink-0 items-center justify-center rounded-full transition",
          voiceActive
            ? "bg-(--pi-tint-blue) text-(--cw-blue)"
            : "text-(--cw-pi-text-secondary) hover:bg-(--cw-row-hover) hover:text-(--cw-text)",
          phone && TOUCH_44_BOX,
        )}
      >
        {voiceActive ? (
          <span
            className="pi-voice-wave"
            data-live-level={voiceLevel !== null ? "true" : undefined}
            style={voiceLevel !== null ? ({ "--pi-voice-level": voiceLevel.toFixed(2) } as CSSProperties) : undefined}
            aria-hidden
          >
            <span />
            <span />
            <span />
          </span>
        ) : (
          <Mic size={16} strokeWidth={1.7} aria-hidden />
        )}
      </button>
    ) : null
  const effectiveVoiceSlot = voiceSlot === undefined ? builtInVoiceNode : voiceSlot || null

  if (!twoLayer) {
    return (
      <div
        data-slot="pi-follow-up-composer"
        data-state={state}
        data-layered="false"
        className={cn(
          "flex min-w-0 items-center rounded-(--cw-radius-composer) border border-solid border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-composer) focus-within:border-(--cw-pi-field-focus-border)",
          phone ? "min-h-[52px] gap-2 py-1 pr-1.5 pl-2.5" : "h-(--cw-composer-min-h) gap-2 px-2.5",
          phone && !isStatic && "pi-floating-bar",
          dragActive && "pi-dropzone-active",
          disabled && "bg-(--cw-bg)",
          !isStatic && "relative",
          className,
        )}
        {...rootInteractive}
        {...rest}
      >
        {[
          <Fragment key="plus">{plus}</Fragment>,
          top,
          <div key="controls" className={cn("flex shrink-0 items-center", phone ? "gap-1.5" : "gap-2.5")}>
            {modelNode}
            {effectiveVoiceSlot}
            {ghostStop}
            {action}
          </div>,
          assistMenu,
          keyboardMenu,
        ]}
      </div>
    )
  }

  return (
    <div
      data-slot="pi-follow-up-composer"
      data-state={state}
      data-layered="true"
      className={cn(
        "flex min-w-0 flex-col rounded-[22px] border border-solid border-(--cw-border) bg-(--cw-surface) shadow-(--cw-shadow-composer) focus-within:border-(--cw-pi-field-focus-border)",
        phone ? "min-h-[92px]" : isStatic && "min-h-(--cw-composer-new-min-h)",
        phone && !isStatic && "pi-floating-bar",
        dragActive && "pi-dropzone-active",
        disabled && "bg-(--cw-bg)",
        !isStatic && "relative",
        className,
      )}
      {...rootInteractive}
      {...rest}
    >
      {[
        voiceActive && voiceInterim ? (
          <div
            key="voice-interim"
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 px-3.5 pt-2.5 text-(length:--cw-text-xs) text-(--cw-blue)"
          >
            <span
              className="pi-voice-wave"
              data-live-level={voiceLevel !== null ? "true" : undefined}
              style={voiceLevel !== null ? ({ "--pi-voice-level": voiceLevel.toFixed(2) } as CSSProperties) : undefined}
              aria-hidden
            >
              <span />
              <span />
              <span />
            </span>
            <span className="truncate">{voiceInterim}</span>
          </div>
        ) : voiceError ? (
          <div
            key="voice-error"
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 px-3.5 pt-2.5 text-(length:--cw-text-xs) text-(--cw-pi-warning)"
          >
            <span className="truncate">{voiceError}</span>
          </div>
        ) : null,
        // Upper layer: mention chips -> pending thumbnails -> text (text max 132 / 200, scrolls inside)
        top,
        // Lower layer: + / model · thinking ∨ ... [bare stop] black circle button
        <div key="bottom" className={cn("mt-auto flex min-w-0 items-center gap-2.5 px-2 pt-2 pb-2", phone && "gap-3 px-2 pb-2")}>
          {plus}
          <div className="flex min-w-0 flex-1 items-center">{modelNode}</div>
          {effectiveVoiceSlot}
          {ghostStop}
          {action}
        </div>,
        assistMenu,
        keyboardMenu,
      ]}
    </div>
  )
}
