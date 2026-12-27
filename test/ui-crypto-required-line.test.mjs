// A-4 regression + D-1 generalization: in an encrypted room where the viewer has no
// identity or content key, the transcript showed only one red error line with no action.
// A-4 first added the "Enable viewer identity" action when a dialog was pending;
// D-1 showed the room is always an empty shell without an identity regardless of whether
// a dialog is pending, so any crypto-required line now carries the enable-identity action.
// Pure helper tests cover cryptoRequiredTopLineOf in transcriptView; container and settings
// wiring follow this repo's source-assertion convention (no browser, no React; Node strips
// TS types directly).
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { cryptoRequiredTopLineOf } from "../ui/src/pi/model/transcriptView.ts"

const container = readFileSync(new URL("../ui/src/pi/containers/TranscriptContainer.tsx", import.meta.url), "utf8")
const settingsPage = readFileSync(new URL("../ui/src/pi/settings/SettingsPage.tsx", import.meta.url), "utf8")

test("cryptoRequiredTopLineOf: error text unchanged, always carries enable-identity action", () => {
  const line = cryptoRequiredTopLineOf()
  assert.equal(line.text, "This room is encrypted; the current viewer can't read the encrypted content")
  assert.equal(line.tone, "error")
  assert.equal(line.action, "enable-identity")
  assert.equal(line.actionText, "Enable viewer identity")
})

test("cryptoRequiredTopLineOf: action label matches the enable button in IdentitySection", () => {
  const identitySection = readFileSync(new URL("../ui/src/pi/settings/pages/IdentitySection.tsx", import.meta.url), "utf8")
  assert.ok(identitySection.includes("Enable viewer identity"), "enable button label in Devices > Identity section")
  assert.equal(cryptoRequiredTopLineOf().actionText, "Enable viewer identity")
})

test("TranscriptContainer wiring: crypto-required line uses cryptoRequiredTopLineOf instead of inline text", () => {
  assert.ok(container.includes("own.push(cryptoRequiredTopLineOf())"))
  assert.ok(!container.includes('own.push({ text: "This room is encrypted; the current viewer can\'t read the encrypted content"'))
})

test("TranscriptContainer wiring: crypto-required line does not depend on pendingDialog (D-1)", () => {
  assert.ok(!container.includes("cryptoRequiredTopLineOf(pendingDialog)"), "must not gate action on pendingDialog")
  assert.ok(!container.includes("pendingDialog"), "pendingDialog must not affect top-of-stream line calculation")
})

test("TranscriptContainer wiring: enable-identity action preselects devices page then opens settings", () => {
  assert.ok(container.includes('l.action === "enable-identity"'))
  assert.ok(container.includes('rememberSettingsPage("devices")'))
  assert.ok(container.includes('rememberMobileSettingsPage("devices")'))
  assert.ok(container.includes("act.openSettings()"))
})

test("SettingsPage consumes the validated devices deep link after explicit page choices", async () => {
  const pages = await import("../ui/src/pi/settings/rememberPage.ts")
  pages.rememberSettingsPage("devices")
  assert.equal(pages.getRememberedSettingsPage(), "devices")
  assert.ok(settingsPage.includes('page ?? initialPage ?? getRememberedSettingsPage() ?? "general"'))
  pages.rememberSettingsPage("interaction")
  assert.equal(pages.getRememberedSettingsPage(), "general")
})
