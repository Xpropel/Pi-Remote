// Device-owned switch sync (approval gate / remote dialog answering /
// ask_user tool): the pure state machine behind useRelay's push
// discipline, plus the ext_status switches normalization in promptModel.
// Pins the ownership rules: adopt device reports, push only explicit
// local changes, never push on connect, legacy fallback for bridges
// that cannot report.
import test from "node:test"
import assert from "node:assert/strict"

const sync = await import("../ui/src/pi/model/switchSync.ts")
const { extStatusAfterEvent, extStatusSwitchesOf } = await import("../ui/src/chat/composer/promptModel.ts")

test("switchSync: pending mode never pushes (awaits device report or legacy bridge detection)", () => {
  const entry = sync.switchSyncEntryInit()
  assert.equal(sync.switchSyncShouldPush(entry, "false"), false)
  assert.equal(sync.switchSyncShouldPush(entry, "true"), false)
})

test("switchSync: device report becomes baseline; matching local value does not push, divergence pushes", () => {
  const r1 = sync.switchSyncOnReport(sync.switchSyncEntryInit(), "true|list")
  assert.equal(r1.adopt, "true|list", "reported value is written back to local prefs (settings displays device truth)")
  assert.equal(r1.entry.mode, "device")
  assert.equal(sync.switchSyncShouldPush(r1.entry, "true|list"), false, "matches device: no push on connect")
  assert.equal(sync.switchSyncShouldPush(r1.entry, "false|list"), true, "explicit user change: push")
  const after = sync.switchSyncAfterPush(r1.entry, "false|list")
  assert.equal(sync.switchSyncShouldPush(after, "false|list"), false, "successful push becomes new baseline; no resend")
})

test("switchSync: subsequent device changes (other client / restart reset) are re-adopted", () => {
  const r1 = sync.switchSyncOnReport(sync.switchSyncEntryInit(), "true|high-risk")
  const r2 = sync.switchSyncOnReport(r1.entry, "false|high-risk")
  assert.equal(r2.adopt, "false|high-risk")
  assert.equal(sync.switchSyncShouldPush(r2.entry, "false|high-risk"), false)
  assert.equal(sync.switchSyncShouldPush(r2.entry, "true|high-risk"), true, "stale local value pushes as user change")
})

test("switchSync: snapshot without switches means legacy bridge -> legacy mode pushes on join/change", () => {
  const r = sync.switchSyncOnReport(sync.switchSyncEntryInit(), null)
  assert.equal(r.entry.mode, "legacy")
  assert.equal(r.adopt, null, "legacy bridge provides no truth to adopt")
  assert.equal(sync.switchSyncShouldPush(r.entry, "false|high-risk"), true, "legacy: push on join (matches previous behavior)")
  const after = sync.switchSyncAfterPush(r.entry, "false|high-risk")
  assert.equal(sync.switchSyncShouldPush(after, "false|high-risk"), false, "same value does not resend")
  assert.equal(sync.switchSyncShouldPush(after, "true|high-risk"), true, "change pushes")
})

test("switchSync: legacy upgrades to device upon report; device never downgrades on missing field", () => {
  const legacy = sync.switchSyncOnReport(sync.switchSyncEntryInit(), null).entry
  const up = sync.switchSyncOnReport(legacy, "true|all-non-readonly")
  assert.equal(up.entry.mode, "device")
  assert.equal(up.adopt, "true|all-non-readonly")
  const noDowngrade = sync.switchSyncOnReport(up.entry, null)
  assert.equal(noDowngrade.entry.mode, "device", "one snapshot missing fields does not downgrade device mode to legacy")
  assert.equal(noDowngrade.adopt, null)
  assert.equal(sync.switchSyncShouldPush(noDowngrade.entry, "true|all-non-readonly"), false)
})

test("switchSync: single boolean toggle (ask_user) adopts device truth, pushes only divergence, legacy pushes on join", () => {
  const r1 = sync.switchSyncOnReport(sync.switchSyncEntryInit(), "true")
  assert.equal(r1.adopt, "true", "device truth written back to local prefs")
  assert.equal(sync.switchSyncShouldPush(r1.entry, "true"), false, "matches device: no push on connect/join")
  assert.equal(sync.switchSyncShouldPush(r1.entry, "false"), true, "explicit disable: push")
  const after = sync.switchSyncAfterPush(r1.entry, "false")
  assert.equal(sync.switchSyncShouldPush(after, "false"), false, "successful push sets new baseline")
  const legacy = sync.switchSyncOnReport(sync.switchSyncEntryInit(), null)
  assert.equal(legacy.entry.mode, "legacy")
  assert.equal(sync.switchSyncShouldPush(legacy.entry, "true"), true, "legacy bridge: push on join verbatim")
})

test("extStatusSwitchesOf: normalizes valid block; missing/invalid values return null", () => {
  assert.deepEqual(
    extStatusSwitchesOf({ switches: { dialogRemoteAnswer: true, approvalGate: { enabled: false, tier: "list" }, askUserEnabled: false } }),
    { dialogRemoteAnswer: true, approvalGate: { enabled: false, tier: "list" }, askUserEnabled: false },
  )
  assert.equal(extStatusSwitchesOf({}), null, "legacy bridge omits field")
  assert.equal(extStatusSwitchesOf(null), null)
  assert.equal(extStatusSwitchesOf({ switches: { dialogRemoteAnswer: "yes", approvalGate: { enabled: true, tier: "list" }, askUserEnabled: true } }), null)
  assert.equal(extStatusSwitchesOf({ switches: { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "bogus" }, askUserEnabled: true } }), null, "invalid tier")
  assert.equal(extStatusSwitchesOf({ switches: { dialogRemoteAnswer: true } }), null, "missing approvalGate half")
  assert.equal(extStatusSwitchesOf({ switches: { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "list" } } }), null, "missing askUser half")
  assert.equal(extStatusSwitchesOf({ switches: { dialogRemoteAnswer: true, approvalGate: { enabled: true, tier: "list" }, askUserEnabled: "yes" } }), null, "non-boolean askUser")
})

/* ---------------- round 2: baseline moves only on device report -------- */

test("switchSync: push in device mode does not advance baseline until device report arrives", () => {
  const r1 = sync.switchSyncOnReport(sync.switchSyncEntryInit(), "false|high-risk")
  const after = sync.switchSyncAfterPush(r1.entry, "true|high-risk")
  assert.equal(after.sent, "false|high-risk", "baseline stays at previous device report, not pushed value")
  assert.equal(after.pushed, "true|high-risk", "pushed value tracked in-flight only")
  assert.equal(sync.switchSyncShouldPush(after, "true|high-risk"), false, "in-flight value does not push twice (exactly once)")
  const settled = sync.switchSyncOnReport(after, "true|high-risk", "true|high-risk")
  assert.equal(settled.entry.sent, "true|high-risk", "confirming report advances baseline")
  assert.equal(settled.entry.pushed, undefined, "in-flight cleared")
  assert.equal(settled.adopt, "true|high-risk")
})

test("switchSync: stale report arriving while push is in-flight updates baseline without reverting local or resending", () => {
  const r1 = sync.switchSyncOnReport(sync.switchSyncEntryInit(), "false")
  const after = sync.switchSyncAfterPush(r1.entry, "true")
  const stale = sync.switchSyncOnReport(after, "false", "true")
  assert.equal(stale.adopt, null, "stale report must not revert local user choice")
  assert.equal(stale.entry.sent, "false", "baseline updates to reported value")
  assert.equal(stale.entry.pushed, "true", "in-flight stays until confirming report arrives")
  assert.equal(sync.switchSyncShouldPush(stale.entry, "true"), false, "does not resend due to stale report")
  const settled = sync.switchSyncOnReport(stale.entry, "true", "true")
  assert.equal(settled.entry.pushed, undefined)
  assert.equal(settled.entry.sent, "true")
  assert.equal(settled.adopt, "true")
})

test("switchSync C1/C2 sequence: two fresh viewers joining OFF device never push, adopt OFF, and explicit ON pushes once", () => {
  // C1: local prefs pre-set gate ON, device is OFF.
  const c1Init = sync.switchSyncEntryInit()
  assert.equal(sync.switchSyncShouldPush(c1Init, "true|high-risk"), false, "C1 pending: no push on connect")
  const c1 = sync.switchSyncOnReport(c1Init, "false|high-risk", "true|high-risk")
  assert.equal(c1.adopt, "false|high-risk", "C1 report arrives: adopts device OFF instead of local ON")
  assert.equal(sync.switchSyncShouldPush(c1.entry, "false|high-risk"), false, "C1 matches baseline: no push, device unchanged")
  // C2: local prefs pre-set gate OFF, device still OFF (C1 changed nothing).
  const c2Init = sync.switchSyncEntryInit()
  assert.equal(sync.switchSyncShouldPush(c2Init, "false|high-risk"), false, "C2 pending: no push")
  const c2 = sync.switchSyncOnReport(c2Init, "false|high-risk", "false|high-risk")
  assert.equal(c2.adopt, "false|high-risk", "C2 also adopts OFF")
  assert.equal(sync.switchSyncShouldPush(c2.entry, "false|high-risk"), false)
  // C2 user explicitly turns the gate ON in settings.
  assert.equal(sync.switchSyncShouldPush(c2.entry, "true|high-risk"), true, "explicit change diverges from baseline: push")
  const pushed = sync.switchSyncAfterPush(c2.entry, "true|high-risk")
  assert.equal(pushed.sent, "false|high-risk", "push does not move baseline")
  assert.equal(sync.switchSyncShouldPush(pushed, "true|high-risk"), false, "exactly once: same value does not resend")
  const settled = sync.switchSyncOnReport(pushed, "true|high-risk", "true|high-risk")
  assert.equal(settled.entry.sent, "true|high-risk", "baseline flips ON after device confirmation")
})

test("switchSyncViewFromEntries: pending/legacy have no device truth; device shows report; in-flight keeps device value", () => {
  const pending = sync.switchSyncViewFromEntries(undefined, undefined, undefined)
  assert.equal(pending.mode, "pending")
  assert.equal(pending.approvalGateEnabled, null)
  assert.equal(pending.askUserEnabled, null)
  const dev = (v) => sync.switchSyncOnReport(sync.switchSyncEntryInit(), v).entry
  const view = sync.switchSyncViewFromEntries(dev("true"), dev("false|list"), dev("false"))
  assert.deepEqual(view, { mode: "device", dialogRemoteAnswer: true, approvalGateEnabled: false, approvalGateTier: "list", askUserEnabled: false })
  const legacy = sync.switchSyncOnReport(sync.switchSyncEntryInit(), null).entry
  const legacyView = sync.switchSyncViewFromEntries(legacy, legacy, legacy)
  assert.equal(legacyView.mode, "legacy")
  assert.equal(legacyView.askUserEnabled, null, "legacy has no device truth, falls back to local prefs")
  const inflight = sync.switchSyncAfterPush(dev("false|high-risk"), "true|high-risk")
  const inflightView = sync.switchSyncViewFromEntries(dev("true"), inflight, dev("true"))
  assert.equal(inflightView.approvalGateEnabled, false, "unconfirmed in-flight keeps last device report")
})

/* ---------------- round 2: settings display merge (the item-3 break) ----- */

const { legacyPrefsOf, legacyStyleOf } = await import("../ui/src/pi/model/legacyStyle.ts")
const { settingsPrefsOf } = await import("../ui/src/pi/model/settingsView.ts")
const { DEFAULT_PI_PREFS } = await import("../ui/src/pi/model/prefs.ts")

test("legacyPrefsOf: populates all six fields (empty matches PiPrefs defaults); invalid values fall back individually", () => {
  const empty = legacyPrefsOf(null)
  assert.equal(empty.askUserEnabled, DEFAULT_PI_PREFS.askUserEnabled)
  assert.equal(empty.approvalGateEnabled, DEFAULT_PI_PREFS.approvalGateEnabled)
  assert.equal(empty.approvalGateTier, DEFAULT_PI_PREFS.approvalGateTier)
  assert.equal(empty.dialogRemoteAnswer, DEFAULT_PI_PREFS.dialogRemoteAnswer)
  assert.equal(empty.completionSound, DEFAULT_PI_PREFS.completionSound)
  const bad = legacyPrefsOf(JSON.stringify({ askUserEnabled: "yes", approvalGateTier: "bogus" }))
  assert.equal(bad.askUserEnabled, DEFAULT_PI_PREFS.askUserEnabled)
  assert.equal(bad.approvalGateTier, DEFAULT_PI_PREFS.approvalGateTier)
})

test("display merge regression: adopted values live in legacy key, so settings must read legacyPrefsOf instead of 3-field legacyStyleOf", () => {
  // Device-adopted state lives in the legacy key: everything OFF.
  const raw = JSON.stringify({ completionSound: false, dialogRemoteAnswer: false, queueSend: "interrupt", askUserEnabled: false, approvalGateEnabled: false, approvalGateTier: "high-risk" })
  // The PiPrefs copy says the opposite for every switch (the C1 setup).
  const prefs = { ...DEFAULT_PI_PREFS, dialogRemoteAnswer: true, askUserEnabled: true, approvalGateEnabled: true, approvalGateTier: "list" }
  const merged = settingsPrefsOf(prefs, legacyPrefsOf(raw), "steer")
  assert.equal(merged.approvalGate, false, "approval gate shows adopted device value")
  assert.equal(merged.approvalGateTier, "high-risk")
  assert.equal(merged.askUser, false, "ask_user shows adopted device value")
  assert.equal(merged.dialogRemote, false)
  // The round-1 hole, kept as executable documentation: with the
  // three-field legacyStyleOf object the switch fields are undefined
  // and settingsPrefsOf falls back to the PiPrefs copy -- which is why
  // the live check read C1=ON / C2=OFF straight from local prefs.
  const holed = settingsPrefsOf(prefs, legacyStyleOf(raw), "steer")
  assert.equal(holed.approvalGate, true, "three-field input drops approval gate back to local copy (round-1 bug)")
  assert.equal(holed.askUser, true, "three-field input drops ask_user back to local copy")
  assert.equal(holed.dialogRemote, false, "only dialogRemote survived inside the three fields")
})

/* ---------------- round 2: wiring guards --------------------------------- */

import fs from "node:fs"
const readUi = (p) => fs.readFileSync(new URL(`../ui/src/${p}`, import.meta.url), "utf8")

test("wiring guard: useSettingsPrefs passes merged set; useRelay exposes switchSyncView; settings disable three switches when pending", () => {
  const cShared = readUi("pi/containers/cShared.ts")
  assert.match(cShared, /useLegacyPrefs\(\)/, "useSettingsPrefs must read merged set including G1/G2 (round-1 break)")
  const relay = readUi("relay/useRelay.ts")
  assert.match(relay, /switchSyncView,/, "useRelay return object must include switchSyncView")
  const general = readUi("pi/settings/pages/GeneralPage.tsx")
  assert.match(general, /switchSyncView\.mode === "pending" && !!relay\.roomId/, "E4: GeneralPage disables only while inside a pending room")
  assert.match(general, /disabled=\{switchesPending\}/, "GeneralPage disables three switches + tier while pending")
})

/* ---------------- D-1: display state (is device truth reachable?) ------ */

test("switchDisplayStateOf: missing/unregistered identity + pending = identity-required (local values never pose as device truth)", () => {
  const pending = sync.SWITCH_SYNC_PENDING_VIEW
  assert.equal(sync.switchDisplayStateOf(pending, null), "identity-required", "missing identity object")
  assert.equal(sync.switchDisplayStateOf(pending, undefined), "identity-required")
  assert.equal(sync.switchDisplayStateOf(pending, { hasIdentity: false, registered: false }), "identity-required", "identity never enabled (D-1 repro)")
  assert.equal(sync.switchDisplayStateOf(pending, { hasIdentity: true, registered: false }), "identity-required", "key generated but unregistered: ext_status unreachable")
  assert.equal(sync.switchDisplayStateOf(pending, { hasIdentity: false, registered: true }), "identity-required", "partial state is not usable")
})

test("switchDisplayStateOf: usable identity preserves FIX-GATE behavior (pending / device / legacy)", () => {
  const usable = { hasIdentity: true, registered: true }
  assert.equal(sync.switchDisplayStateOf(sync.SWITCH_SYNC_PENDING_VIEW, usable), "pending", "usable identity keeps brief pending")
  const deviceView = { mode: "device", dialogRemoteAnswer: false, approvalGateEnabled: false, approvalGateTier: "list", askUserEnabled: false }
  assert.equal(sync.switchDisplayStateOf(deviceView, usable), "device")
  assert.equal(sync.switchDisplayStateOf(deviceView, null), "device", "report arrival makes state independent of identity")
  assert.equal(sync.switchDisplayStateOf({ ...sync.SWITCH_SYNC_PENDING_VIEW, mode: "legacy" }, null), "legacy", "legacy bridge uses local value directly")
  assert.equal(sync.switchDisplayStateOf({ ...sync.SWITCH_SYNC_PENDING_VIEW, mode: "legacy" }, usable), "legacy")
})

test("D-1 wiring guard: settings renders identity-required via switchDisplayStateOf with inline enable-identity action", () => {
  const general = readUi("pi/settings/pages/GeneralPage.tsx")
  assert.match(general, /switchDisplayStateOf\(relay\.switchSyncView, relay\.viewerIdentity\) === "identity-required"/, "GeneralPage computes identity-required via pure helper")
  assert.match(general, /title=\{t\("Enable viewer identity"\)\}/, "GeneralPage Conversation group renders enable-identity action row")
  assert.match(general, /setPage\("devices"\)/, "enable action navigates to Devices page")
  assert.ok((general.match(/Enable identity first/g) ?? []).length >= 3, "three switches + tier hide local values when identity-required")
  const sections = readUi("components/pi/composer/PiSettingsPage.tsx")
  assert.match(sections, /switchesIdentityRequired\?: boolean/, "shared settings section declares identity-required prop")
  assert.match(sections, /act\?\.\("enable-identity"\)/, "shared settings section provides enable-identity action")
})

test("extStatusAfterEvent: switches enter snapshot; bad frame preserves previous snapshot", () => {
  const ev = { type: "ext_status", statuses: { a: "1" }, widgets: [], title: null, working: null, tap: { state: "ok" }, switches: { dialogRemoteAnswer: false, approvalGate: { enabled: true, tier: "high-risk" }, askUserEnabled: true }, at: 3 }
  const snap = extStatusAfterEvent(null, ev)
  assert.deepEqual(snap.switches, { dialogRemoteAnswer: false, approvalGate: { enabled: true, tier: "high-risk" }, askUserEnabled: true })
  const plain = extStatusAfterEvent(null, { type: "ext_status", statuses: {}, widgets: [], at: 1 })
  assert.equal(plain.switches, null, "legacy bridge snapshot has switches: null")
})
