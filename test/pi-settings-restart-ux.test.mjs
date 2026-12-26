// Pi-Remote Settings · Pi restart UX loop tests (pure Node: loads .ts logic directly + static page wiring guards).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const restartLogic = await import("../ui/src/pi/settings/pages/settingsPiRestart.ts")
const writeLogic = await import("../ui/src/pi/settings/pages/settingsWrite.ts")
const opsLogic = await import("../ui/src/pi/settings/pages/systemOpsLogic.ts")

test("settingsPiRestart: resolves target device and capability gate (explicit / fallback / offline / missing device.ops)", () => {
  const noopRun = async () => ({})
  const macOnline = {
    id: "dev-mac",
    name: "MacBook",
    platform: "macos",
    online: true,
    features: [opsLogic.DEVICE_OPS_CAP],
  }
  const linuxOffline = {
    id: "dev-linux",
    name: "BuildBox",
    platform: "linux",
    online: false,
    features: [opsLogic.DEVICE_OPS_CAP],
  }
  const legacyOnline = {
    id: "dev-legacy",
    name: "OldPi",
    platform: "linux",
    online: true,
    features: [],
  }

  // Explicitly selected offline device is never silently redirected to another online device
  const selectedOffline = restartLogic.settingsPiRestartTargetOf({
    selectedDeviceId: "dev-linux",
    devices: [macOnline, linuxOffline],
    rooms: [],
    browserOnline: true,
    runDeviceCommand: noopRun,
  })
  assert.equal(selectedOffline.deviceId, "dev-linux")
  assert.equal(selectedOffline.canRestart, false)
  assert.equal(selectedOffline.reason, opsLogic.SYSTEM_OPS_OFFLINE_TEXT)

  // When no device is selected, auto-select sole online device supporting device.ops and collect busy room state
  const fallbackOnline = restartLogic.settingsPiRestartTargetOf({
    selectedDeviceId: null,
    devices: [macOnline, linuxOffline],
    rooms: [{ id: "r1", deviceId: "dev-mac", online: true, busy: true }],
    browserOnline: true,
    runDeviceCommand: noopRun,
  })
  assert.equal(fallbackOnline.deviceId, "dev-mac")
  assert.equal(fallbackOnline.deviceName, "MacBook")
  assert.equal(fallbackOnline.canRestart, true)
  assert.equal(fallbackOnline.reason, "")
  assert.deepEqual(fallbackOnline.busy, { generating: true, pendingDialog: false })

  // Missing device.ops produces explicit upgrade hint
  const noOps = restartLogic.settingsPiRestartTargetOf({
    selectedDeviceId: "dev-legacy",
    devices: [legacyOnline],
    rooms: [],
    browserOnline: true,
    runDeviceCommand: noopRun,
  })
  assert.equal(noOps.canRestart, false)
  assert.equal(noOps.reason, opsLogic.SYSTEM_OPS_UNSUPPORTED_TEXT)

  // Browser offline disables restart
  const browserOffline = restartLogic.settingsPiRestartTargetOf({
    selectedDeviceId: "dev-mac",
    devices: [macOnline],
    rooms: [],
    browserOnline: false,
    runDeviceCommand: noopRun,
  })
  assert.equal(browserOffline.canRestart, false)
  assert.match(browserOffline.reason, /Browser is offline/)
})

test("settingsPiRestart: banner and button copy for each phase", () => {
  const pending = restartLogic.settingsPiRestartBannerOf({
    pendingRestart: true,
    phase: "idle",
    canRestart: true,
    unsupportedReason: "",
  })
  assert.equal(pending.tone, "warn")
  assert.equal(pending.title, "Settings are pending a Pi restart to take effect")
  assert.equal(pending.buttonLabel, "Restart Pi")
  assert.equal(pending.buttonDisabled, false)

  const running = restartLogic.settingsPiRestartBannerOf({
    pendingRestart: true,
    phase: "running",
    canRestart: true,
    unsupportedReason: "",
  })
  assert.equal(running.buttonDisabled, true)
  assert.equal(running.title, "Restarting Pi…")
  assert.equal(running.buttonLabel, "Restarting…")

  const succeeded = restartLogic.settingsPiRestartBannerOf({
    pendingRestart: false,
    phase: "succeeded",
    canRestart: true,
    unsupportedReason: "",
  })
  assert.equal(succeeded.tone, "ok")
  assert.equal(succeeded.title, writeLogic.SETTINGS_RESTART_APPLIED_TEXT)

  const failed = restartLogic.settingsPiRestartBannerOf({
    pendingRestart: true,
    phase: "failed",
    error: "tmux exited",
    canRestart: true,
    unsupportedReason: "",
  })
  assert.equal(failed.tone, "bad")
  assert.equal(failed.buttonLabel, "Retry restart")
  assert.equal(failed.description, "tmux exited")
})

test("settings Restart Pi loop wiring: Context / Hooks / feedback bar / rail / config pages / devices page", () => {
  const contextSrc = read("ui/src/pi/settings/SettingsContext.tsx")
  assert.match(contextSrc, /export function useOptionalSettings/)

  const writeHooksSrc = read("ui/src/pi/settings/pages/settingsWriteHooks.ts")
  assert.match(writeHooksSrc, /profileRestarts\.set\(target, false, startedAt\)/)
  assert.match(writeHooksSrc, /export function notifySettingsPiRestarted/)
  assert.match(writeHooksSrc, /export function useSettingsPendingRestart/)
  assert.match(writeHooksSrc, /SETTINGS_RESTART_APPLIED_TEXT/)

  const feedbackSrc = read("ui/src/pi/settings/pages/settingsWriteFeedback.tsx")
  assert.match(feedbackSrc, /data-settings-restart-pi/)
  assert.match(feedbackSrc, /SettingsPiRestartDialog/)
  assert.match(feedbackSrc, /useOptionalSettings/)

  const settingsPageSrc = read("ui/src/pi/settings/SettingsPage.tsx")
  assert.match(settingsPageSrc, /SettingsRailRestart/)
  assert.match(settingsPageSrc, /data-settings-rail-restart-btn/)
  assert.doesNotMatch(settingsPageSrc, /MobileSettingsPage|settings-mobile/)

  const mobileIndexSrc = read("ui/src/pi/settings/mobile/pages/IndexPage.tsx")
  assert.match(mobileIndexSrc, /data-settings-mobile-restart-btn/)
  assert.match(mobileIndexSrc, /SettingsPiRestartDialog/)

  const generalSrc = read("ui/src/pi/settings/pages/GeneralPage.tsx")
  const mobileGeneralSrc = read("ui/src/pi/settings/mobile/pages/GeneralPage.tsx")
  for (const src of [generalSrc, mobileGeneralSrc]) {
    assert.match(src, /label=\{t\("Run & restart"\)\}/)
    assert.match(src, /title=\{t\("Restart Pi"\)\}/)
    assert.match(src, /SettingsPiRestartDialog/)
  }

  const modelSrc = read("ui/src/pi/settings/pages/ModelPage.tsx")
  const mobileModelSrc = read("ui/src/pi/settings/mobile/pages/ModelPage.tsx")
  for (const src of [modelSrc, mobileModelSrc]) {
    assert.match(src, /title=\{t\("Restart Pi"\)\}/)
    assert.match(src, /topWriteHint/)
    assert.match(src, /<ModelCatalog[\s\S]*?title=\{t\("Restart Pi"\)\}[\s\S]*?<\/ModelCatalog>/)
  }

  const extSrc = read("ui/src/pi/settings/pages/ExtensionsPage.tsx")
  const mobileExtSrc = read("ui/src/pi/settings/mobile/pages/ExtensionsPage.tsx")
  for (const source of [extSrc, mobileExtSrc]) assert.match(source, /<McpServers \/>/)
  const saved = read("ui/src/pi/settings/pages/McpServers.tsx")
  assert.match(saved, /if \(data\.restartRequired\) profileRestarts\.set\(settingsTargetOf\(relay, target\.deviceId\), true\)/)
  assert.match(saved, /Saved\. Pi will use these settings on its next load\./)

  const devicesSrc = read("ui/src/pi/settings/pages/DevicesPage.tsx")
  assert.match(devicesSrc, /useSettingsPendingRestart/)
  assert.match(devicesSrc, /deviceOpsSupportedOf/)
})
