import { useEffect, useState, type RefObject } from "react"
import { Check, Copy, Quote } from "@/components/kit/icons"
import { hapticSelection, hapticSuccess } from "@/platform/haptics"
import { piCopyText } from "./clipboard"
import { t } from "../../../i18n/index.ts"

export interface PiSelectionToolbarProps {
  containerRef: RefObject<HTMLElement | null>
  onQuote?: (text: string) => boolean
  disabled?: boolean
}

interface SelectionAnchor {
  range: Range
  copied?: boolean
  failed?: boolean
  top: number
  left: number
}

function selectionRange(root: HTMLElement | null) {
  const selection = root?.ownerDocument.getSelection()
  if (!root?.isConnected || !selection || selection.isCollapsed || selection.rangeCount !== 1) return null
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return null
  return { range, selection }
}

function currentSelection(root: HTMLElement | null) {
  const current = selectionRange(root)
  if (!current) return null
  const { range, selection } = current
  // The browser knows where rendered blocks break, and where a line
  // only wrapped on screen. Preserve indentation and trailing spaces.
  const text = selection.toString()
  return text.trim() ? { range, text } : null
}

function position(range: Range): SelectionAnchor | null {
  const rect = range.getBoundingClientRect()
  if (!rect.width && !rect.height) return null
  const top = Math.max(12, rect.top - 42)
  const left = Math.min(window.innerWidth - 110, Math.max(110, rect.left + rect.width / 2))
  return { range, top, left }
}

/**
 * Desktop floating selection toolbar (`Selection Toolbar`).
 * Appears smoothly above text highlighted inside the transcript with "Quote & follow up" & "Copy".
 */
export function PiSelectionToolbar(props: PiSelectionToolbarProps) {
  return props.disabled ? null : <SelectionActions {...props} />
}

function SelectionActions({ containerRef, onQuote }: PiSelectionToolbarProps) {
  const [anchor, setAnchor] = useState<SelectionAnchor | null>(null)

  useEffect(() => {
    let frame = 0
    const update = () => {
      const current = currentSelection(containerRef.current)
      setAnchor(current ? position(current.range) : null)
    }
    const hide = () => {
      cancelAnimationFrame(frame)
      setAnchor(null)
    }
    const onMouseUp = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-pi-selection-toolbar]")) return
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(update)
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Escape") hide()
      else if (e.shiftKey) update()
    }

    document.addEventListener("mouseup", onMouseUp)
    document.addEventListener("keyup", onKeyUp)
    window.addEventListener("scroll", hide, true)
    window.addEventListener("blur", hide)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener("blur", hide)
      document.removeEventListener("mouseup", onMouseUp)
      document.removeEventListener("keyup", onKeyUp)
      window.removeEventListener("scroll", hide, true)
    }
  }, [containerRef])

  useEffect(() => {
    if (!anchor) return
    const changed = () => {
      const current = currentSelection(containerRef.current)
      if (current?.range !== anchor.range) setAnchor(current ? position(current.range) : null)
    }
    // Removing a selected node can collapse its Range silently. Observe
    // only while the toolbar is visible. A streaming append needs no
    // string conversion or layout measurement if the range is still live.
    const root = containerRef.current
    const observer = new MutationObserver(() => {
      if (!selectionRange(containerRef.current)) setAnchor(null)
    })
    if (root) observer.observe(root, { childList: true, subtree: true, characterData: true })
    document.addEventListener("selectionchange", changed)
    const timer = anchor.copied ? window.setTimeout(() => setAnchor(old => old === anchor ? null : old), 550) : undefined
    return () => {
      observer.disconnect()
      document.removeEventListener("selectionchange", changed)
      window.clearTimeout(timer)
    }
  }, [anchor, containerRef])

  if (!anchor) return null
  const copied = anchor.copied
  // A final answer, new snapshot or another selection can replace this
  // range before click. Re-read it here instead of keeping the old text.
  const read = () => {
    const current = currentSelection(containerRef.current)
    if (current?.range === anchor.range) return current.text
    setAnchor(null)
    return null
  }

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
            const text = read()
            if (!text || !onQuote(text)) return
            hapticSelection()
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
        onClick={(event) => {
          const text = read()
          if (!text) return
          const button = event.currentTarget
          const current = () => {
            if (!button.isConnected || !button.ownerDocument.hasFocus()) return false
            const now = currentSelection(containerRef.current)
            return now?.range === anchor.range && now.text === text
          }
          void piCopyText(text, current).then((ok) => {
            if (!current()) return
            if (ok) hapticSuccess()
            setAnchor(old => old === anchor ? { ...old, copied: ok, failed: !ok } : old)
          })
        }}
        className="inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-(length:--cw-text-xs) font-medium transition hover:opacity-85"
      >
        {copied ? <Check size={12} strokeWidth={2.2} aria-hidden /> : <Copy size={12} strokeWidth={2} aria-hidden />}
        <span>{copied ? t("Copied") : t("Copy")}</span>
      </button>
      {anchor.failed && (
        <span role="status" className={
          "absolute left-1/2 w-52 -translate-x-1/2 rounded-lg bg-(--cw-primary) p-2 text-center text-(length:--cw-text-xs) " +
          (anchor.top > 120 ? "bottom-full mb-1" : "top-full mt-1")
        }>
          {t("Copy failed: Clipboard permission unavailable in this environment")}
        </span>
      )}
    </div>
  )
}
