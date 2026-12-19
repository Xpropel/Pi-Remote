// Pi-Remote settings v2 · Phase 2 three-page contract tests (General enhancements / Models & sessions / Approval & execution).
// Pure Node: pure functions import .ts directly; pages use static copy guards (no tsx loader).
// Guards: item-by-item copy from design book §3/§4/§5, ●/◐/◌ status states, real command wiring,
//         pages never access localStorage / never hardcode literal colors / no longer use placeholder components.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\(/g

const modelData = await import("../ui/src/pi/settings/pages/modelData.ts")
const approvalData = await import("../ui/src/pi/settings/pages/approvalData.ts")

const PAGES = {
  general: read("ui/src/pi/settings/pages/GeneralPage.tsx"),
  model: read("ui/src/pi/settings/pages/ModelPage.tsx"),
  approval: read("ui/src/pi/settings/pages/ApprovalPage.tsx"),
}
const MODEL_DATA_SOURCE = read("ui/src/pi/settings/pages/modelData.ts")
const APPROVAL_DATA_SOURCE = read("ui/src/pi/settings/pages/approvalData.ts")

/* ------------------------------------------------------------------ */
/* §4 Models & sessions                                               */
/* ------------------------------------------------------------------ */

test("model page: seven default thinking level labels and mapping (no hardcoded levels, English labels)", () => {
  assert.deepEqual([...modelData.MODEL_THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"])
  assert.equal(modelData.MODEL_THINKING_LEVELS_COPY, "Seven levels: Off / Minimal / Low / Medium / High / XHigh / Max")
  assert.deepEqual(modelData.MODEL_THINKING_LEVEL_LABELS, {
    off: "Off",
    minimal: "Minimal",
    low: "Low",
    medium: "Medium",
    high: "High",
    xhigh: "XHigh",
    max: "Max",
  })
  for (const level of modelData.MODEL_THINKING_LEVELS) {
    assert.equal(modelData.thinkingLevelLabelOf(level), modelData.MODEL_THINKING_LEVEL_LABELS[level])
  }
  assert.equal(modelData.thinkingLevelLabelOf("max"), "Max")
  assert.equal(modelData.thinkingLevelLabelOf("nope"), null)
  assert.equal(modelData.thinkingLevelLabelOf(undefined), null)
})

test("model page: get_settings parsing (default model / default thinking / hideThinkingBlock / compaction / per-model levels)", () => {
  const empty = modelData.modelSettingsOf(undefined)
  assert.deepEqual(empty, {
    defaultModel: null,
    defaultProvider: null,
    defaultThinkingLevel: null,
    showThinking: true,
    reserveTokens: null,
    keepRecentTokens: null,
    modelThinkingLevels: {},
  })

  const view = modelData.modelSettingsOf({
    settings: {
      defaultModel: "step-5-preview",
      defaultProvider: "stepfun",
      defaultThinkingLevel: "max",
      hideThinkingBlock: true,
      modelThinkingLevels: { "stepfun/step-5-preview": "max", "stepfun/step-3.7-flash": "high", "stepfun/bad": "nope" },
      compaction: { reserveTokens: 16384, keepRecentTokens: 20000 },
    },
  })
  assert.equal(view.defaultModel, "step-5-preview")
  assert.equal(view.defaultProvider, "stepfun")
  assert.equal(view.defaultThinkingLevel, "Max")
  assert.equal(view.showThinking, false, "hideThinkingBlock=true → showThinking is false")
  assert.equal(view.reserveTokens, 16384)
  assert.equal(view.keepRecentTokens, 20000)
  assert.deepEqual(view.modelThinkingLevels, { "stepfun/step-5-preview": "Max", "stepfun/step-3.7-flash": "High" })

  // Also accepts a bare settings object; invalid types do not masquerade as valid values
  const bare = modelData.modelSettingsOf({ defaultThinkingLevel: "medium", compaction: { reserveTokens: -1 } })
  assert.equal(bare.defaultThinkingLevel, "Medium")
  assert.equal(bare.reserveTokens, null)
  assert.equal(bare.showThinking, true)
})

test("model page: provider cards (login state / endpoint / model availability / per-model thinking / unknown state)", () => {
  const providers = modelData.providerRowsOf(
    {
      providers: [
        { id: "stepfun", displayName: "StepFun", configured: true, authSource: "models_json_key" },
        { id: "anthropic", configured: false },
        { id: "ghost" },
      ],
    },
    {
      models: [
        { provider: "stepfun", id: "step-5-preview", baseUrl: "https://api.stepfun.com/v1/" },
        { provider: "stepfun", modelId: "step-3.7-flash", baseUrl: "https://api.stepfun.com/v1" },
        { provider: "anthropic", id: "claude-sonnet-4-5" },
        { provider: "extra", id: "mystery" },
      ],
      available: [{ provider: "stepfun", id: "step-5-preview" }],
    },
    { "stepfun/step-5-preview": "Max" },
  )

  assert.deepEqual(providers.map((provider) => provider.id), ["stepfun", "anthropic", "ghost", "extra"])
  assert.deepEqual(providers.map((provider) => provider.state), ["connected", "disconnected", "unknown", "unknown"])
  assert.equal(providers[0].name, "StepFun")
  assert.equal(providers[0].endpoint, "api.stepfun.com/v1", "endpoint strips protocol and trailing slash")
  assert.deepEqual(
    providers[0].models.map((model) => [model.label, model.thinking, model.enabled]),
    [
      ["step-5-preview", "Max", true],
      ["step-3.7-flash", null, false],
    ],
  )
  assert.equal(providers[1].name, "anthropic", "uses id when displayName is absent; never invents names")
  assert.equal(providers[1].endpoint, null)
  assert.equal(providers[3].name, "extra", "lists providers that only appear in the model list")
  assert.equal(providers[3].models[0].enabled, false, "when an available list is given, models missing from it are disabled")
  assert.equal(modelData.providerModelOverflowOf(providers[0]), 0)
  assert.equal(modelData.providerModelOverflowOf({ models: new Array(5).fill(null) }), 2)
  assert.equal(modelData.endpointLabelOf("api.stepfun.com/v1/"), "api.stepfun.com/v1")
  assert.equal(modelData.endpointLabelOf(""), null)

  // Older extensions omit the available field; do not falsely report models as unavailable
  const noAvailability = modelData.providerRowsOf(null, { models: [{ provider: "stepfun", id: "step-5-preview" }] })
  assert.equal(noAvailability[0].models[0].enabled, true)
  assert.equal(noAvailability[0].state, "unknown")

  // pi's built-in catalog has dozens of unconfigured providers: fold by default, keeping connected / unknown visible
  const catalog = ["own", "a", "b", "c", "d", "mystery"].map((id) => ({
    id,
    state: id === "own" ? "connected" : id === "mystery" ? "unknown" : "disconnected",
  }))
  const unconfigured = (provider) => provider.state === "disconnected"
  const fold = modelData.providerFoldOf(catalog, unconfigured)
  assert.deepEqual(fold.primary.map((provider) => provider.id), ["own", "mystery"])
  assert.deepEqual(fold.folded.map((provider) => provider.id), ["a", "b", "c", "d"])
  assert.equal(modelData.providerFoldOf(catalog.slice(0, 4), unconfigured).folded.length, 0, "do not fold when only a few are unconfigured")
  assert.equal(modelData.providerFoldOf(catalog.slice(1, 5), unconfigured).primary.length, 4, "list as-is when none are configured")
})

test("model page: numbers and compaction toggle (thousands separator / missing fields return null)", () => {
  assert.equal(modelData.tokenCountLabel(16384), "16,384")
  assert.equal(modelData.tokenCountLabel(20000), "20,000")
  assert.equal(modelData.tokenCountLabel(1234567), "1,234,567")
  assert.equal(modelData.tokenCountLabel(0), "0")
  assert.equal(modelData.tokenCountLabel(null), "—")
  assert.equal(modelData.autoCompactionOf({ autoCompactionEnabled: false }), false)
  assert.equal(modelData.autoCompactionOf({ autoCompactionEnabled: true }), true)
  assert.equal(modelData.autoCompactionOf({}), null)
  assert.equal(modelData.autoCompactionOf(null), null)
  assert.deepEqual(modelData.MODEL_COMPACTION_DEFAULTS, { reserveTokens: 16384, keepRecentTokens: 20000 })
  assert.deepEqual(
    modelData.MODEL_NEW_SESSION_MODES.map((mode) => [mode.value, mode.label]),
    [
      ["agent", "Agent"],
      ["ask", "Ask only"],
    ],
  )
  assert.equal(modelData.MODEL_NEW_SESSION_DEFAULT, "agent")
})

test("model page: design book §4 copy present item-by-item, no ◐ badges, refresh wired to real commands", () => {
  const source = stripComments(PAGES.model)
  assert.match(source, /data-settings-page="model"/)
  assert.match(source, /<SettingsPageTitle title=\{t\("Models & sessions"\)\} \/>/)

  const copy = [
    "Default model",
    "Default thinking level",
    "Show thinking",
    "Provider",
    "Add model",
    "Add provider",
    "Refresh model catalog",
    "Context compaction",
    "Automatically compact long conversations",
    "Reserve for replies",
    "Keep recent original text",
    "New session",
    "Default mode",
    "Automatically generate titles for new sessions",
  ]
  for (const text of copy) assert.ok(source.includes(text), `model page missing copy: ${text}`)
  assert.doesNotMatch(source, /official catalog|download from/i, "refresh only re-requests the list from pi, without claiming internet download")

  // The seven-level description under default thinking level references the shared constant (no duplicated copy)
  assert.match(source, /MODEL_THINKING_LEVELS_COPY/)
  assert.match(source, /MODEL_NEW_SESSION_MODES/)
  assert.match(source, /tokenBudgetPatch/)
  assert.match(source, /compactionEnabledPatch/)
  assert.match(MODEL_DATA_SOURCE, /Seven levels: Off \/ Minimal \/ Low \/ Medium \/ High \/ XHigh \/ Max/)

  // Writable items (default model / thinking / per-model enable & thinking / provider & model CRUD / compaction) are unlocked; two new-session options write local prefs.
  const bridge = (source.match(/status="bridge"/g) ?? []).length
  assert.equal(bridge, 0, `model page is fully unlocked, no ◐ badges should remain (found ${bridge})`)
  assert.doesNotMatch(source, /<SettingsRow key=\{model\.key\} title=\{<span style=\{MONO\}>\{model\.label\}<\/span>\} status="bridge">/, "model rows no longer show bridge badges")
  assert.match(source, /<SettingsRow key=\{model\.key\} title=\{<span style=\{MONO\}>\{model\.label\}<\/span>\}>/, "model rows mount per-model controls and edit/delete actions")
  assert.match(source, /ProviderConfigModal/, "model page mounts provider add/edit modal")
  assert.match(source, /ModelConfigModal/, "model page mounts model add/edit modal")
  assert.doesNotMatch(source, /status="reserved"/, "compaction token budgets are now writable and no longer reserved")
  assert.match(source, /useSettingsDocument/)
  assert.match(source, /useSettingsWriter/)
  assert.match(source, /defaultModelPatch/)
  assert.match(source, /defaultThinkingLevelPatch/)
  assert.match(source, /hideThinkingBlockPatch/)
  assert.match(source, /act\.setPref\("newSessionMode"/)
  assert.match(source, /act\.setPref\("newSessionAutoTitle"/)
  assert.doesNotMatch(source, /localStorage/, "page must not read/write storage directly")

  // Refresh model catalog: actually re-sends get_available_models; loading / error / ready=false all have states
  const refreshRow = source.match(/Refresh model catalog[\s\S]{0,260}?\/>/)?.[0] ?? ""
  assert.match(refreshRow, /reloadAllCatalog/, "refresh button must trigger full catalog reload")
  assert.match(source, /modelsQuery\.reload\(\)/, "full catalog reload must re-send modelsQuery")
  assert.doesNotMatch(refreshRow, /status="reserved"/, "refresh is no longer reserved")
  assert.match(refreshRow, /disabled=\{!refreshReady \|\| modelsLoading\}/, "disabled when not ready / device offline / loading")
  assert.match(source, /setLastModels\(\{ key: targetKey, data: modelsQuery\.data \}\)/, "successful response snapshots the current target")
  assert.match(source, /lastModelsData/, "fall back to snapshot during loading / error")
  assert.match(source, /still showing the last retrieved list/, "preserve old data and show hint on failure")
  assert.match(source, /Reading model list/, "loading state shows reading copy")

  // Real commands (Appendix A): get_settings goes through useSettingsDocument; still reads provider / model catalog.
  for (const command of ["get_provider_auth", "get_available_models"]) {
    assert.ok(source.includes(command), `model page is missing ${command}`)
  }
  assert.match(source, /useSettingsDocument/)
  assert.match(source, /settings_set|useSettingsWriter/)
  assert.match(source, /settingsCommandsReady/)
  assert.doesNotMatch(source, /set_active_tools|set_model|set_thinking_level/, "model page does not write active session model / tools")
  assert.match(source, /SettingsStatusDot/)
  assert.match(source, /SettingsSwitch/)
  assert.match(source, /SettingsRadioGroup/)
  assert.doesNotMatch(source, /SettingsPlaceholder/, "placeholder component should be retired")
})

/* ------------------------------------------------------------------ */
/* §5 Approval & execution                                            */
/* ------------------------------------------------------------------ */

test("approval page: brief and permission policy copy from design book §5 (no reserved placeholders)", () => {
  assert.match(approvalData.APPROVAL_BRIEF, /pi doesn't have Codex-style permission levels/)
  assert.doesNotMatch(approvalData.APPROVAL_BRIEF, /design placeholder|reserved/i)
  assert.match(approvalData.APPROVAL_BRIEF, /tool_call permission gate and project trust/)

  assert.deepEqual(
    approvalData.APPROVAL_ASK_OPTIONS.map((option) => [option.label, option.description]),
    [
      ["Ask every time", "Ask for confirmation before commands and tool calls"],
      ["Auto-approve allowlisted commands", "Run allowlisted commands directly; ask about all others"],
      ["Never ask", "Run everything directly"],
    ],
  )
  assert.equal(approvalData.APPROVAL_ASK_OPTIONS[2].note, "High risk; only recommended in a trusted environment")
  assert.equal(approvalData.APPROVAL_ASK_DEFAULT, "ask")

  assert.deepEqual(
    approvalData.APPROVAL_TRUST_OPTIONS.map((option) => option.label),
    ["Ask before opening a new project", "Always trust", "Never trust"],
  )
  assert.equal(approvalData.APPROVAL_TRUST_NOTE, "Project-level configurations, extensions, and MCP servers are loaded only after being trusted.")

  assert.deepEqual(
    approvalData.APPROVAL_SCOPE_OPTIONS.map((option) => [option.label, option.description]),
    [
      ["Read-only", "Can read but not make changes"],
      ["Can edit within workspace", "Can edit files in the current workspace"],
      ["Full access", "Can modify any file on the device"],
    ],
  )
  assert.equal(approvalData.APPROVAL_SCOPE_OPTIONS[2].note, "Must be unlocked below first")
  assert.equal(approvalData.APPROVAL_SCOPE_DEFAULT, "workspace")
  assert.equal(approvalData.APPROVAL_UNLOCK_LABEL, "Allow “Full Access” and “Never Ask”")
  assert.equal(approvalData.APPROVAL_UNLOCK_DESCRIPTION, "When enabled, the high-risk levels in the two groups above become selectable, to prevent accidental activation")
  assert.deepEqual([...approvalData.APPROVAL_ALLOWLIST], ["git status", "cat *", "npm run test"])
  assert.equal(approvalData.APPROVAL_ALLOWLIST_NOTE, "Commands on the list are automatically approved according to the policy above, and are still recorded in the session.")
  assert.match(approvalData.APPROVAL_TOOLS_NOTE, /apply only to the current session/)
  assert.match(approvalData.APPROVAL_TOOLS_NOTE, /Disabled tools aren't passed to the model; this is separate from “What it can access” above\./)
})

test("approval page: project trust is read-only (get_state.projectTrusted); never guesses missing fields", () => {
  assert.equal(approvalData.projectTrustOf({ projectTrusted: true }), "trusted")
  assert.equal(approvalData.projectTrustOf({ projectTrusted: false }), "untrusted")
  assert.equal(approvalData.projectTrustOf({}), "unknown")
  assert.equal(approvalData.projectTrustOf(null), "unknown")
  assert.equal(approvalData.projectTrustOf("trusted"), "unknown")
  assert.deepEqual(approvalData.APPROVAL_TRUST_STATE_LABELS, { trusted: "Trusted", untrusted: "Untrusted", unknown: "Unknown" })
  assert.equal(approvalData.APPROVAL_TRUST_DEFAULT, "ask")
})

test("approval page: available tools map to real tool names; toggling changes only that item (keeps extra tools)", () => {
  const registry = [
    { name: "read" },
    { name: "bash" },
    { name: "edit" },
    { name: "write" },
    { name: "grep" },
    { name: "find" },
    { name: "ls" },
    { name: "codemode" },
    { name: "tool_search" },
    { name: "extension_tool" },
  ]
  const view = approvalData.approvalToolRowsOf({ tools: ["read", "bash", "extension_tool"] }, { tools: registry })
  assert.deepEqual(
    view.rows.map((row) => [row.label, row.toolName, row.enabled]),
    [
      ["Read file", "read", true],
      ["Run command", "bash", true],
      ["Edit file", "edit", false],
      ["Write file", "write", false],
      ["Search files", "grep", false],
      ["File list", "ls", false],
      ["Script tools", "codemode", false],
      ["Tool search", "tool_search", false],
    ],
  )
  assert.equal(view.rows[6].mono, true)
  assert.equal(view.rows[6].note, "Off by default")
  assert.equal(view.rows[7].note, "Off by default")
  assert.deepEqual(view.enabled, ["read", "bash", "extension_tool"], "tools outside the 8 design rows are preserved")

  // Only add/remove the toggled item: extension_tool / find stay untouched
  assert.deepEqual(approvalData.toggledToolSet(view.enabled, "edit", true), ["read", "bash", "extension_tool", "edit"])
  assert.deepEqual(approvalData.toggledToolSet(view.enabled, "read", false), ["bash", "extension_tool"])
  assert.deepEqual(approvalData.toggledToolSet(view.enabled, "read", true), view.enabled, "already-enabled tool is not duplicated")

  // Tools missing from registry: row is unavailable without substituting another tool
  const partial = approvalData.approvalToolRowsOf({ tools: ["read"] }, { tools: [{ name: "read" }] })
  assert.deepEqual(partial.rows[0], {
    id: "read",
    label: "Read file",
    toolName: "read",
    displayName: "read",
    available: true,
    enabled: true,
    mono: false,
    note: null,
  })
  assert.equal(partial.rows[1].available, false)
  assert.equal(partial.rows[1].toolName, null)
  assert.equal(partial.rows[1].displayName, "bash", "unregistered tool keeps the design spec name (never substituted)")
  assert.equal(partial.rows[1].enabled, false)
  assert.equal(partial.rows[6].displayName, "codemode", "Script tools codemode holds even when offline")

  // set_active_tools response (distinguish missing array vs empty array)
  assert.deepEqual(approvalData.toolsFromResponse({ tools: ["read", "edit"] }, ["read"]), ["read", "edit"])
  assert.deepEqual(approvalData.toolsFromResponse({ tools: [] }, ["read"]), [], "empty array = all disabled, which is valid")
  assert.deepEqual(approvalData.toolsFromResponse({}, ["read", "bash"]), ["read", "bash"])
})

test("approval page: five groups + available tools present item-by-item, no reserved placeholders / ● live write bridge", () => {
  const source = stripComments(PAGES.approval)
  assert.match(source, /data-settings-page="approval"/)
  assert.match(source, /<SettingsPageTitle[\s\S]*?title=\{t\("Approval & execution"\)\}/)

  assert.match(source, /tooltip=\{t\("Enforce execution boundaries through the extended tool_call permission gate and project trust/, "approval page explanation lives in the title tooltip")
  assert.doesNotMatch(source, /role="note"/, "approval page removed redundant top/bottom note blocks")
  for (const label of ["When to ask", "Project trust", "What can it access?", "High-risk unlock", "Auto-approve command list", "Available tools"]) {
    assert.ok(source.includes(label), `approval page missing group: ${label}`)
  }
  for (const copy of ["Add command", "Off by default"]) {
    assert.ok(source.includes(copy) || APPROVAL_DATA_SOURCE.includes(copy), `approval page missing copy: ${copy}`)
  }
  assert.match(source, /Enable browser identity in “Devices”/, "identity hint should point to the Devices page")
  assert.doesNotMatch(source, /Enable browser identity in “General”/)
  assert.doesNotMatch(source, /Allow internet|Web search|status="reserved"/, "removed dead sandbox reserved switches")
  assert.match(source, /APPROVAL_ASK_OPTIONS/)
  assert.match(source, /APPROVAL_TRUST_OPTIONS/)
  assert.match(source, /APPROVAL_SCOPE_OPTIONS/)
  assert.match(source, /approvalAllowlist/)
  assert.match(source, /APPROVAL_TOOLS_NOTE/)
  assert.match(source, /APPROVAL_TRUST_NOTE/)

  assert.equal((source.match(/status="reserved"/g) ?? []).length, 0)
  // Default project trust uses settings_set; current project state stays read-only; ask/scope/unlock/allowlist use local prefs & set_approval_policy.
  assert.match(source, /useSettingsWriter/)
  assert.match(source, /defaultProjectTrustPatch/)
  assert.match(source, /effectiveProjectTrustOf/)
  assert.doesNotMatch(source, /APPROVAL_TRUST_DEFAULT/, "never treat the default value as the host's live value")

  // ● Available tools wired to real capabilities: two reads, one write, save immediately (no Save button)
  for (const command of ["get_active_tools", "get_all_tools", "get_state"]) {
    assert.ok(source.includes(command), `approval page is missing ${command}`)
  }
  assert.match(source, /set_active_tools/)
  assert.match(source, /toggledToolSet/)
  assert.match(source, /toolsFromResponse/)
  assert.match(source, /act\.notify/)
  assert.doesNotMatch(source, /save button|Cancel<\/button>|Confirm<\/button>/i)
  assert.doesNotMatch(source, /localStorage/, "page must not read/write storage directly")
  assert.match(source, /validateAllowlistCommand/)
  assert.match(source, /approvalAllowlist/)

  // Add command and allowlist are wired for read/write
  assert.match(source, /<SettingsActionRow[\s\S]*?title=\{t\("Add command"\)\}/)
  assert.doesNotMatch(source, /SettingsPlaceholder/)
})

/* ------------------------------------------------------------------ */
/* §3 General: enhanced checks                                        */
/* ------------------------------------------------------------------ */

test("general page: design book §3 copy complete, ○ immediate local prefs, ● live relay (dead mic & fake switch removed)", () => {
  const source = stripComments(PAGES.general)
  for (const copy of [
    "Startup and navigation",
    "Open on launch",
    "Last session",
    "New session page",
    "Keep search box visible in sidebar",
    "Interface language",
    "Sending and sessions",
    "Send messages",
    "Enter to send",
    "Ctrl + Enter to send",
    "Automatically scroll to bottom while generating",
    "Automatically archive completed sessions",
    "Never",
    "After 7 days",
    "After 30 days",
    "Steering message delivery",
    "Follow-up message delivery",
    "Automatically resize images before sending",
    "Voice input",
    "Speech-to-text",
    "Dictation shortcut",
    "Relay server",
    "Connection status",
    "Server address",
    "Connection diagnostics",
    "Pair again",
  ]) {
    assert.ok(source.includes(copy), `general page missing copy: ${copy}`)
  }

  // ○ Local items: write preferences immediately (setPref) and persist via hooks
  assert.ok((source.match(/act\.setPref\(/g) ?? []).length >= 8, "local items should write preferences immediately")
  assert.match(source, /useSettingsLocalState|prefs\./)
  assert.doesNotMatch(source, /localStorage/, "page must not access storage directly; persistence lives in SettingsContext")

  // Removed meaningless microphone hardware picker and permanently disabled auto-reconnect fake switch
  assert.doesNotMatch(source, /micDevice|enumerateDevices|microphone|auto-reconnect/i)

  // Connection diagnostics wired to real get_host_diag; three device settings go through settings_set.
  assert.equal((source.match(/status="bridge"/g) ?? []).length, 0)
  assert.match(source, /get_host_diag/)
  assert.match(source, /useSettingsDocument/)
  assert.match(source, /useSettingsWriter/)
  assert.match(source, /steeringModePatch/)
  assert.match(source, /followUpModePatch/)
  assert.match(source, /autoResizeImagesPatch/)
  assert.match(source, /relay\.authed/)
  assert.match(source, /act\.openPairing/)
  assert.match(source, /serverDisplayName/)
  assert.doesNotMatch(source, /SettingsPlaceholder/)
})

/* ------------------------------------------------------------------ */
/* Shared invariants across all three pages                           */
/* ------------------------------------------------------------------ */

test("shared invariants: scoped, no literal colors, no overlay leftovers, correct page ids", () => {
  for (const [page, source] of Object.entries(PAGES)) {
    const clean = stripComments(source)
    assert.match(clean, new RegExp(`data-settings-page="${page}"`), `${page} missing page marker`)
    assert.deepEqual(clean.match(COLOR_RE) ?? [], [], `${page} must not hardcode colors (use --st-* only)`)
    assert.doesNotMatch(clean, /from "\.\.\/\.\.\/settings\//, `${page} should not bypass barrel`)
    assert.doesNotMatch(clean, /SettingsPlaceholder/, `${page} still uses placeholder component`)
    assert.match(clean, /useSettings\(\)/, `${page} must read host capabilities from settings context`)
    assert.match(clean, /<SettingsGroup|<ApprovalGroup/, `${page} must use grouped card layout`)
  }
  // Approval page only writes its own policy prefs; model page only writes the two "New session" local prefs (rest go via settings_set / model config bridge)
  const modelPrefMatches = [...stripComments(PAGES.model).matchAll(/act\.setPref\("([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(
    modelPrefMatches.filter((k) => k !== "newSessionMode" && k !== "newSessionAutoTitle"),
    [],
    "model page should not write setPref keys other than new-session local preferences",
  )
  const approvalPrefMatches = [...stripComments(PAGES.approval).matchAll(/act\.setPref\("([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(
    approvalPrefMatches.filter(
      (k) =>
        k !== "approvalUseAllowlist" &&
        k !== "approvalScope" &&
        k !== "approvalUnlockHighRisk" &&
        k !== "approvalAllowlist",
    ),
    [],
    "approval page should not write setPref keys other than gate / scope / high-risk unlock / allowlist policy",
  )
})

test("centralized copy constants: model / approval design copy lives in testable data modules", () => {
  assert.match(MODEL_DATA_SOURCE, /MODEL_THINKING_LEVELS_COPY/)
  assert.match(MODEL_DATA_SOURCE, /MODEL_COMPACTION_DEFAULTS/)
  assert.match(MODEL_DATA_SOURCE, /MODEL_PROVIDER_MODEL_LIMIT = 3/)
  assert.match(APPROVAL_DATA_SOURCE, /APPROVAL_BRIEF/)
  assert.match(APPROVAL_DATA_SOURCE, /APPROVAL_TOOL_SPECS/)
  assert.doesNotMatch(MODEL_DATA_SOURCE, COLOR_RE)
  assert.doesNotMatch(APPROVAL_DATA_SOURCE, COLOR_RE)
})

/* ------------------------------------------------------------------ */
/* §3 General · Conversation group (three Q&A switches in settings)   */
/* ------------------------------------------------------------------ */

// The conversation trio used to exist only in the composer settings popover
// and variant-private pages; the shared settings now surface them on the
// general page (the one page allowed to write local preferences).

const settingsView = await import("../ui/src/pi/model/settingsView.ts")
const prefsModel = await import("../ui/src/pi/model/prefs.ts")

test("general page Conversation group: three switches and approval tiers present, matching popover copy verbatim", () => {
  const source = stripComments(PAGES.general)
  for (const copy of [
    "Conversation",
    "Allow the agent to ask me questions",
    "Allow the model to use the ask_user tool to ask the current webpage a single-choice, multiple-choice, or free-text question.",
    "Answer confirmation prompts on your computer from the web",
    "Forward confirmation dialogs shown in the device terminal to the webpage for a response; when disabled, confirmation is only possible in the device terminal.",
    "Tool execution approval gate",
    "Pause and request your approval before running controlled tools; this is independent of forwarding terminal confirmation dialogs.",
    "Which tools should the approval gate ask about?",
    "When “Ask only about listed tools” is selected, the specific tool list is managed by the device-side extension configuration.",
    "Ask only about high-risk actions",
    "Ask about all non-read-only actions",
    "Ask only about allowlisted tools",
  ]) {
    assert.ok(source.includes(copy), `general page Conversation group missing copy: ${copy}`)
  }
})

test("general page Conversation group: shares read/write path (cShared) with popover, never touches storage keys directly", () => {
  const source = stripComments(PAGES.general)
  assert.match(source, /from "@\/pi\/containers\/cShared"/)
  assert.match(source, /useSettingsPrefs\(p\)/)
  assert.match(source, /usePrefsWriter\(p\)/)
  assert.match(source, /checked=\{conversation\.askUser\}/)
  assert.match(source, /checked=\{conversation\.dialogRemote\}/)
  assert.match(source, /checked=\{conversation\.approvalGate\}/)
  assert.match(source, /value=\{conversation\.approvalGateTier\}/)
  assert.match(source, /writeConversation\(\{ askUser: checked \}\)/)
  assert.match(source, /writeConversation\(\{ dialogRemote: checked \}\)/)
  assert.match(source, /writeConversation\(\{ approvalGate: checked \}\)/)
  assert.match(source, /writeConversation\(\{ approvalGateTier: value \}\)/)
  // No direct storage access and no second set of defaults on the page.
  assert.doesNotMatch(source, /pi_remote_pi_prefs|pi_remote_style/, "page must not read preference keys directly; read/write goes through cShared")
})

test("conversation trio: defaults do not drift (ask on / web answer on / gate off / high-risk only), legacy keys win", () => {
  const view = settingsView.settingsPrefsOf(prefsModel.DEFAULT_PI_PREFS, {}, "steer")
  assert.equal(view.askUser, true)
  assert.equal(view.approvalGate, false)
  assert.equal(view.approvalGateTier, "high-risk")
  assert.equal(view.dialogRemote, true)
  // The legacy key is what useRelay actually reads when sending the switches,
  // so a stored legacy value wins over the new-key value.
  const overridden = settingsView.settingsPrefsOf(prefsModel.DEFAULT_PI_PREFS, { askUserEnabled: false, dialogRemoteAnswer: false }, "steer")
  assert.equal(overridden.askUser, false)
  assert.equal(overridden.dialogRemote, false)
})

test("conversation trio: dual-writes both PiPrefs and legacy keys, matching popover output shape", () => {
  assert.deepEqual(settingsView.settingsWritesOf({ askUser: false }), [
    { kind: "pref", key: "askUserEnabled", value: false },
    { kind: "legacy", patch: { askUserEnabled: false } },
  ])
  assert.deepEqual(settingsView.settingsWritesOf({ dialogRemote: true }), [
    { kind: "pref", key: "dialogRemoteAnswer", value: true },
    { kind: "legacy", patch: { dialogRemoteAnswer: true } },
  ])
  assert.deepEqual(settingsView.settingsWritesOf({ approvalGate: true }), [
    { kind: "pref", key: "approvalGateEnabled", value: true },
    { kind: "legacy", patch: { approvalGateEnabled: true } },
  ])
  assert.deepEqual(settingsView.settingsWritesOf({ approvalGateTier: "list" }), [
    { kind: "pref", key: "approvalGateTier", value: "list" },
    { kind: "legacy", patch: { approvalGateTier: "list" } },
  ])
})
