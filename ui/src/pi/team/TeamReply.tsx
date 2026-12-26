import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { AgentProse } from "@/components/kit/stream/AgentProse"
import { PiProse } from "@/components/pi/conversation/PiProse"
import { plainParagraph, replySections } from "./sections"

type Watcher = (visible: boolean) => void
type Group = { observer: IntersectionObserver; watchers: Map<Element, Watcher> }
const groups = new WeakMap<HTMLElement, Group>()

// One observer per transcript. Keep the complete text in the DOM so browser
// find, selection and screen readers can reach it before rich rendering.
function observe(root: HTMLElement, target: HTMLElement, watch: Watcher) {
  let group = groups.get(root)
  if (!group) {
    const watchers = new Map<Element, Watcher>()
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) watchers.get(entry.target)?.(entry.isIntersecting)
    }, { root, rootMargin: "125% 0px" })
    group = { observer, watchers }
    groups.set(root, group)
  }
  const { observer, watchers } = group
  watchers.set(target, watch)
  observer.observe(target)
  return () => {
    watchers.delete(target)
    observer.unobserve(target)
    if (!watchers.size) {
      observer.disconnect()
      groups.delete(root)
    }
  }
}

type Anchor = { root: HTMLElement; height: number; above: boolean; end: boolean; scroll: number }
const Section = memo(function Section({ text, eager, live }: { text: string; eager: boolean; live: boolean }) {
  const node = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(typeof IntersectionObserver === "undefined")
  const anchor = useRef<Anchor | undefined>(undefined)
  const rich = ready || eager
  useEffect(() => {
    const target = node.current
    if (rich || !target) return
    const root = target.closest<HTMLElement>(".pt-transcript")
    if (!root) { setReady(true); return }
    let frame: number | undefined
    const show = () => {
      if (!target.isConnected) return
      const bounds = target.getBoundingClientRect()
      const viewport = root.getBoundingClientRect()
      const margin = Math.max(viewport.width, viewport.height) * 1.25
      if (bounds.top > viewport.bottom + margin || bounds.bottom < viewport.top - margin) return
      const selection = document.getSelection()
      if (selection && !selection.isCollapsed && selection.containsNode(target, true)) {
        document.addEventListener("selectionchange", show, { once: true })
        return
      }
      anchor.current = {
        root, height: target.offsetHeight, scroll: root.scrollTop, above: bounds.bottom <= viewport.top,
        end: root.scrollHeight - root.scrollTop - root.clientHeight < 56,
      }
      setReady(true)
    }
    const stop = observe(root, target, visible => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (visible) frame = requestAnimationFrame(show)
    })
    return () => {
      stop()
      document.removeEventListener("selectionchange", show)
      if (frame !== undefined) cancelAnimationFrame(frame)
    }
  }, [rich])
  useLayoutEffect(() => {
    const old = anchor.current
    if (!rich || !old || !node.current) return
    anchor.current = undefined
    const { root } = old
    if (Math.abs(old.scroll - root.scrollTop) > 2) return
    if (old.end) root.scrollTop = root.scrollHeight
    else if (old.above) root.scrollTop += node.current.offsetHeight - old.height
  }, [rich])
  const plain = rich && plainParagraph(text)
  const active = live && (!text.endsWith("\n\n") || /^ {0,3}(?:\x60{3,}|~{3,})/m.test(text))
  return (
    <div className="pt-section" ref={node}>
      {!rich ? <div className="pt-source" style={{ containIntrinsicBlockSize: "auto " + (text.length * 0.62) + "px" }}>{text}</div>
        : plain ? <AgentProse data-pi-part="prose"><p>{plain}</p></AgentProse>
          : <PiProse markdown={text} streaming={active} />}
    </div>
  )
})

export const TeamReply = memo(function TeamReply({ text, streaming }: { text: string; streaming: boolean }) {
  const sections = replySections(text)
  const eager = sections.at(-1)!.length < 720 ? 2 : 1
  return sections.map((part, index) => (
    <Section key={index} text={part} eager={index >= sections.length - eager} live={streaming && index === sections.length - 1} />
  ))
})
