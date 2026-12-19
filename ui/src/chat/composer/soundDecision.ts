/** Pure decision logic for completion chimes: zero imports, no DOM / React / preference reads; directly unit-testable.
 *
 *  sound.ts handles only side effects (reading prefs on the spot, checking page visibility, WebAudio playback,
 *  AudioContext unlock); "should it play, which chime, and is this turnEnd signal consumed"
 *  are all decided here. Keep in sync with sound.ts header comments; never edit only one.
 */

export type CompletionSoundKind = "done" | "error" | "waiting"

export type ToneSpec = { from: number; to: number; at: number; dur: number }

/**
 * Chime palette:
 *  - done: ascending single interval (D5 → A5), brief closing cadence;
 *  - error: descending two-note (C4 flat → G3 flat), second note slightly longer;
 *  - waiting: ascending arpeggio (C5 → E5 → G5), questioning feel distinct from "done".
 */
export function toneSpecsFor(kind: CompletionSoundKind): ToneSpec[] {
  if (kind === "done") return [{ from: 587, to: 880, at: 0, dur: 0.18 }]
  if (kind === "waiting") {
    return [
      { from: 523, to: 659, at: 0, dur: 0.14 },
      { from: 784, to: 784, at: 0.16, dur: 0.12 },
    ]
  }
  return [
    { from: 262, to: 247, at: 0, dur: 0.11 },
    { from: 196, to: 185, at: 0.13, dur: 0.17 },
  ]
}

/**
 * Double gate: enabled (passed by caller from current prefs at play time) AND (by default) page away.
 * With Settings > Notifications "Always notify", requireAway = false so it plays even while focused; otherwise silent no-op.
 */
export function completionSoundGate(input: { enabled: boolean; away: boolean; requireAway?: boolean }): boolean {
  return input.enabled && (input.requireAway === false || input.away)
}

export type TurnEndSoundDecision = {
  /** Whether to mark this seq consumed: always consume new seqs; leave already-consumed seqs alone. */
  consume: boolean
  /** Chime kind to play; null = silent (consumed quietly while focused, or seq already consumed). */
  kind: CompletionSoundKind | null
}

/**
 * Consumption decision for one turnEnd signal:
 *  - Same seq as consumed seq → do not re-consume or play (at most once per turn);
 *  - New seq → consume first, then decide whether to play: if sound off / event type disabled / focused while away-only,
 *    consume silently (kind=null) so blurring later will not replay it because seq is already recorded;
 *    otherwise pick tone: "error" for error end, "done" for normal end.
 *  enabled / doneEnabled / errorEnabled / awayOnly come from settings v2 prefs.notifications;
 *  omitting them preserves legacy behavior (enabled=true, both event types on, away-only).
 */
export function decideTurnEndSound(input: {
  seq: number
  error: boolean
  consumedSeq: number
  away: boolean
  enabled?: boolean
  doneEnabled?: boolean
  errorEnabled?: boolean
  awayOnly?: boolean
}): TurnEndSoundDecision {
  if (input.seq === input.consumedSeq) return { consume: false, kind: null }
  const eventEnabled = input.error ? input.errorEnabled !== false : input.doneEnabled !== false
  const audible = input.enabled !== false && eventEnabled && (input.awayOnly === false || input.away)
  return { consume: true, kind: audible ? (input.error ? "error" : "done") : null }
}
