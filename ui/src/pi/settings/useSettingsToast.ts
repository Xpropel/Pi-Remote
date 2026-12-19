/**
 * State for in-page settings toast (shared by desktop and phone); rendered in toast.tsx.
 *
 * Settings is a fullscreen overlay above host notice slots, status bars, and composer status row,
 * so `act.notify` feedback (set default, export, clear cache, write error, etc.) must surface inside settings itself.
 */
import { useCallback, useEffect, useRef, useState } from "react"

export type SettingsToastTone = "ok" | "warn" | "bad"

export interface SettingsToastState {
  key: number
  text: string
  tone: SettingsToastTone
  leaving: boolean
}

const SHOW_MS = 3200
const SHOW_BAD_MS = 5200
/** Matches exit animation duration (motion: enter 160ms / exit 120ms). */
const LEAVE_MS = 120

export function useSettingsToast(): {
  toast: SettingsToastState | null
  show: (text: string, tone?: "warn" | "bad") => void
} {
  const [toast, setToast] = useState<SettingsToastState | null>(null)
  const timers = useRef<number[]>([])

  useEffect(() => {
    const pending = timers.current
    return () => {
      for (const id of pending) window.clearTimeout(id)
    }
  }, [])

  const show = useCallback((text: string, tone?: "warn" | "bad") => {
    for (const id of timers.current.splice(0)) window.clearTimeout(id)
    if (!text) {
      setToast(null)
      return
    }
    const nextTone: SettingsToastTone = tone ?? "ok"
    setToast((prev) => ({ key: (prev?.key ?? 0) + 1, text, tone: nextTone, leaving: false }))
    const life = nextTone === "bad" ? SHOW_BAD_MS : SHOW_MS
    timers.current.push(
      window.setTimeout(() => setToast((prev) => (prev ? { ...prev, leaving: true } : prev)), life),
      window.setTimeout(() => setToast(null), life + LEAVE_MS),
    )
  }, [])

  return { toast, show }
}
