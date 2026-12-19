import { useSyncExternalStore } from "react"

/*
 * Stick-to-bottom state for the transcript (implemented by lane b; ComposerContainer in lane c reads it for the tray "Scroll to bottom" button and new count, D21).
 * Mirrors PlayStickTray in #/play: TranscriptContainer reports PiTranscript's onStickChange into this module store (piTranscriptStick.report)
 * and registers PiTranscript's ref (piTranscriptStick.handle); onScrollDown calls its scrollToBottom. One transcript per page.
 * Return shape is a cross-lane contract (R2/p5-lanes.md section 2); lane b changes implementation only.
 */
export interface PiTranscriptStick {
  /** Scrolled away from bottom: tray shows "Scroll to bottom" */
  scrollDown: boolean
  /** Number of new messages arrived while away from bottom */
  newCount: number
  onScrollDown: () => void
}

type StickState = { atBottom: boolean; newCount: number }

const AT_BOTTOM: StickState = { atBottom: true, newCount: 0 }
let state: StickState = AT_BOTTOM
const subs = new Set<() => void>()

/** Imperative handle for PiTranscript (subset of PiTranscriptHandle needing only scrollToBottom) */
type StickHandle = { scrollToBottom: () => void }

/** Used by TranscriptContainer: report stick state, register ref, reset on unmount */
export const piTranscriptStick = {
  /** PiTranscript onStickChange (reports once on mount; skips notifying if unchanged) */
  report(next: StickState): void {
    if (next.atBottom === state.atBottom && next.newCount === state.newCount) return
    state = next.atBottom && next.newCount === 0 ? AT_BOTTOM : { atBottom: next.atBottom, newCount: next.newCount }
    for (const f of subs) f()
  },
  /** PiTranscript ref (React 19 ref callback: handle on mount, null on unmount) */
  handle: { current: null as StickHandle | null },
  /** Transcript unmounted (route/session switch): reset to bottom so tray won't keep a stale "Scroll to bottom" button */
  reset(): void {
    piTranscriptStick.report(AT_BOTTOM)
  },
}

function subscribe(f: () => void): () => void {
  subs.add(f)
  return () => {
    subs.delete(f)
  }
}

const getState = () => state

const scrollDown = () => piTranscriptStick.handle.current?.scrollToBottom()

export function useTranscriptStick(): PiTranscriptStick {
  const s = useSyncExternalStore(subscribe, getState, getState)
  return { scrollDown: !s.atBottom, newCount: s.atBottom ? 0 : s.newCount, onScrollDown: scrollDown }
}
