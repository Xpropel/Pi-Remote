import { useState, type KeyboardEvent } from "react"
import { activeOptionIndex, nextOptionIndex } from "@/pi/model/composerInput"

/**
 * Active row for listbox + aria-activedescendant (P4, design §4.7: command palette, model menu, folder picker, slash / @ menus).
 * Focus stays on the host (search input / composer / listbox); Up/Down / Home / End only change the active row; Enter selection is handled by the caller.
 * enabled = whether each row is selectable (disabled rows skipped); falls back to first enabled row if wanted is disabled.
 * initial takes effect only when the first batch of rows arrives: if the list opens empty (model menu queries device on open), it still lands on initial instead of row 0.
 */
export function useListNav(enabled: readonly boolean[], initial = 0) {
  const [wanted, setWanted] = useState(initial)
  const [filled, setFilled] = useState(enabled.length > 0)
  if (!filled && enabled.length > 0) {
    setFilled(true)
    setWanted(initial)
  }
  const active = activeOptionIndex(enabled, wanted)
  /** Returns true when handled (preventDefault called). When withHomeEnd = false, Home / End stay with the input cursor */
  const onKeyDown = (event: KeyboardEvent, withHomeEnd = false): boolean => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false
    const key = event.key
    if (key !== "ArrowDown" && key !== "ArrowUp" && !(withHomeEnd && (key === "Home" || key === "End"))) return false
    const next = nextOptionIndex(enabled, active, key)
    if (next < 0) return false
    event.preventDefault()
    setWanted(next)
    return true
  }
  return { active, setActive: setWanted, onKeyDown }
}
