// R3-6 context usage ring: presentation decision (contextRingOf) fixture checks + status row wiring assertions.
// P7 B2f (decisions 8, 17): removed two wiring tests reading legacy ComposerFooter (chat/ui.tsx, settings.css);
// usage now checks the new UI: ComposerContainer uses contextReadout from relay/contextUsage and passes it to PiComposerStatusRow.
// Rule: render a ring only with a trusted ratio matching contextReadout.percent;
// none / untrusted / trusted window without usage -> omit ring and show honest text only.
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { contextReadout, contextRingOf } from "../ui/src/relay/contextUsage.ts"

test("ring: trusted window ratio matches contextReadout.percent", () => {
  const half = contextReadout({ tokens: 64000, contextWindow: 128000, percent: 50 })
  assert.equal(half.state, "ok")
  const ring = contextRingOf(half.percent)
  assert.ok(ring != null)
  assert.equal(ring.fraction, half.percent)
  assert.equal(ring.fraction, 0.5)
  assert.equal(ring.tone, "ok")

  const tiny = contextReadout({ tokens: 1561, contextWindow: 1_000_000, percent: 0.1561 })
  const tinyRing = contextRingOf(tiny.percent)
  assert.ok(tinyRing != null)
  assert.ok(Math.abs(tinyRing.fraction - tiny.percent) < 1e-12)
  assert.equal(tinyRing.tone, "ok")
})

test("ring: tone thresholds >=70% warn, >=90% bad", () => {
  assert.equal(contextRingOf(0.69)?.tone, "ok")
  assert.equal(contextRingOf(0.7)?.tone, "warn")
  assert.equal(contextRingOf(0.89)?.tone, "warn")
  assert.equal(contextRingOf(0.9)?.tone, "bad")
})

test("ring: >100% clamps full while keeping the true percentage in text", () => {
  const overflow = contextReadout({ tokens: 200000, contextWindow: 128000, percent: 156.25 })
  assert.ok(overflow.percent > 1)
  const ring = contextRingOf(overflow.percent)
  assert.ok(ring != null)
  assert.equal(ring.fraction, 1)
  assert.equal(ring.tone, "bad")
  assert.equal(overflow.label, "Context 156.3%")
})

test("ring: omitted for none / untrusted / missing usage (honest text only)", () => {
  const none = contextReadout(null)
  assert.equal(none.state, "none")
  assert.equal(contextRingOf(none.percent), null)

  const untrusted = contextReadout({ tokens: 1561, contextWindow: 1280, percent: 122 })
  assert.equal(untrusted.state, "untrusted")
  assert.equal(untrusted.percent, null)
  assert.equal(contextRingOf(untrusted.percent), null)
  assert.match(untrusted.label, /window unknown/i)
  assert.equal(untrusted.label.includes("%"), false)

  const noFraction = contextReadout({ contextWindow: 200000 })
  assert.equal(noFraction.state, "ok")
  assert.equal(noFraction.percent, null)
  assert.equal(contextRingOf(noFraction.percent), null)
  assert.equal(noFraction.label, "Window 200,000")

  assert.equal(contextRingOf(null), null)
  assert.equal(contextRingOf(undefined), null)
  assert.equal(contextRingOf(Number.NaN), null)
})


test("ring percentage structured split (R4-3): labelParts splits percent only with a trusted ratio", () => {
  // Invariant: label === before + (percent ?? "") + after holds across all four states
  const cases = [
    contextReadout({ tokens: 64000, contextWindow: 128000, percent: 50 }),
    contextReadout({ tokens: 200000, contextWindow: 128000, percent: 156.25 }),
    contextReadout(null),
    contextReadout({ tokens: 1561, contextWindow: 1280, percent: 122 }),
    contextReadout({ contextWindow: 200000 }),
  ]
  for (const readout of cases) {
    const { before, percent, after } = readout.labelParts
    assert.equal(readout.label, before + (percent ?? "") + after)
  }

  // Trusted ratio: percent holds raw percentText, prefixed by "Context "
  const half = contextReadout({ tokens: 64000, contextWindow: 128000, percent: 50 })
  assert.deepEqual(half.labelParts, { before: "Context ", percent: "50%", after: "" })

  // Over 100%: preserves raw label and still splits out the percentage
  const overflow = contextReadout({ tokens: 200000, contextWindow: 128000, percent: 156.25 })
  assert.equal(overflow.label, "Context 156.3%")
  assert.deepEqual(overflow.labelParts, { before: "Context ", percent: "156.3%", after: "" })

  // Honest states: percent is null and before holds the exact label
  const none = contextReadout(null)
  assert.deepEqual(none.labelParts, { before: "", percent: null, after: "" })
  const untrusted = contextReadout({ tokens: 1561, contextWindow: 1280, percent: 122 })
  assert.equal(untrusted.labelParts.percent, null)
  assert.equal(untrusted.labelParts.before, untrusted.label)
  const noFraction = contextReadout({ contextWindow: 200000 })
  assert.equal(noFraction.labelParts.percent, null)
  assert.equal(noFraction.labelParts.before, "Window 200,000")
})
test("ring wiring (P7 B2f new UI): ComposerContainer computes contextReadout, PiComposerStatusRow renders PiContextRing", () => {
  const container = readFileSync(new URL("../ui/src/pi/containers/ComposerContainer.tsx", import.meta.url), "utf8")
  const statusRow = readFileSync(new URL("../ui/src/components/pi/composer/PiComposerStatusRow.tsx", import.meta.url), "utf8")
  assert.match(container, /import \{ contextReadout \} from "@\/relay\/contextUsage"/)
  assert.match(container, /context: contextReadout\(relay\.usage\?\.contextUsage\)/)
  assert.match(statusRow, /PiContextRing/)
})
