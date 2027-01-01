import { useLayoutEffect, useState, type KeyboardEvent, type RefObject } from "react"
import { nextOptionIndex } from "../model/composerInput.ts"

type Option = { id: string; disabled?: boolean }
type Choice = {
  query: string
  device: string | null
  // Default to the first enabled row until a deliberate choice is made.
  // null means that the chosen row disappeared while the list was open.
  id?: string | null
  peek: boolean
}

/** Asynchronous matches and catalog refreshes can move the selected row.
 * Track identity so Enter never runs a different row at the old position. */
export function useSearchNavigation(
  options: readonly Option[], query: string, device: string | null, scrollRef: RefObject<HTMLDivElement | null>,
) {
  const [choice, setChoice] = useState<Choice>({ query, device, peek: false })
  const reset = choice.query !== query || choice.device !== device
  const wanted = reset ? undefined : choice.id
  const active = options.findIndex(row => !row.disabled && (wanted === undefined || row.id === wanted))
  const activeId = options[active]?.id
  const keyPeek = !reset && choice.peek && !!activeId
  if (reset) setChoice({ query, device, peek: false })
  else if (wanted != null && active < 0) setChoice({ query, device, id: null, peek: false })

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [query, device, scrollRef])
  useLayoutEffect(() => {
    if (keyPeek && activeId) {
      scrollRef.current?.querySelector(`[id="${CSS.escape(activeId)}"]`)?.scrollIntoView({ block: "nearest" })
    }
  }, [active, activeId, keyPeek, scrollRef])

  const point = (id: string) => {
    if (id !== activeId || keyPeek) setChoice({ query, device, id, peek: false })
  }
  const blur = () => {
    if (keyPeek) setChoice({ ...choice, peek: false })
  }
  const move = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return false
    const next = nextOptionIndex(options.map(row => !row.disabled), active, event.key)
    if (next < 0) return false
    event.preventDefault()
    setChoice({ query, device, id: options[next]!.id, peek: true })
    return true
  }
  return { active, activeId, keyPeek, blur, point, move }
}
