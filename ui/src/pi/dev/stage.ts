import { useEffect, useLayoutEffect, useState } from "react"
import { piLayoutOf } from "@/components/pi/shared/viewport"
import { PI_KEYBOARD_H, PI_STAGE, type PiTheme, type PiStageSize } from "./registry"

/*
 * Shared stage helpers (extracted from PiStage.tsx; also used by interactive route #/play in P4): ready flag, stage vars, <html> mirroring.
 * Mirrors replica's app/useReady.ts; behavior unchanged. Error boundary lives in ./ErrorBoundary.tsx.
 */

/**
 * Returns true once fonts are ready + two rAF frames have elapsed; stage sets data-pi-ready for screenshot scripts to wait on.
 * Fallback timer: marks ready 150ms after fonts finish even if rAF never arrives (screenshot scripts still wait two extra frames).
 */
export function useReady() {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    let cancelled = false
    let raf = 0
    let timer = 0
    const done = () => {
      if (!cancelled) setReady(true)
    }
    document.fonts.ready.then(() => {
      if (cancelled) return
      raf = requestAnimationFrame(() => {
        raf = requestAnimationFrame(done)
      })
      timer = window.setTimeout(done, 150)
    })
    return () => {
      cancelled = true
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [])
  return ready
}

/** CSS variables on the stage: screens reserve status bar, Home indicator, and on-screen keyboard space with them */
export function stageVars(viewport: PiStageSize, keyboard: boolean) {
  const s = PI_STAGE[viewport]
  return {
    "--cw-pi-safe-top": `${s.safeTop}px`,
    "--cw-pi-safe-bottom": `${s.safeBottom}px`,
    "--cw-pi-keyboard-h": `${keyboard ? PI_KEYBOARD_H : 0}px`,
  }
}

/** Mirrors theme and --cw-pi-* vars onto <html> (data-pi-theme / data-pi-layout) so portaled overlays inherit them; cleaned up on unmount */
export function useStageHtml(ok: boolean, viewport: PiStageSize, theme: PiTheme, keyboard: boolean) {
  useLayoutEffect(() => {
    if (!ok) return
    const el = document.documentElement
    const vars = stageVars(viewport, keyboard)
    el.setAttribute("data-pi-theme", theme)
    el.setAttribute("data-pi-layout", piLayoutOf(viewport))
    el.style.colorScheme = theme
    for (const [k, v] of Object.entries(vars)) el.style.setProperty(k, v)
    return () => {
      el.removeAttribute("data-pi-theme")
      el.removeAttribute("data-pi-layout")
      el.style.colorScheme = ""
      for (const k of Object.keys(vars)) el.style.removeProperty(k)
    }
  }, [ok, viewport, theme, keyboard])
}
