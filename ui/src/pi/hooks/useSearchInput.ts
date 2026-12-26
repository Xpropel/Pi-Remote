import { useState, type ChangeEvent, type CompositionEvent } from "react"

/** Intermediate IME text stays in the input. Cancel the previous query as
 * composition begins, then share only the committed term with the index. */
export function useSearchInput(value: string, commit?: (value: string) => void) {
  const [draft, setDraft] = useState<string | null>(null)
  const [local, setLocal] = useState(value)
  const set = (next: string) => {
    if (commit) commit(next)
    else setLocal(next)
  }
  return {
    value: draft ?? (commit ? value : local),
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      const next = event.currentTarget.value
      if (draft !== null || (event.nativeEvent as InputEvent).isComposing) setDraft(next)
      else set(next)
    },
    onCompositionStart: (event: CompositionEvent<HTMLInputElement>) => {
      setDraft(event.currentTarget.value)
      set("")
    },
    onCompositionEnd: (event: CompositionEvent<HTMLInputElement>) => {
      setDraft(null)
      set(event.currentTarget.value)
    },
  }
}
