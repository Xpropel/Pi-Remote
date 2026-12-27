// Pi-Remote mobile settings: standalone system contract test (pure Node, no browser).
// Guards: 13-page IA / 12 index entries / single-column touch & safe areas / 26-week heatmap / interaction default list & mobileNav wiring /
//         4 appearance groups (no UI style, width, or font) / local persistence / read-only & reserved markings / shared tokens /
//         desktop shell untouched by mobile settings.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const MOBILE_DIR = path.join(ROOT, "ui/src/pi/settings/mobile")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const readMobile = (rel) => fs.readFileSync(path.join(MOBILE_DIR, rel), "utf8")

const types = await import("../ui/src/pi/settings/mobile/types.ts")
const model = await import("../ui/src/pi/settings/mobile/model.ts")
const settingsTypes = await import("../ui/src/pi/settings/types.ts")
const settingsModel = await import("../ui/src/pi/settings/model.ts")

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== "dev") walk(full, out)
    } else if (entry.isFile() && /\.(ts|tsx|css)$/.test(entry.name)) out.push(full)
  }
  return out
}

test("a dev parent directory does not hide the shipping mobile settings", t => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pi-settings-scan-"))
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }))
  const root = path.join(fixture, "dev", "project", "mobile")
  const expected = ["pages/General.tsx", "theme.css", "model.ts"]
  const files = [...expected, "dev/harness.tsx", "pages/dev/play.ts", "notes.md"]
  for (const file of files) {
    const target = path.join(root, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, "")
  }
  assert.deepEqual(walk(root).sort(), expected.map(file => path.join(root, file)).sort())
})

const mobileSources = walk(MOBILE_DIR)
const mobileText = mobileSources.map((file) => fs.readFileSync(file, "utf8")).join("\n")
const css = readMobile("mobile.css")
const shell = readMobile("MobileSettingsPage.tsx")
const indexPage = readMobile("pages/IndexPage.tsx")
const interactionPage = readMobile("pages/InteractionPage.tsx")
const appearancePage = readMobile("pages/AppearancePage.tsx")
const appearanceCode = appearancePage.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")
const usagePage = readMobile("pages/UsagePage.tsx")
const generalPage = readMobile("pages/GeneralPage.tsx")
const privacyPage = readMobile("pages/PrivacyPage.tsx")
const modelPage = readMobile("pages/ModelPage.tsx")
const extensionsPage = readMobile("pages/ExtensionsPage.tsx")
const approvalPage = readMobile("pages/ApprovalPage.tsx")
const mobileDevicesPage = readMobile("pages/DevicesPage.tsx")
const mobileAboutPage = readMobile("pages/AboutPage.tsx")

test("13 pages: index + 11 desktop-equivalent pages + interaction; order / labels / entries complete", () => {
  assert.deepEqual(
    [...types.MOBILE_SETTINGS_PAGE_IDS],
    [
      "index",
      "general",
      "model",
      "approval",
      "extensions",
      "appearance",
      "devices",
      "notifications",
      "shortcuts",
      "privacy",
      "usage",
      "about",
      "interaction",
    ],
  )
  assert.equal(types.MOBILE_SETTINGS_PAGE_IDS.length, 13)
  assert.equal(new Set(types.MOBILE_SETTINGS_PAGE_IDS).size, 13)
  assert.equal(types.MOBILE_SETTINGS_PAGE_LABELS.index, "Settings")
  assert.equal(types.MOBILE_SETTINGS_PAGE_LABELS.interaction, "Interaction")
  for (const id of settingsTypes.SETTINGS_PAGE_IDS) {
    assert.equal(types.MOBILE_SETTINGS_PAGE_LABELS[id], settingsTypes.SETTINGS_PAGE_META[id].label, `${id} matches desktop label`)
  }
  assert.equal(types.MOBILE_INDEX_ENTRIES.length, 12)
  assert.equal(new Set(types.MOBILE_INDEX_ENTRIES).size, 12)
  assert.deepEqual([...types.MOBILE_INDEX_ENTRIES].sort(), [...settingsTypes.SETTINGS_PAGE_IDS, "interaction"].sort())
  assert.equal(types.MOBILE_INDEX_GROUPS[0].label, "Mobile")
  assert.deepEqual(types.MOBILE_INDEX_GROUPS[0].entries, ["interaction"])
  assert.equal(types.mobilePageIdOf("nope"), "index")
  assert.equal(types.mobilePageIdOf("usage"), "usage")
  assert.equal(types.mobileContentPageOf("index"), null)
  assert.equal(types.mobileContentPageOf("interaction"), null)
  assert.equal(types.mobileContentPageOf("general"), "general")
})

test("mobile geometry: single-column full width, >=44px touch targets, safe areas, 26-week heatmap", () => {
  assert.deepEqual(types.MOBILE_SETTINGS_METRICS, {
    singleColumn: true,
    touchMin: 44,
    topBarH: 54,
    rowMinH: 48,
    cardRadius: 14,
    contentPaddingX: 16,
    safeAreaBottom: 30,
    heatmapWeeks: 26,
  })
  assert.match(css, /--sm-columns:\s*1;/)
  assert.match(css, /--sm-touch:\s*44px/)
  assert.match(css, /min-height:\s*var\(--sm-touch\)/)
  assert.match(css, /min-height:\s*calc\(var\(--sm-topbar-h\) \+ env\(safe-area-inset-top/)
  // Segmented control: 44px hit target with transparent border + negative margin to keep visual height compact.
  assert.match(
    css,
    /\[data-pi-settings-mobile\] \.sm-segment \{[\s\S]*?min-height:\s*var\(--sm-touch\)[\s\S]*?margin-block:\s*-3px[\s\S]*?border:\s*3px solid transparent/,
    ".sm-segment hit target must reach 44px",
  )
  assert.match(
    css,
    /\.sm-segmented--compact \.sm-segment \{[\s\S]*?min-height:\s*var\(--sm-touch\)/,
    "compact segmented control hit target must also reach 44px",
  )
  assert.match(css, /env\(safe-area-inset-bottom/)
  assert.match(css, /max-width:\s*none/)
  assert.equal(types.MOBILE_SETTINGS_COPY.heatmapWeeksNote, "Show the last 26 weeks, depending on screen width")
  assert.match(usagePage, /heatmapWeekDates\(todayKey,\s*26\)|MOBILE_SETTINGS_METRICS\.heatmapWeeks/)
  assert.doesNotMatch(usagePage, /sm-heat-foot/, "heatmap footer note removed on mobile usage")
  assert.ok(!/52\s*\*\s*7|52 weeks/i.test(usagePage), "mobile never draws 52 weeks")
})

test("26-week calendar: 26x7 grid starting Monday, includes today and rest of week", () => {
  const weeks = model.heatmapWeekDates("2026-10-27", 26)
  assert.equal(weeks.length, 26)
  assert.equal(weeks.every((week) => week.length === 7), true)
  const days = weeks.flat()
  assert.equal(days.length, 182)
  assert.equal(new Set(days).size, 182)
  assert.equal(model.weekdayOf(days[0]), 1)
  assert.equal(model.weekdayOf(days[6]), 0)
  assert.ok(days.includes("2026-10-27"))
  assert.equal(days[0], "2026-05-04")
  assert.equal(days[days.length - 1], "2026-11-01")
  assert.equal(model.addDayKeys("2026-02-28", 1), "2026-03-01")
  assert.equal(model.weekdayOf("2026-02-31"), Number.NaN)
  assert.equal(model.heatmapWeekDates("bad-date").length, 26, "invalid anchor falls back to today without crashing")
})

test("host manifest parsing: providers / manual-only commands / permissive get_settings", () => {
  assert.equal(model.authSourceLabelOf("models_json_key"), "models.json")
  assert.equal(model.authSourceLabelOf("environment"), "Environment variables")
  assert.equal(model.authSourceLabelOf("api_key"), "api_key", "unknown source displayed verbatim")
  assert.deepEqual(model.providersOf({ providers: [{ id: "stepfun", displayName: "StepFun", configured: true, models: 2, authSource: "api_key" }] }), [
    { id: "stepfun", name: "StepFun", connected: true, configured: true, models: 2, authSource: "api_key" },
  ])
  assert.deepEqual(model.providersOf(null), [])
  const commands = model.commandsOf(
    {
      commands: [
        { name: "review", description: "Review", source: "skill", sourceInfo: { disableModelInvocation: true } },
        { name: "summarize", description: "Summarize", source: "prompt" },
      ],
    },
    "skill",
  )
  assert.deepEqual(commands, [{ name: "review", description: "Review", source: "skill", manualOnly: true }])
  assert.equal(model.commandsOf({ commands: [{ name: "review", source: "prompt" }] }, "prompt").length, 1)
  const settings = model.hostSettingsOf({ settings: { compaction: { enabled: false }, enableSkillCommands: true } })
  assert.equal(model.settingBool(settings, ["compaction.enabled"], true), false)
  assert.equal(model.settingText(settings, ["defaultModel", "model"], "—"), "—")
  assert.deepEqual(model.nameListAt({ packages: ["a", { name: "b" }, "a"] }, ["packages"]), ["a", "b"])
  assert.deepEqual(model.modelThinkingRowsOf(model.hostSettingsOf({ settings: { modelThinkingLevels: { "step-5-preview": "max", "step-3.7-flash": "high" } } })), [
    { model: "step-5-preview", level: "max" },
    { model: "step-3.7-flash", level: "high" },
  ])
  assert.deepEqual(model.modelThinkingRowsOf({ modelThinkingLevels: {} }), [])
  assert.equal(model.settingNumber({ compaction: { reserveTokens: 16384 } }, ["compaction.reserveTokens"]), 16384)
  assert.equal(model.settingNumber({ compaction: { reserveTokens: -1 } }, ["compaction.reserveTokens"]), null)
  assert.equal(model.settingNumber({}, ["compaction.reserveTokens"]), null)
  assert.equal(model.availableModelCountOf({ models: [{}, {}] }), 2)
  assert.equal(model.availableModelCountOf(null), 0)
  assert.equal(model.cacheSizeLabel(2048), "2 KB")
  assert.equal(model.connectionLabel({ authed: true, browserOnline: true }), "Connected")
})

test("all 13 pages exported and mounted in shell; index <-> content <-> exit to session", () => {
  const pageFiles = {
    GeneralPage: "general",
    ModelPage: "model",
    ApprovalPage: "approval",
    ExtensionsPage: "extensions",
    AppearancePage: "appearance",
    DevicesPage: "devices",
    NotificationsPage: "notifications",
    ShortcutsPage: "shortcuts",
    PrivacyPage: "privacy",
    UsagePage: "usage",
    AboutPage: "about",
    InteractionPage: "interaction",
  }
  for (const [component, id] of Object.entries(pageFiles)) {
    const source = readMobile(`pages/${component}.tsx`)
    assert.match(source, new RegExp(`export function ${component}\\(`), `${component} missing export`)
    assert.ok(source.includes(id), `${component} missing page id`)
    assert.ok(shell.includes(component), `shell missing ${component}`)
  }
  assert.ok(shell.includes("MobileIndexPage"))
  assert.ok(indexPage.includes("MOBILE_INDEX_GROUPS"))
  assert.match(shell, /p\.act\.openSession\(\)/)
  assert.match(shell, /initialPage/)
  assert.match(shell, /onPageChange/)
  assert.match(shell, /data-pi-settings-mobile=""/)
  assert.match(shell, /data-pi-settings-style="cursor"/)
  assert.match(shell, /data-pi-theme=\{activeTheme\}/)
  assert.match(shell, /data-pi-settings-page=\{activePage\}/)
  assert.match(shell, /aria-modal="true"/)
  assert.match(shell, /Escape/)
  assert.match(shell, /settings-mobile/)
  assert.match(shell, /useSettingsLocalState/)
})

test("interaction page: defaults to list, binds ui.prefs.mobileNav, writes host pref immediately", () => {
  assert.equal(types.MOBILE_NAV_DEFAULT, "list")
  assert.deepEqual([...types.MOBILE_NAV_MODES], ["list", "drawer"])
  assert.match(interactionPage, /p\.ui\.prefs\.mobileNav/)
  assert.match(interactionPage, /p\.act\.setPref\("mobileNav"/)
  assert.match(interactionPage, /MOBILE_NAV_DEFAULT/)
  assert.ok(interactionPage.includes("PI_MOBILE_NAV_COPY"))
  assert.ok(interactionPage.includes("PI_MOBILE_NAV_COPY.footnote"))
  assert.match(interactionPage, /data-mobile-nav-option/)
  assert.match(interactionPage, /role="radiogroup"/)
})

test("appearance page: 4 groups, no UI style/width/font/density, immediate theme/accent/size/motion persistence", () => {
  const groups = appearancePage.match(/<MobileGroup/g) ?? []
  assert.equal(groups.length, 4, "mobile appearance keeps exactly 4 groups")
  assert.doesNotMatch(appearanceCode, /appearanceStyle|setUiVariant|IDENTITY_ACCENT|onPreviewStyle/, "UI style picker removed")
  assert.equal((appearancePage.match(/<MobileGroup label=\{t\("Light \/ dark"\)\}/g) ?? []).length, 1)
  assert.equal((appearancePage.match(/<MobileGroup label=\{t\("Accent color"\)\}/g) ?? []).length, 1)
  assert.equal((appearancePage.match(/<MobileGroup label=\{t\("Font size"\)\}/g) ?? []).length, 1)
  assert.equal((appearancePage.match(/<MobileGroup label=\{t\("Animations"\)\}/g) ?? []).length, 1)
  assert.doesNotMatch(appearanceCode, /uiFont|monoFont|contentWidth/)
  for (const key of ["fontSize", "reducedMotion"]) {
    assert.ok(appearancePage.includes(`setPref("${key}"`), `appearance missing immediate write for ${key}`)
  }
  assert.match(appearancePage, /const themePref = p\.ui\.prefs\.theme/)
  assert.match(appearancePage, /value=\{themePref\}/)
  assert.match(appearancePage, /setPref\("appearanceTheme"/)
  assert.match(appearancePage, /p\.act\.setPref\("theme"/, "theme switches host immediately")
  assert.match(appearancePage, /act\.setPref\("accent", accent\)/, "accent writes local pref immediately")
  assert.ok(appearancePage.includes("SETTINGS_ACCENTS"))
  assert.ok(appearancePage.includes("ACCENT_SWATCH"))
  assert.ok(appearancePage.includes("onPreviewTheme"))
})

test("local items persist immediately; no dead bridge/reserved markings; real relay/host wiring", () => {
  // Privacy mode writes prefs.privacyMode locally (never settings_set).
  assert.match(privacyPage, /<MobileSwitchRow[\s\S]*?title=\{t\("Privacy mode"\)\}[\s\S]*?checked=\{prefs\.privacyMode\}/)
  assert.match(privacyPage, /act\.setPref\("privacyMode"/)
  assert.match(privacyPage, /Blurs session titles and summaries on this device and hides notification details/)
  assert.doesNotMatch(privacyPage, /status="reserved"/)
  assert.doesNotMatch(privacyPage, /writer\.save\("privacyMode"/, "privacy mode must not go through settings_set")
  // Local writes across pages.
  const setPrefCount = (mobileText.match(/act\.setPref\(/g) ?? []).length
  assert.ok(setPrefCount >= 20, `too few local pref writes: ${setPrefCount}`)
  for (const source of [generalPage, privacyPage, usagePage, appearancePage]) {
    assert.ok(source.includes("act.setPref("), "local page must write prefs directly")
  }
  assert.equal(settingsModel.SETTINGS_STORAGE_KEY, "pi_remote_pi_settings_v2")

  assert.equal((mobileText.match(/status="bridge"/g) ?? []).length, 0)
  assert.equal((mobileText.match(/status="reserved"/g) ?? []).length, 0)
  assert.match(readMobile("atoms.tsx"), /SettingsStatusBadge/)
  assert.ok(mobileText.includes("settingsItemInert"))
  assert.ok(mobileText.includes("inert={inert"))

  // settings_set write bridge: all 5 host pages use useSettingsWriter / useSettingsDocument.
  for (const page of ["GeneralPage.tsx", "ModelPage.tsx", "PrivacyPage.tsx", "ExtensionsPage.tsx", "ApprovalPage.tsx"]) {
    const source = readMobile(`pages/${page}`)
    assert.ok(source.includes("useSettingsWriter"), `${page} missing useSettingsWriter`)
    assert.ok(source.includes("useSettingsDocument"), `${page} missing useSettingsDocument`)
    assert.ok(source.includes("MobileSettingsWriteNote"), `${page} missing write note`)
    assert.doesNotMatch(source, /setPref\("(steeringMode|followUpMode|enableInstallTelemetry|enableSkillCommands|defaultProjectTrust|defaultModel|defaultThinkingLevel|hideThinkingBlock|compaction)/)
  }

  assert.ok(readMobile("pages/GeneralPage.tsx").includes("relay.serverName"))
  assert.ok(readMobile("pages/GeneralPage.tsx").includes("act.openPairing"))
  assert.match(generalPage, /useSettingsPrefs\(p\)/)
  assert.match(generalPage, /usePrefsWriter\(p\)/)
  assert.match(generalPage, /writeConversation\(\{ askUser: checked \}\)/)
  assert.match(generalPage, /writeConversation\(\{ dialogRemote: checked \}\)/)
  assert.match(generalPage, /writeConversation\(\{ approvalGate: checked \}\)/)
  assert.match(generalPage, /writeConversation\(\{ approvalGateTier: value \}\)/)
  assert.doesNotMatch(generalPage, /microphone|auto-reconnect/i)
  assert.ok(readMobile("pages/DevicesPage.tsx").includes("relay.devices"))
  assert.ok(readMobile("pages/ApprovalPage.tsx").includes("set_active_tools"))
  assert.ok(readMobile("pages/ApprovalPage.tsx").includes("get_active_tools"))
  assert.match(approvalPage, /<SessionPolicy \/>/)
  assert.match(read("ui/src/pi/settings/pages/SessionPolicy.tsx"), /Enable browser identity in “Devices”/)
  assert.doesNotMatch(approvalPage, /act\.setPref\("approval/)
  assert.ok(readMobile("pages/ModelPage.tsx").includes("<ModelCatalog"))
  assert.ok(readMobile("pages/ExtensionsPage.tsx").includes("<McpServers"))
  assert.ok(usagePage.includes("useUsageActivity"))
  assert.ok(readMobile("pages/AboutPage.tsx").includes("serverDisplayName"))
  assert.match(mobileAboutPage, /OPEN_SOURCE_LICENSES/)
  assert.doesNotMatch(mobileAboutPage, /personal project|for personal use only/i)
  const transfer = read("ui/src/pi/settings/pages/PrivacyTools.tsx")
  assert.match(privacyPage, /<PrivacyStorage \/>/)
  assert.match(privacyPage, /<PrivacyActions \/>/)
  assert.match(transfer, /runCommand\("export_session", \{ maxChars: EXPORT_CHARS \}\)/)
  for (const operation of ["buildDataExport", "parseSettingsImport", "downloadTextFile", "clearCacheStorage"]) {
    assert.ok(transfer.includes(operation))
  }
})

test("mobile data authenticity: model / extensions / approval drop fake fallbacks and refresh via real RPC", () => {
  assert.match(modelPage, /useSettingsDocument/)
  const catalog = read("ui/src/pi/settings/pages/ModelCatalog.tsx")
  assert.match(modelPage, /<DefaultModelChoice/)
  assert.match(modelPage, /<ModelCatalog/)
  assert.doesNotMatch(modelPage, /get_models_config|get_provider_auth|get_available_models/)
  assert.match(catalog, /ProviderConfigModal/)
  assert.match(catalog, /ModelConfigModal/)
  assert.match(catalog, /disabled=\{data\.loading\} onClick=\{data\.reload\}/)
  assert.match(catalog, /useProviderPage\(source\)/)
  assert.match(catalog, /providers\.some\(provider => provider\.id === expanded\)/)
  assert.match(catalog, /useModelPage\(present \? source : null, expanded \?\? undefined\)/)
  assert.doesNotMatch(modelPage.replace(/\/\*[\s\S]*?\*\//g, ""), /relay\.modelMeta|relay\.thinkingLevel|claude-sonnet-4-5/)
  assert.doesNotMatch(modelPage.replace(/\/\*[\s\S]*?\*\//g, ""), /fallbackModel|currentThinking/)

  assert.doesNotMatch(mobileText, /SKILL_FALLBACK|MCP_FALLBACK|PROMPT_FALLBACK/)
  for (const text of [
    "Show skills list after connecting to host",
    "MCP servers are shown after connecting to a host",
    "Show prompt templates after connecting to host",
    "No skills found yet",
    "No MCP servers configured",
    "No prompt templates found",
  ]) {
    assert.ok(extensionsPage.includes(text) || read("ui/src/pi/settings/pages/McpServers.tsx").includes(text), `extensions page missing empty copy: ${text}`)
  }

  assert.doesNotMatch(mobileText, /FALLBACK_TOOLS|FALLBACK_ACTIVE/)
  assert.match(approvalPage, /Available tools will appear after connecting to a host/)
  assert.match(approvalPage, /Failed to load available tools/)
  assert.match(approvalPage, /hostRows\.length > 0 && roomReady/)
  assert.match(approvalPage, /approvalDefaultToolRowsOf/)
})

test("mobile devices / about: latency, test connection, default device, pi version, diagnostics export, update check", () => {
  assert.match(mobileDevicesPage, /deviceLatencyTextOf\(device\.latencyMs\)/)
  assert.match(mobileDevicesPage, /DEVICE_RTT_SCOPE/)
  assert.match(mobileDevicesPage, /deviceRoundTripTextOf/)
  assert.match(mobileDevicesPage, /runDeviceCommand/)
  assert.match(mobileDevicesPage, /runCommand\("get_state"\)/)
  assert.match(mobileDevicesPage, /defaultDeviceId/)
  assert.match(mobileDevicesPage, /act\.setPref\("defaultDeviceId"/)
  assert.match(mobileDevicesPage, /Default device/)
  assert.match(mobileDevicesPage, /device\.bridgeOnline === false \? "waiting" : "online"/)
  assert.match(mobileDevicesPage, /!selected && canRevoke\(device\)/)
  assert.match(mobileDevicesPage, /Click again to remove/)
  assert.match(mobileDevicesPage, /relay\.revokeDevice/)
  assert.doesNotMatch(mobileDevicesPage, /data-sources?/)

  assert.match(mobileAboutPage, /useAboutDiagnostics\(relay, relayHealthVersion, act\.notify\)/)
  const aboutDiagnostics = read("ui/src/pi/settings/pages/useAboutDiagnostics.ts")
  assert.match(aboutDiagnostics, /get_host_diag/)
  assert.match(aboutDiagnostics, /normalizeHostDiag/)
  assert.match(aboutDiagnostics, /buildDiagnosticsExport/)
  assert.match(aboutDiagnostics, /downloadTextFile/)
  assert.match(mobileAboutPage, /checkLatestRelease/)
  assert.match(mobileAboutPage, /CLIENT_VERSION/)
})

test("style scoping / light-dark tokens / display font scope / no legacy pref keys or window controls", () => {
  assert.doesNotMatch(css, /(^|\n)\.sm-[a-z-]+\s*\{/, "unscoped .sm- rule found")
  assert.ok(!css.includes("--st-rail-w"))
  assert.ok(!css.includes("--st-content-w"))
  assert.match(css, /--st-font-display/)
  assert.equal((css.match(/var\(--st-font-display\)/g) ?? []).length, 2, "display font reserved for top bar title and group headers")
  assert.match(css, /--st-font-sans/)
  const colors = css.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)/g) ?? []
  assert.deepEqual(colors, ["#d97757"], "mobile.css allows only the terracotta usage accent")
  assert.match(tokensImported(), /\.\/tokens\.css|\.\.\/tokens\.css/)
  assert.ok(fs.existsSync(path.join(ROOT, `ui/src/pi/settings/tokens.css`)), "shares tokens.css with desktop")
  assert.ok(css.includes("var(--st-"), "must consume --st-*")
  assert.doesNotMatch(mobileText, /pi_remote_pi_prefs|PI_PREFS_KEY/, "mobile settings must not touch legacy pref key")
  assert.doesNotMatch(mobileText, /traffic[-_ ]?light|window-controls?/i)
})

function tokensImported() {
  return shell
}

test("mobile devices page mounts viewer identity (C-D2), sharing bridge / state model / backup with desktop", () => {
  const section = readMobile("pages/IdentitySection.tsx")
  assert.match(mobileDevicesPage, /import \{ MobileIdentitySection \} from "\.\/IdentitySection\.tsx"/)
  assert.match(mobileDevicesPage, /<MobileIdentitySection \/>/)
  assert.ok(
    mobileDevicesPage.indexOf("<MobileIdentitySection />") > mobileDevicesPage.indexOf('label={t("My devices")}'),
    "identity section mounts after device list",
  )

  assert.match(section, /identityActions\(p\.relay\)/)
  assert.match(section, /from "\.\.\/\.\.\/pages\/identityApi\.ts"/)
  assert.doesNotMatch(section, /@\/relay\/viewerIdentity|createViewerIdentityCore|indexedDB|generateKeyPair/)

  assert.match(section, /identityStateViewOf\(\{ \.\.\.identitySignal/)
  for (const phase of ["none", "not-registered", "waiting-ack", "ready"]) {
    assert.ok(section.includes(`"${phase}"`), `identity section missing phase ${phase}`)
  }
  assert.match(section, /data-sm-identity=\{phase\}/)
  assert.match(section, /Enable viewer identity/)
  assert.match(section, /IDENTITY_UNRECOVERABLE_WARNING/)
  assert.match(section, /disabled=\{!enableAcked \|\| busy !== null \|\| registration\.missing\}/)
  assert.match(section, /await bridge\.enable\(registration\.token \|\| undefined, phase === "ready" \? undefined : registration\.options\)/)
  assert.match(section, /registration\.enrollment/)
  assert.match(read("ui/src/pi/settings/pages/RegistrationToken.tsx"), /const \[admin, setAdmin\] = useState\(false\)/)
  assert.match(section, /formatFingerprintText\(view\?\.keyFp\)/)
  assert.match(section, /formatFingerprintText\(view\?\.ackFp\)/)
  assert.match(section, /backupStatusTextOf/)
  assert.match(section, /registrationErrorTextOf\(view\)/)
  assert.match(section, /IDENTITY_WAITING_ACK_TEXT/)
  assert.match(section, /Register again/)
  assert.match(section, /Forget local identity/)
  assert.match(section, /bridge\?\.forget/)
  assert.match(section, /await bridge\.forget\(\)/)
  assert.match(section, /identitySignal/)
  assert.match(section, /p\.relay\.viewerIdentity/)
})

test("mobile identity section: passphrase backup export/import and viewer roster share desktop modules", () => {
  const section = readMobile("pages/IdentitySection.tsx")
  assert.match(section, /from "\.\.\/\.\.\/pages\/identityBackup\.ts"/)
  assert.match(section, /createIdentityBackup/)
  assert.match(section, /await bridge\.exportAck\(\)/)
  assert.match(section, /openIdentityBackup/)
  assert.match(section, /await bridge\.importAck\(opened\.ack, view\?\.ackFp \?\? null\)/)
  assert.match(section, /downloadTextFile/)
  assert.match(section, /type="file"/)
  assert.match(section, /<ViewerRegistry phone=\{true\}/)
  const registry = read("ui/src/pi/settings/pages/ViewerRegistry.tsx")
  assert.match(registry, /useViewerRegistry\(p\.relay\)/)
  assert.match(read("ui/src/pi/settings/pages/useViewerRegistry.ts"), /authorizedViewerRowsOf\(page\.viewers\)/)
  assert.match(registry, /isSelfViewerRow/)
  assert.match(registry, /Current browser/)
  assert.match(registry, /data-sm-viewer=\{row\.viewerId\}/)
  assert.match(registry, /await bridge\.revokeViewer\(viewerId, registration\)/)
  assert.match(registry, /await bridge\.updateViewer\(viewerId, registration, change\.name, change\.admin\)/)
  assert.match(registry, /<ViewerRevocation/)
  assert.match(registry, /data-sm-identity-panel=/)
  for (const panel of ["enable", "forget", "export", "import"]) {
    assert.ok(section.includes(`data-sm-identity-panel="${panel}"`), `identity section missing panel ${panel}`)
  }
  for (const cls of [".sm-identity-block", ".sm-identity-fp", ".sm-identity-panel", ".sm-identity-input", ".sm-identity-check"]) {
    assert.ok(css.includes(`[data-pi-settings-mobile] ${cls}`), `mobile.css missing scoped rule for ${cls}`)
  }
})

test("desktop shell untouched by mobile settings (scoped under settings/mobile/**)", () => {
  const desktopShell = read("ui/src/pi/settings/SettingsPage.tsx")
  assert.ok(desktopShell.includes("settings-rail"))
  assert.ok(desktopShell.includes("SETTINGS_PAGES.map"))
  assert.ok(!desktopShell.includes("MobileSettingsPage"))
  assert.ok(!desktopShell.includes("settings-mobile"))
  assert.ok(!read("ui/src/pi/settings/index.ts").includes("MobileSettingsPage"), "desktop barrel omits mobile entry")
  assert.ok(!shell.includes("../SettingsPage"), "mobile shell does not depend on desktop shell")
  assert.ok(!shell.includes("../pages/"), "mobile shell does not depend on desktop pages")
  assert.equal(fs.existsSync(path.join(MOBILE_DIR, "index.ts")), true)
  const barrel = readMobile("index.ts")
  assert.match(barrel, /export \{ MobileSettingsPage, MobileSettingsPage as default \}/)
  assert.match(barrel, /export \* from "\.\/types\.ts"/)
  assert.match(barrel, /export \* from "\.\/model\.ts"/)
})
