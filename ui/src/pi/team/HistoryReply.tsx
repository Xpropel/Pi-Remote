import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { PiReply } from "@/components/pi/conversation/PiReply"

type Watch = (tab?: boolean) => void
const groups = new WeakMap<HTMLElement, { observer: IntersectionObserver; waiting: Map<Element, Watch>; stop: () => void }>()
const margin = 720

function observe(root: HTMLElement, source: HTMLElement, show: Watch) {
  let group = groups.get(root)
  if (!group) {
    const waiting = new Map<Element, Watch>()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) waiting.get(entry.target)?.()
    }, { root, rootMargin: margin + "px 0px" })
    // Native scrollable tables enter the tab order only if their contents
    // overflow. Let the browser make that decision before keyboard traversal.
    const conversation = root.parentElement
    const tab = (event: KeyboardEvent) => {
      const target = event.target
      if (event.key !== "Tab" || event.defaultPrevented || !(target instanceof Element) || target.closest("dialog")) return
      if (!root.contains(target)) {
        const direction = event.shiftKey ? Node.DOCUMENT_POSITION_FOLLOWING : Node.DOCUMENT_POSITION_PRECEDING
        if (!(root.compareDocumentPosition(target) & direction)) return
      }
      for (const prepare of waiting.values()) prepare(true)
    }
    conversation?.addEventListener("keydown", tab)
    group = { observer, waiting, stop: () => conversation?.removeEventListener("keydown", tab) }
    groups.set(root, group)
  }
  const { observer, waiting, stop } = group
  waiting.set(source, show)
  observer.observe(source)
  return () => {
    waiting.delete(source)
    observer.unobserve(source)
    if (!waiting.size) {
      observer.disconnect()
      stop()
      groups.delete(root)
    }
  }
}

// Keep the entire original source selectable and searchable while an older
// reply is far from the viewport. Once formatted it stays mounted.
export function HistoryReply({ text }: { text: string }) {
  const [ready, render] = useState(false)
  const source = useRef<HTMLDivElement>(null)
  const above = useRef<{ root: HTMLElement; article: HTMLElement; height: number }>(null)
  useEffect(() => {
    const node = source.current
    if (!node || ready) return
    const root = node.closest<HTMLElement>(".pt-transcript")
    if (!root || typeof IntersectionObserver === "undefined") { render(true); return }
    const retry = () => show()
    const show = (tab = false) => {
      if (tab && !text.includes("|")) return
      if (!node.isConnected) return
      const area = root.getBoundingClientRect()
      const bounds = node.getBoundingClientRect()
      if (!tab && (bounds.top > area.bottom + margin || bounds.bottom < area.top - margin)) return
      const selection = document.getSelection()
      if (selection && !selection.isCollapsed && selection.containsNode(node, true)) {
        document.addEventListener("selectionchange", retry, { once: true })
        return
      }
      const article = node.parentElement
      if (article && bounds.bottom <= area.top && root.scrollHeight - root.clientHeight - root.scrollTop > 56) {
        above.current = { root, article, height: article.offsetHeight }
      }
      render(true)
    }
    const stop = observe(root, node, show)
    return () => {
      stop()
      document.removeEventListener("selectionchange", retry)
    }
  }, [ready, text])
  useLayoutEffect(() => {
    const old = above.current
    if (!old || !ready) return
    above.current = null
    old.root.scrollTop += old.article.offsetHeight - old.height
  }, [ready])
  return ready ? <PiReply text={text} streaming={false} scrollRoot=".pt-transcript" />
    : <div ref={source} className="pi-reply-source" style={{ contentVisibility: "visible" }}>{text}</div>
}
