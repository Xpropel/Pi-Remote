// Pi-Remote settings v2 phase 2 pages (Appearance / Data & Privacy / Usage Activity / About) contract tests.
// Guards: copy and status semantics, local-only persistence, read-only bridge items, real usage pipeline,
// export allowlist, cache clearing skipping token/settings/outbox, 5 accent dots, and 880px wide column.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")

const tools = await import("../ui/src/pi/settings/pages/dataTools.ts")
const privacy = await import("../ui/src/pi/settings/pages/privacyData.ts")
const model = await import("../ui/src/pi/settings/model.ts")
const aboutData = await import("../ui/src/pi/settings/pages/aboutData.ts")

const APPEARANCE = read("ui/src/pi/settings/pages/AppearancePage.tsx")
const PRIVACY = read("ui/src/pi/settings/pages/PrivacyPage.tsx")
const USAGE = read("ui/src/pi/settings/pages/UsagePage.tsx")
const ABOUT = read("ui/src/pi/settings/pages/AboutPage.tsx")
const APPEARANCE_CSS = read("ui/src/pi/settings/pages/appearance.css")
const USAGE_CSS = read("ui/src/pi/settings/pages/usage.css")

test("Appearance: light/dark, 5 accent dots, font size, density, motion, and UI font persist immediately", () => {
  for (const text of [
    "Light / dark", "Dark", "Light", "Follow system", "Accent color",
    "Font size", "Preview", "Aa Body text & code", "Interface density",
    "Content column width", "Reduce animations", "Interface font", "Monospace font",
  ]) {
    assert.ok(APPEARANCE.includes(text), `AppearancePage missing copy: ${text}`)
  }
  for (const key of ["appearanceTheme", "accent", "fontSize", "density", "reducedMotion", "uiFont"]) {
    assert.match(APPEARANCE, new RegExp(`(setPref|mergePrefs)\\([^\\n]*${key}`), `AppearancePage does not persist ${key}`)
  }
  assert.doesNotMatch(stripComments(APPEARANCE), /Interface style|appearanceStyle|setUiVariant|Claude|Codex/, "interface style selector was removed")
  assert.match(APPEARANCE, /p\.act\.setPref\("theme", next\)/, "theme must switch host theme immediately")
  assert.match(APPEARANCE, /CONTENT_WIDTH_PRESETS/, "desktop AppearancePage exposes content column width")
  assert.match(APPEARANCE, /SETTINGS_MONO_FONTS/, "desktop AppearancePage exposes monospace font")
  assert.match(APPEARANCE, /act\.setPref\("contentWidth"/)
  assert.match(APPEARANCE, /act\.setPref\("monoFont"/)
  assert.match(APPEARANCE, /SETTINGS_DENSITY_LABELS/, "density labels must use shared constants")
  assert.match(APPEARANCE, /Affects line height and spacing in the sidebar, menus, and settings panels/)
  assert.match(APPEARANCE, /SettingsColorDots/, "accent must use shared color-dot component")
  assert.match(APPEARANCE, /data-settings-page="appearance"/)
  assert.doesNotMatch(stripComments(APPEARANCE), /pi_remote_pi_prefs|pi_remote_pi_settings_v2/, "page must not read/write storage keys directly")

  // Five accent swatches: fixed design-system identity colors
  for (const color of ["#6d4bc4", "#2b7fd4", "#d97757", "#3fb970", "#6e6e76"]) {
    assert.ok(APPEARANCE_CSS.includes(color), `AppearancePage missing accent swatch ${color}`)
  }
})

test("Data & Privacy: privacyMode is local-writable, no read-only bridge rows left, export uses real command", () => {
  assert.match(PRIVACY, /title=\{t\("Privacy mode"\)\}[\s\S]*?Blurs session titles and summaries on this device/)
  assert.match(PRIVACY, /label=\{t\("Privacy mode"\)\}/)
  assert.match(PRIVACY, /checked=\{prefs\.privacyMode\}/)
  assert.match(PRIVACY, /act\.setPref\("privacyMode"/)
  assert.match(PRIVACY, /hides notification details[\s\S]*Open conversations remain visible/)
  assert.doesNotMatch(PRIVACY, /status="reserved"/)
  assert.doesNotMatch(PRIVACY, /writer\.save\("privacyMode"/, "privacyMode must not go through settings_set write bridge")
  assert.equal((PRIVACY.match(/status="bridge"/g) ?? []).length, 0, "PrivacyPage has no remaining read-only bridge rows")
  assert.match(PRIVACY, /checked=\{prefs\.syncDeleteSession\}/)
  assert.match(PRIVACY, /act\.setPref\("syncDeleteSession"/)
  assert.match(PRIVACY, /useSettingsDocument/)
  assert.match(PRIVACY, /useSettingsWriter/)
  assert.match(PRIVACY, /enableInstallTelemetry/)
  assert.match(PRIVACY, /installTelemetryPatch/)
  assert.match(PRIVACY, /images/)
  assert.match(PRIVACY, /blockImages/)
  assert.match(PRIVACY, /blockImagesPatch/)
  const transfer = read("ui/src/pi/settings/pages/PrivacyTools.tsx")
  assert.match(PRIVACY, /<PrivacyActions \/>/)
  assert.match(PRIVACY, /<PrivacyStorage \/>/)
  assert.match(transfer, /runCommand\("export_session", \{ maxChars: EXPORT_CHARS \}\)/)
  assert.match(transfer, /type="file"/)
  assert.match(transfer, /clearCacheStorage/)
  assert.doesNotMatch(transfer, /console\.(log|info|debug|warn|error)/)
  assert.match(PRIVACY, /act\.setPref\("retention"/)
  assert.match(PRIVACY, /data-settings-page="privacy"/)
  assert.doesNotMatch(stripComments(PRIVACY), /pi_remote_pi_prefs|pi_remote_pi_settings_v2/, "page must not read/write storage keys directly")
  assert.doesNotMatch(PRIVACY, /console\.(log|info|debug|warn|error)/, "must not log settings or session contents")
})

test("Usage Activity: real usage hook, 52-week heatmap, 880px column, no cost, live monthly budget card", () => {
  assert.match(USAGE, /useUsageActivity\(relay, \{ deviceId \}\)/)
  assert.match(USAGE, /from "@\/pi\/usage"/)
  assert.match(USAGE, /<UsageHeatmap [^>]*weeks=\{52\}/)
  const chart = read("ui/src/pi/usage/UsageHeatmap.tsx")
  assert.match(chart, /heatmapWeekDates\(today, weeks\)/)
  assert.match(USAGE, /data-settings-page="usage"/)
  assert.doesNotMatch(USAGE, /status="reserved"/, "UsagePage no longer has reserved placeholders")
  assert.match(USAGE, /monthlyQuotaSummaryOf/)
  assert.match(USAGE, /monthlyTokenBudget/)
  assert.match(USAGE, /Monthly usage · provider/)
  assert.match(USAGE, /status\.coverage/)
  assert.match(read("ui/src/pi/usage/activityStatus.ts"), /usageCoverageText\(snapshot\)/)
  const visible = stripComments(USAGE)
  assert.doesNotMatch(visible, /cost/i, "UsagePage intentionally omits cost")
  assert.match(USAGE, /device's local time zone/)
  assert.match(USAGE, /mirrored copies on the relay are not counted again/)
  assert.match(USAGE_CSS, /--su-highlight:\s*#d97757/)
  assert.match(USAGE_CSS, /color-mix\(in srgb, var\(--st-accent\)/, "heatmap/bars follow accent color")
})

test("About: reads pi version via get_host_diag, exports real diagnostic JSON, checks GitHub Releases", () => {
  for (const text of ["Pi-Remote", "App version", "Relay server", "Relay version", "Pi version", "Local cache", "Clear cache", "Export diagnostics", "Open-source licenses", "Check for updates"]) {
    assert.ok(ABOUT.includes(text), `AboutPage missing copy: ${text}`)
  }
  assert.match(ABOUT, /CLIENT_VERSION/)
  assert.match(ABOUT, /serverDisplayName\(relay\.serverName/)
  assert.match(ABOUT, /relay\.serverProto/)
  assert.match(ABOUT, /fetchRelayHealthVersion/, "relay version must be fetched live from /healthz")
  assert.match(ABOUT, /formatRelayVersionText/)
  assert.equal((ABOUT.match(/status="bridge"/g) ?? []).length, 0, "AboutPage has no remaining read-only bridge rows")
  assert.match(ABOUT, /useAboutDiagnostics\(relay, relayHealthVersion, act\.notify\)/)
  const aboutDiagnostics = read("ui/src/pi/settings/pages/useAboutDiagnostics.ts")
  assert.match(aboutDiagnostics, /get_host_diag/, "pi version must come from get_host_diag")
  assert.match(aboutDiagnostics, /normalizeHostDiag/)
  assert.match(ABOUT, /piVersion/)
  assert.ok((ABOUT.match(/status="reserved"/g) ?? []).length === 0, "AboutPage has no reserved items left")
  assert.match(aboutDiagnostics, /buildDiagnosticsExport/, "Export diagnostics must assemble real JSON")
  assert.match(aboutDiagnostics, /downloadTextFile/)
  assert.match(ABOUT, /checkLatestRelease/, "Check for updates must compare GitHub Releases")
  assert.match(ABOUT, /measureCacheBytes|measureBrowserCacheBytes/)
  assert.match(ABOUT, /clearCacheStorage/)
  assert.match(ABOUT, /data-settings-page="about"/)
  assert.match(ABOUT, /OPEN_SOURCE_LICENSES/)
  for (const pkg of ["react-markdown", "shiki", "@xterm/xterm"]) {
    assert.ok(aboutData.OPEN_SOURCE_LICENSES.some((item) => item.name === pkg), `open-source licenses missing ${pkg}`)
  }
  assert.doesNotMatch(ABOUT, /console\.(log|info|debug|warn|error)/)
})

test("version comparison / update check: semver, empty list, prerelease, 404, non-2xx, network error never fake latest", async () => {
  assert.deepEqual(aboutData.versionPartsOf("v4.1.0"), [4, 1, 0])
  assert.equal(aboutData.versionPartsOf("4.0"), null)
  assert.equal(aboutData.compareVersions("4.0.0", "4.0.0"), 0)
  assert.equal(aboutData.compareVersions("4.1.0", "4.0.0"), 1)
  assert.equal(aboutData.compareVersions("v3.9.9", "4.0.0"), -1)
  assert.equal(aboutData.compareVersions("nope", "4.0.0"), null)

  // Uses list API (not releases/latest) so empty releases return 200 [] without a 404 network error
  assert.match(
    aboutData.GITHUB_RELEASES_API,
    /^https:\/\/api\.github\.com\/repos\/Xpropel\/Pi-Remote\/releases\?per_page=10$/,
  )

  const response = (status, payload) => ({
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
  })
  let requested = null
  const newer = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async (url, init) => {
      requested = { url, init }
      return response(200, [{ tag_name: "v4.1.0" }])
    },
  })
  assert.equal(newer.status, "newer")
  assert.equal(newer.version, "4.1.0")
  assert.match(newer.text, /4\.1\.0/)
  assert.equal(requested.url, aboutData.GITHUB_RELEASES_API)
  assert.equal(requested.init?.cache, "no-store", "avoid caching stale 404 or release lists")

  const skipPrerelease = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(200, [{ tag_name: "v4.2.0-rc.1", prerelease: true }, { tag_name: "v4.1.0" }]),
  })
  assert.equal(skipPrerelease.status, "newer")
  assert.equal(skipPrerelease.version, "4.1.0", "skips prerelease and picks first stable release")

  const latest = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(200, [{ tag_name: "v4.0.0" }]),
  })
  assert.equal(latest.status, "latest")
  assert.match(latest.text, /up to date/)

  const none = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(200, []),
  })
  assert.equal(none.status, "none")
  assert.match(none.text, /No releases/)

  const malformed = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(200, { message: "unexpected" }),
  })
  assert.equal(malformed.status, "error")
  assert.match(malformed.text, /list format/)

  // 404 may mean private/renamed repo, not simply "no releases"
  const notFound = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => response(404, {}),
  })
  assert.equal(notFound.status, "error")
  assert.match(notFound.text, /not be public|not have any releases/)
  assert.doesNotMatch(notFound.text, /up to date/)

  const failed = await aboutData.checkLatestRelease("4.0.0", {
    fetchImpl: async () => {
      throw new Error("network blocked")
    },
  })
  assert.equal(failed.status, "error")
  assert.match(failed.text, /CSP|network/)
  assert.doesNotMatch(failed.text, /up to date/)
})

test("diagnostics export: host diag + relay/device/version, allowlisted without tokens or paths", () => {
  const device = {
    id: "d-mbp",
    accountId: "acct",
    name: "MacBook Pro",
    platform: "macos",
    online: true,
    projects: ["/Users/secret/work"],
    browseRoots: ["/Users/secret"],
    lastAttachAt: 1000,
    firstSeenAt: 900,
    windowExpiresAt: 2000,
    auth: "token",
    paired: true,
    latencyMs: 38,
    features: ["session.files"],
    trash: true,
  }
  const file = aboutData.buildDiagnosticsExport({
    hostDiag: {
      piVersion: "1.3.0",
      nodeVersion: "v22.18.0",
      platform: "darwin",
      arch: "arm64",
      extensionVersion: "4.0.0",
      attach: { active: true, expiresAt: 2000, deviceId: "d-mbp" },
      tap: { state: "ok", captures: 1, missed: 0, open: 0 },
      recentErrors: [{ at: 1, code: "timeout", message: "token=secret-value failed" }],
      logTail: "viewer token=secret-value\nnormal line",
    },
    relay: {
      serverName: "relay.local",
      serverProto: 4,
      clientVersion: "4.0.0",
      browserOnline: true,
      authed: true,
      deviceMode: true,
    },
    devices: [device],
    selectedDeviceId: "d-mbp",
    appVersion: "4.0.0",
    now: new Date(2026, 9, 28, 12, 0, 0).getTime(),
  })
  assert.match(file.fileName, /^pi-remote-diagnostics-20261028-120000\.json$/)
  assert.equal(file.mime, "application/json")
  const payload = JSON.parse(file.text)
  assert.equal(payload.format, "pi-remote-diagnostics.v1")
  assert.equal(payload.appVersion, "4.0.0")
  assert.equal(payload.relay.serverProto, 4)
  assert.equal(payload.hostDiag.piVersion, "1.3.0")
  assert.equal(payload.devices[0].latencyMs, 38)
  assert.deepEqual(Object.keys(payload.devices[0]).sort(), [
    "auth",
    "firstSeenAt",
    "id",
    "lastAttachAt",
    "latencyMs",
    "name",
    "online",
    "paired",
    "platform",
    "windowExpiresAt",
  ])
  assert.equal(file.text.includes("/Users/secret"), false, "must not include device paths or browse roots")
  assert.equal(file.text.includes("secret-value"), false, "token in logs must be masked")
  assert.equal(/viewer[_-]?token|admin[_-]?token|access[_-]?token/i.test(file.text), false)
})

test("cache measure/clear removes only cache keys, preserving token, settings, outbox, and sidebar pins", () => {
  const make = (entries) => {
    const map = new Map(Object.entries(entries))
    return {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => map.set(key, value),
      removeItem: (key) => map.delete(key),
      has: (key) => map.has(key),
    }
  }
  const local = make({
    pi_remote_drafts_v1: "draft text",
    pi_remote_slash_usage_v1: "{}",
    pi_remote_pi_settings_v2: "settings",
    pi_remote_pi_prefs: "prefs",
    pi_remote_viewer_token: "secret",
    pi_remote_outbox_v1: "outbox",
    pi_remote_pi_sidebar_local: "pins",
  })
  const session = make({ pi_remote_draft_images_v1: "img", pi_remote_tab_drafts_v1: "conflict" })
  assert.ok(tools.measureCacheBytes(local, session) > 0)
  assert.equal(tools.clearCacheStorage(local, session), true)
  assert.equal(local.has("pi_remote_drafts_v1"), true)
  assert.equal(local.has("pi_remote_slash_usage_v1"), false)
  assert.equal(session.has("pi_remote_tab_drafts_v1"), true)
  assert.equal(session.has("pi_remote_draft_images_v1"), true)
  for (const keep of ["pi_remote_pi_settings_v2", "pi_remote_pi_prefs", "pi_remote_viewer_token", "pi_remote_outbox_v1", "pi_remote_pi_sidebar_local"]) {
    assert.equal(local.has(keep), true, `clearCacheStorage deleted ${keep}`)
  }
  assert.equal(tools.clearCacheStorage(local, session), false, "second run has nothing left to delete")
  assert.equal(tools.measureCacheBytes(local), 0, "a draft cannot inflate the removable byte count")
  assert.equal(tools.clearCacheStorage(null), null)
  assert.equal(tools.clearCacheStorage({ getItem: () => "locked", removeItem() {} }), null)
  assert.equal(tools.formatCacheSize(0), "About 0 KB")
  assert.equal(tools.formatCacheSize(1536), "About 2 KB")
  assert.equal(tools.formatCacheSize(1.5 * 1024 * 1024), "About 1.5 MB")
  assert.equal(tools.formatCacheSize(null), "—")
})

test("settings import: handles envelope, raw prefs, wrong version, bad JSON, and empty object", () => {
  const envelope = tools.parseSettingsImport(JSON.stringify({ v: 1, prefs: { fontSize: "large", accent: "clay" }, updatedAt: 1 }))
  assert.equal(envelope.ok, true)
  assert.equal(envelope.prefs.fontSize, "large")
  assert.equal(envelope.prefs.accent, "clay")
  const plain = tools.parseSettingsImport(JSON.stringify({ density: "relaxed" }))
  assert.equal(plain.ok, true)
  assert.equal(plain.prefs.density, "relaxed")
  assert.equal(plain.prefs.fontSize, undefined, "missing fields must not override local settings")
  assert.equal(tools.parseSettingsImport(JSON.stringify({ v: 2, prefs: { fontSize: "large" } })).ok, false)
  assert.equal(tools.parseSettingsImport("{broken json").ok, false)
  assert.equal(tools.parseSettingsImport(JSON.stringify({ hello: "world" })).ok, false)
})

test("data export: settings + allowlisted session index + current session", () => {
  const prefs = tools.parseSettingsImport(JSON.stringify({ fontSize: "large" })).prefs
  const now = new Date(2026, 9, 28, 12, 0, 0).getTime()
  const file = tools.buildDataExport({
    prefs,
    sessions: [
      { id: "s-1", title: "Session One", updatedAt: 123, deviceId: "dev-1", online: true, cwd: "/secret/path", path: "/secret/file.jsonl" },
      { id: "", title: "no id" },
    ],
    sessionText: "hello",
    sessionTruncated: true,
    appVersion: "4.0.0",
    now,
  })
  assert.equal(file.fileName, "pi-remote-data-20261028.json")
  assert.equal(file.sessionCount, 1)
  const payload = JSON.parse(file.text)
  assert.equal(payload.format, "pi-remote-data.v1")
  assert.equal(payload.settings.fontSize, "large")
  assert.deepEqual(payload.sessionIndex, [{ id: "s-1", title: "Session One", updatedAt: 123, deviceId: "dev-1", online: true }])
  assert.deepEqual(payload.session, { text: "hello", truncated: true })
  assert.equal(file.text.includes("/secret"), false)
  assert.equal(file.text.includes("cwd"), false)
  assert.equal(file.text.includes("pi_remote_viewer_token"), false)
  assert.equal(/"access_?token"|"viewer_?token"|"authorization"/i.test(file.text), false)
})

test("settings export is a portable patch and never moves approval rules, account selection or destructive preferences", () => {
  const deviceOnly = {
    autoConnectDevice: true, micDevice: "Private device", defaultDeviceId: "Private computer",
    dictationShortcut: "Private voice binding", speechToText: true, newSessionMode: "agent",
    notifySystem: true, syncDeleteSession: true, approvalScope: "full", approvalUnlockHighRisk: true,
    approvalUseAllowlist: true, approvalAllowlist: ["Private command"],
  }
  const prefs = model.normalizeSettingsPrefs({
    ...deviceOnly, sendKey: "ctrl-enter", privacyMode: true, density: "compact",
    shortcuts: { newSession: ["Ctrl", "N"] },
  })
  const own = tools.buildDataExport({ prefs, appVersion: "5.0.0" })
  const saved = JSON.parse(own.text)
  assert.equal("session" in saved || "sessionIndex" in saved, false)
  assert.equal(own.text.includes("Private"), false)
  const opened = tools.parseSettingsImport(own.text, prefs)
  assert.equal(opened.ok, true)
  assert.equal(opened.omitted, false)
  assert.equal(opened.prefs.privacyMode, true)
  for (const key of Object.keys(deviceOnly)) assert.equal(key in opened.prefs, false)
  assert.deepEqual(privacy.preferenceChanges(prefs, opened.prefs), [])

  const partial = tools.parseSettingsImport(JSON.stringify({ density: "relaxed", ...deviceOnly }), prefs)
  assert.deepEqual(partial, { ok: true, omitted: true, prefs: { density: "relaxed" } })
  assert.deepEqual(privacy.preferenceChanges(prefs, partial.prefs), [
    { id: "density", label: "Interface density", before: "Compact", after: "Relaxed" },
  ])
  const shortcut = tools.parseSettingsImport(JSON.stringify({
    shortcuts: { globalSearch: ["Ctrl", "G"], unknown: ["F7"] },
  }), prefs)
  assert.equal(shortcut.ok, true)
  assert.equal(shortcut.omitted, true)
  assert.deepEqual(shortcut.prefs.shortcuts.newSession, ["Ctrl", "N"])
  assert.deepEqual(privacy.preferenceChanges(prefs, shortcut.prefs).map(change => change.id), ["globalSearch"])
  for (const field of [
    { density: "narrow" }, { fontSize: null }, { privacyMode: "false" }, { monthlyTokenBudget: -1 },
    { shortcuts: ["N"] }, { shortcuts: { globalSearch: [] } }, { shortcuts: { queueSend: [" Ctrl ", "F1"] } },
  ]) {
    assert.equal(tools.parseSettingsImport(JSON.stringify({ sendKey: "enter", ...field }), prefs).ok, false)
  }
  assert.equal(tools.parseSettingsImport(JSON.stringify(deviceOnly)).ok, false)
  assert.equal(tools.parseSettingsImport(JSON.stringify({ ...saved, app: "Other" })).ok, false)
  assert.equal(tools.parseSettingsImport(" ".repeat(tools.MAX_IMPORT_BYTES + 1)).ok, false)
})

test("the import rejects a reviewed preference snapshot superseded between validation and the actual write", () => {
  const reviewed = model.normalizeSettingsPrefs({ sendKey: "ctrl-enter", syncDeleteSession: false })
  let raw = JSON.stringify({ v: 1, prefs: reviewed })
  let reads = 0
  let writes = 0
  const storage = {
    getItem() {
      if (++reads === 2) raw = JSON.stringify({ v: 1, prefs: { ...reviewed, privacyMode: !reviewed.privacyMode } })
      return raw
    },
    setItem() { writes++ },
  }
  const result = model.editSettingsLocal(storage, latest => ({ ...latest, density: "relaxed" }), 100, reviewed)
  assert.equal(result.ok, false)
  assert.equal(result.reason, "busy")
  assert.equal(result.prefs.privacyMode, !reviewed.privacyMode)
  assert.equal(writes, 0)
})

test("the selected computer is the only source of exportable metadata and synthetic previews cannot supply a name", () => {
  const accessRevision = "a".repeat(32)
  const view = {
    authed: true, online: true, browserOnline: true, roomId: "one", roomCryptoStatus: "ready",
    settingsSession: { id: 10 }, sidebarOwner: { accountId: "user", relayId: "local" },
    selectedDeviceId: "pc", selectedDevice: { id: "pc", accountId: "user", sessionAccess: "all", accessRevision },
    sessionsByDevice: { pc: [
      { id: "one", firstMessage: "Private subject", cwd: "/private" },
      { id: "two", name: "Saved name" },
    ] },
    listedSessions: [
      { id: "one", accessRevision, title: "Private subject" },
      { id: "two", accessRevision, title: "Private path" },
      { id: "three", accessRevision: "b".repeat(32), title: "Stale" },
    ],
    rooms: [
      { id: "one", deviceId: "other", name: "Private computer", online: true },
      { id: "one", deviceId: "pc", name: "Private account", accountId: "other" },
      { id: "one", deviceId: "pc", name: "Private preview", previewOnly: true },
    ],
  }
  assert.equal(privacy.transferTarget(view).body, false)
  const file = tools.buildDataExport({ appVersion: "5.0.0", sessions: privacy.indexForExport(view) })
  assert.deepEqual(JSON.parse(file.text).sessionIndex, [
    { id: "one", deviceId: "pc" }, { id: "two", deviceId: "pc", title: "Saved name" },
  ])
  assert.equal(file.text.includes("Private"), false)
  assert.equal("settings" in JSON.parse(file.text), false)
  view.rooms = [{ id: "one", deviceId: "pc", name: "Verified", accountId: "user", enc: true, online: true }]
  assert.equal(privacy.transferTarget(view).body, true)
  assert.equal(privacy.indexForExport(view)[0].title, "Verified")
  view.roomCryptoStatus = "missing"
  assert.equal(privacy.transferTarget(view).body, false)
  view.selectedDevice.accountId = "other"
  assert.deepEqual(privacy.indexForExport(view), [])
  view.selectedDevice.accountId = "user"
  delete view.selectedDevice.accessRevision
  assert.deepEqual(privacy.indexForExport(view), [])
})

test("data bundles reject no selection, mark limited indexes, omit unsafe IDs and reject inconsistent branch replies", () => {
  assert.throws(() => tools.buildDataExport({ appVersion: "5" }))
  const sessions = Array.from({ length: 2002 }, (_, i) => ({ id: "r-" + i }))
  sessions[2].id = "../private-path"
  const saved = JSON.parse(tools.buildDataExport({ appVersion: "5", sessions }).text)
  assert.equal(saved.sessionIndex.length, 1999)
  assert.equal(saved.sessionIndexTruncated, true)
  assert.equal(saved.sessionIndex.some(item => item.id.includes("/") || item.id === "r-2000"), false)
  const short = { format: "text", text: "ok", truncated: false, chars: 2 }
  assert.deepEqual(privacy.branchForExport(short), { text: "ok", truncated: false })
  for (const reply of [{}, null, { error: "no_room" }, { ...short, chars: 3 }, { ...short, truncated: true },
    { ...short, format: "html" }, { ...short, chars: "2" }]) assert.equal(privacy.branchForExport(reply), null)
  const long = { ...short, text: "a".repeat(500_000), chars: 500_001, truncated: true }
  assert.equal(privacy.branchForExport(long)?.truncated, true)
})

test("shared diagnostics drop untrusted values even in known fields and keep device relationships without identifiers", () => {
  const sample = "arbitrary-private-identifier"
  const file = aboutData.buildDiagnosticsExport({
    hostDiag: {
      piVersion: "1.10.0+" + sample, platform: sample, arch: sample,
      attach: { active: true, deviceId: sample }, tap: { state: sample },
      logTail: ["unrecognized text " + sample],
      recentErrors: [{ code: "timeout", message: sample }, { code: sample, message: sample }],
    },
    relay: { authed: true, serverName: sample, clientVersion: sample, relayVersion: sample },
    devices: [{ name: sample, id: sample, platform: sample, auth: sample, online: true }],
    selectedDeviceId: sample, appVersion: sample, now: Number.MAX_VALUE,
  })
  const data = JSON.parse(file.text)
  assert.equal(file.text.includes(sample), false)
  assert.equal(data.devices[0].id, data.selectedDeviceId)
  assert.equal(data.hostDiag.attach.deviceId, data.selectedDeviceId)
  assert.equal(data.hostDiag.piVersion, "1.10.0")
  assert.equal(data.hostDiag.recentErrors[0].code, "timeout")
  assert.equal(data.hostDiag.recentErrors[1].code, "other")
  assert.equal(data.hostDiagUnavailable, false)
  assert.equal(data.privacy, "summary")
})
