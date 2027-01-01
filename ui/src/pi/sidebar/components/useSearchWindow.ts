import { useState, type UIEvent } from "react"

// Typing a broad keyword should not build thousands of DOM rows at once.
// The full match list stays local. Reveal a chunk near the scroll boundary
// or on explicit activation, including from the keyboard without scrolling.
const CHUNK = 120
export function useSearchWindow<T>(matches: T[], query: string, device: string | null) {
  const [state, setState] = useState({ query, device, count: CHUNK })
  const changed = state.query !== query || state.device !== device
  if (changed) setState({ query, device, count: CHUNK })
  const count = changed ? CHUNK : state.count
  const more = matches.length > count
  const reveal = () => {
    if (more) setState({ query, device, count: count + CHUNK })
  }
  const onScroll = (event: UIEvent<HTMLElement>) => {
    const box = event.currentTarget
    if (box.scrollHeight - box.scrollTop - box.clientHeight < 240) reveal()
  }
  return { rows: more ? matches.slice(0, count) : matches, more, reveal, onScroll }
}
