// R3-2 / P4-1 quick settings drawer: mount entry / shared prefs / honest state without fake switches / close-path guard.
// P7 B2f (decision 17): removed legacy QuickSettings drawer (shell/QuickSettings.tsx), TopBar, SettingsPanel, shell.css
// and the 10 tests reading them (drawer width, glass tokens, honest-state graylist moved to PiSettingsPage + PiDisplayOptions).
// "No entry in top bar" is retained per plan §8.3, checking the new PiTopBar instead.
import test from "node:test"
import { readFileSync } from "node:fs"
import assert from "node:assert/strict"

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const useRelayTs = source("../ui/src/relay/useRelay.ts")



test("dialog answer switch does not introduce a new channel: dispatch stays in useRelay effect", () => {
  assert.match(useRelayTs, /dialog_answer_switch/)
  assert.match(useRelayTs, /legacyStyle\.dialogRemoteAnswer/, "P7 B4: switch value now reads useLegacyStyle (same legacy key)")
})
test("G1/G2 switches share the same dispatch path in useRelay effect reading legacy askGatePrefs key", () => {
  assert.match(useRelayTs, /ask_user_switch/)
  assert.match(useRelayTs, /approval_gate_switch/)
  assert.match(useRelayTs, /useAskGatePrefs/, "switch values read legacy G1/G2 store (same legacy key and event as dialogRemoteAnswer)")
  assert.match(useRelayTs, /askGate\.approvalGateTier/, "approval tier is sent alongside the switch frame")
})
test("top bar has no quick settings entry (P7 B2f checks new PiTopBar): no settings or quick settings button", () => {
  const piTopBar = source("../ui/src/components/pi/shared/PiTopBar.tsx")
  assert.doesNotMatch(piTopBar, /QuickSettings|Quick settings|aria-label="Settings"/)
})
