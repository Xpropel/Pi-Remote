// Pi-Remote Settings · Pi update and system operations UX loop tests (pure Node: direct .ts logic + static page wiring guards).
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const aboutData = await import("../ui/src/pi/settings/pages/aboutData.ts")
const opsLogic = await import("../ui/src/pi/settings/pages/systemOpsLogic.ts")
const updateLogic = await import("../ui/src/pi/settings/pages/settingsPiUpdate.ts")

const NOW = 1_760_000_000_000

function readyTarget(over = {}) {
  return {
    deviceId: "dev-mac",
    deviceName: "Mac",
    canRestart: true,
    reason: "",
    busy: { generating: false, pendingDialog: false },
    ...over,
  }
}

function npmUpdate(over = {}) {
  return {
    currentVersion: "1.5.2",
    latestVersion: "1.5.2",
    installMethod: "npm-global",
    canUpdate: false,
    checkError: null,
    supervised: false,
    launchedPiCount: 1,
    attachVersion: "4.0.0",
    ...over,
  }
}

test("aboutData: GITHUB_RELEASES_API points to Xpropel/Pi-Remote", () => {
  assert.equal(
    aboutData.GITHUB_RELEASES_API,
    "https://api.github.com/repos/Xpropel/Pi-Remote/releases?per_page=10",
  )
})

test("settingsPiUpdateRowOf: covers unavailable / checking / up to date / update available (with busy warning) / non-npm / failed / running / other op locked", () => {
  // 1. Offline or device.ops unsupported
  const offline = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget({ canRestart: false, reason: opsLogic.SYSTEM_OPS_OFFLINE_TEXT }),
    checking: false,
    update: null,
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(offline.disabled, true)
  assert.equal(offline.actionKind, "none")
  assert.equal(offline.actionLabel, "Unavailable")
  assert.equal(offline.description, opsLogic.SYSTEM_OPS_OFFLINE_TEXT)

  // 2. Checking for updates (no result yet)
  const checking = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: true,
    update: null,
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(checking.disabled, true)
  assert.equal(checking.actionLabel, "Checking…")
  assert.match(checking.description, /npm registry/)

  // 3. Already up to date
  const latest = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate(),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(latest.disabled, false)
  assert.equal(latest.canUpdate, false)
  assert.equal(latest.actionKind, "recheck")
  assert.equal(latest.actionLabel, "Check again")
  assert.match(latest.description, /Current Pi 1\.5\.2 is already up to date/)

  // 4. After update succeeds, latest shows completed prefix
  const succeeded = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ currentVersion: "1.6.0", latestVersion: "1.6.0" }),
    checkError: null,
    status: {
      state: "succeeded",
      kind: "update_pi",
      phase: null,
      startedAt: NOW - 30_000,
      finishedAt: NOW - 2_000,
      detail: "Pi updated",
      error: null,
    },
    otherRunning: false,
    now: NOW,
  })
  assert.match(succeeded.description, /^Updated to the latest version · Current Pi 1\.6\.0/)

  // 5. New version found + busy warning
  const availBusy = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget({ busy: { generating: true, pendingDialog: false } }),
    checking: false,
    update: npmUpdate({ currentVersion: "1.5.2", latestVersion: "1.6.0", canUpdate: true }),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(availBusy.disabled, false)
  assert.equal(availBusy.canUpdate, true)
  assert.equal(availBusy.actionKind, "update")
  assert.equal(availBusy.actionLabel, "Update to 1.6.0")
  assert.equal(availBusy.badgeText, "New version 1.6.0")
  assert.match(availBusy.description, /generating a reply/)
  assert.match(availBusy.description, /New version 1\.6\.0 found/)

  // 6. Non-npm global install (other / unknown)
  const otherInstall = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ latestVersion: null, installMethod: "other" }),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(otherInstall.canUpdate, false)
  assert.equal(otherInstall.actionKind, "recheck")
  assert.match(otherInstall.description, /Not an npm global installation/)

  const unknownInstall = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ currentVersion: "", latestVersion: null, installMethod: "unknown" }),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.match(unknownInstall.description, /Could not identify Pi installation method/)

  // 7. Registry check failed
  const checkErr = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ latestVersion: null, checkError: "ETIMEDOUT" }),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: false,
    now: NOW,
  })
  assert.equal(checkErr.canUpdate, false)
  assert.equal(checkErr.actionKind, "recheck")
  assert.match(checkErr.description, /Update check failed: ETIMEDOUT/)

  // 8. Installing
  const running = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ currentVersion: "1.5.2", latestVersion: "1.6.0", canUpdate: true }),
    checkError: null,
    status: {
      state: "running",
      kind: "update_pi",
      phase: "installing",
      startedAt: NOW - 24_000,
      finishedAt: null,
      detail: null,
      error: null,
    },
    otherRunning: false,
    now: NOW,
  })
  assert.equal(running.disabled, true)
  assert.equal(running.actionLabel, "Updating…")
  assert.match(running.description, /Installing 1\.6\.0/)
  assert.match(running.description, /Elapsed 24 sec/)

  // 9. Previous update failed (can retry directly when newer version exists)
  const failed = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ currentVersion: "1.5.2", latestVersion: "1.6.0", canUpdate: true }),
    checkError: null,
    status: {
      state: "failed",
      kind: "update_pi",
      phase: null,
      startedAt: NOW - 50_000,
      finishedAt: NOW - 10_000,
      detail: null,
      error: "EACCES",
    },
    otherRunning: false,
    now: NOW,
  })
  assert.equal(failed.disabled, false)
  assert.equal(failed.actionKind, "update")
  assert.equal(failed.actionLabel, "Retry update to 1.6.0")
  assert.match(failed.description, /Last update failed: EACCES/)

  // 10. Another operation is running on the same device
  const locked = updateLogic.settingsPiUpdateRowOf({
    target: readyTarget(),
    checking: false,
    update: npmUpdate({ latestVersion: "1.6.0", canUpdate: true }),
    checkError: null,
    status: opsLogic.IDLE_OPERATION_STATUS,
    otherRunning: true,
    now: NOW,
  })
  assert.equal(locked.disabled, true)
  assert.equal(locked.actionLabel, "Please wait")
})

test("compactSystemOpLabelOf and compactSystemOpsSummaryOf: single-line compact labels and deduplicated summary", () => {
  const mkRow = (over) => ({
    kind: "update_pi",
    title: "Update Pi",
    subtitle: "",
    description: "",
    buttonLabel: "Check for updates",
    buttonAction: "run",
    buttonEnabled: true,
    buttonPrimary: false,
    phaseText: null,
    warningText: null,
    errorText: null,
    failed: false,
    ...over,
  })

  assert.equal(
    opsLogic.compactSystemOpLabelOf(mkRow({ kind: "update_pi", buttonPrimary: true, buttonLabel: "Update to 1.6.0" })),
    "Update Pi (1.6.0)",
  )
  assert.equal(
    opsLogic.compactSystemOpLabelOf(mkRow({ kind: "update_pi", buttonAction: "recheck" })),
    "Check for Pi updates",
  )
  assert.equal(
    opsLogic.compactSystemOpLabelOf(mkRow({ kind: "update_pi", buttonLabel: "Up to date" })),
    "Pi is up to date",
  )
  assert.equal(
    opsLogic.compactSystemOpLabelOf(mkRow({ kind: "harness_restart", phaseText: "Restarting" })),
    "Restarting Pi…",
  )
  assert.equal(
    opsLogic.compactSystemOpLabelOf(mkRow({ kind: "update_components", buttonAction: "retry" })),
    "Retry Update device components",
  )

  const summary = opsLogic.compactSystemOpsSummaryOf(
    [
      mkRow({ kind: "update_pi", buttonEnabled: true, warningText: "Current session busy;" }),
      mkRow({ kind: "harness_restart", buttonEnabled: false, description: "No session bound; only Pi update is available" }),
      mkRow({ kind: "restart_host", buttonEnabled: false, description: "The device is not running in persistent mode" }),
      mkRow({ kind: "update_components", buttonEnabled: false, description: "The device is not running in persistent mode" }),
    ],
    { kind: "harness_restart", ok: true, title: "Pi restarted", text: "Version unchanged", finishedAt: NOW },
  )
  assert.equal(summary.runningRow, null)
  assert.equal(summary.failedRow, null)
  assert.equal(summary.okText, "Pi restarted · Version unchanged")
  assert.equal(summary.warnText, "Current session busy")
  assert.equal(
    summary.mutedText,
    "No session bound; only Pi update is available · Not running in daemon mode; remote restart or device agent component updates are not supported yet",
  )
})

test("operations follow the reviewed computer and remember a manually dismissed reminder", async () => {
  const { settingsOpsPanelId: panel } = await import("../ui/src/pi/settings/pages/settingsPiRestart.ts")
  const available = id => ({ id, online: true, features: ["device.ops"], pairRef: id + "-registered" })
  const devices = [available("a"), available("b")]
  const relay = { authed: true, selectedDeviceId: "a", devices }
  const closed = { scope: "visit", deviceId: null, reminder: 12 }
  const manual = { ...closed, deviceId: "b", pairRef: "b-registered" }
  assert.equal(panel(relay, "visit", 0, null), "a")
  assert.equal(panel(relay, "visit", 12, closed), null)
  assert.equal(panel(relay, "visit", 0, closed), null)
  assert.equal(panel(relay, "visit", 13, closed), "a")
  assert.equal(panel(relay, "visit", 13, manual), "b")
  assert.equal(panel(relay, "new", 12, manual), "a")
  assert.equal(panel({ ...relay, selectedDeviceId: null }, "visit", 13, null), null)
  assert.equal(panel({ ...relay, selectedDeviceId: "gone" }, "visit", 13, null), null)
  devices[0].online = false
  assert.equal(panel(relay, "visit", 13, null), "a", "keep the restarting device mounted")
  devices[1].pairRef = "replacement"
  assert.equal(panel(relay, "visit", 13, manual), "a")
  devices[0].features = []
  assert.equal(panel(relay, "visit", 13, closed), null, "a reminder never falls back to an unrelated device")
})

test("settings Pi update and system ops wiring guards (including compact horizontal action bar)", () => {
  const sysOpsSrc = read("ui/src/pi/settings/pages/useSystemOps.ts")
  assert.match(sysOpsSrc, /notifySettingsPiRestarted/)
  assert.match(sysOpsSrc, /nextStatus\.kind === "harness_restart" \|\| nextStatus\.kind === "update_pi"/)

  const deviceSysOpsSrc = read("ui/src/pi/settings/pages/DeviceSystemOps.tsx")
  assert.match(deviceSysOpsSrc, /settings-ops-bar/)
  assert.match(deviceSysOpsSrc, /settings-ops-foot/)
  assert.match(deviceSysOpsSrc, /compactSystemOpLabelOf/)
  assert.match(deviceSysOpsSrc, /compactSystemOpsSummaryOf/)

  const mobileSysOpsSrc = read("ui/src/pi/settings/mobile/pages/SystemOpsPage.tsx")
  assert.match(mobileSysOpsSrc, /sm-ops-bar/)
  assert.match(mobileSysOpsSrc, /sm-ops-foot/)
  assert.match(mobileSysOpsSrc, /compactSystemOpLabelOf/)
  assert.match(mobileSysOpsSrc, /compactSystemOpsSummaryOf/)

  const generalSrc = read("ui/src/pi/settings/pages/GeneralPage.tsx")
  const mobileGeneralSrc = read("ui/src/pi/settings/mobile/pages/GeneralPage.tsx")
  assert.match(generalSrc, /SettingsActionBar/)
  assert.match(mobileGeneralSrc, /MobileActionBar/)
  for (const src of [generalSrc, mobileGeneralSrc]) {
    assert.match(src, /title=\{t\("Update Pi"\)\}/)
    assert.match(src, /title=\{t\("Restart Pi"\)\}/)
    assert.match(src, /title=\{t\("Device updates and system operations"\)\}/)
    assert.match(src, /SettingsPiUpdateDialog/)
  }

  const aboutSrc = read("ui/src/pi/settings/pages/AboutPage.tsx")
  const mobileAboutSrc = read("ui/src/pi/settings/mobile/pages/AboutPage.tsx")
  const aboutDiagnostics = read("ui/src/pi/settings/pages/useAboutDiagnostics.ts")
  assert.match(aboutDiagnostics, /resolveSettingsPiRestartDevice\(relay\)/)
  assert.match(aboutSrc, /useAboutDiagnostics\(relay,/)
  assert.match(aboutSrc, /Device operation and updates/)
  assert.match(aboutSrc, /settings-about-row--bar/)
  assert.match(aboutSrc, /settings-about-actions/)
  assert.match(aboutSrc, /Update Pi/)
  assert.match(aboutSrc, /Restart Pi/)
  assert.match(aboutSrc, /System operations/)
  assert.match(aboutSrc, /SettingsPiUpdateDialog/)

  assert.match(mobileAboutSrc, /useAboutDiagnostics\(relay,/)
  assert.match(mobileAboutSrc, /Device operation and updates/)
  assert.match(mobileAboutSrc, /MobileActionBar/)
  assert.match(mobileAboutSrc, /title=\{t\("Update Pi"\)\}/)
  assert.match(mobileAboutSrc, /title=\{t\("Restart Pi"\)\}/)
  assert.match(mobileAboutSrc, /title=\{t\("Device updates and system operations"\)\}/)
  assert.match(mobileAboutSrc, /SettingsPiUpdateDialog/)

  const modelSrc = read("ui/src/pi/settings/pages/ModelPage.tsx")
  const mobileModelSrc = read("ui/src/pi/settings/mobile/pages/ModelPage.tsx")
  assert.match(modelSrc, /<ModelCatalog/)
  assert.match(modelSrc, /SettingsActionButton/)
  assert.match(read("ui/src/pi/settings/pages/ModelCatalog.tsx"), /className="catalog-actions"/)
  assert.match(mobileModelSrc, /<ModelCatalog/)
  assert.match(mobileModelSrc, /MobileActionButton/)

  const privacySrc = read("ui/src/pi/settings/pages/PrivacyPage.tsx")
  const mobilePrivacySrc = read("ui/src/pi/settings/mobile/pages/PrivacyPage.tsx")
  for (const page of [privacySrc, mobilePrivacySrc]) assert.match(page, /<PrivacyActions /)
  const actions = read("ui/src/pi/settings/pages/PrivacyTools.tsx")
  assert.match(actions, /phone \? MobileActionBar : SettingsActionBar/)
  assert.match(actions, /phone \? MobileActionButton : SettingsActionButton/)

  const devicesSrc = read("ui/src/pi/settings/pages/DevicesPage.tsx")
  assert.match(devicesSrc, /settingsOpsPanelId\(relay, scope, reminder, panel\)/)
  assert.match(devicesSrc, />\{t\("System operations"\)\}</)

  const mobileDevicesSrc = read("ui/src/pi/settings/mobile/pages/DevicesPage.tsx")
  assert.doesNotMatch(mobileDevicesSrc, /System operations · Update and restart Pi/)

  const settingsPageSrc = read("ui/src/pi/settings/SettingsPage.tsx")
  assert.match(settingsPageSrc, /data-settings-rail-update-btn/)
  assert.match(settingsPageSrc, /SettingsPiUpdateDialog/)
  assert.doesNotMatch(settingsPageSrc, /MobileSettingsPage|settings-mobile/)

  const mobileIndexSrc = read("ui/src/pi/settings/mobile/pages/IndexPage.tsx")
  assert.match(mobileIndexSrc, /data-settings-mobile-update-btn/)
  assert.match(mobileIndexSrc, /SettingsPiUpdateDialog/)
})

test("an upgrade with a failed restart cannot be retried as a second installation", () => {
  const status = opsLogic.normalizeOperationStatus({
    state: "failed", kind: "update_pi", installedVersion: "1.5.3",
    result: { restarted: 0, failed: [{ roomId: "private", error: "Check the computer" }] },
  })
  for (const update of [npmUpdate({ latestVersion: "1.5.3", canUpdate: true }), npmUpdate({ currentVersion: "1.5.3", latestVersion: "1.5.3" })]) {
    const row = updateLogic.settingsPiUpdateRowOf({ target: readyTarget(), checking: false, checkError: null, status, update, now: NOW })
    assert.match(row.description, /Restart incomplete.*0 of 1 Pi processes.*Check the computer/)
    assert.equal(row.actionKind, "recheck")
    assert.equal(row.canUpdate, false)
  }
})
