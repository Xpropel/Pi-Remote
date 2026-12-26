// R3-2 / P4-1 quick settings drawer: mount entry / shared prefs / honest state without fake switches / close-path guard.
// P7 B2f (decision 17): removed legacy QuickSettings drawer (shell/QuickSettings.tsx), TopBar, SettingsPanel, shell.css
// and the 10 tests reading them (drawer width, glass tokens, honest-state graylist moved to PiSettingsPage + PiDisplayOptions).
// "No entry in top bar" is retained per plan §8.3, checking the new PiTopBar instead.
import test from "node:test"
import { readFileSync } from "node:fs"
import assert from "node:assert/strict"

const source = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const useRelayTs = source("../ui/src/relay/useRelay.ts")



test("only an explicit user edit can send a room switch; storage changes cannot send a command", () => {
  const shared = source("../ui/src/pi/containers/cShared.ts")
  assert.match(shared, /p\.relay\.updateSwitches\(patch\)/)
  assert.doesNotMatch(useRelayTs, /useAskGatePrefs\(|useLegacyStyle\(/)
  assert.match(useRelayTs, /if \(patch\.dialogRemote !== undefined\) push\(dialogSyncRef/)
  assert.match(useRelayTs, /if \(patch\.askUser !== undefined\) push\(askSyncRef/)
  assert.match(useRelayTs, /const tier = patch\.approvalGateTier \?\? level/)
  assert.match(useRelayTs, /sendAction\(\{ \.\.\.frame, room: roomId, \.\.\.expectedSession\(target\) \}\)/)
})

test("top bar has no quick settings entry (P7 B2f checks new PiTopBar): no settings or quick settings button", () => {
  const piTopBar = source("../ui/src/components/pi/shared/PiTopBar.tsx")
  assert.doesNotMatch(piTopBar, /QuickSettings|Quick settings|aria-label="Settings"/)
})
