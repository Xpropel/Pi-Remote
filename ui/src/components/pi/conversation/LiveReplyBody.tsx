import { Component, createRef, type ReactNode } from "react"
import type { PiAssistantItem } from "@/components/pi/shared/types"

interface Props {
  item: PiAssistantItem
  scope?: string
  beforeAppend?: () => void
  children: ReactNode
  /** Omit when the surrounding transcript already watches selections. */
  onRead?: (value: true) => void
}

type SelectionPin = {
  region: HTMLElement
  selected: string
  startAt: number
  through: string
  backwards: boolean
  viewport: HTMLElement
  top: number
}

function capture(root: HTMLElement): SelectionPin | null {
  const selection = root.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1 ||
      !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null
  if (root.ownerDocument.activeElement?.matches("input,textarea,[contenteditable=true]")) return null
  const viewport = root.closest<HTMLElement>("[data-pi-scroller],[data-cw-scroller]")
  if (!viewport) return null
  const range = selection.getRangeAt(0)
  const anchor = range.startContainer
  const element = anchor.nodeType === 1 ? anchor as Element : anchor.parentElement
  if (!element?.closest('[data-pi-part="prose"]')) return null
  // Offscreen sections can finish rendering above the selection. Count
  // from its own section wherever possible, independent of that reflow.
  const section = element.closest<HTMLElement>(".pi-reply-section")
  const region = section?.contains(range.endContainer) ? section : root
  const start = range.cloneRange()
  start.selectNodeContents(region)
  start.setEnd(range.startContainer, range.startOffset)
  const before = start.toString()
  const selected = selection.toString()
  const through = before + range.toString()
  // An unsplittable block can be several MiB. Never walk all of it on
  // every token. A normal section is roughly 1–4 KiB.
  if (!selected || through.length > 128 * 1024 || before === through) return null
  return {
    region, selected, startAt: before.length, through,
    backwards: selection.focusNode === range.startContainer && selection.focusOffset === range.startOffset,
    viewport, top: range.getBoundingClientRect().top,
  }
}

function restore(root: HTMLElement, saved: SelectionPin) {
  const { region, selected, through, startAt, viewport } = saved
  const selection = root.ownerDocument.getSelection()
  if (!selection || !viewport.contains(root) || !root.contains(region)) return
  if (!selection.isCollapsed && (!root.contains(selection.anchorNode) || !root.contains(selection.focusNode))) return
  if (selection.toString() !== selected) {
    // Compare at the original text offset, never search for an occurrence
    // of the selected phrase. A correction or an ambiguous match is left alone.
    const walker = root.ownerDocument.createTreeWalker(region, NodeFilter.SHOW_TEXT)
    let start: Text | undefined
    let offset = 0, index = 0
    let node: Node | null
    while ((node = walker.nextNode())) {
      const text = node as Text
      // A complete Markdown document has separator text nodes between
      // blocks. Its streaming paragraphs were rendered independently.
      if (text.data === "\n" && through[index] !== "\n" &&
          text.previousSibling?.nodeType === 1 && text.nextSibling?.nodeType === 1) continue
      const end = index + text.length
      if (through.slice(index, end) !== text.data.slice(0, through.length - index)) return
      if (!start && end > startAt) {
        start = text
        offset = startAt - index
      }
      if (end >= through.length && start) {
        const last = through.length - index
        if (saved.backwards) selection.setBaseAndExtent(text, last, start, offset)
        else selection.setBaseAndExtent(start, offset, text, last)
        if (selection.toString() !== selected) selection.removeAllRanges()
        break
      }
      index = end
    }
  }
  if (!selection.rangeCount || selection.toString() !== selected) return
  const top = selection.getRangeAt(0).getBoundingClientRect().top
  if (Math.abs(top - saved.top) > 1) viewport.scrollTop += top - saved.top
}

// Capture only across this React commit. Neither a saved selection nor
// its text survives a new account, history generation or corrected answer.
export class LiveReplyBody extends Component<Props, Record<string, never>, SelectionPin | null> {
  private node = createRef<HTMLDivElement>()

  private remember = () => {
    const root = this.node.current
    const selection = root?.ownerDocument.getSelection()
    if (!root || !selection || selection.isCollapsed || !root.contains(selection.anchorNode)) return
    root.ownerDocument.removeEventListener("selectionchange", this.remember)
    this.props.onRead?.(true)
  }

  private watch(live?: boolean) {
    const doc = this.node.current?.ownerDocument
    if (live && this.props.onRead) doc?.addEventListener("selectionchange", this.remember)
    else doc?.removeEventListener("selectionchange", this.remember)
  }

  componentDidMount() {
    this.watch(this.props.item.live)
  }

  componentWillUnmount() {
    this.watch(false)
  }

  getSnapshotBeforeUpdate(previous: Props) {
    const { item, scope } = this.props
    const old = previous.item
    if (!this.node.current || !old.live || item === old || !scope || scope !== previous.scope ||
        old.key !== item.key || old.truncated || item.truncated) return null
    this.props.beforeAppend?.()
    const pin = capture(this.node.current)
    if (!pin || old.blocks.some((block, i) => {
      const next = item.blocks[i]
      if (block.kind === "text") return next?.kind !== "text" || !next.text.startsWith(block.text)
      return next?.kind !== block.kind
    })) return null
    return pin
  }

  componentDidUpdate(previous: Props, _state: Record<string, never>, pin?: SelectionPin | null) {
    if (previous.item.live !== this.props.item.live || !!previous.onRead !== !!this.props.onRead) {
      this.watch(this.props.item.live)
    }
    if (pin && this.node.current) restore(this.node.current, pin)
  }

  render() {
    return <div data-pi-part="assistant" ref={this.node}>{this.props.children}</div>
  }
}
