import { useId, useLayoutEffect, useRef, useState } from "react"

/** Save stays visible while the form scrolls. Keep its feedback visible
 * too, and take the user to the field that needs a correction. */
export function useConfigFeedback<Field extends string>() {
  const [issue, setIssue] = useState<{ message: string; field?: Field } | null>(null)
  const invalid = useRef<HTMLInputElement>(null)
  const summary = useRef<HTMLDivElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    if (!issue) return
    const input = invalid.current
    const target = input ?? summary.current
    target?.focus({ preventScroll: true })
    input?.scrollIntoView({ block: "nearest" })
  }, [issue])

  const setError = (message: string | null, field?: Field) => setIssue(message ? { message, field } : null)
  const clearField = (field: Field) => {
    if (issue?.field === field) setIssue(null)
  }
  const feedback = issue && (
    <div ref={summary} id={id} className="settings-modal-error settings-modal-feedback" role="alert" tabIndex={-1}>
      {issue.message}
    </div>
  )
  const field = (name: Field, hint?: string) => issue?.field === name
    ? { ref: invalid, "aria-invalid": true, "aria-describedby": id, onInput: () => clearField(name) }
    : { "aria-describedby": hint }
  return { setError, feedback, field, clearField }
}
