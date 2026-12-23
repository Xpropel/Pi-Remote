import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import { Check, Copy, Eye, EyeOff, X } from "lucide-react"
import { nativeCopyText } from "@/platform/android"
import { t } from "@/i18n/index"

export function KeyField({ label, value, onChange, readOnly = false }: {
  label: string; value: string; onChange?: (value: string) => void; readOnly?: boolean
}) {
  const id = useId()
  const [visible, setVisible] = useState(false)
  const [copied, setCopied] = useState<boolean | null>(null)
  const field = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const mask = () => { if (document.hidden) setVisible(false) }
    document.addEventListener("visibilitychange", mask)
    return () => document.removeEventListener("visibilitychange", mask)
  }, [])
  const copy = async () => {
    try {
      const native = await nativeCopyText(value)
      if (native === null) await navigator.clipboard.writeText(value)
      if (native === false) throw new Error()
      setCopied(true)
    } catch {
      setCopied(false)
      setVisible(true)
      field.current?.select()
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
          aria-pressed={visible} onClick={() => setVisible(!visible)}>
          {visible ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
        {readOnly && (
          <button type="button" className="pt-icon" aria-label={t("Copy")} onClick={() => void copy()}>
            {copied ? <Check size={18} /> : <Copy size={18} />}
          </button>
        )}
      </div>
      {copied !== null && <small role="status">{copied ? t("Copied") : t("Select the text and copy it manually.")}</small>}
    </div>
  )
}

export function Dialog({ title, children, close, busy = false }: {
  title: string; children: ReactNode; close: () => void; busy?: boolean
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => {
    const dialog = ref.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={ref} aria-labelledby={id} className="pt-modal" onCancel={e => { e.preventDefault(); if (!busy) close() }}>
      <div className="pt-row">
        <h2 id={id}>{title}</h2>
        <button type="button" className="pt-icon" disabled={busy} aria-label={t("Close")} onClick={close}><X size={19} /></button>
      </div>
      {children}
    </dialog>
  )
}
