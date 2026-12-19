/** Turn-completion sound: synthesized live via WebAudio, with no bundled audio files.
 *
 *  Semantics (finalized, do not change):
 *  - The completionSound toggle is stored in existing prefs (style/prefs), off by default; silent in all cases when off.
 *  - Plays only when the page is away (blurred or hidden, same rule as faviconBadge.pageAway); silent while focused on the page.
 *  - Same source as the favicon badge: relay.turnEnd signal (current room), deduplicated by seq so each turn plays at most once; signals arriving while focused are silently consumed and do not replay on later blur.
 *  - AudioContext must be unlocked by a user gesture: created and resumed on the first pointerdown / keydown / touchend; when not unlocked (context not running), triggers silently skip without throwing or queueing -- oscillators are never attached to a suspended context.
 *  - Volume is fixed low (peak 0.15), with no separate volume setting.
 */

import { useEffect, useRef, useState } from "react"
import { loadLegacyStyle } from "@/pi/hooks/useLegacyStyle"
import { pageAway, type BadgeRelay } from "./faviconBadge"
import {
  completionSoundGate,
  decideTurnEndSound,
  toneSpecsFor,
  type CompletionSoundKind,
  type ToneSpec,
} from "./soundDecision"

export type { CompletionSoundKind } from "./soundDecision"

const PEAK = 0.15

let sharedCtx: AudioContext | null = null
let unlockWired = false

function ensureContext(): AudioContext | null {
  if (typeof window === "undefined") return null
  if (sharedCtx) return sharedCtx
  const Ctor =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (!Ctor) return null
  try {
    sharedCtx = new Ctor()
  } catch {
    return null
  }
  return sharedCtx
}

/** Install gesture unlock once: the first click/keypress wakes the context; failures are silent. */
function wireUnlock() {
  if (unlockWired || typeof window === "undefined") return
  unlockWired = true
  const unlock = () => {
    const ctx = ensureContext()
    if (ctx && ctx.state !== "running") {
      void ctx.resume().catch(() => {})
    }
  }
  window.addEventListener("pointerdown", unlock, { capture: true, passive: true })
  window.addEventListener("keydown", unlock, { capture: true })
  window.addEventListener("touchend", unlock, { capture: true, passive: true })
}

function scheduleTone(ctx: AudioContext, spec: ToneSpec) {
  const osc = ctx.createOscillator()
  const gain = ctx.createGain()
  osc.type = "sine"
  const t0 = ctx.currentTime + spec.at
  osc.frequency.setValueAtTime(Math.max(1, spec.from), t0)
  if (spec.to !== spec.from) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(1, spec.to), t0 + spec.dur)
  }
  // Fast attack / slow decay envelope avoids pops; peak is the finalized low volume.
  gain.gain.setValueAtTime(0.0001, t0)
  gain.gain.exponentialRampToValueAtTime(PEAK, t0 + 0.012)
  gain.gain.exponentialRampToValueAtTime(0.0001, t0 + spec.dur)
  osc.connect(gain)
  gain.connect(ctx.destination)
  osc.start(t0)
  osc.stop(t0 + spec.dur + 0.05)
}

/** Actually play audio. Silently skips and returns false if context is not running (locked/suspended by policy). */
function playTones(kind: CompletionSoundKind): boolean {
  const ctx = sharedCtx
  if (!ctx || ctx.state !== "running") return false
  try {
    // Tone specs are finalized in soundDecision.toneSpecsFor; just schedule each note here.
    for (const spec of toneSpecsFor(kind)) scheduleTone(ctx, spec)
    return true
  } catch {
    return false
  }
}

export function completionSoundEnabled(): boolean {
  try {
    return loadLegacyStyle().completionSound === true
  } catch {
    return false
  }
}

/**
 * Called on turn completion: plays only when enabled + page away (default) + unlocked.
 * Settings v2 "Always notify" passes requireAway:false; if any condition fails, silently no-ops (no error, no replay).
 */
export function playCompletionSound(kind: CompletionSoundKind, options: { enabled?: boolean; requireAway?: boolean } = {}) {
  wireUnlock()
  // Dual gate is finalized in soundDecision.completionSoundGate; read toggle live and share away detection with the badge.
  const enabled = options.enabled ?? completionSoundEnabled()
  if (!completionSoundGate({ enabled, away: pageAway(), requireAway: options.requireAway !== false })) return
  playTones(kind)
}

/** Settings page preview: bypasses toggle and away check; the click itself is a gesture that can unlock audio. */
export function playTestSound(kind: CompletionSoundKind) {
  wireUnlock()
  const ctx = ensureContext()
  if (!ctx) return
  if (ctx.state === "running") {
    playTones(kind)
    return
  }
  void ctx
    .resume()
    .then(() => {
      playTones(kind)
    })
    .catch(() => {})
}

export interface UseCompletionSoundOptions {
  /** Sound toggle (Settings > Notifications "Sound"); omitted = legacy key completionSound (compat for old entry points). */
  enabled?: boolean
  /** Play when a task finishes. */
  doneEnabled?: boolean
  /** Play on error. */
  errorEnabled?: boolean
  /** true = only when page is away; false = always notify (play even while page is active). */
  onlyWhenAway?: boolean
}

/**
 * Completion sound hook: consumes relay.turnEnd (current room) alongside useCompletionBadge.
 *  - Each seq is consumed once: plays and consumes when away; silently consumes when focused so later blur won't replay.
 *  - Toggle is read live at playback time so settings changes take effect on the next turn without reload.
 *  - P13: event type / away-only / always-notify are passed by the host from settings v2.
 */
export function useCompletionSound(relay: BadgeRelay, options: UseCompletionSoundOptions = {}) {
  const { enabled, doneEnabled = true, errorEnabled = true, onlyWhenAway = true } = options
  const [away, setAway] = useState(pageAway)
  const consumedRef = useRef(0)

  useEffect(() => {
    wireUnlock()
    const update = () => setAway(pageAway())
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    window.addEventListener("blur", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
      window.removeEventListener("blur", update)
    }
  }, [])

  const signal = relay.turnEnd && relay.turnEnd.roomId === relay.roomId ? relay.turnEnd : null

  useEffect(() => {
    if (!signal) return
    const soundEnabled = enabled ?? completionSoundEnabled()
    // Consume/play decision is finalized in soundDecision.decideTurnEndSound; just record and play here.
    const decision = decideTurnEndSound({
      seq: signal.seq,
      error: signal.error,
      consumedSeq: consumedRef.current,
      away,
      enabled: soundEnabled,
      doneEnabled,
      errorEnabled,
      awayOnly: onlyWhenAway,
    })
    if (!decision.consume) return
    consumedRef.current = signal.seq
    if (decision.kind) playCompletionSound(decision.kind, { enabled: soundEnabled, requireAway: onlyWhenAway })
  }, [signal, away, enabled, doneEnabled, errorEnabled, onlyWhenAway])
}
