// Regression test suite for UI, Relay-UI, Settings, Voice, Shell, DeviceHub,
// AdminSig replay protection, and v2.1.28 i18n audit fixes (C-5, H-14..H-17, M-16..M-22, L-7, L-8).
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { createJiti } from "jiti"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const UI_ROOT = path.join(ROOT, "ui")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const require = createRequire(import.meta.url)
const ts = require("../ui/node_modules/typescript")
const jiti = createJiti(import.meta.url, { interopDefault: false })

const voice = await import("../ui/src/pi/model/voiceDictation.ts")
const modelData = await import("../ui/src/pi/settings/pages/modelData.ts")
const opsLogic = await import("../ui/src/pi/settings/pages/systemOpsLogic.ts")
const settingsWrite = await import("../ui/src/pi/settings/pages/settingsWrite.ts")
const viewerIdentityMod = await import("../ui/src/relay/viewerIdentity.ts")

const { ZH_CN } = await jiti.import(path.join(UI_ROOT, "src/i18n/zh-CN.ts"))
const { JA } = await jiti.import(path.join(UI_ROOT, "src/i18n/ja.ts"))
const { KO } = await jiti.import(path.join(UI_ROOT, "src/i18n/ko.ts"))
const { ES } = await jiti.import(path.join(UI_ROOT, "src/i18n/es.ts"))
const { FR } = await jiti.import(path.join(UI_ROOT, "src/i18n/fr.ts"))
const { translate, registerCatalog } = await jiti.import(path.join(UI_ROOT, "src/i18n/index.ts"))
for (const [lang, dict] of Object.entries({ "zh-CN": ZH_CN, ja: JA, ko: KO, es: ES, fr: FR })) registerCatalog(lang, dict)
const { piI18n } = await jiti.import(path.join(UI_ROOT, "i18n-plugin.ts"))

const ALL_LANGS = ["en", "zh-CN", "ja", "ko", "es", "fr"]

function evalModuleInLang(relPath, lang, extraRequire = {}) {
  const fullPath = path.join(ROOT, relPath)
  const raw = fs.readFileSync(fullPath, "utf8")
  const compiled = ts.transpileModule(raw, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText
  const exports = {}
  const boundTranslate = (source, values = []) => translate(source, values, lang)
  const boundTemplate = (parts, ...values) => {
    const source = parts.reduce((message, part, index) => message + (index ? `{${index - 1}}` : "") + part, "")
    return translate(source, values, lang)
  }
  const fakeRequire = (spec) => {
    if (spec in extraRequire) return extraRequire[spec]
    if (spec.endsWith("/i18n/index.ts") || spec.endsWith("/i18n/index") || spec === "./i18n/index.ts") {
      return {
        t: boundTranslate,
        translate: boundTranslate,
        tpl: boundTemplate,
        template: boundTemplate,
        getLanguage: () => lang,
      }
    }
    if (spec.endsWith("/i18n/locale.ts") || spec.endsWith("/i18n/locale")) {
      return { getLanguage: () => lang }
    }
    if (spec.startsWith(".")) {
      const target = path.resolve(path.dirname(fullPath), spec)
      return evalModuleInLang(path.relative(ROOT, target), lang, extraRequire)
    }
    throw new Error(`Unexpected require in evalModuleInLang(${relPath}): ${spec}`)
  }
  new Function("require", "exports", compiled)(fakeRequire, exports)
  return exports
}

describe("C-5: cross-room message & command isolation in lazy send", () => {
  const relay = read("ui/src/relay/useRelay.ts")

  test("runCommand carries its own target across asynchronous preflight", () => {
    const runStart = relay.indexOf("const runCommand = useCallback")
    const runEnd = relay.indexOf("if (switchesRoom) {\n      const res =", runStart)
    const runBody = relay.slice(runStart, runEnd)
    assert.match(runBody, /targetRoomId\?: string/)
    assert.match(runBody, /const pinnedRoomId = targetRoomId/)
    assert.doesNotMatch(relay, /pinnedCommandRoomRef/, "no shared next-command target for a concurrent read to consume")
    assert.match(runBody, /const effectiveRoomId = pinnedRoomId \|\| roomRef\.current/)
    assert.match(runBody, /channel\.command\(effectiveRoomId, command, args, lostMessage\)/)
  })

  test("flushLazySend and markLazyRoomReady re-check active room/token after every await and pin target room", () => {
    const flushStart = relay.indexOf("const flushLazySend = useCallback")
    const readyStart = relay.indexOf("const markLazyRoomReady = useCallback", flushStart)
    const queueStart = relay.indexOf("const queueLazySend = useCallback", readyStart)
    const flush = relay.slice(flushStart, readyStart)
    const ready = relay.slice(readyStart, queueStart)

    assert.match(flush, /const isStillActive = \(\) => lazySendRef\.current\?\.token === token && roomRef\.current === send\.sessionId/)
    assert.match(flush, /prepareInitialPrompt\(\{\s*run: commandSendRef.current, roomId: send.sessionId, active: isStillActive/)
    assert.match(flush, /if \(!expected \|\| !isStillActive\(\)\) return/)
    assert.match(flush, /await commandSendRef\.current\(plan\.command, args, send\.sessionId\)/)
    assert.match(ready, /const active = \(\) => selection.active\(\) && roomRef.current === roomId && !lazySendRef.current/)
    assert.match(ready, /run: commandSendRef.current, roomId, active, model: target.model/)
    const initial = read("ui/src/relay/initialPrompt.ts")
    assert.match(initial, /await run\("set_model", choice, roomId\)/)
    assert.match(initial, /await run\("set_thinking_level", \{ level: thinkingLevel \}, roomId\)/)
    assert.match(initial, /if \(!active\(\)\) return null/)
  })
})

describe("H-17a & M-22a: lazy session retry, delete cleanup, and @file retention", () => {
  const relay = read("ui/src/relay/useRelay.ts")

  test("sendText routes failed lazy bubble retries into queueLazySend and only clears pending files when queued", () => {
    const sendStart = relay.indexOf("const sendText = useCallback")
    const sendBody = relay.slice(sendStart, relay.indexOf("const replayOutbox = useCallback", sendStart))
    assert.match(sendBody, /if \(lazy\) \{/)
    assert.doesNotMatch(sendBody, /if \(lazy && fromDraft\)/)
    assert.match(sendBody, /queueLazySendRef\.current\(lazy, wireText, \{\s*fromDraft, mode, retryKey, retryImages: initial\?\.retryImages, expected: initial\?\.expected/)
    assert.match(sendBody, /if \(queued && attachedFiles\.length\) clearPendingFiles\(\)/)
  })

  test("queueLazySend preserves composer draft on retry, drops retryKey bubble, and returns boolean", () => {
    const qStart = relay.indexOf("const queueLazySend = useCallback")
    const qEnd = relay.indexOf("const refreshSessions = useCallback", qStart)
    const qBody = relay.slice(qStart, qEnd)
    assert.match(qBody, /const \{ fromDraft \} = opts/)
    assert.match(qBody, /return false/)
    assert.match(qBody, /if \(fromDraft\) \{ draftRef\.current = ""; setDraft\(""\); clearPendingImages\(\) \}/)
    assert.match(qBody, /if \(opts\.retryKey\) dispatch\(\{ type: "drop", key: opts\.retryKey \}\)/)
    assert.match(qBody, /return true/)
  })

  test("sessions_removed cancels active lazy send and clears lazy timers when active lazy session is deleted", () => {
    const removedStart = relay.indexOf("function applyRemoved(")
    const removedEnd = relay.indexOf("async function reconcileSessions(", removedStart)
    const branch = relay.slice(removedStart, removedEnd)
    assert.match(branch, /cancelLazySendRef\.current\(false\)/)
    assert.match(branch, /clearLazyTimers\(\)/)
  })
})

describe("H-14 & M-17: voice dictation language, lifecycle guards, and overlay/terminal suppression", () => {
  test("resolveRecognitionLang handles all 6 UI languages, BCP-47 preservation, and auto fallback", () => {
    assert.equal(voice.resolveRecognitionLang("zh-CN", "en-US"), "zh-CN")
    assert.equal(voice.resolveRecognitionLang("zh", "en-US"), "zh-CN")
    assert.equal(voice.resolveRecognitionLang("en", "zh-CN"), "en-US")
    assert.equal(voice.resolveRecognitionLang("ja", "zh-CN"), "ja-JP")
    assert.equal(voice.resolveRecognitionLang("ko", "zh-CN"), "ko-KR")
    assert.equal(voice.resolveRecognitionLang("es", "zh-CN"), "es-ES")
    assert.equal(voice.resolveRecognitionLang("fr", "zh-CN"), "fr-FR")
    assert.equal(voice.resolveRecognitionLang("fr-CA", "zh-CN"), "fr-CA")
    assert.equal(voice.resolveRecognitionLang("zh-TW", "en-US"), "zh-TW")
    assert.equal(voice.resolveRecognitionLang("auto", "ja"), "ja-JP")
    assert.equal(voice.resolveRecognitionLang("auto", "ko-KR"), "ko-KR")
    assert.equal(voice.resolveRecognitionLang("auto", "es"), "es-ES")
    assert.equal(voice.resolveRecognitionLang("", "es"), "en-US")
    assert.equal(voice.resolveRecognitionLang(undefined, "zh-CN"), "en-US")
    assert.equal(voice.resolveRecognitionLang(undefined, ""), "en-US")
  })

  test("useVoiceDictation guards stale callbacks, ignores terminal pane keys, and exposes abort", () => {
    const hook = read("ui/src/pi/hooks/useVoiceDictation.ts")
    assert.ok((hook.match(/if \(recognitionRef\.current !== rec\) return/g) ?? []).length >= 3)
    assert.match(hook, /rec\.onend = null/)
    assert.match(hook, /closest\('\[data-pi-part="shell-pane"\], \.xterm'\)/)
    assert.match(hook, /abort: abortSession/)
  })

  test("ComposerContainer aborts dictation on room switch and send, and blocks shortcut on palette/search", () => {
    const composer = read("ui/src/pi/containers/ComposerContainer.tsx")
    assert.match(composer, /overlayBlocked: !!ui\.menu \|\| !!ui\.sheet \|\| !!ui\.dialog \|\| ui\.paletteOpen \|\| ui\.search !== null/)
    assert.match(composer, /useVoiceDictation\(\{\s*roomId,\s*sessionId: relay\.settingsSession\?\.id/)
    assert.match(composer, /onSend=\{\(\) => \{\s*dictation\.abort\(\)/)
  })
})

describe("H-15 & L-8: ProviderConfigModal auth.json routing and MCP timeout bounds", () => {
  test("buildUpsertProviderPayload omits authHeader/api for built-in key-only saves so auth.json is reachable", () => {
    const editBuiltinKeyOnly = modelData.buildUpsertProviderPayload({
      isEdit: true,
      inModelsJson: false,
      id: "openai",
      name: "",
      baseUrl: "",
      api: "",
      apiTouched: false,
      authHeader: true,
      authHeaderTouched: false,
      apiKey: "sk-test",
      clearApiKey: false,
    })
    assert.deepEqual(editBuiltinKeyOnly, { id: "openai", apiKey: "sk-test" })

    const newBuiltinKeyOnly = modelData.buildUpsertProviderPayload({
      isEdit: false,
      inModelsJson: false,
      id: "deepseek",
      name: "",
      baseUrl: "",
      api: "openai-completions",
      apiTouched: false,
      authHeader: true,
      authHeaderTouched: false,
      apiKey: "sk-ds",
      clearApiKey: false,
    })
    assert.deepEqual(newBuiltinKeyOnly, { id: "deepseek", apiKey: "sk-ds" })

    const newCustomWithUrl = modelData.buildUpsertProviderPayload({
      isEdit: false,
      inModelsJson: false,
      id: "my-relay",
      name: "",
      baseUrl: "https://relay.example.com/v1",
      api: "openai-completions",
      apiTouched: false,
      authHeader: true,
      authHeaderTouched: false,
      apiKey: "sk-custom",
      clearApiKey: false,
    })
    assert.deepEqual(newCustomWithUrl, {
      id: "my-relay",
      baseUrl: "https://relay.example.com/v1",
      api: "openai-completions",
      authHeader: true,
      apiKey: "sk-custom",
    })

    const editModelsJson = modelData.buildUpsertProviderPayload({
      isEdit: true,
      inModelsJson: true,
      id: "my-relay",
      name: "Relay",
      baseUrl: "https://relay.example.com/v1",
      api: "openai-completions",
      apiTouched: false,
      authHeader: false,
      authHeaderTouched: true,
      apiKey: "",
      clearApiKey: false,
    })
    assert.equal(editModelsJson.authHeader, false)
    assert.equal(editModelsJson.baseUrl, "https://relay.example.com/v1")
  })

  test("MCP editor validates Pi timeout as seconds without rewriting unchanged values", async () => {
    const { mcpForm, mcpIntent } = await import("../ui/src/pi/settings/pages/mcpEdits.ts")
    const row = { name: "sample", transport: "stdio", editable: true, exposure: "direct", enabled: false }
    const draft = mcpForm(row)
    for (const timeout of ["1", "60", "86400"]) {
      assert.deepEqual(mcpIntent({ ...draft, timeout }, row), { kind: "settings", patch: { timeout: Number(timeout) } })
    }
    for (const timeout of ["0", "-1", "86401", "1e3", "2.3", " "]) assert.throws(() => mcpIntent({ ...draft, timeout }, row))
    assert.deepEqual(mcpIntent({ ...draft, enabled: "on" }, row), { kind: "settings", patch: { enabled: true } })
  })
})

describe("H-16: module pollers inFlight guard, logout cleanup, and clock-skew-safe freshness", () => {
  test("isFreshTerminalOperationStatus rejects stale pre-trigger runs and accepts clock-skewed fresh completions", () => {
    const prevTerminal = {
      state: "succeeded",
      kind: "harness_restart",
      phase: null,
      startedAt: 1_000_000,
      finishedAt: 1_005_000,
      detail: null,
      error: null,
    }
    const baseline = { kind: "harness_restart", startedAt: 1_000_000, finishedAt: 1_005_000 }
    // Back-to-back restart 10s later reading stale previous result before running is observed -> rejected.
    assert.equal(opsLogic.isFreshTerminalOperationStatus(prevTerminal, "harness_restart", false, baseline), false)
    // Same baseline once running has been observed -> accepted.
    assert.equal(opsLogic.isFreshTerminalOperationStatus(prevTerminal, "harness_restart", true, baseline), true)
    // Fresh fast completion with host clock 10 minutes behind browser clock (no browser Date.now() used!) -> accepted.
    const skewedFresh = { ...prevTerminal, startedAt: 1_015_000, finishedAt: 1_018_000 }
    assert.equal(opsLogic.isFreshTerminalOperationStatus(skewedFresh, "harness_restart", false, baseline), true)
    // No previous baseline -> accepted even with old host clock.
    assert.equal(opsLogic.isFreshTerminalOperationStatus(prevTerminal, "harness_restart", false, null), true)
    // Wrong operation kind -> rejected.
    assert.equal(opsLogic.isFreshTerminalOperationStatus(prevTerminal, "update_pi", true, null), false)
  })

  test("useSettingsPiRestart and useSettingsPiUpdate have inFlight guard, module-level relay, authed stop, and no browser-vs-host 120s check", () => {
    const restartSrc = read("ui/src/pi/settings/pages/useSettingsPiRestart.ts")
    const updateSrc = read("ui/src/pi/settings/pages/useSettingsPiUpdate.ts")
    for (const [name, src] of [["useSettingsPiRestart", restartSrc], ["useSettingsPiUpdate", updateSrc]]) {
      assert.match(src, /let inFlight = false/, `${name}: missing inFlight guard`)
      assert.match(src, /if \(cancelled \|\| inFlight\) return/, `${name}: tick must bail when inFlight`)
      assert.match(src, /let latestRelay:/, `${name}: module-level latestRelay`)
      assert.match(src, /if \(relay\?\.authed === false\) stopAllPollers\(\)/, `${name}: stop pollers on logout`)
      assert.match(src, /isFreshTerminalOperationStatus\(/, `${name}: host baseline freshness check`)
      assert.doesNotMatch(src, /startedAt - nextStatus\.startedAt > 120_000/, `${name}: must not compare browser clock to host clock`)
    }
    assert.match(updateSrc, /initialSeenRunning:\s*false/, "confirmUpdate must start with seenRunning=false")
  })
})

describe("M-16 & L-7: shell output seq deduplication and post-exit input teardown", () => {
  test("useRelay forwards seq on shell_output and PiShellPane deduplicates + tears down on shell_exit", () => {
    const relay = read("ui/src/relay/useRelay.ts")
    assert.match(relay, /type: "shell_output"; roomId: string; shellId: string; data: string; seq\?: number/)
    assert.match(relay, /typeof event\.seq === "number" \? \{ seq: event\.seq \} : \{\}/)

    const shellPane = read("ui/src/components/pi/conversation/PiShellPane.tsx")
    assert.match(shellPane, /MAX_PENDING_SHELL_EVENTS/)
    assert.match(shellPane, /ev\.type === "shell_output" && baseSeq !== null && typeof ev\.seq === "number" && ev\.seq <= baseSeq/)
    assert.match(shellPane, /else if \(ev\.type === "shell_exit"\) \{[\s\S]*?openedShellId = null[\s\S]*?shellIdRef\.current = null[\s\S]*?dataSub\?\.dispose\(\)/)
    assert.match(shellPane, /if \(openedShellId\) \{\s*dataSub = term\.onData\(/)
  })
})

describe("M-18: Device Hub pure returnToHub state and LoginContainer deep link guard", () => {
  test("usePiUiState stores returnToHub in state (no ref mutation in updater) and separates openSession from closeSettings", () => {
    const src = read("ui/src/pi/hooks/usePiUiState.ts")
    assert.doesNotMatch(src, /returnToHubRef/, "must not mutate returnToHubRef inside setUi updater")
    assert.match(src, /openSession:\s*\(\) =>\s*patch\(\(\) => \(\{ view: "session", phonePage: "chat", deviceHub: false, returnToHub: false \}\)\)/)
    assert.match(src, /closeSettings:\s*\(\) =>\s*patch\(\(cur\) => \(\{[\s\S]*?deviceHub: cur\.view === "settings" && Boolean\(cur\.returnToHub\)/)
  })

  test("LoginContainer checks shouldAutoOpenDeviceHub before opening Device Hub", () => {
    const src = read("ui/src/pi/containers/LoginContainer.tsx")
    assert.match(src, /shouldAutoOpenDeviceHub\(/)
    assert.match(src, /if \(\s*shouldAutoOpenDeviceHub\(/)
  })
})

describe("M-19: prevent-sleep readiness and optimistic state reset", () => {
  test("settingsCommandsReady checks fallback device for direct device commands even when room is online", () => {
    const roomOnlyNoDevice = {
      authed: true,
      browserOnline: true,
      online: true,
      roomId: "r1",
      selectedDeviceId: "dev-off",
      devices: [{ id: "dev-off", online: false }],
      rooms: [{ id: "r1", deviceId: "dev-off" }],
      runCommand: async () => ({}),
      runDeviceCommand: async () => ({}),
    }
    assert.equal(settingsWrite.settingsCommandsReady(roomOnlyNoDevice, "get_prevent_sleep"), false)
    assert.equal(settingsWrite.settingsCommandsReady(roomOnlyNoDevice, "set_prevent_sleep"), false)

    const fallbackOnline = {
      authed: true,
      browserOnline: true,
      online: false,
      roomId: null,
      selectedDeviceId: null,
      devices: [{ id: "dev-on", online: true }],
      runDeviceCommand: async () => ({}),
    }
    assert.equal(settingsWrite.settingsCommandsReady(fallbackOnline, "get_prevent_sleep"), true)
  })

  test("a sleep preference follows the sole eligible computer and is scoped to one login", async () => {
    // The browser tests also deliver stale reads and writes to the real hook.
    const observed = []
    const relay = {
      authed: true, selectedDeviceId: null, devices: [{ id: "dev-on", online: true }],
      sidebarOwner: { relayId: "server", accountId: "user" },
      settingsSession: { id: "login", current: () => true },
      runDeviceCommand: async (id, command) => {
        observed.push([id, command])
        return { enabled: command === "set_prevent_sleep" }
      },
    }
    assert.equal(settingsWrite.settingsFallbackDeviceIdOf(relay), "dev-on")
    const key = settingsWrite.settingsEditorKey(relay)
    for (const change of [
      { devices: [{ id: "dev-next", online: true }] },
      { sidebarOwner: { relayId: "other", accountId: "user" } },
      { sidebarOwner: { relayId: "server", accountId: "other" } },
      { settingsSession: { id: "new", current: () => true } },
    ]) assert.notEqual(settingsWrite.settingsEditorKey({ ...relay, ...change }), key)
    await settingsWrite.settingsRunCommand(relay, "set_prevent_sleep", { enabled: true })
    const read = await settingsWrite.settingsRunCommand(relay, "get_prevent_sleep")
    assert.equal(read.enabled, false)
    assert.deepEqual(observed, [["dev-on", "set_prevent_sleep"], ["dev-on", "get_prevent_sleep"]])
  })
})

describe("M-20, M-21, M-22: 6-language runtime behavior, bundle splitting, and i18n-plugin AST safety", () => {
  test("M-20: systemOpsLogic compact label and unsupervised deduplication work cleanly across all 6 languages", () => {
    const baseFacts = {
      device: { id: "d1", name: "Mac", platform: "darwin", online: true },
      diag: {
        piVersion: "2.1.27",
        nodeVersion: "22.0.0",
        platform: "darwin",
        arch: "arm64",
        extensionVersion: "4.0.0",
        attachVersion: "4.0.0",
        piInstallMethod: "npm-global",
        supervised: false,
        launchedPiCount: 1,
        operationStatus: opsLogic.IDLE_OPERATION_STATUS,
      },
      update: {
        currentVersion: "2.1.27",
        latestVersion: "2.1.28",
        installMethod: "npm-global",
        canUpdate: true,
        checkError: null,
        supervised: false,
        launchedPiCount: 1,
        attachVersion: "4.0.0",
      },
      updateCheckError: null,
      busy: { generating: false, pendingDialog: false },
    }
    for (const lang of ALL_LANGS) {
      const devicesMod = evalModuleInLang("ui/src/relay/devices.ts", lang)
      const devicesLogicMod = evalModuleInLang("ui/src/pi/settings/pages/devicesLogic.ts", lang, {
        "../../../relay/devices.ts": devicesMod,
      })
      const mod = evalModuleInLang("ui/src/pi/settings/pages/systemOpsLogic.ts", lang, {
        "../../../relay/devices.ts": devicesMod,
        "./devicesLogic.ts": devicesLogicMod,
      })
      const rows = mod.operationRowsOf(baseFacts, mod.IDLE_OPERATION_STATUS, 1_760_000_000_000)
      const updateRow = rows.find((r) => r.kind === "update_pi")
      const label = mod.compactSystemOpLabelOf(updateRow)
      assert.equal(label, translate("Update Pi ({0})", ["2.1.28"], lang), `update label in ${lang}`)
      const summary = mod.compactSystemOpsSummaryOf(rows, null)
      assert.equal(
        summary.mutedText,
        translate("Not running in daemon mode; remote restart or device agent component updates are not supported yet", [], lang),
        `unsupervised dedupe in ${lang}`,
      )
    }
  })

  test("M-20: storedTimeLabel formats same-year timestamps cleanly without year prefix across all 6 languages", () => {
    const now = new Date(2026, 10, 5, 12, 0).getTime()
    const at = new Date(2026, 10, 4, 21, 7).getTime()
    for (const lang of ALL_LANGS) {
      const mod = evalModuleInLang("ui/src/pi/sidebar/model.ts", lang, {
        "../model/sessionTitle.ts": { cleanSessionTitle: (s) => s, sessionRowTitleOf: () => "" },
        "../../relay/devices.ts": { cwdLabel: (s) => s },
      })
      const label = mod.storedTimeLabel(now, at)
      assert.equal(label, translate("{0}/{1} {2}:{3}", [11, 4, "21", "07"], lang), `storedTimeLabel in ${lang}`)
      assert.ok(!label.includes("2026"), `year must not leak in ${lang}: ${label}`)
    }
  })

  test("M-20: deviceErrorText and sessionDeleteErrorText deduplicate translated prefix across all 6 languages", () => {
    for (const lang of ALL_LANGS) {
      const devicesMod = evalModuleInLang("ui/src/relay/devices.ts", lang)
      const sessionMenuMod = evalModuleInLang("ui/src/pi/model/sessionMenu.ts", lang, {
        "../../relay/devices.ts": devicesMod,
        "./sessionTitle.ts": { cleanSessionTitle: (s) => s },
      })
      const spawnPrefix = translate("Failed to start local device: {0}", ["port busy"], lang)
      assert.equal(devicesMod.deviceErrorText(new devicesMod.RelayError("spawn_failed", spawnPrefix)), spawnPrefix, `spawn_failed dedupe in ${lang}`)

      const delPrefix = translate("Delete failed: {0}", ["permission denied"], lang)
      assert.equal(sessionMenuMod.sessionDeleteErrorText(new Error(delPrefix)), delPrefix, `delete dedupe in ${lang}`)
    }
  })

  test("M-20 & M-21: ATokenInput uses explicit hideLabel, useSettingsLocalState checks storage before state update, bundle splits catalogs", () => {
    const parts = read("ui/src/components/pi/shell/parts.tsx")
    assert.doesNotMatch(parts, /\.replace\(\/Show\/i/)
    assert.match(parts, /hideLabel\?: string/)

    const settingsCtx = read("ui/src/pi/settings/useSettingsLocalState.ts")
    const commitIdx = settingsCtx.indexOf("const commit = useCallback")
    const end = settingsCtx.indexOf("const applyPatch = useCallback", commitIdx)
    assert.ok(commitIdx >= 0 && end > commitIdx)
    const commitBlock = settingsCtx.slice(commitIdx, end)
    const reviewed = commitBlock.indexOf("editSettingsLocal(target(), change, Date.now(), reviewed)")
    const save = commitBlock.indexOf("editSettingsLocal(target(), change)")
    const reject = commitBlock.indexOf("if (!result.ok)")
    const rejected = commitBlock.indexOf("return false", reject)
    const accepted = commitBlock.indexOf("const next = result.prefs")
    assert.ok(save >= 0 && save < reject && reject < rejected && rejected < accepted &&
      accepted < commitBlock.indexOf("setPrefs(next)"))
    assert.ok(reviewed >= 0 && reviewed < reject)

    assert.equal(fs.existsSync(path.join(UI_ROOT, "src/i18n/en.ts")), false, "en is source language and has no catalog file")
    const i18nIndex = read("ui/src/i18n/index.ts")
    assert.doesNotMatch(i18nIndex, /import \{ EN \} from "\.\/en\.ts"/)
    assert.match(i18nIndex, /"zh-CN": \(\) => import\("\.\/zh-CN\.ts"\)\.then\(\(m\) => m\.ZH_CN\)/)
    assert.match(i18nIndex, /export async function loadCatalog/)

    const mainSrc = read("ui/src/pi/main.tsx")
    assert.match(mainSrc, /await loadCatalog\(\)/)
    assert.ok(mainSrc.indexOf("await loadCatalog()") < mainSrc.indexOf('import("./PiApp")'))

    const assetsDir = path.join(process.env.PI_REMOTE_TEST_WEB || path.join(ROOT, "web"), "assets")
    const piAppFile = fs.readdirSync(assetsDir).find((f) => /^PiApp-.*\.js$/.test(f))
    const indexFile = fs.readdirSync(assetsDir).find((f) => /^index-.*\.js$/.test(f))
    assert.ok(piAppFile && indexFile, "built index and PiApp chunks must exist")
    assert.ok(fs.statSync(path.join(assetsDir, indexFile)).size < 100_000, "index entry chunk stays tiny")
    assert.ok(fs.statSync(path.join(assetsDir, piAppFile)).size < 900_000, "PiApp chunk stays under 900 KB")
  })

  test("M-22b: English-first i18n uses explicit t()/tpl() and no-op piI18n() Vite plugin (no implicit AST rewriting)", () => {
    const plugin = piI18n()
    assert.equal(plugin.name, "pi-source-i18n")
    assert.equal(plugin.transform, undefined, "Vite plugin must not implicitly rewrite AST strings")

    // Source language (en) returns the English source string verbatim without any catalog lookup.
    assert.equal(translate("Connected", [], "en"), "Connected")
    assert.equal(translate("Update Pi ({0})", ["2.1.28"], "en"), "Update Pi (2.1.28)")
    // Non-source catalog (zh-CN) translates English source keys cleanly.
    assert.equal(translate("Connected", [], "zh-CN"), ZH_CN["Connected"])
    assert.equal(translate("Update Pi ({0})", ["2.1.28"], "zh-CN"), ZH_CN["Update Pi ({0})"].replace("{0}", "2.1.28"))
    // Structural keys / unlocalized identifiers remain untouched in English.
    assert.equal(translate("not-a-catalog-key-xyz", [], "zh-CN"), "not-a-catalog-key-xyz")
  })
})

describe("Item 10: adminSig client-side replay protection", () => {
  test("signAdminFrame stamps adminTs and random hex adminNonce before signing and respects explicit overrides", async () => {
    const core = await viewerIdentityMod.createViewerIdentityCore({
      subtle: globalThis.crypto.subtle,
      randomBytes: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
      store: viewerIdentityMod.memoryIdentityStore(),
    })
    await core.enable({
      registerViewer: async (frame) => ({ viewerId: frame.viewerId, keyFp: await viewerIdentityMod.keyFingerprintOfSpki(viewerIdentityMod.base64ToBytes(frame.signPub)), accountId: "admin", admin: true }),
    })
    const f1 = await core.signAdminFrame({ type: "mutation", op: "pairings.create" })
    const f2 = await core.signAdminFrame({ type: "mutation", op: "pairings.create" })
    assert.equal(typeof f1.adminTs, "number")
    assert.match(f1.adminNonce, /^[0-9a-f]{32}$/)
    assert.notEqual(f1.adminNonce, f2.adminNonce)
    assert.notEqual(f1.adminSig, f2.adminSig)

    const custom = await core.signAdminFrame({ type: "mutation", op: "pairings.create", adminTs: 1700000000000, adminNonce: "explicit-nonce-1234" })
    assert.equal(custom.adminTs, 1700000000000)
    assert.equal(custom.adminNonce, "explicit-nonce-1234")
  })
})
