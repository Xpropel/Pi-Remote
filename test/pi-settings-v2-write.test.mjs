// Personal profile mappers, read-only hints, and migration of local restart reminders.
// End-to-end query and mutation lifecycles are exercised in ui-profiles.test.mjs.
import { ProfileRestarts, PROFILE_RESTART_KEY } from "../ui/src/pi/settings/pages/profileRestarts.ts"
import { isProfilePatch, isProfileData, isProfileUpdate } from "../ui/src/relay/data/contract.generated.ts"
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

const write = await import("../ui/src/pi/settings/pages/settingsWrite.ts")

const PAGE = (name) => stripComments(read(`ui/src/pi/settings/pages/${name}`))
const MOBILE = (name) => stripComments(read(`ui/src/pi/settings/mobile/pages/${name}`))

const DESKTOP_PAGES = {
  GeneralPage: PAGE("GeneralPage.tsx"),
  ModelPage: PAGE("ModelPage.tsx") + PAGE("ModelCatalog.tsx"),
  PrivacyPage: PAGE("PrivacyPage.tsx"),
  ExtensionsPage: PAGE("ExtensionsPage.tsx"),
  ApprovalPage: PAGE("ApprovalPage.tsx"),
}
const MOBILE_PAGES = {
  GeneralPage: MOBILE("GeneralPage.tsx"),
  ModelPage: MOBILE("ModelPage.tsx") + PAGE("ModelCatalog.tsx"),
  PrivacyPage: MOBILE("PrivacyPage.tsx"),
  ExtensionsPage: MOBILE("ExtensionsPage.tsx"),
  ApprovalPage: MOBILE("ApprovalPage.tsx"),
}
const HOOK_SOURCE = read("ui/src/pi/settings/pages/settingsWriteHooks.ts")

/* ------------------------------------------------------------------ */
/* Key mapping                                                         */
/* ------------------------------------------------------------------ */

test("write bridge allowlist: all 21 unique keys present; page mappers cover every key", () => {
  assert.equal(write.SETTINGS_WRITE_KEYS.length, 21)
  assert.equal(new Set(write.SETTINGS_WRITE_KEYS).size, 21)
  assert.deepEqual(
    [...write.SETTINGS_WRITE_KEYS].sort(),
    [
      "compaction.enabled",
      "compaction.keepRecentTokens",
      "compaction.reserveTokens",
      "defaultModel",
      "defaultProjectTrust",
      "defaultProvider",
      "defaultThinkingLevel",
      "defaultTools",
      "enableInstallTelemetry",
      "enableSkillCommands",
      "enabledModels",
      "extensions",
      "followUpMode",
      "hideThinkingBlock",
      "images.autoResize",
      "images.blockImages",
      "modelThinkingLevels",
      "packages",
      "prompts",
      "skills",
      "steeringMode",
    ],
  )

  const patches = [
    write.steeringModePatch("all"),
    write.followUpModePatch("all"),
    write.compactionEnabledPatch(false),
    write.tokenBudgetPatch("reserveTokens", 16384),
    write.tokenBudgetPatch("keepRecentTokens", 20000),
    write.hideThinkingBlockPatch(true),
    write.defaultProjectTrustPatch("always"),
    write.installTelemetryPatch(false),
    write.skillCommandsPatch(false),
    write.blockImagesPatch(true),
    write.autoResizeImagesPatch(false),
    write.defaultThinkingLevelPatch("xhigh"),
    write.defaultModelPatch(" stepfun ", " step-5-preview "),
    write.enabledModelsPatch(["openai/gpt-5"]),
    write.defaultToolsPatch(["read", "bash"]),
    write.modelThinkingLevelsPatch({ "openai/gpt-5": "high" }),
    write.skillsPatch(["/path/to/skill"]),
    write.promptsPatch(["/path/to/prompt.md"]),
    write.extensionsPatch(["/path/to/ext.ts"]),
    write.packagesPatch(["npm:pkg"]),
  ].filter(Boolean)
  for (const edit of patches) assert.ok(isProfilePatch(edit), "UI mapper emitted a non-contract patch")
  const keys = patches.flatMap((patch) => Object.keys(write.flattenSettingsPatch(patch)))
  for (const key of write.SETTINGS_WRITE_KEYS) assert.ok(keys.includes(key), `mapper missing ${key}`)
})

test("write bridge mappers: delivery / images / toggles / compaction / trust / thinking level", () => {
  assert.deepEqual(write.steeringModePatch("all"), { steeringMode: "all" })
  assert.deepEqual(write.followUpModePatch("one-at-a-time"), { followUpMode: "one-at-a-time" })
  assert.equal(write.steeringModePatch("together"), null, "invalid delivery mode sends no request")
  assert.deepEqual(write.autoResizeImagesPatch(false), { images: { autoResize: false } })
  assert.deepEqual(write.blockImagesPatch(true), { images: { blockImages: true } })
  assert.deepEqual(write.hideThinkingBlockPatch(true), { hideThinkingBlock: true })
  assert.deepEqual(write.compactionEnabledPatch(false), { compaction: { enabled: false } })
  assert.deepEqual(write.installTelemetryPatch(false), { enableInstallTelemetry: false })
  assert.deepEqual(write.skillCommandsPatch(false), { enableSkillCommands: false })
  assert.deepEqual(write.defaultProjectTrustPatch("never"), { defaultProjectTrust: "never" })
  assert.equal(write.defaultProjectTrustPatch("trusted"), null)
  for (const level of write.SETTINGS_THINKING_LEVELS) {
    assert.deepEqual(write.defaultThinkingLevelPatch(level), { defaultThinkingLevel: level })
  }
  assert.equal(write.defaultThinkingLevelPatch("nope"), null)
  assert.equal(write.defaultThinkingLevelPatch(""), null)
})

test("write bridge mappers: defaultProvider + defaultModel paired; non-negative safe ints; rejects invalid patch", () => {
  assert.deepEqual(write.defaultModelPatch("stepfun", "step-5-preview"), {
    defaultProvider: "stepfun",
    defaultModel: "step-5-preview",
  })
  assert.deepEqual(write.defaultModelPatch(" stepfun ", " step-5-preview "), {
    defaultProvider: "stepfun",
    defaultModel: "step-5-preview",
  })
  assert.equal(write.defaultModelPatch("stepfun", ""), null, "provider alone is rejected (extension returns bad_args)")
  assert.equal(write.defaultModelPatch("", "step-5-preview"), null)
  assert.equal(write.defaultModelPatch("stepfun", "x".repeat(201)), null)
  assert.equal(write.defaultModelPatch("step\nfun", "model"), null, "control characters are rejected")

  assert.deepEqual(write.tokenBudgetPatch("reserveTokens", 0), { compaction: { reserveTokens: 0 } })
  assert.deepEqual(write.tokenBudgetPatch("keepRecentTokens", 20000), { compaction: { keepRecentTokens: 20000 } })
  assert.equal(write.tokenBudgetPatch("reserveTokens", -1), null)
  assert.equal(write.tokenBudgetPatch("reserveTokens", 1.5), null)
  assert.equal(write.tokenBudgetPatch("reserveTokens", Number.MAX_SAFE_INTEGER + 1), null)
  assert.equal(write.tokenBudgetPatch("reserveTokens", "16384"), null)

  assert.equal(isProfilePatch({ defaultProvider: "alone" }), false)
})

/* ------------------------------------------------------------------ */
/* get_settings parsing / applied optimistic overlay                   */
/* ------------------------------------------------------------------ */

test("get_settings parsing: wrapped {settings} and bare object; dotted paths; missing returns null", () => {
  const wrapped = {
    settings: {
      steeringMode: "all",
      followUpMode: "one-at-a-time",
      hideThinkingBlock: true,
      defaultProvider: "stepfun",
      defaultModel: "step-5-preview",
      defaultThinkingLevel: "max",
      defaultProjectTrust: "always",
      enableInstallTelemetry: false,
      enableSkillCommands: false,
      images: { blockImages: true, autoResize: false },
      compaction: { enabled: false, reserveTokens: 16384, keepRecentTokens: 20000 },
    },
  }
  assert.equal(write.settingsDocumentOf(wrapped).steeringMode, "all")
  assert.equal(write.settingsValueOf(wrapped, "images.blockImages"), true)
  assert.equal(write.settingsValueOf(wrapped, "compaction.reserveTokens"), 16384)
  assert.equal(write.settingsValueOf(wrapped, "images.nope"), undefined)
  assert.deepEqual(write.settingsDocumentOf(wrapped.settings), wrapped.settings, "accepts bare settings object")
  assert.deepEqual(write.settingsDocumentOf(null), {})
  assert.deepEqual(write.settingsDocumentOf("nope"), {})
  const profile = { ...wrapped, workspace: null, projectOverride: null, deviceId: "desk", revision: "f".repeat(32) }
  assert.equal(isProfileData(profile), false, "a live profile always includes launcher and idle timeout")
  const complete = { ...profile, settings: { ...wrapped.settings, piRemote: { launcher: "tmux", idleTimeoutMinutes: 30 } } }
  assert.equal(isProfileData(complete), true)
  for (const bad of [wrapped, null, [], {}, { ...complete, settings: [] }, { ...complete, revision: undefined }]) {
    assert.equal(isProfileData(bad), false)
  }
  assert.equal(write.effectiveSettingsBoolOf(wrapped, {}, "images.autoResize"), false)
  assert.equal(write.effectiveSettingsIntOf(wrapped, {}, "compaction.keepRecentTokens"), 20000)
  assert.equal(write.effectiveSettingsDeliveryModeOf(wrapped, {}, "steeringMode"), "all")
  // F6: with no explicit value anywhere, the effective default is pi's own
  // "one-at-a-time" -- the radios must render it as selected instead of
  // showing nothing selected.
  assert.equal(write.effectiveSettingsDeliveryModeOf({ settings: {} }, {}, "steeringMode"), "one-at-a-time")
  assert.equal(write.effectiveSettingsDeliveryModeOf({ settings: {} }, {}, "followUpMode"), "one-at-a-time")
  assert.equal(write.effectiveSettingsDeliveryModeOf(null, {}, "steeringMode"), "one-at-a-time")
  assert.equal(write.effectiveSettingsDeliveryModeOf({ settings: { followUpMode: "bogus" } }, {}, "followUpMode"), "one-at-a-time")
  assert.equal(write.SETTINGS_DELIVERY_MODE_DEFAULT, "one-at-a-time")
  assert.equal(write.effectiveProjectTrustOf(wrapped, {}), "always")
  assert.equal(write.effectiveSettingsBoolOf(wrapped, {}, "missing"), null)
  assert.equal(write.effectiveSettingsIntOf(wrapped, {}, "compaction.reserveTokens"), 16384)
})

test("applied optimistic overlay: avoids reverting to stale get_settings after write; flattens nested patches", () => {
  const data = { settings: { steeringMode: "one-at-a-time", images: { autoResize: true }, compaction: { enabled: true } } }
  const applied = write.flattenSettingsPatch({ images: { autoResize: false }, compaction: { enabled: false } })
  assert.deepEqual(applied, { "images.autoResize": false, "compaction.enabled": false })
  const next = write.mergeSettingsApplied({}, applied)
  assert.equal(write.effectiveSettingsBoolOf(data, next, "images.autoResize"), false)
  assert.equal(write.effectiveSettingsBoolOf(data, next, "compaction.enabled"), false)
  assert.equal(write.settingsValueOf(data, "images.autoResize"), true, "source data is not mutated")

  // A rejected write must reveal the unchanged profile immediately.
  const before = write.mergeSettingsApplied({}, { steeringMode: "all" })
  const optimistic = write.mergeSettingsApplied(before, write.flattenSettingsPatch(write.steeringModePatch("one-at-a-time")))
  assert.equal(optimistic.steeringMode, "one-at-a-time")
  assert.equal(before.steeringMode, "all", "before snapshot stays unchanged")
  assert.match(HOOK_SOURCE, /const current = saving && edit\?\.address === address \? edit : null/, "optimistic changes only apply while a save is in flight")
  assert.match(HOOK_SOURCE, /applied: current\?\.applied \?\? NONE/)
})

test("missing-key defaults: pi schema defaults are displayed and editable while explicit values win", () => {
  const empty = { settings: {} }
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "enableSkillCommands"), true)
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "hideThinkingBlock"), false)
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "images.autoResize"), true)
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "enableInstallTelemetry"), true)
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "compaction.enabled"), true)
  assert.equal(write.effectiveSettingsIntOf(empty, {}, "compaction.reserveTokens"), 16384)
  assert.equal(write.effectiveSettingsIntOf(empty, {}, "compaction.keepRecentTokens"), 20000)

  // Missing key != read-only: pages disable controls when value === null, so these must be non-null.
  for (const path of [
    "enableSkillCommands",
    "hideThinkingBlock",
    "images.autoResize",
    "enableInstallTelemetry",
    "compaction.enabled",
    "compaction.reserveTokens",
    "compaction.keepRecentTokens",
  ]) {
    assert.notEqual(write.settingsDefaultValueOf(path), undefined, `${path} missing default`)
    assert.notEqual(write.effectiveSettingsValue(empty, {}, path), undefined, `${path} missing key still unknown`)
  }
  // Skill command toggle defaults on -> Extensions page has editable control; turning off patches only this key.
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "enableSkillCommands"), true)
  assert.deepEqual(write.skillCommandsPatch(false), { enableSkillCommands: false })

  // Explicit values (including false / 0) take precedence over defaults.
  const explicit = {
    settings: {
      enableSkillCommands: false,
      hideThinkingBlock: true,
      images: { autoResize: false },
      enableInstallTelemetry: false,
      compaction: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
    },
  }
  assert.equal(write.effectiveSettingsBoolOf(explicit, {}, "enableSkillCommands"), false)
  assert.equal(write.effectiveSettingsBoolOf(explicit, {}, "hideThinkingBlock"), true)
  assert.equal(write.effectiveSettingsBoolOf(explicit, {}, "images.autoResize"), false)
  assert.equal(write.effectiveSettingsBoolOf(explicit, {}, "enableInstallTelemetry"), false)
  assert.equal(write.effectiveSettingsBoolOf(explicit, {}, "compaction.enabled"), false)
  assert.equal(write.effectiveSettingsIntOf(explicit, {}, "compaction.reserveTokens"), 0)
  assert.equal(write.effectiveSettingsIntOf(explicit, {}, "compaction.keepRecentTokens"), 0)

  // Keys without defaults stay unknown (never invent values).
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "images.blockImages"), null)
  assert.equal(write.effectiveSettingsBoolOf(empty, {}, "missing"), null)
  assert.equal(write.settingsValueOf(empty, "enableSkillCommands"), undefined, "defaults affect display only, not source data")
})

test("restart reminders preserve the original owner even if the active room changes", () => {
  const target = write.settingsOverlayTargetKey({ deviceId: "Mac", roomId: "pi-remote-e2e" })
  // Settings file is device-global: switching rooms on the same device shares overlay; switching devices isolates it.
  assert.equal(
    target,
    write.settingsOverlayTargetKey({ deviceId: "Mac", roomId: "another-session" }),
    "different rooms on same device share settings overlay",
  )
  assert.notEqual(target, write.settingsOverlayTargetKey({ deviceId: "Other", roomId: "pi-remote-e2e" }))
  assert.notEqual(
    write.settingsOverlayTargetKey({ roomId: "r1" }),
    write.settingsOverlayTargetKey({ roomId: "r2" }),
    "isolates by room when no deviceId is present",
  )
})

function memory() {
  const data = new Map()
  return { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
}

test("existing pending changes migrate to reminders without storing or reapplying device content", () => {
  const storage = memory()
  const target = write.settingsOverlayTargetKey({ relayId: "test", accountId: "one", deviceId: "Mac" })
  const unrelated = write.settingsOverlayTargetKey({ relayId: "test", accountId: "two", deviceId: "Mac" })
  const original = JSON.stringify({ v: 1, entries: {
    [target]: { applied: { "images.blockImages": false, skills: ["/private/test"] }, writtenAt: 5 },
    [unrelated]: { applied: { "images.blockImages": true }, restartRequired: false, writtenAt: 6 },
  } })
  storage.setItem(write.SETTINGS_OVERLAY_STORAGE_KEY, original)
  const reminders = new ProfileRestarts(() => storage)
  assert.equal(reminders.pending(target), true)
  assert.equal(reminders.pending(unrelated), false)
  assert.equal(storage.getItem(PROFILE_RESTART_KEY), null)
  reminders.set(unrelated, true, 20)
  reminders.set(target, false, 25)
  assert.equal(storage.getItem(write.SETTINGS_OVERLAY_STORAGE_KEY), original)
  assert.doesNotMatch(storage.getItem(PROFILE_RESTART_KEY), /private|blockImages|skills/)
  const restored = new ProfileRestarts(() => storage)
  assert.equal(restored.pending(target), false)
  assert.equal(restored.pending(unrelated), true)
  assert.deepEqual(write.settingsOverlayBookOf("not JSON"), {})
  assert.deepEqual(write.settingsOverlayBookOf(null), {})
  assert.deepEqual(write.settingsOverlayBookOf('{"v":1,"entries":{"__proto__":{"applied":{"enableSkillCommands":false}}}}'), {})
  assert.deepEqual(write.settingsOverlayBookOf(JSON.stringify({ v: 1, entries: {
    [target]: { applied: { "images.blockImages": "no", "compaction.reserveTokens": -1, unknown: true } },
  } })), {})
})

test("a restart that began before a newer edit cannot clear that edit's reminder", () => {
  const storage = memory()
  const one = new ProfileRestarts(() => storage)
  const two = new ProfileRestarts(() => storage)
  const target = write.settingsOverlayTargetKey({ deviceId: "test" })
  one.set(target, true, 100)
  two.set(target, true, 120)
  one.set(target, false, 110)
  assert.equal(new ProfileRestarts(() => storage).pending(target), true)
  one.set(target, false, 130)
  assert.equal(new ProfileRestarts(() => storage).pending(target), false)
})

test("the browser keeps a restart reminder in memory when preferences are unavailable", () => {
  const reminders = new ProfileRestarts(() => null)
  const target = write.settingsOverlayTargetKey({ deviceId: "test" })
  reminders.set(target, true, 1)
  assert.equal(reminders.pending(target), true)
  reminders.set(target, false, 2)
  assert.equal(reminders.pending(target), false)
})

test("a save requires a full profile, flat applied leaves, and explicit restart status", () => {
  const update = {
    deviceId: "desk", workspace: null, projectOverride: null, revision: "a".repeat(32),
    settings: { piRemote: { launcher: "tmux", idleTimeoutMinutes: 20 }, images: { blockImages: true } },
    applied: { "images.blockImages": true }, restartRequired: false,
  }
  assert.equal(isProfileUpdate(update), true)
  for (const bad of [null, [], { ok: true }, { ...update, restartRequired: undefined }, { ...update, applied: {} },
    { ...update, applied: { images: { blockImages: true } } }, { ...update, revision: "" }]) {
    assert.equal(isProfileUpdate(bad), false)
  }
})

test("failure classification: legacy unknown_command -> extension update required; offline / bad_args / internal / unknown_result", () => {
  const unsupported = write.settingsFailureOf(Object.assign(new Error("Unknown command: settings_set"), { code: "unknown_command" }))
  assert.equal(unsupported.kind, "unsupported")
  assert.match(unsupported.text, /Extension update required/)
  assert.equal(write.settingsFailureOf(Object.assign(new Error("x"), { code: "unsupported" })).kind, "unsupported")
  assert.equal(write.settingsFailureOf(Object.assign(new Error("x"), { code: "unknown_type" })).kind, "unsupported")

  for (const code of ["device_offline", "room_offline", "no_room", "not_loaded"]) {
    const failure = write.settingsFailureOf(Object.assign(new Error("x"), { code }))
    assert.equal(failure.kind, "offline")
    assert.equal(failure.text, "Device must be online")
  }

  const badArgs = write.settingsFailureOf(Object.assign(new Error("bad"), { code: "bad_args" }))
  assert.equal(badArgs.kind, "bad_args")
  assert.match(badArgs.text, /Not written/)
  const internal = write.settingsFailureOf(Object.assign(new Error("disk"), { code: "internal" }))
  assert.equal(internal.kind, "internal")
  assert.match(internal.text, /No changes made/)
  const unknown = write.settingsFailureOf(Object.assign(new Error("lost"), { code: "result_unknown" }))
  assert.equal(unknown.kind, "unknown_result")
  assert.match(unknown.text, /Check the latest settings/)
  assert.equal(write.settingsFailureOf({ code: "already_applied" }).kind, "already_applied")
  assert.equal(write.settingsFailureOf({ code: "revision_conflict" }).kind, "conflict")

  const plain = write.settingsFailureOf(new Error("Network disconnected"))
  assert.equal(plain.kind, "error")
  assert.equal(plain.text, "Network disconnected")
  assert.equal(write.settingsFailureOf(null).kind, "error")
  assert.equal(write.settingsFailureOf(null).text, "Failed to save")
})

test("read-only hint: offline / read error / unsupported / loading; null when writable", () => {
  assert.equal(write.settingsReadOnlyHintOf({ ready: false, phase: "idle" }), "Device must be online")
  assert.equal(write.settingsReadOnlyHintOf({ ready: true, phase: "loading" }), "Reading device settings…")
  assert.equal(
    write.settingsReadOnlyHintOf({
      ready: true,
      phase: "error",
      failure: write.settingsFailureOf(Object.assign(new Error("x"), { code: "unknown_command" })),
    }),
    write.SETTINGS_WRITE_UNSUPPORTED_TEXT,
  )
  assert.equal(
    write.settingsReadOnlyHintOf({
      ready: true,
      phase: "error",
      failure: write.settingsFailureOf(Object.assign(new Error("x"), { code: "device_offline" })),
    }),
    "Device must be online",
  )
  assert.equal(write.settingsReadOnlyHintOf({ ready: true, phase: "error" }), write.SETTINGS_WRITE_READ_FAILED_TEXT)
  assert.equal(write.settingsReadOnlyHintOf({ ready: true, phase: "ready" }), null)
  assert.equal(
    write.settingsReadOnlyHintOf({ ready: true, phase: "ready", unsupported: true }),
    write.SETTINGS_WRITE_UNSUPPORTED_TEXT,
  )
})

/* ------------------------------------------------------------------ */
/* Save invocation / page wiring                                       */
/* ------------------------------------------------------------------ */

test("profile updates use the revision the user saw and only persist restart reminders", () => {
  assert.match(HOOK_SOURCE, /source\.update\(target, revision, patch\)/)
  assert.match(HOOK_SOURCE, /if \(result\.restartRequired\) profileRestarts\.set\(restartTarget, true\)/)
  assert.match(HOOK_SOURCE, /SETTINGS_WRITE_OK_TEXT/)
  assert.match(HOOK_SOURCE, /settingsFailureOf\(error\)/)
  assert.match(HOOK_SOURCE, /useSettingsDocument/)
  assert.match(HOOK_SOURCE, /writer\.pendingRestart \? SETTINGS_WRITE_PENDING_RESTART_TEXT : null/)
  assert.doesNotMatch(stripComments(HOOK_SOURCE), /SETTINGS_STORAGE_KEY|SETTINGS_OVERLAY_STORAGE_KEY|settings_set|get_settings/)
})

test("desktop five pages: editable items use useSettingsWriter instead of pretending get_state holds settings", () => {
  const expected = {
    GeneralPage: ["useSettingsWriter", "steeringModePatch", "followUpModePatch", "autoResizeImagesPatch", "SettingsWriteNote"],
    ModelPage: [
      "useSettingsWriter",
      "defaultModelPatch",
      "defaultThinkingLevelPatch",
      "hideThinkingBlockPatch",
      "compactionEnabledPatch",
      "tokenBudgetPatch",
      "SettingsWriteNote",
    ],
    PrivacyPage: ["useSettingsWriter", "installTelemetryPatch", "blockImagesPatch", "SettingsWriteNote"],
    ExtensionsPage: ["useSettingsWriter", "skillCommandsPatch", "SettingsWriteNote"],
    ApprovalPage: ["useSettingsWriter", "defaultProjectTrustPatch", "SettingsWriteNote"],
  }
  for (const [name, needles] of Object.entries(expected)) {
    const source = DESKTOP_PAGES[name]
    for (const needle of needles) assert.ok(source.includes(needle), `${name} missing ${needle}`)
    assert.match(source, /useSettingsDocument/, `${name} must read values from profile.read`)
    assert.doesNotMatch(
      source,
      /setPref\("(steeringMode|followUpMode|enableInstallTelemetry|enableSkillCommands|defaultProjectTrust|defaultModel|defaultThinkingLevel|hideThinkingBlock|compaction)/,
      `${name} must not store device settings in local prefs`,
    )
  }
  assert.doesNotMatch(DESKTOP_PAGES.GeneralPage, /get_state/, "delivery mode uses the device profile")
  assert.doesNotMatch(DESKTOP_PAGES.ModelPage, /get_state/, "auto-compaction reads compaction.enabled")
  assert.doesNotMatch(DESKTOP_PAGES.PrivacyPage, /runCommand\("get_host_diag"\)/, "reads go through useSettingsDocument")
  assert.doesNotMatch(DESKTOP_PAGES.ExtensionsPage, /runCommand\("get_host_diag"\)/)
  // Current project trust state still comes from get_state; default policy comes from get_settings.
  assert.match(DESKTOP_PAGES.ApprovalPage, /get_state/)
})

test("desktop five pages: disabled while saving, success/failure feedback, and no dead placeholders", () => {
  for (const [name, source] of Object.entries(DESKTOP_PAGES)) {
    assert.match(source, /writer\.saving !== null/, `${name} must disable while saving`)
    assert.match(source, /writeDisabled|trustWriteDisabled/, `${name} needs shared disabled state`)
  }
  // Model page: paired default model, three compaction keys, and two local new-session prefs.
  assert.match(DESKTOP_PAGES.ModelPage, /defaultModelPatch\(row\.provider, row\.id\)/)
  assert.match(DESKTOP_PAGES.ModelPage, /tokenBudgetPatch\("reserveTokens"/)
  assert.match(DESKTOP_PAGES.ModelPage, /tokenBudgetPatch\("keepRecentTokens"/)
  assert.match(DESKTOP_PAGES.ModelPage, /act\.setPref\("newSessionMode"/)
  assert.match(DESKTOP_PAGES.ModelPage, /act\.setPref\("newSessionAutoTitle"/)
  assert.doesNotMatch(DESKTOP_PAGES.ModelPage, /SETTINGS_WRITE_REMAINING_READONLY_NOTE/, "redundant footer readonly note removed")
  // Extensions page: skill command toggle, skills/prompts/extensions/packages write bridge, and MCP CRUD wired.
  assert.match(DESKTOP_PAGES.ExtensionsPage, /skillsPatch/)
  assert.match(DESKTOP_PAGES.ExtensionsPage, /promptsPatch/)
  assert.match(DESKTOP_PAGES.ExtensionsPage, /extensionsPatch/)
  assert.match(DESKTOP_PAGES.ExtensionsPage, /packagesPatch/)
  assert.equal((DESKTOP_PAGES.ExtensionsPage.match(/status="bridge"/g) ?? []).length, 0)
  // Approval page: policy and tools wired; dead reserved toggles removed.
  assert.match(DESKTOP_PAGES.ApprovalPage, /defaultProjectTrustPatch/)
  assert.match(DESKTOP_PAGES.ApprovalPage, /<SessionPolicy \/>/)
  assert.doesNotMatch(DESKTOP_PAGES.ApprovalPage, /act\.setPref\("approval/)
  assert.equal((DESKTOP_PAGES.ApprovalPage.match(/status="reserved"/g) ?? []).length, 0)
})

test("mobile five pages: mirror desktop wiring and write-bridge boundaries", () => {
  const expected = {
    GeneralPage: ["useSettingsWriter", "steeringModePatch", "followUpModePatch", "autoResizeImagesPatch", "MobileSettingsWriteNote"],
    ModelPage: ["useSettingsWriter", "defaultModelPatch", "defaultThinkingLevelPatch", "hideThinkingBlockPatch", "compactionEnabledPatch", "tokenBudgetPatch", "MobileSettingsWriteNote"],
    PrivacyPage: ["useSettingsWriter", "installTelemetryPatch", "blockImagesPatch", "MobileSettingsWriteNote"],
    ExtensionsPage: ["useSettingsWriter", "skillCommandsPatch", "skillsPatch", "promptsPatch", "extensionsPatch", "packagesPatch", "MobileSettingsWriteNote"],
    ApprovalPage: ["useSettingsWriter", "defaultProjectTrustPatch", "defaultToolsPatch", "MobileSettingsWriteNote"],
  }
  for (const [name, needles] of Object.entries(expected)) {
    const source = MOBILE_PAGES[name]
    for (const needle of needles) assert.ok(source.includes(needle), `mobile ${name} missing ${needle}`)
    assert.match(source, /useSettingsDocument/, `mobile ${name} must read values from profile.read`)
    assert.doesNotMatch(
      source,
      /setPref\("(steeringMode|followUpMode|enableInstallTelemetry|enableSkillCommands|defaultProjectTrust|defaultModel|defaultThinkingLevel|hideThinkingBlock|compaction)/,
      `mobile ${name} must not store device settings in local prefs`,
    )
    if (name !== "ApprovalPage") assert.doesNotMatch(source, /get_state/, `mobile ${name} must not use get_state as settings`)
  }
  assert.match(MOBILE_PAGES.ModelPage, /act\.setPref\("newSessionMode"/)
  assert.match(MOBILE_PAGES.ModelPage, /act\.setPref\("newSessionAutoTitle"/)
  assert.equal((MOBILE_PAGES.ExtensionsPage.match(/status="bridge"/g) ?? []).length, 0)
  assert.equal((MOBILE_PAGES.ApprovalPage.match(/status="reserved"/g) ?? []).length, 0)
})

/* ------------------------------------------------------------------ */
/* Extra write-bridge fields, direct device routing & pure page logic  */
/* ------------------------------------------------------------------ */

const modelData = await import("../ui/src/pi/settings/pages/modelData.ts")
const approvalData = await import("../ui/src/pi/settings/pages/approvalData.ts")
const deviceBehavior = await import("../ui/src/pi/settings/pages/deviceBehavior.ts")
const extensionsLogic = await import("../ui/src/pi/settings/pages/extensionsLogic.ts")

test("extra write-bridge mappers: enabledModels / defaultTools / modelThinkingLevels validation and overlay reads", () => {
  assert.deepEqual(write.enabledModelsPatch(["openai/gpt-5", " openai/gpt-5 "]), { enabledModels: ["openai/gpt-5"] })
  assert.deepEqual(write.enabledModelsPatch(null), { enabledModels: null })
  assert.equal(write.enabledModelsPatch(["bad\nline"]), null, "rejects control characters")

  assert.deepEqual(write.defaultToolsPatch(["read", "bash", "read"]), { defaultTools: ["read", "bash"] })
  assert.deepEqual(write.defaultToolsPatch(null), { defaultTools: null })
  assert.equal(write.defaultToolsPatch([""]), null, "rejects empty tool names")

  assert.deepEqual(write.modelThinkingLevelsPatch({ "openai/gpt-5": "xhigh", "empty/model": null }), {
    modelThinkingLevels: { "openai/gpt-5": "xhigh" },
  })
  assert.deepEqual(write.modelThinkingLevelsPatch(null), { modelThinkingLevels: null })
  assert.equal(
    write.modelThinkingLevelsPatch(JSON.parse('{"__proto__":"high"}')),
    null,
    "rejects prototype pollution keys",
  )
  assert.equal(write.modelThinkingLevelsPatch({ "openai/gpt-5": "ultra" }), null, "rejects invalid thinking levels")

  const doc = {
    settings: {
      enabledModels: ["openai/gpt-5"],
      defaultTools: ["read", "grep"],
      modelThinkingLevels: { "openai/gpt-5": "medium" },
    },
  }
  assert.deepEqual(write.effectiveSettingsArrayOf(doc, {}, "enabledModels"), ["openai/gpt-5"])
  assert.deepEqual(write.effectiveSettingsArrayOf(doc, { enabledModels: ["custom/a"] }, "enabledModels"), ["custom/a"])
  assert.deepEqual(write.effectiveSettingsArrayOf(doc, {}, "defaultTools"), ["read", "grep"])
  assert.deepEqual(write.effectiveModelThinkingLevelsOf(doc, { modelThinkingLevels: { "custom/a": "high" } }), {
    "custom/a": "high",
  })
})

test("direct device routing: settingsCommandsReady and settingsRunCommand (room / zero-room device fallback / prevent-sleep)", async () => {
  const calls = []
  const relayWithRoom = {
    authed: true,
    browserOnline: true,
    online: true,
    roomId: "r1",
    selectedDeviceId: "dev1",
    devices: [{ id: "dev1", online: true }],
    rooms: [{ id: "r1", deviceId: "dev1" }],
    runCommand: async (command, args) => {
      calls.push(["room", command, args])
      return { via: "room", command }
    },
    runDeviceCommand: async (deviceId, command, args) => {
      calls.push(["device", deviceId, command, args])
      return { via: "device", deviceId, command }
    },
  }
  assert.equal(write.settingsCommandsReady(relayWithRoom), true)
  await write.settingsRunCommand(relayWithRoom, "get_host_diag")
  await write.settingsRunCommand(relayWithRoom, "set_prevent_sleep", { enabled: true })
  assert.deepEqual(calls[0], ["room", "get_host_diag", undefined])
  assert.deepEqual(calls[1], ["device", "dev1", "set_prevent_sleep", { enabled: true }])

  calls.length = 0
  const relayDeviceOnly = {
    authed: true,
    browserOnline: true,
    online: false,
    roomId: null,
    selectedDeviceId: "dev2",
    devices: [{ id: "dev2", online: true }],
    rooms: [],
    runCommand: async () => {
      throw new Error("should not route to room when room is absent")
    },
    runDeviceCommand: async (deviceId, command, args) => {
      calls.push(["device", deviceId, command, args])
      return { ok: true }
    },
  }
  assert.equal(write.settingsCommandsReady(relayDeviceOnly), true)
  await write.settingsRunCommand(relayDeviceOnly, "get_host_diag")
  assert.deepEqual(calls, [["device", "dev2", "get_host_diag", undefined]])

  const relayOffline = {
    authed: true,
    browserOnline: true,
    online: false,
    roomId: null,
    selectedDeviceId: "dev3",
    devices: [{ id: "dev3", online: false }],
    runDeviceCommand: async () => ({}),
  }
  assert.equal(write.settingsCommandsReady(relayOffline), false)
  await assert.rejects(() => write.settingsRunCommand(relayOffline, "get_host_diag"), { code: "device_offline" })
})

test("modelData: modelsConfigOf / providerRowsOf custom merge / toggledEnabledModelsOf", () => {
  const cfg = modelData.modelsConfigOf({
    providers: [
      {
        id: "custom-proxy",
        name: "My Proxy",
        baseUrl: "https://proxy.example.com/v1/",
        inModelsJson: true,
        inAuthJson: false,
        hasApiKey: true,
        apiKeyHint: "sk-***",
        models: [{ id: "deepseek-v4", reasoning: true, contextWindow: 128000 }],
      },
    ],
  })
  assert.equal(cfg.length, 1)
  assert.equal(cfg[0].id, "custom-proxy")
  assert.equal(cfg[0].models[0].id, "deepseek-v4")

  const rows = modelData.providerRowsOf(
    { providers: [] },
    { models: [], available: [] },
    { "custom-proxy/deepseek-v4": "high" },
    {
      providers: [
        {
          id: "custom-proxy",
          name: "My Proxy",
          baseUrl: "https://proxy.example.com/v1/",
          inModelsJson: true,
          inAuthJson: true,
          hasApiKey: true,
          models: [
            { id: "deepseek-v4", reasoning: true },
            { id: "qwen-coder", reasoning: false },
          ],
        },
      ],
    },
    ["custom-proxy/deepseek-v4"],
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].state, "connected")
  assert.equal(rows[0].endpoint, "proxy.example.com/v1")
  assert.equal(rows[0].models[0].enabled, true)
  assert.equal(rows[0].models[0].thinking, "high")
  assert.equal(rows[0].models[1].enabled, false)

  assert.deepEqual(
    modelData.toggledEnabledModelsOf(rows, null, "custom-proxy/qwen-coder", true),
    ["custom-proxy/deepseek-v4", "custom-proxy/qwen-coder"],
  )
  assert.deepEqual(
    modelData.toggledEnabledModelsOf(rows, ["custom-proxy/deepseek-v4", "qwen-coder"], "custom-proxy/qwen-coder", false),
    ["custom-proxy/deepseek-v4"],
  )
})

test("approvalData: approvalDefaultToolRowsOf default 6 tools and custom list", () => {
  const defaults = approvalData.approvalDefaultToolRowsOf(null)
  assert.deepEqual(defaults.enabled, ["read", "bash", "edit", "write", "grep", "ls"])
  assert.equal(defaults.rows.find((r) => r.id === "read")?.enabled, true)
  assert.equal(defaults.rows.find((r) => r.id === "codemode")?.enabled, false)

  const custom = approvalData.approvalDefaultToolRowsOf(["read", "codemode"])
  assert.equal(custom.rows.find((r) => r.id === "read")?.enabled, true)
  assert.equal(custom.rows.find((r) => r.id === "bash")?.enabled, false)
  assert.equal(custom.rows.find((r) => r.id === "codemode")?.enabled, true)
})

test("deviceBehavior: parsePreventSleepData and preventSleepViewOf state derivation", () => {
  assert.equal(deviceBehavior.parsePreventSleepData(null), null)
  const parsed = deviceBehavior.parsePreventSleepData({
    supported: true,
    enabled: true,
    active: true,
    tool: " caffeinate ",
  })
  assert.deepEqual(parsed, { supported: true, enabled: true, active: true, tool: "caffeinate" })

  const activeView = deviceBehavior.preventSleepViewOf({
    ready: true,
    phase: "ready",
    state: parsed,
    saving: false,
  })
  assert.equal(activeView.checked, true)
  assert.equal(activeView.disabled, false)
  assert.match(activeView.description, /caffeinate/)

  const unsupportedView = deviceBehavior.preventSleepViewOf({
    ready: true,
    phase: "ready",
    state: { supported: false, enabled: false, active: false, tool: null },
    saving: false,
  })
  assert.equal(unsupportedView.disabled, true)
  assert.match(unsupportedView.description, /does not support sleep prevention/)

  const offlineView = deviceBehavior.preventSleepViewOf({
    ready: false,
    phase: "idle",
    state: null,
    saving: false,
  })
  assert.equal(offlineView.disabled, true)
  assert.match(offlineView.description, /Requires the default device to be online for reading and writing/)
})

test("MCP arguments are entered independently without recreating hidden command-line values", async () => {
  const { mcpForm, mcpIntent } = await import("../ui/src/pi/settings/pages/mcpEdits.ts")
  const edit = mcpIntent({ ...mcpForm(), name: "example", command: "test-only", args: "one argument\n\nC:\\directory\\name" })
  assert.deepEqual(edit.args, ["one argument", "", "C:\\directory\\name"])
  const existing = { name: "example", transport: "stdio", editable: true, enabled: true, exposure: "direct", hasArgs: true }
  assert.deepEqual(mcpIntent({ ...mcpForm(existing), enabled: "off" }, existing), { kind: "settings", patch: { enabled: false } })
})

test("settings commands are bound to the selected computer, relay and session", async () => {
  const calls = []
  const A = { id: "A", online: true }, B = { id: "B", online: true }
  const relay = {
    authed: true, browserOnline: true, online: true, selectedDeviceId: "B",
    roomId: "one", rooms: [{ id: "one", deviceId: "A" }], devices: [A, B],
    runCommand: async (command, args, room) => calls.push(["room", room]),
    runDeviceCommand: async device => calls.push(["device", device]),
  }
  for (const state of [
    { devices: [A, { ...B, online: false }] }, { devices: [A] }, { runDeviceCommand: undefined },
    { roomId: null, selectedDeviceId: null }, { settingsSession: { id: "old", current: () => false } },
  ]) {
    const changed = { ...relay, ...state }
    assert.equal(write.settingsCommandsReady(changed, "get_host_diag"),false)
    await assert.rejects(write.settingsRunCommand(changed, "get_host_diag"), { code: "device_offline" })
  }
  assert.deepEqual(calls, [])
  await write.settingsRunCommand(relay, "get_host_diag")
  await write.settingsRunCommand({ ...relay, selectedDeviceId: "A" }, "get_host_diag")
  await write.settingsRunCommand({ ...relay, devices: [B,A], online: false, selectedDeviceId: null }, "get_host_diag")
  assert.deepEqual(calls, [["device","B"],["room","one"],["device","A"]])
  const A1 = { ...relay, sidebarOwner: { relayId: "ws://first/", accountId: "admin" } }
  const A2 = { ...relay, sidebarOwner: { relayId: "ws://second/", accountId: "admin" } }
  const other = { ...relay, sidebarOwner: { relayId: "ws://first/", accountId: "different" } }
  assert.equal(new Set([A1, A2, other].map(r => write.settingsTargetOf(r))).size, 3)
})

test("provider and model receipts distinguish an edit, an unconfirmed save, and a failed live refresh", async () => {
  const m = await import("../ui/src/pi/settings/pages/modelData.ts")
  const original = { id: "example", name: "Example", baseUrl: "http://127.0.0.1:1/", api: "openai-completions" }
  const form = { ...original, original, inModelsJson: true, isEdit: true, authHeader: true,
    authHeaderTouched: false, apiTouched: false, apiKey: "test-value", clearApiKey: false }
  assert.deepEqual(m.buildUpsertProviderPayload(form), { id: "example", apiKey: "test-value" })
  assert.deepEqual(m.buildUpsertProviderPayload({ ...form, apiKey: "", name: "Renamed" }), { id: "example", name: "Renamed" })
  assert.match(m.modelChangeWarning(undefined), /confirm/)
  assert.match(m.modelChangeWarning({ ok: true, refreshError: "private path" }), /could not reload/)
  assert.match(m.modelChangeWarning({ ok: true, restartRequired: true }), /Restart Pi/)
  assert.equal(m.modelChangeWarning({ ok: true, refreshed: true }), "")
})

test("large model selections use the same count and qualified key limits as the profile contract", () => {
  const key = "p".repeat(120) + "/" + "m".repeat(160)
  const models = Array.from({ length: 4096 }, (_, i) => i ? "provider/variant-" + i : key)
  const levels = Object.fromEntries(models.map(id => [id, "high"]))
  const enabled = write.enabledModelsPatch(models)
  const thinking = write.modelThinkingLevelsPatch(levels)
  assert.deepEqual(enabled, { enabledModels: models })
  assert.deepEqual(thinking, { modelThinkingLevels: levels })
  assert.equal(isProfilePatch(enabled), true)
  assert.equal(isProfilePatch(thinking), true)
  assert.equal(write.enabledModelsPatch([...models, "extra"]), null)
  assert.equal(write.enabledModelsPatch([key + "a"]), null)
  assert.equal(write.modelThinkingLevelsPatch({ ...levels, extra: "high" }), null)
  assert.equal(write.modelThinkingLevelsPatch({ [key + "a"]: "high" }), null)
  assert.equal(write.defaultToolsPatch([key]), null)
  assert.equal(write.resourceListOf(Array(201).fill("local/resource")), null)
})
