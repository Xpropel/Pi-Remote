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
  let last: boolean | null = null
  const publish = () => {
    const near = limit - top <= NEAR_END
    if (near === last) return
    last = near
    report(near)
  }
  const release = () => {
    following = false
    keyboardPin = false
  }
  const pin = () => {
    if (Math.abs(top - limit) > 1) el.scrollTop = limit
    top = el.scrollTop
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
    publish()
  }
  const onWheel = (event: WheelEvent) => {
    if (event.deltaY >= 0 || (!following && !keyboardPin)) return
    // Nested code, table or tool scrollers should get the first chance.
    for (let node = event.target as HTMLElement | null; node && node !== el; node = node.parentElement) {
      if (node.scrollTop > 0 && /^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) return
    }
    if (limit > 0) release()
  }
  const resize = new ResizeObserver(() => {
    if (!active) return
    if (hasSelection()) release()
    limit = bottom()
    top = el.scrollTop
    if (following || keyboardPin) pin()
    publish()
  })
  resize.observe(el)
  resize.observe(content)
  el.addEventListener("scroll", onScroll, { passive: true })
  el.addEventListener("wheel", onWheel, { passive: true })
  publish()
  return {
    release,
    update(next: Preferences) {
      if (autoScroll !== next.autoScroll) {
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
      resize.disconnect()
      el.removeEventListener("scroll", onScroll)
      el.removeEventListener("wheel", onWheel)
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
  const scrollToBottom = useCallback((instant?: boolean) => {
    handle.current?.jump(Boolean(instant) || scrollBehavior === "auto")
  }, [scrollBehavior])
  return { attach, atBottom, scrollToBottom, release }
}
