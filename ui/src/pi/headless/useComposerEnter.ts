/**
 * Shared composer Enter handling (headless): reads send-key preference and maps Enter to send / newline / passthrough.
 *
 * Pure decision lives in ./composerSendKey.ts; this hook handles three side effects:
 *  - send: preventDefault, call send() when allowed;
 *  - newline: preventDefault, insert a newline at the current textarea selection and move caret after it
 *    (Chrome does not insert a newline natively on Ctrl/Cmd+Enter);
 *  - native / ignore: no-op (phone soft keyboard Enter, IME composition, Alt combos).
 *
 * Shift+Enter also goes through newline: browsers only handle bare Shift+Enter natively, not Ctrl/Cmd+Shift+Enter;
 * manual insertion keeps all three shells and browsers consistent.
 *
 * Caret restoration runs in useLayoutEffect after the parent re-renders from setValue;
 * callers managing their own caret can pass restoreCaret: false.
 */
import { useLayoutEffect, useRef, type KeyboardEvent } from "react"
import { decideComposerEnter, insertComposerNewline } from "./composerSendKey"
import { usePiSendKey } from "./sendKeyContext"

export interface PiComposerEnterOptions {
  /** Current draft (controlled value). */
  value: string
  /** Write updated draft; caret = cursor offset after inserted newline. */
  setValue: (value: string, caret: number) => void
  /** Send callback (same entry point as clicking the send button). */
  send: () => void
  /** Still swallow Enter when unable to send, without calling send (matches legacy composer). */
  canSend?: boolean
  /** Mobile shell: plain Enter keeps native newline; Ctrl/Cmd+Enter follows desktop preference (external keyboard). */
  mobile?: boolean
  /** S7 / booting: neither sends nor mutates draft. */
  disabled?: boolean
  /** Read-only states such as approval block: neither sends nor mutates draft. */
  readOnly?: boolean
  /** false = caller restores caret itself (e.g. PiFollowUpComposer with pendingCaret). Default true. */
  restoreCaret?: boolean
}

/** Returns true if the composer handled the event (caller should skip its own Enter branch). */
export function useComposerEnter(options: PiComposerEnterOptions): (event: KeyboardEvent<HTMLTextAreaElement>) => boolean {
  const { value, setValue, send, canSend = true, mobile = false, disabled = false, readOnly = false, restoreCaret = true } = options
  const sendKey = usePiSendKey()
  const target = useRef<HTMLTextAreaElement | null>(null)
  const pendingCaret = useRef<number | null>(null)

  useLayoutEffect(() => {
    if (!restoreCaret) return
    const el = target.current
    if (!el || pendingCaret.current == null) return
    const at = Math.min(pendingCaret.current, el.value.length)
    pendingCaret.current = null
    el.setSelectionRange(at, at)
  })

  return (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const decision = decideComposerEnter(
      {
        key: event.key,
        shiftKey: event.shiftKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        altKey: event.altKey,
        isComposing: event.nativeEvent.isComposing,
        keyCode: event.keyCode,
        mobile,
      },
      sendKey,
    )
    if (decision === "send") {
      event.preventDefault()
      // The Enter that confirmed an IME candidate or a file suggestion
      // can still be held after the editor returns to normal input.
      if (!event.repeat && !disabled && !readOnly && canSend) send()
      return true
    }
    if (decision === "newline") {
      event.preventDefault()
      if (disabled || readOnly) return true
      const el = event.currentTarget
      const start = el.selectionStart ?? value.length
      const end = el.selectionEnd ?? start
      const next = insertComposerNewline(value, start, end)
      if (restoreCaret) {
        target.current = el
        pendingCaret.current = next.caret
      }
      setValue(next.draft, next.caret)
      return true
    }
    return false
  }
}
