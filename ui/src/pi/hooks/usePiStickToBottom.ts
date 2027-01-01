import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { usePiFrame } from "@/pi/headless"
import { usePiMotion } from "./useReducedMotion"

export const PI_KEYBOARD_STICK_PX = 80
const NEAR_END = 70

export interface PiStickToBottom {
  attach: (scroller: HTMLElement | null, content: HTMLElement | null) => void
  atBottom: boolean
  scrollToBottom: (instant?: boolean) => void
  release: () => void
  beforeAppend: () => void
}

interface Preferences {
  keyboardOpen: boolean
  autoScroll: boolean
}

/**
 * The browser can deliver scroll and resize events in either order. Track
 * the last observed bottom as well as scrollTop. If both move together the
 * content shrank, which must not be mistaken for a person scrolling up.
 */
function followTranscript(el: HTMLElement, content: HTMLElement, initial: Preferences, report: (atEnd: boolean) => void) {
  const bottom = () => Math.max(0, el.scrollHeight - el.clientHeight)
  const hasSelection = () => {
    const selection = el.ownerDocument.getSelection()
    return selection && !selection.isCollapsed && el.contains(selection.anchorNode)
  }
  let { keyboardOpen, autoScroll } = initial
  let top = el.scrollTop
  let limit = bottom()
  let following = autoScroll && limit - top <= NEAR_END
  let keyboardPin = keyboardOpen && limit - top <= PI_KEYBOARD_STICK_PX
  let active = true
  let paused = false
  let last: boolean | null = null
  const publish = () => {
    const near = limit - top <= NEAR_END
    if (near === last) return
    last = near
    report(near)
  }
  const clearPause = () => {
    if (!paused) return
    paused = false
    el.ownerDocument.removeEventListener("selectionchange", resume)
    el.ownerDocument.defaultView?.removeEventListener("blur", release)
  }
  const release = () => {
    clearPause()
    following = false
    keyboardPin = false
  }
  let collapseFrame: number | undefined
  const cancelCollapse = () => {
    if (collapseFrame === undefined) return
    cancelAnimationFrame(collapseFrame)
    collapseFrame = undefined
  }
  // An expanded example grows down from the lines being read. Release the
  // pin before the normal resize observer sees that increase.
  const onCodeToggle = (event: MouseEvent) => {
    const target = event.target
    if (event.defaultPrevented || !(target instanceof HTMLButtonElement || target instanceof SVGElement)) return
    const button = target instanceof HTMLButtonElement ? target : target.closest("button")
    const card = button?.parentElement
    if (button?.dataset.piPart !== "card-foot" || card?.dataset.piPart !== "code-block" || !content.contains(card)) return
    cancelCollapse()
    release()
    if (button.getAttribute("aria-expanded") === "false") {
      if (event.detail === 0 && el.ownerDocument.activeElement === button) {
        // The toggle is moving offscreen. Let the arrow keys pan wide
        // code, or keep keyboard navigation in the transcript for short lines.
        card.querySelector("code")?.parentElement?.focus({ preventScroll: true })
        if (el.ownerDocument.activeElement === button) el.focus({ preventScroll: true })
      }
      return
    }
    // The browser may have clamped scrollTop or already moved the button
    // into place by the next paint. Compensate only for the remaining shift.
    const y = button.getBoundingClientRect().top
    collapseFrame = requestAnimationFrame(() => {
      collapseFrame = undefined
      if (!active || !content.contains(button) || button.getAttribute("aria-expanded") !== "false") return
      const difference = button.getBoundingClientRect().top - y
      if (Math.abs(difference) > 1) el.scrollTop += difference
      top = el.scrollTop
      limit = bottom()
      if (limit - top <= 1 && !hasSelection()) {
        following = autoScroll
        keyboardPin = keyboardOpen
      }
      publish()
    })
  }
  const pin = () => {
    if (Math.abs(top - limit) > 1) el.scrollTop = limit
    top = el.scrollTop
  }
  // Briefly selecting the last line should not silently disable follow.
  // Scrolling away, switching windows or falling behind the tail releases
  // the pin, even if the browser later clears that selection.
  const resume = () => {
    if (!active || !paused || hasSelection()) return
    const next = el.scrollTop
    limit = bottom()
    if (el.ownerDocument.hidden || next < top - 1 || limit - next > NEAR_END) release()
    else clearPause()
    top = next
    if (following || keyboardPin) pin()
    publish()
  }
  const onScroll = () => {
    const next = el.scrollTop
    const end = bottom()
    const gap = end - next
    if (next < top - 1 && gap > 1 && (top - next > Math.abs(end - limit) || hasSelection())) release()
    else if (next > top + 1 && gap <= NEAR_END && !hasSelection()) {
      following = autoScroll
      keyboardPin = keyboardOpen
    }
    top = next
    limit = end
    // A scroll event queued by the last pin can run after another
    // append but before its ResizeObserver. Don't publish a false detach.
    if ((following || keyboardPin) && !paused && gap > 1 && !hasSelection()) pin()
    publish()
  }
  const onWheel = (event: WheelEvent) => {
    cancelCollapse()
    if (event.deltaY >= 0 || (!following && !keyboardPin)) return
    // Nested code, table or tool scrollers should get the first chance.
    for (let node = event.target as HTMLElement | null; node && node !== el; node = node.parentElement) {
      if (node.scrollTop > 0 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return
    }
    if (limit > 0) release()
  }
  const resize = new ResizeObserver(() => {
    if (!active) return
    const selected = hasSelection()
    limit = bottom()
    const next = el.scrollTop
    if ((following || keyboardPin) && selected) {
      if (limit - next > NEAR_END || next < top - 1 || el.ownerDocument.hidden) release()
      else if (!paused) {
        paused = true
        el.ownerDocument.addEventListener("selectionchange", resume)
        el.ownerDocument.defaultView?.addEventListener("blur", release)
      }
    }
    top = next
    if (!paused && (following || keyboardPin)) pin()
    publish()
  })
  resize.observe(el)
  resize.observe(content)
  el.addEventListener("scroll", onScroll, { passive: true })
  el.addEventListener("wheel", onWheel, { passive: true })
  el.addEventListener("click", onCodeToggle, true)
  publish()
  return {
    release,
    beforeAppend() {
      if ((!following && !keyboardPin) || paused) return
      const next = el.scrollTop
      if (next >= top - 1) return
      // An earlier section can shrink, clamping the browser's scrollTop,
      // and grow again on the next stream commit before either observer
      // runs. Only accept the clamp if we are still at the exact bottom.
      const end = bottom()
      if (end - next <= 1) {
        limit = end
        top = next
      } else if (Math.abs(end - limit) <= 1) {
        // A person moved up while the height was still unchanged. The
        // following append must not consume that movement as a reflow.
        release()
      }
    },
    update(next: Preferences) {
      if (autoScroll !== next.autoScroll) {
        clearPause()
        autoScroll = next.autoScroll
        following = autoScroll && limit - top <= NEAR_END
      }
      if (keyboardOpen === next.keyboardOpen) return
      keyboardOpen = next.keyboardOpen
      keyboardPin = keyboardOpen && limit - top <= PI_KEYBOARD_STICK_PX && !hasSelection()
      if (keyboardPin) {
        limit = bottom()
        pin()
        publish()
      }
    },
    jump(instant: boolean) {
      cancelCollapse()
      clearPause()
      following = autoScroll
      keyboardPin = keyboardOpen
      limit = bottom()
      top = el.scrollTop
      // A long animation through thousands of offscreen paragraphs would
      // force the renderer to parse them all before reaching the answer.
      if (!instant && limit - top < 2 * el.clientHeight) el.scrollTo({ top: limit, behavior: "smooth" })
      else pin()
      publish()
    },
    dispose() {
      active = false
      cancelCollapse()
      clearPause()
      resize.disconnect()
      el.removeEventListener("scroll", onScroll)
      el.removeEventListener("wheel", onWheel)
      el.removeEventListener("click", onCodeToggle, true)
    },
  }
}

/** Each transcript has one scroller, one resize observer and one owner of its bottom pin. */
export function usePiStickToBottom(autoScroll: boolean): PiStickToBottom {
  const { scrollBehavior } = usePiMotion()
  const { keyboardOpen } = usePiFrame()
  const [atBottom, setAtBottom] = useState(true)
  const settings = useRef({ keyboardOpen, autoScroll })
  const handle = useRef<ReturnType<typeof followTranscript> | null>(null)
  useLayoutEffect(() => {
    settings.current = { keyboardOpen, autoScroll }
    handle.current?.update(settings.current)
  }, [keyboardOpen, autoScroll])
  const attach = useCallback((scroller: HTMLElement | null, content: HTMLElement | null) => {
    handle.current?.dispose()
    handle.current = scroller && content ? followTranscript(scroller, content, settings.current, setAtBottom) : null
  }, [])
  const release = useCallback(() => handle.current?.release(), [])
  const beforeAppend = useCallback(() => handle.current?.beforeAppend(), [])
  const scrollToBottom = useCallback((instant?: boolean) => {
    handle.current?.jump(Boolean(instant) || scrollBehavior === "auto")
  }, [scrollBehavior])
  return { attach, atBottom, scrollToBottom, release, beforeAppend }
}
