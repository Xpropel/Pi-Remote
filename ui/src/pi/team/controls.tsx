import { memo, useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Check, Copy, Eye, EyeOff, Search, X } from "lucide-react"
import { nativeCopyText } from "@/platform/android"
import { t } from "@/i18n/index"
import { isImeKey, sharedInput } from "./sharedInput"
import type { TeamProblem } from "./api"

export function Problem({ problem }: { problem: TeamProblem }) {
  return (
    <div className="pt-error" role="alert">
      {problem.message}
      {problem.requestId && <small className="pt-request-id">{t("Request ID")} · <code>{problem.requestId}</code></small>}
    </div>
  )
}

export function KeyField({ label, value, onChange, readOnly = false }: {
  label: string; value: string; onChange?: (value: string) => void; readOnly?: boolean
}) {
  const id = useId()
  const [reveal, setReveal] = useState<"empty" | "filled">()
  // Show may be selected before typing. Once a key has been entered,
  // clearing it (including after failed proof) masks the next key.
  if (reveal === "empty" && value) setReveal("filled")
  if (reveal === "filled" && !value) setReveal(undefined)
  const visible = !!reveal
  const [copied, setCopied] = useState<boolean | null>(null)
  const field = useRef<HTMLInputElement>(null)
  const copyAttempt = useRef(0)
  const hide = useCallback(() => {
    copyAttempt.current++
    setReveal(undefined)
    if (field.current?.readOnly) field.current.setSelectionRange(0, 0)
  }, [])
  useEffect(() => {
    const mask = () => { if (document.hidden) hide() }
    document.addEventListener("visibilitychange", mask)
    window.addEventListener("pagehide", hide)
    return () => {
      document.removeEventListener("visibilitychange", mask)
      window.removeEventListener("pagehide", hide)
    }
  }, [hide])
  useEffect(() => {
    // A clipboard refusal never grants permission to reveal a credential.
    // Select it for manual copying only after an explicit reveal.
    if (readOnly && visible && copied === false && !document.hidden) field.current?.select()
  }, [readOnly, visible, copied])
  const copy = async () => {
    // A delayed clipboard denial must not reveal a key that the person
    // has hidden, or select a replacement field on a different screen.
    const attempt = ++copyAttempt.current
    const current = () => attempt === copyAttempt.current && !document.hidden && field.current?.value === value
    try {
      const native = await nativeCopyText(value)
      if (!current()) return
      if (native === null) await navigator.clipboard.writeText(value)
      if (native === false) throw new Error()
      if (current()) setCopied(true)
    } catch {
      if (!current()) return
      setCopied(false)
    }
  }
  return (
    <div className="pt-field">
      <label htmlFor={id}>{label}</label>
      <div className="pt-credential">
        <input ref={field} id={id} type={visible ? "text" : "password"} value={value} autoComplete="off"
          spellCheck={false} autoCapitalize="none" autoCorrect="off" required readOnly={readOnly}
          onChange={e => onChange?.(e.target.value)} />
        <button type="button" className="pt-icon" aria-label={visible ? t("Hide key") : t("Show key")}
          aria-pressed={visible} onClick={() => visible ? hide() : setReveal(value ? "filled" : "empty")}>
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
        {readOnly && (
          <button type="button" className="pt-icon" aria-label={t("Copy")} onClick={() => void copy()}>
            {copied ? <Check size={18} /> : <Copy size={18} />}
          </button>
        )}
      </div>
      {copied !== null && <small role="status">
        {copied ? t("Copied") : visible ? t("Select the text and copy it manually.") :
          t("Copy failed. Choose Show key to copy it manually.")}
      </small>}
    </div>
  )
}

export function Dialog({ title, children, close, busy = false, className = "" }: {
  title: ReactNode; children: ReactNode; close: () => void; busy?: boolean; className?: string
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby={id} className={"pt-modal " + className} onCancel={e => { e.preventDefault(); if (!busy) close() }}>
      <div className="pt-row">
        <h2 id={id}>{title}</h2>
        <button type="button" className="pt-icon" disabled={busy} aria-label={t("Close")} onClick={close}><X size={19} /></button>
      </div>
      {children}
    </dialog>
  )
}

// Keep keystrokes local. A directory or a page of permission controls only
// needs to render again when the filter actually changes.
export const SearchField = memo(function SearchField({ label, filter, commit }: {
  label: string; filter: string; commit: (value: string) => void
}) {
  const [input, setInput] = useState(filter)
  const [problem, setProblem] = useState<TeamProblem>()
  const [composing, compose] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const text = input.trim()
    if (composing || text === filter) return
    const timer = window.setTimeout(() => commit(text), 150)
    return () => window.clearTimeout(timer)
  }, [input, filter, composing, commit])
  return (
    <>
      <div className="pt-search">
        <Search aria-hidden size={16} />
        <input ref={field} type="search" value={input} aria-label={label} placeholder={label} maxLength={120}
          autoComplete="off" {...sharedInput(setInput, setProblem)}
          onCompositionStart={() => compose(true)} onCompositionEnd={() => compose(false)}
          onKeyDown={event => {
            if (event.key !== "Enter" || composing || isImeKey(event.nativeEvent)) return
            event.preventDefault()
            if (input.trim() !== filter) commit(input.trim())
          }} />
        {input && <button type="button" className="pt-icon" aria-label={t("Clear search")} onClick={() => {
          setProblem(undefined)
          setInput("")
          commit("")
          field.current?.focus()
        }}><X size={16} /></button>}
      </div>
      {problem && <Problem problem={problem} />}
    </>
  )
})
