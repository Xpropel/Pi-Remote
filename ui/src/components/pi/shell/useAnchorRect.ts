import { useLayoutEffect, useState, type RefObject } from "react"

export interface AAnchorRect {
  left: number
  top: number
  width: number
  height: number
}

/**
 * Static screenshot overlay positioning: measures the element matching selector inside PiRoot relative to container (fixed row heights unaffected by fonts).
 * Remeasures when container resizes.
 */
export function useAnchorRect(containerRef: RefObject<HTMLElement | null>, selector: string): AAnchorRect | null {
  const [rect, setRect] = useState<AAnchorRect | null>(null)
  useLayoutEffect(() => {
    const box = containerRef.current
    if (!box) return
    const scope: ParentNode = box.closest("[data-pi-root]") ?? document
    const measure = () => {
      const el = scope.querySelector(selector)
      if (!el) return
      const a = el.getBoundingClientRect()
      const b = box.getBoundingClientRect()
      setRect((prev) => {
        const next = { left: a.left - b.left, top: a.top - b.top, width: a.width, height: a.height }
        if (prev && prev.left === next.left && prev.top === next.top && prev.width === next.width && prev.height === next.height) return prev
        return next
      })
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box)
    return () => ro.disconnect()
  }, [containerRef, selector])
  return rect
}
