import type { KeyboardEvent } from "react"

const ENABLED_ITEM = '[role="menuitem"]:not([aria-disabled="true"])'

/** Sheet menus use the first enabled item as their Tab stop.
 * Arrow keys wrap among enabled items. Radix handles its own menus. */
export function onSheetMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(ENABLED_ITEM))
  const at = items.indexOf(event.target as HTMLElement)
  if (at < 0) return
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault()
    items[at].click()
    return
  }
  const next = event.key === "ArrowDown" ? (at + 1) % items.length
    : event.key === "ArrowUp" ? (at - 1 + items.length) % items.length
    : event.key === "Home" ? 0
    : event.key === "End" ? items.length - 1 : -1
  if (next < 0) return
  event.preventDefault()
  items[next].focus()
}
