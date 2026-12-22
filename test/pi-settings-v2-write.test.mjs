// Pi-Remote settings v2 - settings_set write bridge contract tests.
// Pure Node: imports pure .ts modules directly, guards pages statically (no tsx/React).
// Covers: key mapping, paired model, get_settings parsing, applied optimistic overlay,
// save invocation, failure classification & rollback, restart hints, read-only hints,
// schema defaults, and pending-restart overlay.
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
  ModelPage: PAGE("ModelPage.tsx"),
  PrivacyPage: PAGE("PrivacyPage.tsx"),
  ExtensionsPage: PAGE("ExtensionsPage.tsx"),
  ApprovalPage: PAGE("ApprovalPage.tsx"),
}
const MOBILE_PAGES = {
  GeneralPage: MOBILE("GeneralPage.tsx"),
  ModelPage: MOBILE("ModelPage.tsx"),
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

  assert.deepEqual(write.settingsSetArgs({ steeringMode: "all" }), { patch: { steeringMode: "all" } })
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
  assert.equal(write.isSettingsDocumentResponse(wrapped), true)
  assert.equal(write.isSettingsDocumentResponse({}), true)
  assert.equal(write.isSettingsDocumentResponse({ settings: {} }), true)
  assert.equal(write.isSettingsDocumentResponse(undefined), false, "empty reply must not be treated as empty settings")
  assert.equal(write.isSettingsDocumentResponse(null), false)
  assert.equal(write.isSettingsDocumentResponse({ settings: [] }), false)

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

  // Page captures optimistic snapshot first; hook calls setOptimistic(before) to roll back on error.
  const before = write.mergeSettingsApplied({}, { steeringMode: "all" })
  const optimistic = write.mergeSettingsApplied(before, write.flattenSettingsPatch(write.steeringModePatch("one-at-a-time")))
  assert.equal(optimistic.steeringMode, "one-at-a-time")
  assert.equal(before.steeringMode, "all", "before snapshot stays unchanged")
  assert.match(HOOK_SOURCE, /setOptimistic\(before\)/, "write failure must restore pre-save snapshot")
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

test("overlay persistence: persists writes and prefers written values when revisiting the page", () => {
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
  const written = { "images.blockImages": false, enableSkillCommands: false, "compaction.reserveTokens": 0 }
  const book = write.recordSettingsOverlayApplied({}, target, written, { writtenAt: 1234 })
  assert.deepEqual(write.settingsOverlayAppliedOf(book, target), written)

  // Simulate localStorage serialize/deserialize when leaving and returning to the page.
  const restored = write.settingsOverlayBookOf(write.settingsOverlayEnvelopeOf(book))
  assert.deepEqual(restored, book)
  assert.deepEqual(write.settingsOverlayAppliedOf(restored, target), written)

  // Running pi reports stale values, but overlay wins for display.
  const stale = { settings: { images: { blockImages: true }, enableSkillCommands: true, compaction: { reserveTokens: 16384 } } }
  const applied = write.settingsOverlayAppliedOf(restored, target)
  assert.equal(write.effectiveSettingsBoolOf(stale, applied, "images.blockImages"), false)
  assert.equal(write.effectiveSettingsBoolOf(stale, applied, "enableSkillCommands"), false)
  assert.equal(write.effectiveSettingsIntOf(stale, applied, "compaction.reserveTokens"), 0)
  // Unwritten keys still come from get_settings.
  assert.equal(write.effectiveSettingsBoolOf(stale, applied, "images.autoResize"), true)

  // Accept only valid allowlisted values; reject malformed JSON and polluted keys.
  assert.deepEqual(
    write.settingsOverlayBookOf(JSON.stringify({ v: 1, entries: { [target]: { applied: { evil: true } } } })),
    {},
  )
  assert.deepEqual(write.settingsOverlayBookOf("not json"), {})
  assert.deepEqual(write.settingsOverlayBookOf(null), {})
  assert.deepEqual(
    write.settingsOverlayBookOf('{"v":1,"entries":{"__proto__":{"applied":{"enableSkillCommands":false}}}}'),
    {},
    "must not pollute prototype with dirty target keys",
  )
  assert.deepEqual(
    write.recordSettingsOverlayApplied({}, target, { "images.blockImages": "no", "compaction.reserveTokens": -1 }),
    {},
  )
})

test("overlay reconciliation: keeps stale pending values and clears on matching get_settings value, default, or version change", () => {
  const target = write.settingsOverlayTargetKey({ deviceId: "Mac" })
  const stillOld = { settings: { enableSkillCommands: true, hideThinkingBlock: false } }
  let book = write.recordSettingsOverlayApplied({}, target, { enableSkillCommands: false })
  let result = write.reconcileSettingsOverlay({ book, target, data: stillOld })
  assert.deepEqual(result.pending, ["enableSkillCommands"], "running pi still holds old value -> keep overlay")
  assert.deepEqual(result.cleared, [])
  assert.equal(result.book, book, "no change reuses same reference")

  // After pi restart, get_settings returns new value -> clear overlay entry.
  result = write.reconcileSettingsOverlay({ book, target, data: { settings: { enableSkillCommands: false } } })
  assert.deepEqual(result.cleared, ["enableSkillCommands"])
  assert.deepEqual(result.pending, [])
  assert.deepEqual(result.book, {}, "removes target entry when all keys converge")

  // Written value equals pi default while key absent from get_settings -> converged.
  book = write.recordSettingsOverlayApplied({}, target, { enableSkillCommands: true, hideThinkingBlock: false })
  result = write.reconcileSettingsOverlay({ book, target, data: { settings: {} } })
  assert.deepEqual(result.cleared.sort(), ["enableSkillCommands", "hideThinkingBlock"])

  // Non-default value with key absent -> still pending restart.
  book = write.recordSettingsOverlayApplied({}, target, { enableSkillCommands: false })
  result = write.reconcileSettingsOverlay({ book, target, data: { settings: {} } })
  assert.deepEqual(result.pending, ["enableSkillCommands"])

  // Partial convergence: keep only unconverged keys.
  book = write.recordSettingsOverlayApplied({}, target, { enableSkillCommands: false, hideThinkingBlock: true })
  result = write.reconcileSettingsOverlay({
    book,
    target,
    data: { settings: { enableSkillCommands: false, hideThinkingBlock: false } },
  })
  assert.deepEqual(result.cleared, ["enableSkillCommands"])
  assert.deepEqual(result.pending, ["hideThinkingBlock"])
  assert.deepEqual(result.book[target].applied, { hideThinkingBlock: true })

  // Extension or pi version change -> invalidate entry.
  book = write.recordSettingsOverlayApplied({}, target, { enableSkillCommands: false }, { hostVersion: "pi:1.3.0|ext:4.0.0" })
  result = write.reconcileSettingsOverlay({
    book,
    target,
    data: stillOld,
    hostVersion: "pi:1.3.0|ext:4.0.1",
  })
  assert.equal(result.versionChanged, true)
  assert.deepEqual(result.cleared, ["enableSkillCommands"])
  assert.deepEqual(result.book, {})

  // Same version: keep pending and persist version for next check.
  result = write.reconcileSettingsOverlay({
    book,
    target,
    data: stillOld,
    hostVersion: "pi:1.3.0|ext:4.0.0",
  })
  assert.equal(result.versionChanged, false)
  assert.deepEqual(result.pending, ["enableSkillCommands"])
  assert.equal(result.book[target].hostVersion, "pi:1.3.0|ext:4.0.0")

  assert.equal(write.settingsHostVersionOf({ piVersion: "1.3.0", extensionVersion: "4.0.0" }), "pi:1.3.0|ext:4.0.0")
  assert.equal(write.settingsHostVersionOf({}), "")
  assert.equal(write.settingsReadErrorOf({ settings: {}, error: "boom" }), "boom")
  assert.equal(write.settingsReadErrorOf({ settings: {} }), "")
})

/* ------------------------------------------------------------------ */
/* Success response / failure codes                                    */
/* ------------------------------------------------------------------ */

test("settings_set success response: flat dotted applied, restartRequired, reloadHint; rejects malformed responses", () => {
  const result = write.settingsSetResultOf({
    ok: true,
    applied: { steeringMode: "all", "compaction.reserveTokens": 16384 },
    restartRequired: true,
    restartReason: "Running pi reads settings from memory",
    reloadHint: "Takes effect after restarting pi. Run /reload in the local TUI to reload settings and extensions.",
  })
  assert.deepEqual(result, {
    ok: true,
    applied: { steeringMode: "all", "compaction.reserveTokens": 16384 },
    restartRequired: true,
    restartReason: "Running pi reads settings from memory",
    reloadHint: "Takes effect after restarting pi. Run /reload in the local TUI to reload settings and extensions.",
  })
  assert.equal(write.SETTINGS_WRITE_OK_TEXT, "Saved. Takes effect after restarting pi")
  assert.match(write.SETTINGS_WRITE_RELOAD_FALLBACK, /Takes effect after restarting pi/)
  assert.match(write.SETTINGS_WRITE_RELOAD_FALLBACK, /\/reload/)

  // Nested applied is also accepted; missing restartReason/reloadHint are left empty.
  assert.deepEqual(write.settingsSetResultOf({ ok: true, applied: { compaction: { enabled: false } } }).applied, {
    "compaction.enabled": false,
  })
  const minimal = write.settingsSetResultOf({ ok: true })
  assert.equal(minimal.restartRequired, false)
  assert.equal(minimal.restartReason, "")
  assert.equal(minimal.reloadHint, "")

  for (const bad of [null, undefined, {}, { ok: false }, { ok: "true" }, "ok", []]) {
    assert.equal(write.settingsSetResultOf(bad), null, `bad response must not count as success: ${JSON.stringify(bad)}`)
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
  assert.match(unknown.text, /Restart pi to confirm/)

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

test("save invocation: sole entrypoint is settings_set + { patch }, displaying restart note on success", () => {
  assert.match(HOOK_SOURCE, /settingsRunCommand\(relayRef\.current, "settings_set", settingsSetArgs\(patch\)\)/)
  assert.match(HOOK_SOURCE, /setFeedback\(\{[\s\S]*SETTINGS_WRITE_OK_TEXT/)
  assert.match(HOOK_SOURCE, /result\.reloadHint \|\| SETTINGS_WRITE_RELOAD_FALLBACK/)
  assert.match(HOOK_SOURCE, /settingsSetResultOf\(data\)/)
  assert.match(HOOK_SOURCE, /settingsFailureOf\(error\)/)
  assert.match(HOOK_SOURCE, /useSettingsDocument/)
  assert.match(HOOK_SOURCE, /run\("get_settings"\)/)
  // On revisit: non-empty overlay shows pending-restart note rather than silent stale values.
  assert.match(HOOK_SOURCE, /writer\.pendingRestart \? SETTINGS_WRITE_PENDING_RESTART_TEXT : null/)
  // Overlay uses its own key; local prefs (SETTINGS_STORAGE_KEY) stay in SettingsContext.
  assert.match(HOOK_SOURCE, /SETTINGS_OVERLAY_STORAGE_KEY/)
  assert.doesNotMatch(stripComments(HOOK_SOURCE), /SETTINGS_STORAGE_KEY/, "device settings must not write local prefs")
  // Failure paths (bad_args, offline, etc.) must never persist optimistic values into overlay.
  const catchStart = HOOK_SOURCE.indexOf("} catch (error: unknown)")
  const catchEnd = HOOK_SOURCE.indexOf("} finally", catchStart)
  assert.ok(catchStart > 0 && catchEnd > catchStart, "write failure catch block missing")
  assert.doesNotMatch(
    HOOK_SOURCE.slice(catchStart, catchEnd),
    /commitOverlayApplied|recordSettingsOverlayApplied/,
    "write failure must not write overlay",
  )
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
    assert.match(source, /useSettingsDocument/, `${name} must read values from get_settings`)
    assert.doesNotMatch(
      source,
      /setPref\("(steeringMode|followUpMode|enableInstallTelemetry|enableSkillCommands|defaultProjectTrust|defaultModel|defaultThinkingLevel|hideThinkingBlock|compaction)/,
      `${name} must not store device settings in local prefs`,
    )
  }
  assert.doesNotMatch(DESKTOP_PAGES.GeneralPage, /get_state/, "delivery mode reads get_settings, not current session state")
  assert.doesNotMatch(DESKTOP_PAGES.ModelPage, /get_state/, "auto-compaction reads compaction.enabled")
  assert.doesNotMatch(DESKTOP_PAGES.PrivacyPage, /runCommand\("get_settings"\)/, "reads go through useSettingsDocument")
  assert.doesNotMatch(DESKTOP_PAGES.ExtensionsPage, /runCommand\("get_settings"\)/)
  // Current project trust state still comes from get_state; default policy comes from get_settings.
  assert.match(DESKTOP_PAGES.ApprovalPage, /get_state/)
})

test("desktop five pages: disabled while saving, success/failure feedback, and no dead placeholders", () => {
  for (const [name, source] of Object.entries(DESKTOP_PAGES)) {
    assert.match(source, /writer\.saving !== null/, `${name} must disable while saving`)
    assert.match(source, /writeDisabled|trustWriteDisabled/, `${name} needs shared disabled state`)
  }
  // Model page: paired default model, three compaction keys, and two local new-session prefs.
  assert.match(DESKTOP_PAGES.ModelPage, /defaultModelPatch\(choice\.provider, choice\.modelId\)/)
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
  assert.match(DESKTOP_PAGES.ApprovalPage, /approvalScope/)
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
    assert.match(source, /useSettingsDocument/, `mobile ${name} must read values from get_settings`)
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
  await write.settingsRunCommand(relayWithRoom, "get_settings")
  await write.settingsRunCommand(relayWithRoom, "set_prevent_sleep", { enabled: true })
  assert.deepEqual(calls[0], ["room", "get_settings", undefined])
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
  await write.settingsRunCommand(relayDeviceOnly, "get_models_config")
  assert.deepEqual(calls, [["device", "dev2", "get_models_config", undefined]])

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
  await assert.rejects(() => write.settingsRunCommand(relayOffline, "get_settings"), { code: "device_offline" })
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

test("extensionsLogic: splitCommandArgs and formatCommandArgs quote/escape roundtrip", () => {
  const parsed = extensionsLogic.splitCommandArgs(`--root "/path/with spaces" --label 'a b' --quote "hi \\"mcp\\"" ""`)
  assert.deepEqual(parsed, ["--root", "/path/with spaces", "--label", "a b", "--quote", 'hi "mcp"', ""])
  const formatted = extensionsLogic.formatCommandArgs(parsed)
  assert.deepEqual(extensionsLogic.splitCommandArgs(formatted), parsed)
  assert.equal(extensionsLogic.formatCommandArgs([]), "")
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
    assert.equal(write.settingsCommandsReady(changed, "settings_set"),false)
    await assert.rejects(write.settingsRunCommand(changed, "settings_set"), { code: "device_offline" })
  }
  assert.deepEqual(calls, [])
  await write.settingsRunCommand(relay, "get_models_config")
  await write.settingsRunCommand({ ...relay, selectedDeviceId: "A" }, "get_settings")
  await write.settingsRunCommand({ ...relay, devices: [B,A], online: false, selectedDeviceId: null }, "get_settings")
  assert.deepEqual(calls, [["device","B"],["room","one"],["device","A"]])
  const A1 = { ...relay, sidebarOwner: { relayId: "ws://first/", accountId: "admin" } }
  const A2 = { ...relay, sidebarOwner: { relayId: "ws://second/", accountId: "admin" } }
  const other = { ...relay, sidebarOwner: { relayId: "ws://first/", accountId: "different" } }
  assert.equal(new Set([A1, A2, other].map(r => write.settingsTargetOf(r))).size, 3)
})

test("a saved setting that needs no restart is reconciled on a new authoritative read", () => {
  const key = write.settingsOverlayTargetKey({ relayId: "ws://test/", accountId: "admin", deviceId: "A" })
  const update = { hideThinkingBlock: true }
  const saved = write.recordSettingsOverlayApplied({}, key, update, { restartRequired: false })
  const restored = write.settingsOverlayBookOf(write.settingsOverlayEnvelopeOf(saved))
  assert.equal(restored[key].restartRequired,false)
  assert.deepEqual(write.settingsOverlayAppliedOf(restored,key),update)
  const reconciled = write.reconcileSettingsOverlay({ book: restored, target: key, data: { settings: { hideThinkingBlock: false } } })
  assert.deepEqual(reconciled.book,{})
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
