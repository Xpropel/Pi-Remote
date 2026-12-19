import { useEffect, useRef, useState } from "react"
import { isCompactHeight, isShortHeight } from "./model"

/**
 * Ch3 §3.3 keyboard/viewport state machine (mobile shell only; leaves desktop useKeyboardFrame untouched).
 *
 * Detection:
 * - Enters keyboard mode only while a text input is focused;
 * - Shrinks >= 120px from focus baseline height, or height ratio <= 0.82;
 * - Exits only when height delta <= 48px for 120ms or focus leaves (hysteresis avoids address-bar/animation jitter);
 * - Leaves 100dvh untouched during normal browsing; writes --app-height to vv.height only in keyboard mode.
 *
 * Positioning:
 * - Keyboard mode returns visualViewport height/offsetTop so the shell uses fixed + top/height
 *   to keep ComposerDock flush above the keyboard;
 * - Normal mode returns window.innerHeight visible height so address-bar collapse simply grows the list.
 */

export type MobileViewport = {
  width: number
  height: number
  offsetTop: number
  keyboard: boolean
  compactHeight: boolean
  shortHeight: boolean
}

const EXIT_GAP = 48
const EXIT_DELAY_MS = 120
const ENTER_GAP = 120
const ENTER_RATIO = 0.82

function isTextInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.isContentEditable) return true
  if (target instanceof HTMLTextAreaElement) return true
  if (!(target instanceof HTMLInputElement)) return false
  return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(target.type)
}

function viewportFrame(keyboard: boolean): Pick<MobileViewport, "width" | "height" | "offsetTop"> {
  const vv = window.visualViewport
  if (keyboard && vv) {
    return { width: Math.round(vv.width), height: Math.round(vv.height), offsetTop: Math.round(vv.offsetTop) }
  }
  return { width: Math.round(window.innerWidth), height: Math.round(window.innerHeight), offsetTop: 0 }
}

function snapshot(keyboard: boolean): MobileViewport {
  const frame = viewportFrame(keyboard)
  return {
    ...frame,
    keyboard,
    compactHeight: isCompactHeight(frame.height),
    shortHeight: isShortHeight(frame.height),
  }
}

function same(a: MobileViewport, b: MobileViewport): boolean {
  return a.width === b.width && a.height === b.height && a.offsetTop === b.offsetTop && a.keyboard === b.keyboard && a.compactHeight === b.compactHeight && a.shortHeight === b.shortHeight
}

export function useMobileViewport(): MobileViewport {
  const [state, setState] = useState<MobileViewport>(() => snapshot(false))
  const keyboardRef = useRef(false)
  const focusedRef = useRef(false)
  const baselineRef = useRef(0)
  const exitTimerRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)

  useEffect(() => {
    const root = document.documentElement

    const apply = (next: MobileViewport) => {
      keyboardRef.current = next.keyboard
      setState((prev) => (same(prev, next) ? prev : next))
      if (next.keyboard) {
        root.style.setProperty("--app-height", `${next.height}px`)
        root.style.setProperty("--kv-top", `${next.offsetTop}px`)
      } else {
        root.style.removeProperty("--app-height")
        root.style.removeProperty("--kv-top")
      }
    }

    const clearExit = () => {
      if (exitTimerRef.current !== null) {
        window.clearTimeout(exitTimerRef.current)
        exitTimerRef.current = null
      }
    }

    const evaluate = () => {
      rafRef.current = null
      const vv = window.visualViewport
      const layoutHeight = Math.round(window.innerHeight)
      const visualHeight = Math.round(vv?.height ?? layoutHeight)
      // Unmounting a focused <textarea> (e.g. navigating out of Chat) does not dispatch `focusout`
      // in Chromium/Android WebView; verify activeElement is still a live text input in the DOM.
      if (focusedRef.current && !isTextInput(document.activeElement)) {
        focusedRef.current = false
      }
      const focused = focusedRef.current

      if (!baselineRef.current) baselineRef.current = focused ? layoutHeight || visualHeight : layoutHeight || visualHeight
      if (!focused) {
        baselineRef.current = layoutHeight || visualHeight
        clearExit()
        if (keyboardRef.current) {
          apply(snapshot(false))
          window.scrollTo(0, 0)
        }
        return
      }

      const baseline = baselineRef.current || layoutHeight || visualHeight
      const gap = Math.max(baseline - visualHeight, baseline - layoutHeight)
      // Allow pinch-zoom; shrinking visualViewport from zooming must not look like a keyboard.
      const zoomed = (vv?.scale ?? 1) > 1.01
      const entering = !zoomed && (gap >= ENTER_GAP || visualHeight / baseline <= ENTER_RATIO)

      if (!keyboardRef.current) {
        if (!entering) {
          const frame = viewportFrame(false)
          apply({
            ...frame,
            keyboard: false,
            compactHeight: isCompactHeight(frame.height),
            shortHeight: isShortHeight(frame.height),
          })
          return
        }
        clearExit()
        apply(snapshot(true))
        return
      }

      // Already in keyboard mode: follow vv height/offsetTop per frame; exit uses 120ms hysteresis.
      if (gap <= EXIT_GAP) {
        if (exitTimerRef.current === null) {
          exitTimerRef.current = window.setTimeout(() => {
            exitTimerRef.current = null
            if (!focusedRef.current) return
            if (keyboardRef.current) {
              apply(snapshot(false))
              window.scrollTo(0, 0)
            }
          }, EXIT_DELAY_MS)
        }
      } else {
        clearExit()
        apply(snapshot(true))
      }
    }

    const schedule = () => {
      if (rafRef.current !== null) return
      rafRef.current = window.requestAnimationFrame(evaluate)
    }

    // Normal scrolling triggers vv.scroll; only keyboard mode needs per-frame offsetTop tracking.
    const onVvScroll = () => {
      if (keyboardRef.current) schedule()
    }

    const onFocusIn = (event: FocusEvent) => {
      if (!isTextInput(event.target)) return
      focusedRef.current = true
      // Compare against height at focus time: Android resizes-content shrinks innerHeight too.
      baselineRef.current = Math.round(window.innerHeight) || Math.round(window.visualViewport?.height ?? 0)
      clearExit()
      schedule()
    }

    const onFocusOut = () => {
      // Do not exit keyboard mode when focus moves directly between text inputs.
      window.setTimeout(() => {
        if (isTextInput(document.activeElement)) return
        focusedRef.current = false
        baselineRef.current = Math.round(window.innerHeight)
        clearExit()
        schedule()
      }, 0)
    }

    let resumeTimer: number | null = null
    let settledResumeTimer: number | null = null

    const onResize = () => {
      if (!focusedRef.current || !isTextInput(document.activeElement)) {
        focusedRef.current = false
        baselineRef.current = Math.round(window.innerHeight)
      }
      schedule()
    }

    const resyncOnResume = () => {
      if (!focusedRef.current || !isTextInput(document.activeElement)) {
        focusedRef.current = false
        baselineRef.current = Math.round(window.innerHeight)
        clearExit()
        apply(snapshot(false))
      }
      schedule()
    }

    // Returning from background on Android/ColorOS: the OS dismisses the soft keyboard while
    // paused without always emitting `focusout` in WebView. Clear stale keyboard mode on hide
    // and re-measure layout height on resume so no empty bottom keyboard void remains.
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        clearExit()
        focusedRef.current = false
        if (isTextInput(document.activeElement)) {
          try {
            ;(document.activeElement as HTMLElement).blur()
          } catch {
            /* ignore */
          }
        }
        if (keyboardRef.current) {
          apply(snapshot(false))
          window.scrollTo(0, 0)
        }
        return
      }
      resyncOnResume()
      if (resumeTimer !== null) window.clearTimeout(resumeTimer)
      if (settledResumeTimer !== null) window.clearTimeout(settledResumeTimer)
      resumeTimer = window.setTimeout(() => {
        resumeTimer = null
        resyncOnResume()
      }, 150)
      settledResumeTimer = window.setTimeout(() => {
        settledResumeTimer = null
        resyncOnResume()
      }, 360)
    }

    const onWindowFocus = () => {
      if (!isTextInput(document.activeElement)) {
        focusedRef.current = false
        baselineRef.current = Math.round(window.innerHeight)
        clearExit()
        if (keyboardRef.current) {
          apply(snapshot(false))
          window.scrollTo(0, 0)
        }
      }
      schedule()
    }

    document.addEventListener("focusin", onFocusIn, true)
    document.addEventListener("focusout", onFocusOut, true)
    document.addEventListener("visibilitychange", onVisibilityChange)
    window.addEventListener("focus", onWindowFocus)
    window.addEventListener("resize", onResize)
    const vv = window.visualViewport
    vv?.addEventListener("resize", schedule)
    vv?.addEventListener("scroll", onVvScroll)

    apply(snapshot(false))
    return () => {
      document.removeEventListener("focusin", onFocusIn, true)
      document.removeEventListener("focusout", onFocusOut, true)
      document.removeEventListener("visibilitychange", onVisibilityChange)
      window.removeEventListener("focus", onWindowFocus)
      window.removeEventListener("resize", onResize)
      vv?.removeEventListener("resize", schedule)
      vv?.removeEventListener("scroll", onVvScroll)
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current)
      if (resumeTimer !== null) window.clearTimeout(resumeTimer)
      if (settledResumeTimer !== null) window.clearTimeout(settledResumeTimer)
      clearExit()
      root.style.removeProperty("--app-height")
      root.style.removeProperty("--kv-top")
    }
  }, [])

  return state
}
