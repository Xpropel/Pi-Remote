// Pi-Remote Settings v2 · Phase 2 page guards (Extensions / Devices / Notifications / Shortcuts).
// Source-only + pure logic tests, no browser: exact copy, status semantics, wiring, recording & conflicts.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const PAGE = (name) => read(`ui/src/pi/settings/pages/${name}`)
const CSS = (name) => read(`ui/src/pi/settings/pages/${name}`)
const COLOR_LITERAL = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/

const types = await import("../ui/src/pi/settings/types.ts")
const ext = await import("../ui/src/pi/settings/pages/extensionsLogic.ts")
const devices = await import("../ui/src/pi/settings/pages/devicesLogic.ts")
const shortcuts = await import("../ui/src/pi/settings/pages/shortcutsLogic.ts")

const extensions = PAGE("ExtensionsPage.tsx")
const extensionsLogic = PAGE("extensionsLogic.ts")
const devicesPage = PAGE("DevicesPage.tsx")
const notifications = PAGE("NotificationsPage.tsx")
const shortcutsPage = PAGE("ShortcutsPage.tsx")

test("Extensions page: 5 groups, exact copy, resource read/write unlocked, real commands", () => {
  assert.match(extensions, /data-settings-page="extensions"/)
  for (const label of ["Skills", "MCP servers", "Prompt templates", "Extension core", "Pi packages"]) {
    assert.ok(extensions.includes(`label={t("${label}")}`), `Extensions page missing group "${label}"`)
  }
  assert.equal((extensions.match(/status="bridge"/g) ?? []).length, 0, "Extensions lists and switches are unlocked")
  assert.match(extensions, /ExtensionResourceModal/)
  assert.match(extensions, /toggleResourceEntry/)
  assert.match(extensions, /togglePackageEntry/)
  assert.match(extensions, /useSettingsDocument/)
  assert.match(extensions, /useSettingsWriter/)
  assert.match(extensions, /skillCommandsPatch/)
  assert.doesNotMatch(extensions, /SettingsPlaceholder/, "Extensions page must not remain a placeholder")

  for (const copy of [
    "Skill slash commands",
    "Register skills as /skill:name commands; when disabled, you can still invoke them by typing them manually",
    "Manual invocation only",
    "Add skill",
    "Add MCP server",
    "Add prompt",
    "pi-remote remote",
    "Extensions have full system permissions. Only install them from trusted sources.",
    "Built-in",
    "MCP support",
    "Code mode codemode",
    "Tool search",
    "Local model llama.cpp",
    "Add extension",
    "No packages installed",
    "Add package",
  ]) {
    assert.ok(extensions.includes(copy) || extensionsLogic.includes(copy), `Extensions page missing copy: ${copy}`)
  }
  assert.match(extensions, /get_commands/)
  assert.match(extensions, /get_mcp_servers/)
  assert.match(extensions, /useSettingsDocument/)
  assert.doesNotMatch(extensions, /act\.setPref\("/, "Extensions page has no browser-local prefs")
  assert.doesNotMatch(extensions, /localStorage/)
})

test("Extensions data layer: dedupes and strips builtins, manual-only flag, MCP manifest and status text", () => {
  const commands = ext.hostCommandsOf({
    commands: [
      { name: "review", description: "Code review", source: "prompt" },
      { name: "/review", description: "Duplicate", source: "prompt" },
      { name: "literature", description: "Literature", source: "skill", sourceInfo: { disableModelInvocation: true } },
      { name: "scrape", source: "skill" },
      { name: "builtin-help", source: "builtin", kind: "builtin" },
      { name: "bad name", source: "skill" },
      { name: "remote", source: "extension" },
      null,
    ],
  })
  assert.deepEqual(
    commands.map((command) => [command.name, command.source, command.manualOnly]),
    [
      ["review", "prompt", false],
      ["literature", "skill", true],
      ["scrape", "skill", false],
      ["remote", "extension", false],
    ],
  )
  assert.deepEqual(ext.skillsOf(commands).map((command) => command.name), ["literature", "scrape"])
  assert.deepEqual(ext.promptsOf(commands).map((command) => command.name), ["review"])
  assert.equal(ext.skillDisplayNameOf("skill:code-review"), "code-review")
  assert.equal(ext.skillDisplayNameOf("/skill:review"), "review")
  assert.equal(ext.promptDisplayNameOf("review"), "/review")
  assert.equal(ext.skillCommandsEnabledOf({ settings: { enableSkillCommands: false } }), false)
  assert.equal(ext.skillCommandsEnabledOf({ settings: {} }), true, "defaults enabled when toggle is absent")

  const servers = ext.mcpServersOf({
    servers: [
      { name: "github", transport: "stdio", exposure: "direct", enabled: true, connected: true, toolCount: 12 },
      { name: "filesystem", exposure: "search", connected: false },
      { count: 1 },
      "nope",
    ],
  })
  assert.deepEqual(servers.map((server) => server.name), ["github", "filesystem"])
  assert.equal(ext.mcpStatusTextOf(servers[0]), "Connected · Tools available directly")
  assert.equal(ext.mcpStatusTextOf(servers[1]), "Not connected · Find tools on demand")
  assert.equal(ext.mcpToneOf(servers[0]), "online")
  assert.equal(ext.mcpToneOf(servers[1]), "offline")
  assert.equal(ext.mcpExposureTextOf("direct"), "Tools available directly")
  assert.equal(ext.mcpExposureTextOf("callable"), "Find tools on demand")
})

test("Devices page: live roster / latency / test connection / local default device", () => {
  assert.match(devicesPage, /data-settings-page="devices"/)
  assert.match(devicesPage, /relay\.devices/)
  assert.match(devicesPage, /relay\.selectedDeviceId/)
  assert.match(devicesPage, /act\.openPairing/)
  assert.match(devicesPage, /relay\.revokeDevice/)
  assert.match(devicesPage, /relay\.canManageDevices/)
  assert.match(devicesPage, /relay\.adminToken/)
  assert.match(devicesPage, /adminTokenReady/)
  assert.match(devicesPage, /prefs\.autoConnectDevice/)
  assert.match(devicesPage, /act\.setPref\("autoConnectDevice"/)
  assert.doesNotMatch(devicesPage, /localStorage/)
  assert.doesNotMatch(devicesPage, /38ms/, "latency must never hardcode sample values")
  assert.match(devicesPage, /deviceLatencyTextOf\(device\.latencyMs\)/, "latency comes from devices[].latencyMs")
  const devicesType = read("ui/src/relay/devices.ts")
  assert.match(devicesType, /latencyMs: number \| null/, "Device type must declare latencyMs:number|null")
  assert.match(devicesType, /raw\.latencyMs/, "parseDevice must parse latencyMs")
  assert.doesNotMatch(devicesPage, /Latency[\s\S]{0,40}reserved/i, "latency is no longer reserved")

  // Test connection: real command round-trip showing Device ↔ server
  assert.match(devicesPage, /runDeviceCommand\(device\.id, "get_host_diag"\)/)
  assert.match(devicesPage, /relay\.runCommand\("get_state"\)/)
  assert.match(devicesPage, /DEVICE_RTT_SCOPE/)
  assert.match(devicesPage, /deviceRoundTripTextOf/)
  assert.match(devicesPage, /Testing connection/)
  assert.match(devicesPage, /disabled=\{!device\.online/)

  // Set as default: browser-local pref, no longer ReservedAction
  assert.match(devicesPage, /prefs\.defaultDeviceId/)
  assert.match(devicesPage, /act\.setPref\("defaultDeviceId"/)
  assert.match(devicesPage, /Default device/)
  assert.doesNotMatch(devicesPage, /ReservedAction/, "test connection / set default are no longer reserved")

  assert.equal((devicesPage.match(/status="reserved"/g) ?? []).length, 0, "dead tray switch removed")
  assert.match(devicesPage, /usePreventSleepToggle/, "prevent sleep uses device command bridge")
  assert.match(devicesPage, /Click again to remove/, "revoke requires double confirmation")
  assert.match(devicesPage, /Test connection/)
  assert.match(devicesPage, /Set as default/)
  assert.match(devicesPage, /deviceStatusTextOf\(device, current, now\)/)
  assert.match(PAGE("devicesLogic.ts"), /Current device/)
  assert.match(devicesPage, /pushNotice/)

  const deviceBehavior = PAGE("deviceBehavior.ts")
  for (const copy of [
    "My devices",
    "Prevent the device from sleeping while long-running tasks run",
    "Automatically connect new sessions to the default device",
    "Add device",
    "Latency is based on device heartbeats",
  ]) {
    assert.ok(devicesPage.includes(copy) || deviceBehavior.includes(copy), `Devices page missing copy: ${copy}`)
  }
})

test("Devices display logic: platform, today/yesterday/date, online and offline states", () => {
  assert.equal(devices.devicePlatformKindOf("darwin"), "mac")
  assert.equal(devices.devicePlatformKindOf("macos"), "mac")
  assert.equal(devices.devicePlatformKindOf("win32"), "windows")
  assert.equal(devices.devicePlatformKindOf("linux"), "linux")
  assert.equal(devices.devicePlatformKindOf("freebsd"), "other")
  assert.equal(devices.platformLabelOf("freebsd"), "freebsd")
  assert.equal(devices.platformLabelOf(null), "Device")

  const now = new Date(2026, 9, 28, 10, 0, 0).getTime()
  assert.equal(devices.lastOnlineTextOf(new Date(2026, 9, 27, 21, 40).getTime(), now), "Yesterday 21:40")
  assert.equal(devices.lastOnlineTextOf(new Date(2026, 9, 28, 9, 5).getTime(), now), "Today 09:05")
  assert.equal(devices.lastOnlineTextOf(new Date(2026, 9, 1, 8, 5).getTime(), now), "10/1 08:05")
  assert.equal(devices.lastOnlineTextOf(new Date(2025, 11, 31, 23, 59).getTime(), now), "2025-12-31 23:59")
  assert.equal(devices.lastOnlineTextOf(null, now), "")
  assert.equal(devices.lastOnlineTextOf(Number.NaN, now), "")

  assert.equal(devices.deviceStatusTextOf({ online: true }, true, now), "Online · Current device")
  assert.equal(devices.deviceStatusTextOf({ online: true }, false, now), "Online")
  assert.equal(
    devices.deviceStatusTextOf({ online: false, lastAttachAt: new Date(2026, 9, 27, 21, 40).getTime() }, false, now),
    "Offline · Last online Yesterday 21:40",
  )
  assert.equal(devices.deviceStatusTextOf({ online: false, lastAttachAt: null }, false, now), "Offline")
  assert.equal(devices.deviceNameOf({ name: "Windows PC", platform: "windows" }), "Windows PC")
  assert.equal(devices.deviceNameOf({ name: "", platform: "macos" }), "macOS")

  // Heartbeat latency: integer ms from relay; 0ms is valid, missing/negative/non-finite renders —
  assert.equal(devices.DEVICE_RTT_SCOPE, "Device ↔ server")
  assert.equal(devices.deviceLatencyTextOf(38), "Latency 38ms")
  assert.equal(devices.deviceLatencyTextOf(38.6), "Latency 39ms")
  assert.equal(devices.deviceLatencyTextOf(0), "Latency 0ms", "0ms is a real sample")
  assert.equal(devices.deviceLatencyTextOf(null), "Latency —")
  assert.equal(devices.deviceLatencyTextOf(undefined), "Latency —")
  assert.equal(devices.deviceLatencyTextOf(Number.NaN), "Latency —")
  assert.equal(devices.deviceLatencyTextOf(-1), "Latency —")
  assert.equal(devices.deviceRoundTripTextOf(23.4), "23 ms")
  assert.equal(devices.deviceRoundTripTextOf(0), "0 ms")
  assert.equal(devices.deviceRoundTripTextOf(Number.NaN), "0 ms")
})

test("Notifications page: browser-local, 7 prefs persisted immediately, copy complete", () => {
  assert.match(notifications, /data-settings-page="notifications"/)
  assert.equal((notifications.match(/status="(bridge|reserved)"/g) ?? []).length, 0, "all rows are local")
  assert.equal((notifications.match(/localStorage/g) ?? []).length, 0, "uses act.setPref instead of localStorage")
  for (const key of [
    "notifyWaiting",
    "notifyError",
    "notifyComplete",
    "notifyOnlyWhenAway",
    "notifySound",
    "notifyBadge",
    "notifySystem",
  ]) {
    assert.ok(notifications.includes(`act.setPref("${key}"`), `Notifications page missing act.setPref("${key}")`)
  }
  for (const copy of [
    "When to remind",
    "When waiting for your response",
    "On error",
    "When task is complete",
    "Reminder conditions",
    "Only when I’m away from the page",
    "Always remind me",
    "Notification sound",
    "Method",
    "Current method",
    "In-app reminders",
    "Unread tab badge",
    "System desktop notification",
    "Send system notifications through the browser when you leave the page (does not include conversation content)",
  ]) {
    assert.ok(notifications.includes(copy), `Notifications page missing copy: ${copy}`)
  }
})

test("Shortcuts page: 5 groups, click keybinding to record, Esc cancels, conflict hint", () => {
  assert.match(shortcutsPage, /data-settings-page="shortcuts"/)
  assert.match(shortcutsPage, /SETTINGS_SHORTCUT_ACTIONS/)
  assert.match(shortcutsPage, /SETTINGS_SHORTCUT_GROUP_LABELS/)
  assert.match(shortcutsPage, /shortcutConflictsOf/)
  assert.match(shortcutsPage, /shortcutConflictTextOf/)
  assert.match(shortcutsPage, /event\.key === "Escape"/)
  assert.match(shortcutsPage, /setRecording\(null\)/)
  assert.match(shortcutsPage, /aria-label=\{t\("Search keyboard shortcuts"\)\}/)
  assert.match(shortcutsPage, /Click the keybinding on the right of any row to change it/)
  assert.match(shortcutsPage, /data-shortcut-route=/)
  assert.match(shortcutsPage, /act\.setPref\("shortcuts"/)
  assert.doesNotMatch(shortcutsPage, /localStorage/)
  assert.doesNotMatch(shortcutsPage, /SettingsShortcutCapture/, "uses its own recorder instead of legacy component")
})

test("Shortcuts pure logic: keycaps, signature normalization, conflict symmetry, search, action routes", () => {
  assert.deepEqual(
    shortcuts.chordOf({ key: "n", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }),
    ["⌘", "⇧", "N"],
  )
  assert.deepEqual(
    shortcuts.chordOf({ key: "Enter", metaKey: false, ctrlKey: false, altKey: true, shiftKey: true }),
    ["⌥", "⇧", "Enter"],
  )
  assert.equal(shortcuts.chordOf({ key: "Shift", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), null)
  assert.deepEqual(
    shortcuts.chordOf({ key: "ArrowUp", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }),
    ["↑"],
  )
  assert.deepEqual(
    shortcuts.chordOf({ key: " ", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }),
    ["Space"],
  )
  assert.equal(shortcuts.isModifierKey("Meta"), true)
  assert.equal(shortcuts.keycapOf("Escape"), "Esc")

  assert.equal(shortcuts.chordSignature(["⇧", "⌘", "K"]), shortcuts.chordSignature(["⌘", "⇧", "K"]))
  assert.notEqual(shortcuts.chordSignature(["⌘", "K"]), shortcuts.chordSignature(["⌘", "⇧", "K"]))
  assert.equal(shortcuts.chordSignature([]), "")

  const conflicts = shortcuts.shortcutConflictsOf({
    newSession: ["⌘", "K"],
    globalSearch: ["K", "⌘"],
    openSettings: ["⌘", ","],
    sendMessage: [],
  })
  assert.deepEqual(conflicts.newSession, ["globalSearch"])
  assert.deepEqual(conflicts.globalSearch, ["newSession"])
  assert.equal(conflicts.openSettings, undefined)
  assert.equal(conflicts.sendMessage, undefined)
  assert.equal(shortcuts.shortcutConflictTextOf(["Global search"]), "Conflicts with “Global search”")

  assert.equal(shortcuts.matchesShortcutQuery("New session", "Sessions", ["⌘", "N"], ""), true)
  assert.equal(shortcuts.matchesShortcutQuery("New session", "Sessions", ["⌘", "N"], "session"), true)
  assert.equal(shortcuts.matchesShortcutQuery("New session", "Sessions", ["⌘", "N"], "⌘"), true)
  assert.equal(shortcuts.matchesShortcutQuery("New session", "Sessions", ["⌘", "N"], "search"), false)

  const routes = shortcuts.SHORTCUT_ACTION_ROUTES
  assert.equal(Object.keys(routes).length, 16)
  for (const action of types.SETTINGS_SHORTCUT_ACTIONS) {
    assert.ok(action.id in routes, `action ${action.id} missing route mapping`)
    assert.ok(routes[action.id], `action ${action.id} has empty route`)
  }
  assert.deepEqual(Object.keys(routes).sort(), types.SETTINGS_SHORTCUT_ACTIONS.map((action) => action.id).sort())
  assert.equal(types.SETTINGS_SHORTCUT_ACTIONS.length, 16)
  assert.deepEqual(
    [...new Set(types.SETTINGS_SHORTCUT_ACTIONS.map((action) => action.group))],
    ["session", "navigation", "send", "model", "queue"],
  )
  assert.deepEqual(Object.values(types.SETTINGS_SHORTCUT_GROUP_LABELS), ["Sessions", "Navigation", "Send", "Model & thinking", "Message queue"])
})

test("page styles: all 4 CSS files are scoped under .settings- with no hardcoded colors", () => {
  const files = ["extensions.css", "devices.css", "notifications.css", "shortcuts.css"]
  for (const file of files) {
    const css = CSS(file)
    const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "")
    assert.ok(css.length > 0, `${file} is empty`)
    assert.deepEqual(stripped.match(COLOR_LITERAL) ?? [], [], `${file} must not hardcode colors (use --st-*)`)
    for (const match of stripped.matchAll(/([^{}]+)\{/g)) {
      const selectors = match[1].trim()
      if (!selectors || selectors.startsWith("@")) continue
      for (const raw of selectors.split(",")) {
        const selector = raw.trim()
        if (!selector) continue
        assert.ok(selector.startsWith(".settings-"), `${file} has unscoped selector: ${selector}`)
      }
    }
  }
})
