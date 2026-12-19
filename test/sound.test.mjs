// R5-4 supplemental test: completion sound consumption decision logic (previously zero coverage).
// sound.ts couples React, preference reads, and WebAudio; the decision logic was extracted into the pure
// zero-import module soundDecision.ts tested directly here. Wiring in sound.ts (live double-gate args,
// hook consumption loop, tone scheduling) is pinned via source assertions. No browser or React needed.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  completionSoundGate,
  decideTurnEndSound,
  toneSpecsFor,
} from "../ui/src/chat/composer/soundDecision.ts"

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const soundTs = source("../ui/src/chat/composer/sound.ts")

/* ---------------- Double gate: enabled x page away ---------------- */

test("sound double gate: muted when disabled (focused or away)", () => {
  assert.equal(completionSoundGate({ enabled: false, away: true }), false)
  assert.equal(completionSoundGate({ enabled: false, away: false }), false)
})

test("sound double gate: muted when enabled but page is focused", () => {
  assert.equal(completionSoundGate({ enabled: true, away: false }), false)
})

test("sound double gate: plays only when enabled and page is away", () => {
  assert.equal(completionSoundGate({ enabled: true, away: true }), true)
})

/* ---------------- turnEnd consumption: seq dedup / silent consume ---------------- */

test("sound consume: new seq arriving while away consumes and plays done", () => {
  const d = decideTurnEndSound({ seq: 7, error: false, consumedSeq: 0, away: true })
  assert.deepEqual(d, { consume: true, kind: "done" })
})

test("sound consume: consumes silently when focused without replaying later when away", () => {
  // Arrives while focused: seq marked consumed with kind=null (silent).
  const focused = decideTurnEndSound({ seq: 7, error: false, consumedSeq: 0, away: false })
  assert.deepEqual(focused, { consume: true, kind: null })
  // Re-evaluated later while away: already consumed, must not replay or re-consume.
  const laterAway = decideTurnEndSound({ seq: 7, error: false, consumedSeq: 7, away: true })
  assert.deepEqual(laterAway, { consume: false, kind: null })
})

test("sound consume: same seq consumed once; repeated away evaluation stays silent", () => {
  const first = decideTurnEndSound({ seq: 3, error: false, consumedSeq: 0, away: true })
  assert.deepEqual(first, { consume: true, kind: "done" })
  const again = decideTurnEndSound({ seq: 3, error: false, consumedSeq: 3, away: true })
  assert.deepEqual(again, { consume: false, kind: null })
})

test("sound consume: only a newer seq triggers playback again", () => {
  const first = decideTurnEndSound({ seq: 3, error: false, consumedSeq: 0, away: true })
  assert.equal(first.kind, "done")
  const next = decideTurnEndSound({ seq: 4, error: false, consumedSeq: 3, away: true })
  assert.deepEqual(next, { consume: true, kind: "done" })
})

/* ---------------- Tone selection: error vs done ---------------- */

test("sound consume: error uses error tone and done uses done tone", () => {
  const err = decideTurnEndSound({ seq: 9, error: true, consumedSeq: 0, away: true })
  assert.deepEqual(err, { consume: true, kind: "error" })
  const ok = decideTurnEndSound({ seq: 9, error: false, consumedSeq: 0, away: true })
  assert.deepEqual(ok, { consume: true, kind: "done" })
  // Focused error signals are also consumed silently without making an exception.
  const errFocused = decideTurnEndSound({ seq: 9, error: true, consumedSeq: 0, away: false })
  assert.deepEqual(errFocused, { consume: true, kind: null })
})

test("tone specs: done ascends once; error descends twice; distinct parameters", () => {
  const done = toneSpecsFor("done")
  assert.deepEqual(done, [{ from: 587, to: 880, at: 0, dur: 0.18 }])
  assert.ok(done[0].to > done[0].from, "done must ascend")

  const error = toneSpecsFor("error")
  assert.deepEqual(error, [
    { from: 262, to: 247, at: 0, dur: 0.11 },
    { from: 196, to: 185, at: 0.13, dur: 0.17 },
  ])
  assert.ok(error.every((t) => t.to < t.from), "error must descend twice")
  assert.notDeepEqual(toneSpecsFor("done"), toneSpecsFor("error"))
})

/* ---------------- sound.ts wiring: live argument sources ---------------- */

test("sound wiring: playCompletionSound reads live toggle and pageAway", () => {
  // P13: settings v2 passes enabled; otherwise reads legacy completionSoundEnabled() directly without caching in state.
  assert.match(soundTs, /const enabled = options\.enabled \?\? completionSoundEnabled\(\)/)
  assert.match(soundTs, /completionSoundGate\(\{ enabled, away: pageAway\(\), requireAway: options\.requireAway !== false \}\)/)
  assert.doesNotMatch(soundTs, /useState\(completionSoundEnabled/)
  // P7 B4: reads toggle from pi/hooks/useLegacyStyle (same legacy key pi_remote_style)
  assert.match(soundTs, /loadLegacyStyle\(\)\.completionSound === true/)
})

test("sound wiring: hook consumes seq via decideTurnEndSound and plays only when kind is non-null", () => {
  assert.match(soundTs, /decideTurnEndSound\(\{[\s\S]*?seq: signal\.seq,[\s\S]*?error: signal\.error,[\s\S]*?consumedSeq: consumedRef\.current,[\s\S]*?away,[\s\S]*?awayOnly: onlyWhenAway,[\s\S]*?\}\)/)
  assert.match(soundTs, /if \(!decision\.consume\) return/)
  assert.match(soundTs, /consumedRef\.current = signal\.seq/)
  assert.match(soundTs, /if \(decision\.kind\) playCompletionSound\(decision\.kind, \{ enabled: soundEnabled, requireAway: onlyWhenAway \}\)/)
  // Signal remains scoped to the current room (matching badge), ignoring other rooms.
  assert.match(soundTs, /relay\.turnEnd\.roomId === relay\.roomId/)
})

test("settings v2 sound: disabled event / disabled sound / away-only all consume silently", () => {
  const always = { seq: 12, error: false, consumedSeq: 0, away: false, awayOnly: false }
  assert.equal(decideTurnEndSound(always).kind, "done", "always notify: plays even when focused")
  assert.equal(decideTurnEndSound({ ...always, enabled: false }).kind, null, "sound disabled")
  assert.equal(decideTurnEndSound({ ...always, doneEnabled: false }).kind, null, "done event disabled")
  assert.equal(decideTurnEndSound({ ...always, error: false, errorEnabled: false }).kind, "done", "error disabled does not block done")
  assert.equal(decideTurnEndSound({ ...always, error: true, errorEnabled: false }).kind, null, "error event disabled")
  assert.equal(decideTurnEndSound({ ...always, awayOnly: true }).kind, null, "away-only: silent when focused")
  assert.equal(completionSoundGate({ enabled: true, away: false, requireAway: false }), true)
  assert.equal(completionSoundGate({ enabled: true, away: false, requireAway: true }), false)
})

test("sound wiring: playTones schedules toneSpecsFor entries and silently skips when unlocked AudioContext is unavailable", () => {
  assert.match(soundTs, /for \(const spec of toneSpecsFor\(kind\)\) scheduleTone\(ctx, spec\)/)
  assert.match(soundTs, /if \(!ctx \|\| ctx\.state !== "running"\) return false/)
  // Preview bypasses double gate: calls playTones directly so disabled toggle never blocks preview.
  const testSoundBody = soundTs.split("export function playTestSound")[1].split("export function useCompletionSound")[0]
  assert.match(testSoundBody, /playTones\(kind\)/)
  assert.ok(!/playCompletionSound/.test(testSoundBody), "preview must not go through the double gate")
})
