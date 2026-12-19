/**
 * Auto-stick to bottom for the transcript stream (PLAN 4.3; design §5 streaming "stick to bottom, detach on scroll up and show jump-to-bottom", §4.7 reduced motion).
 *
 * Uses existing use-stick-to-bottom dependency (already in ui/package.json and components/ui/chat-container.tsx),
 * without its <StickToBottom> component: scroll containers already exist -- desktop kit ChatColumn [data-cw-scroller], phone PiPhonePage sole
 * [data-pi-scroller] (single scroll container with overscroll-behavior: contain). Wire library scrollRef / contentRef directly to them:
 *   - When content grows (streaming text, new message), stay pinned if at bottom; detach if user scrolls up (wheel, touch, keyboard, drag-select);
 *   - Re-attach when user scrolls back near bottom (within 70px); scrollToBottom() = "Scroll to bottom" button.
 * Reduced motion (usePiMotion().scrollBehavior === "auto"): disable spring animation too (initial / resize / scrollToBottom all use "instant").
 *
 * P6.3 (design §4.2 rule 2, checklist C9; single-item lane c allowance): on phone keyboard open, container shrinks while content is unchanged, which the library ignores (it watches content box only).
 * If within <= 80px of bottom before open, keep sticking (including follow-up shrinks from keyboard animation frames and 2-tier composer growth; stop on user scroll up);
 * otherwise leave scrollTop untouched so reading position does not jump. Keyboard state comes from PiRoot viewport frame (usePiFrame().keyboardOpen).
 */
import { useCallback, useLayoutEffect, useRef } from "react"
import { useStickToBottom } from "use-stick-to-bottom"
import { usePiFrame } from "@/pi/headless"
import { usePiMotion } from "./useReducedMotion"

/** Distance from bottom before keyboard opens that counts as "at bottom" (design §4.2 rule 2) */
export const PI_KEYBOARD_STICK_PX = 80

export interface PiStickToBottom {
  /** Attach scroll container and its content box (ResizeObserver watches content height); pass null to detach */
  attach: (scroller: HTMLElement | null, content: HTMLElement | null) => void
  /** At bottom (including within 70px "near bottom" threshold) */
  atBottom: boolean
  /** Scroll to bottom and re-stick (normal motion = library spring scroll, reduced motion or instant = direct jump) */
  scrollToBottom: (instant?: boolean) => void
  /** Detach auto-stick (used when initial scroll position is numeric rather than "bottom") */
  release: () => void
}

/**
 * Keyboard stick state: el = scroll container (detach listeners on attach(null)); gap = distance from bottom at last scroll while keyboard closed (or attach / close) --
 * updated only on scroll, not container shrink (tapping input grows composer to two lines and shrinks stream first; that is not "leaving bottom");
 * stick = keep sticking while keyboard stays open; top = previous scrollTop (detects user scroll up)
 */
type KeyboardStick = { el: HTMLElement | null; open: boolean; gap: number; stick: boolean; top: number; off: (() => void) | null }

const gapOf = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight

export function usePiStickToBottom(): PiStickToBottom {
  const { scrollBehavior } = usePiMotion()
  const instant = scrollBehavior === "auto"
  // initial is always instant: no animation on first pin (open session directly at bottom); omitting resize uses library default spring (smooth follow)
  const { scrollRef, contentRef, scrollToBottom, stopScroll, isAtBottom } = useStickToBottom({
    initial: "instant",
    resize: instant ? "instant" : undefined,
  })
  const keyboardOpen = usePiFrame().keyboardOpen
  const kb = useRef<KeyboardStick>({ el: null, open: keyboardOpen, gap: 0, stick: false, top: 0, off: null })
  const attach = useCallback(
    (scroller: HTMLElement | null, content: HTMLElement | null) => {
      scrollRef(scroller)
      contentRef(content)
      const k = kb.current
      k.off?.()
      k.off = null
      k.el = scroller
      k.stick = false
      if (!scroller) return
      k.gap = gapOf(scroller)
      k.top = scroller.scrollTop
      // Keyboard open and sticking when container shrinks further (late keyboard frames, composer growth): keep pinning
      const ro = new ResizeObserver(() => {
        if (!k.open || !k.stick) return
        scroller.scrollTop = scroller.scrollHeight
        k.top = scroller.scrollTop
      })
      ro.observe(scroller)
      // Record distance from bottom while keyboard is closed; release if user scrolls up while open (stop pinning on further shrinks)
      const onScroll = () => {
        if (!k.open) k.gap = gapOf(scroller)
        else if (k.stick && scroller.scrollTop < k.top - 1) k.stick = false
        k.top = scroller.scrollTop
      }
      scroller.addEventListener("scroll", onScroll, { passive: true })
      k.off = () => {
        ro.disconnect()
        scroller.removeEventListener("scroll", onScroll)
      }
    },
    [scrollRef, contentRef],
  )
  // Keyboard opened (PiPhonePage already yielded keyboard height in this commit, container shrunk, scrollTop untouched): decide whether to stick from pre-open gap
  useLayoutEffect(() => {
    const k = kb.current
    const was = k.open
    k.open = keyboardOpen
    const el = k.el
    if (!el) return
    if (keyboardOpen && !was) {
      k.stick = k.gap <= PI_KEYBOARD_STICK_PX
      if (k.stick) {
        el.scrollTop = el.scrollHeight
        k.top = el.scrollTop
      }
    } else if (!keyboardOpen) {
      k.stick = false
      k.gap = gapOf(el)
    }
  }, [keyboardOpen])
  const toBottom = useCallback(
    (jump?: boolean) => {
      void scrollToBottom(instant || jump ? "instant" : "smooth")
    },
    [scrollToBottom, instant],
  )
  return { attach, atBottom: isAtBottom, scrollToBottom: toBottom, release: stopScroll }
}
