import type { MouseEvent as ReactMouseEvent } from "react"

/** A local action can remove its dialog in the first click of a double
 * click. The next click is then hit-tested against an unrelated button
 * underneath. Consume only the continuation at the same coordinates.
 * Keyboard activation and the next independent gesture pass through. */
export function guardDialogClick(event: ReactMouseEvent<HTMLElement>) {
  if (!event.detail || event.button !== 0) return
  const { clientX, clientY, timeStamp } = event
  const doc = event.currentTarget.ownerDocument
  doc.addEventListener("click", next => {
    if (next.detail < 2 || next.button !== 0 || next.timeStamp - timeStamp > 1000) return
    if (Math.abs(clientX - next.clientX) > 4 || Math.abs(clientY - next.clientY) > 4) return
    next.preventDefault()
    next.stopImmediatePropagation()
  }, { once: true, capture: true })
}
