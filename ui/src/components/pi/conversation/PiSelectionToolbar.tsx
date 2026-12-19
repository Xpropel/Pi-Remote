import { useEffect, useState, type RefObject } from "react"
import { Check, Copy, Quote } from "@/components/kit/icons"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { piCopyText } from "./clipboard"
import { t } from "../../../i18n/index.ts"

export interface PiSelectionToolbarProps {
  containerRef: RefObject<HTMLElement | null>
  onQuote?: (text: string) => void
  disabled?: boolean
}

interface SelectionAnchor {
  text: string
  top: number
  left: number
}

/**
 * Desktop floating selection toolbar (`Selection Toolbar`).
 * Appears smoothly above text highlighted inside the transcript with "Quote & follow up" & "Copy".
 */
export function PiSelectionToolbar({ containerRef, onQuote, disabled = false }: PiSelectionToolbarProps) {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (disabled || typeof window === "undefined") {
      setAnchor(null)
      return
    }
    const update = () => {
      const root = containerRef.current
      const sel = window.getSelection?.()
      if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) {
        setAnchor(null)
        return
      }
      const text = sel.toString().trim()
      if (text.length < 2) {
        setAnchor(null)
        return
      }
      const range = sel.getRangeAt(0)
      if (!root.contains(range.commonAncestorContainer)) {
        setAnchor(null)
        return
      }
      const rect = range.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setAnchor(null)
        return
      }
      const top = Math.max(12, rect.top - 42)
      const left = Math.min(window.innerWidth - 110, Math.max(110, rect.left + rect.width / 2))
      setAnchor({ text, top, left })
      setCopied(false)
    }

    const hide = () => setAnchor(null)
    const onMouseUp = () => window.requestAnimationFrame(update)
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide()
      else if (e.shiftKey) update()
    }

    document.addEventListener("mouseup", onMouseUp)
    document.addEventListener("keyup", onKeyUp)
    window.addEventListener("scroll", hide, true)
    return () => {
      document.removeEventListener("mouseup", onMouseUp)
      document.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("scroll", hide, true)
    }
  }, [containerRef, disabled])

  if (!anchor) return null

  return (
    <div
      role="toolbar"
      aria-label={t("Selected text actions")}
      data-pi-selection-toolbar=""
      className="pi-anim-panel pi-elev-3 fixed z-(--cw-pi-z-popover) flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-(--cw-border-strong) bg-(--cw-primary) px-1.5 py-1 text-(--cw-primary-fg)"
      style={{ top: `${anchor.top}px`, left: `${anchor.left}px` }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {onQuote && (
        <button
          type="button"
          data-pi-press="sm"
          onClick={() => {
            hapticSelection()
            onQuote(anchor.text)
            window.getSelection?.()?.removeAllRanges()
            setAnchor(null)
          }}
          className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-(length:--cw-text-xs) font-medium transition hover:opacity-85"
        >
          <Quote size={12} strokeWidth={2} aria-hidden />
          <span>{t("Quote in follow-up")}</span>
        </button>
      )}
      <button
        type="button"
        data-pi-press="sm"
        onClick={() => {
          void piCopyText(anchor.text).then((ok) => {
            if (!ok) return
            hapticSuccess()
            setCopied(true)
            window.setTimeout(() => setAnchor(null), 550)
          })
        }}
        className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-(length:--cw-text-xs) font-medium transition hover:opacity-85"
      >
        {copied ? <Check size={12} strokeWidth={2.2} aria-hidden /> : <Copy size={12} strokeWidth={2} aria-hidden />}
        <span>{copied ? t("Copied") : t("Copy")}</span>
      </button>
    </div>
  )
}
