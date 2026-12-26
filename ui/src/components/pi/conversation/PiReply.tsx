import { memo, useEffect, useLayoutEffect, useRef, useState } from "react"
import { AgentProse } from "@/components/kit/stream/AgentProse"
import { PiProse, PlainReplyTable } from "@/components/pi/conversation/PiProse"
import { plainParagraph, plainTableRows, replySections, REPLY_SECTION_THRESHOLD } from "./replySections"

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

type Anchor = {
  root: HTMLElement
  height: number
  above: boolean
  end: boolean
  scroll: number
  hit?: { range: Range; y: number }
}
interface SectionProps {
  text: string
  eager: boolean
  growing: boolean
  live: boolean
  scrollRoot: string
}

const Section = memo(function Section({ text, eager, growing, live, scrollRoot }: SectionProps) {
  const node = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(typeof IntersectionObserver === "undefined")
  const anchor = useRef<Anchor | undefined>(undefined)
  const rich = ready || eager
  useEffect(() => {
    const target = node.current
    if (!target || !eager || ready || !growing) return
    const retain = () => {
      const selection = target.ownerDocument.getSelection()
      if (selection && !selection.isCollapsed && target.parentElement?.contains(selection.anchorNode)) setReady(true)
    }
    target.ownerDocument.addEventListener("selectionchange", retain)
    return () => target.ownerDocument.removeEventListener("selectionchange", retain)
  }, [eager, ready, growing])
  useEffect(() => {
    const target = node.current
    if (rich || !target) return
    const root = target.closest<HTMLElement>(scrollRoot)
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
      // A pinned transcript already follows appends and reflow. Repositioning
      // it twice can look like a deliberate scroll away from the newest text.
      const range = selection && !selection.isCollapsed && selection.rangeCount &&
        root.contains(selection.anchorNode) && root.contains(selection.focusNode) ? selection.getRangeAt(0) : null
      if (!range && target.closest('[data-pi-stick="bottom"]')) {
        setReady(true)
        return
      }
      anchor.current = {
        hit: range ? { range, y: range.getBoundingClientRect().top } : undefined,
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
  }, [rich, scrollRoot])
  useLayoutEffect(() => {
    const old = anchor.current
    if (!rich || !old || !node.current) return
    anchor.current = undefined
    const { root } = old
    if (Math.abs(old.scroll - root.scrollTop) > 2) return
    if (old.hit?.range.startContainer.isConnected && !old.hit.range.collapsed) {
      root.scrollTop += old.hit.range.getBoundingClientRect().top - old.hit.y
    } else if (old.end) root.scrollTop = root.scrollHeight
    else if (old.above) root.scrollTop += node.current.offsetHeight - old.height
  }, [rich])
  const table = rich && plainTableRows(text, live)
  const plain = rich && plainParagraph(text)
  const active = live && (!text.endsWith("\n\n") || /^ {0,3}(?:\x60{3,}|~{3,})/m.test(text))
  return (
    <div className="pi-reply-section" ref={node}>
      {!rich ? (
        <div className="pi-reply-source" style={{ containIntrinsicBlockSize: "auto " + (text.length * 0.62) + "px" }}>{text}</div>
      ) : table ? (
        <PlainReplyTable rows={table} />
      ) : plain ? (
        <AgentProse data-pi-part="prose"><p>{plain}</p></AgentProse>
      ) : (
        <PiProse markdown={text} streaming={active} />
      )}
    </div>
  )
})

interface PiReplyProps {
  text: string
  streaming: boolean
  /** A selection was already made in the short, fully rendered answer. */
  keepOpening?: boolean
  /** The nearest containing transcript scroller. Personal layouts share this default. */
  scrollRoot?: string
}

/**
 * Keep completed sections mounted while tokens arrive at the tail. A reply
 * can arrive in one frame on history load, account key recovery or resume.
 * Parse the last visible section immediately and upgrade earlier sections
 * as they approach the viewport, without dropping text from the document.
 */
export const PiReply = memo(function PiReply({ text, streaming, keepOpening, scrollRoot = "[data-pi-scroller], [data-cw-scroller]" }: PiReplyProps) {
  const sections = replySections(text)
  // A short introduction can sit just above a long table or code block.
  // Its placeholder otherwise changes height while the reader selects a row.
  const eager = sections.at(-1)!.length < 720 || (sections.at(-2)?.length ?? Infinity) < 128 ? 2 : 1
  // Short messages already had a rich opening before switching to the
  // long-reply renderer. Leave those blocks ready for native text selection.
  const [richThrough] = useState(keepOpening ? REPLY_SECTION_THRESHOLD : 0)
  let rendered = 0
  return sections.map((part, index) => {
    const existing = rendered < richThrough
    rendered += part.length
    return (
      <Section
        key={index}
        text={part}
        scrollRoot={scrollRoot}
        eager={existing || index >= sections.length - eager}
        growing={streaming && index >= sections.length - eager}
        live={streaming && index === sections.length - 1}
      />
    )
  })
})
