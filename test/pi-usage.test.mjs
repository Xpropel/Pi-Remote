import test from "node:test"
import assert from "node:assert/strict"
import { formatTokenCount, formatCount, usageDeltaOf, heatmapScaleOf, localDayKey, dayKeyDiff } from "../ui/src/pi/usage/format.ts"
import { piUsageEmptySnapshot, validateUsageSnapshot } from "../ui/src/pi/usage/validate.ts"

test("formatTokenCount: K/M abbreviations (strips trailing zeros)", () => {
  assert.equal(formatTokenCount(0), "0")
  assert.equal(formatTokenCount(999), "999")
  assert.equal(formatTokenCount(86_400), "86.4K")
  assert.equal(formatTokenCount(12_600_000), "12.6M")
  assert.equal(formatTokenCount(120_000), "120K")
})

test("formatCount: thousands separator", () => {
  assert.equal(formatCount(3214), "3,214")
})

test("usageDeltaOf: no previous window data -> Accumulating data", () => {
  assert.equal(usageDeltaOf(120, 0).show, false)
  assert.equal(usageDeltaOf(120, 0).text, "Accumulating data")
  assert.equal(usageDeltaOf(126, 100).text, "↑26%")
  assert.equal(usageDeltaOf(80, 100).text, "↓20%")
})

test("heatmapScaleOf: quantile buckets, 0 fixed at level 0, large values hit max bucket", () => {
  const scale = heatmapScaleOf([0, 0, 1, 2, 3, 4, 5, 10, 100, 1000])
  assert.equal(scale.bucketOf(0), 0)
  assert.equal(scale.bucketOf(1000), 4)
  assert.ok(scale.bucketOf(100) >= 3)
})

test("empty snapshot passes contract validation with zero totals", () => {
  const snapshot = piUsageEmptySnapshot({ deviceId: "d-test" })
  const checked = validateUsageSnapshot(snapshot)
  assert.equal(checked.ok, true)
  assert.equal(snapshot.days.length, 0)
  assert.equal(snapshot.summary.totals.tokens, 0)
  assert.equal(snapshot.range.firstDay, null)
})

test("validateUsageSnapshot: rejects sensitive keys (cost/content/cwd)", () => {
  const snapshot = piUsageEmptySnapshot()
  const bad = { ...snapshot, cost: 12 }
  assert.equal(validateUsageSnapshot(bad).ok, false)
})

test("localDayKey/dayKeyDiff: local calendar days", () => {
  const a = localDayKey(new Date(2026, 9, 26, 23, 30).getTime())
  const b = localDayKey(new Date(2026, 9, 27, 0, 10).getTime())
  assert.equal(a, "2026-10-26")
  assert.equal(dayKeyDiff(a, b), 1)
})

test("formatTokenCount: B (billion) and M boundaries", () => {
  assert.equal(formatTokenCount(2_747_235_645), "2.75B")
  assert.equal(formatTokenCount(890_530_616), "890.5M")
  assert.equal(formatTokenCount(1_000_000_000), "1B")
})

test("production components contain no mock generator or fake data (dev module only)", async () => {
  const fs = await import("node:fs/promises")
  const product = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  const index = await fs.readFile(new URL("../ui/src/pi/usage/index.ts", import.meta.url), "utf8")
  for (const marker of ["mockUsageSnapshot", "1103515245", "stepfun/step-5-preview"]) {
    assert.equal(product.includes(marker), false, `production component must not contain ${marker}`)
    assert.equal(index.includes(marker), false, `index must not export mock: ${marker}`)
  }
  assert.equal(await fs.readFile(new URL("../ui/src/pi/dev/usage/mock.ts", import.meta.url), "utf8").then((text) => text.includes("mockUsageSnapshot")), true)
})

const PRODUCT_USAGE_PAGES = ["../ui/src/pi/settings/pages/UsagePage.tsx", "../ui/src/pi/settings/mobile/pages/UsagePage.tsx"]

test("displayOverrides used only for dev comparison (not passed by production mounts)", async () => {
  const fs = await import("node:fs/promises")
  const preview = await fs.readFile(new URL("../ui/src/pi/dev/usage/UsagePreview.tsx", import.meta.url), "utf8")
  for (const file of PRODUCT_USAGE_PAGES) {
    const settings = await fs.readFile(new URL(file, import.meta.url), "utf8")
    assert.equal(settings.includes("displayOverrides"), false, file)
    assert.equal(settings.includes("designTargets"), false, file)
  }
  assert.equal(preview.includes("displayOverrides"), true)
  assert.equal(preview.includes('params.fixture !== "design"'), true)
})

test("dev three-state props used only by devPreview (not passed by production Settings)", async () => {
  const fs = await import("node:fs/promises")
  const preview = await fs.readFile(new URL("../ui/src/pi/dev/usage/UsagePreview.tsx", import.meta.url), "utf8")
  for (const file of PRODUCT_USAGE_PAGES) {
    const settings = await fs.readFile(new URL(file, import.meta.url), "utf8")
    assert.equal(settings.includes("previewState"), false, file)
    assert.equal(settings.includes("previewReason"), false, file)
  }
  assert.equal(preview.includes("previewState"), true)
  assert.equal(preview.includes("previewReason"), true)
})

test("override affects display only: UsageActivityPage never feeds overrides into calculations", async () => {
  const fs = await import("node:fs/promises")
  const page = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.equal(page.includes("const totals = snapshot.summary.totals"), true)
  assert.equal(page.includes("windowStreak"), false)
  assert.equal(page.includes("export interface UsageDisplayOverrides"), true)
})


test("fixture stats row renders once (regression guard)", async () => {
  const fs = await import("node:fs/promises")
  const page = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.equal(page.split("pi-usage-fixture-stats").length - 1, 1)
  const css = await fs.readFile(new URL("../ui/src/pi/usage/usage.css", import.meta.url), "utf8")
  assert.equal(css.split(".pi-usage-fixture-stats").length - 1, 1)
})


test("active days fixed at / 30 days and annual footer row derives from days (no displayOverrides dependency)", async () => {
  const fs = await import("node:fs/promises")
  const page = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.equal(page.includes('unit: t("/ 30 days")'), true)
  assert.equal(page.includes("value: String(totals.activeDays)"), true)
  assert.equal(page.includes("over the past year"), true)
  assert.equal(page.includes("const yearTokens = days.filter"), true)
  assert.equal(page.includes("overrides.yearTokensText ?? (yearTokens > 0"), true)
})


test("streaks and active days consume contract summary directly (no window recomputation in UI)", async () => {
  const fs = await import("node:fs/promises")
  const page = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  assert.equal(page.includes("snapshot.summary.streaks.longest"), true)
  assert.equal(page.includes("snapshot.summary.streaks.current"), true)
  assert.equal(page.includes('unit: t("/ 30 days")'), true)
  assert.equal(page.includes("value: String(totals.activeDays)"), true)
})


test("tokenDeltaText affects only total Token card (messages card uses real delta)", async () => {
  const fs = await import("node:fs/promises")
  const page = await fs.readFile(new URL("../ui/src/pi/usage/UsageActivityPage.tsx", import.meta.url), "utf8")
  const start = page.indexOf("const summaryCards = [")
  const end = page.indexOf("]", start)
  const block = page.slice(start, end)
  assert.equal(block.split("tokenDeltaText").length - 1, 1)
  assert.equal(block.includes("sub: delta(totals.messagesUser, prevTotals.messages)"), true)
  assert.equal(page.includes("overrides.tokenDeltaText ?? delta(totals.messagesUser"), false)
})

test("design fixture: Token ↑38% override + messages card non-override (real delta)", async () => {
  const fs = await import("node:fs/promises")
  const preview = await fs.readFile(new URL("../ui/src/pi/dev/usage/UsagePreview.tsx", import.meta.url), "utf8")
  const fixtures = await fs.readFile(new URL("../ui/src/pi/dev/usage/fixtures.ts", import.meta.url), "utf8")
  assert.equal(fixtures.includes('tokenDeltaText: "↑38%"'), true)
  assert.equal(preview.includes("tokenDeltaText: `${targets.tokenDeltaText} vs prev 30d`"), true)
  assert.equal(preview.includes("messagesDelta"), false)
})
