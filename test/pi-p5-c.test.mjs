// P5 lane c (p5-lane-c, PLAN 5.5): view models for composer / menus / dialogs / settings (ui/src/pi/model/*),
// composerFactsOf (relay/composerFacts.ts), and live fixture projections plus container source contracts.
import test, { describe } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { composerFactsOf, lazyCountsOnline } from "../ui/src/relay/composerFacts.ts"
import { deriveComposer } from "../ui/src/chat/composerMachine.ts"
import { linkView } from "../ui/src/relay/presence.ts"
import { contextReadout } from "../ui/src/relay/contextUsage.ts"
import { parseResourceCommands } from "../ui/src/chat/slashParse.ts"
import { attentionItemsOf } from "../ui/src/relay/attention.ts"
import { composerBlockOf } from "../ui/src/pi/model/composerButton.ts"
import { queueSectionsOf, trayItemsOf } from "../ui/src/pi/model/tray.ts"
import { changesOfSession } from "../ui/src/pi/model/changes.ts"
import { composerViewOf, deliveryOf, PI_OVERLIMIT_NOTE, thisDeviceLabelOf } from "../ui/src/pi/model/composerView.ts"
import { contextWindowLabel, modelExplainerOf, modelPillName, modelRowsOf, thinkingLevelZh, thinkingSegmentsOf, modelContextWindowOf } from "../ui/src/pi/model/models.ts"
import { PI_SLASH_DESC_OVERRIDE, slashBrowseGroupsOf, slashBuiltinRows, slashResourceOf, slashResourceRow } from "../ui/src/pi/model/slashMenu.ts"
import { SLASH_BUILTINS_COPY } from "../ui/src/pi/model/slashBuiltins.ts"
import {
  bytesLabel,
  exportViewOf,
  forkMessagesOf,
  INSPECT_PAGES,
  jsonTextOf,
  sameToolSet,
  sessionStateRowsOf,
  settingsOf,
  systemPromptChars,
  systemPromptViewOf,
  toolRowsOf,
  treeDataOf,
  treeJumpNotice,
  usageStatsOf,
} from "../ui/src/pi/model/dialogsData.ts"
import { folderForDevice, newSessionDefaultsOf, offlineReasonOf, recentFoldersOf, sessionCountsOf, startingText } from "../ui/src/pi/model/newSession.ts"
import { settingsPrefsOf, settingsWritesOf } from "../ui/src/pi/model/settingsView.ts"
import { DEFAULT_PI_PREFS } from "../ui/src/pi/model/prefs.ts"
import { PALETTE_RECENT, PI_PALETTE_COMMANDS, paletteOfflineReasonOf, paletteSessionsOf } from "../ui/src/pi/model/palette.ts"
import { formatHostDiag, HOST_DIAG_EMPTY_TEXT, hostDiagSectionsOf, hostDiagUnavailableOf, hostDiagViewOf, normalizeHostDiag } from "../ui/src/pi/model/hostDiag.ts"
import { PROMPT_RECALL_IDLE, promptHistoryKey, promptRecallAfterDraft, promptRecallStep } from "../ui/src/pi/model/promptRecall.ts"
import { liveRelayOf } from "../ui/src/pi/dev/fixtures/derive.ts"
import { MOCK_NOW } from "../ui/src/pi/dev/fixtures/types.ts"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8")
/** Strip block and line comments. */
const code = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
const LIVE = path.join(ROOT, "ui/src/pi/dev/fixtures/live")
async function load(id) {
  const fx = (await import(pathToFileURL(path.join(LIVE, `${id}.ts`)).href)).default
  return { fx, relay: liveRelayOf(fx) }
}
const FACTS = {
  draft: "",
  authed: true,
  browserOnline: true,
  roomId: "r-1",
  online: true,
  deviceMode: true,
  selectedDevice: { name: "MacBook Pro", online: true },
  lazySession: null,
  busy: false,
  sendMode: "auto",
  sending: false,
  failurePulse: false,
  lastFailure: null,
  pendingImages: 0,
  pendingFiles: 0,
}
const stateOf = (patch) => deriveComposer(composerFactsOf({ ...FACTS, ...patch })).state

/* ---------------- composerFactsOf (unloaded session) ---------------- */

describe("composerFactsOf: shared composer facts for useRelay and fixtures", () => {
  test("online / draft -> S0 / S1; busy + draft -> S4; no selected room stays online", () => {
    assert.equal(stateOf({}), "S0")
    assert.equal(stateOf({ draft: "hi" }), "S1")
    assert.equal(stateOf({ draft: "hi", busy: true }), "S4")
    assert.equal(composerFactsOf({ ...FACTS, roomId: "", online: false }).online, true)
  })
  test("lazySession matching current room with online device counts as online -> S1 (lazySend, skips outbox)", () => {
    const lazy = { roomId: "s7", online: false, lazySession: { id: "s7" }, draft: "Canary one host first" }
    assert.equal(lazyCountsOnline({ ...FACTS, ...lazy }), true)
    assert.equal(stateOf(lazy), "S1")
    assert.equal(deriveComposer(composerFactsOf({ ...FACTS, ...lazy })).sendKind, "send")
  })
  test("lazySession with offline device -> S5; mismatched roomId does not count as online", () => {
    assert.equal(stateOf({ roomId: "s7", online: false, lazySession: { id: "s7" }, draft: "x", selectedDevice: { name: "ThinkPad", online: false } }), "S5")
    assert.equal(lazyCountsOnline({ ...FACTS, roomId: "s8", lazySession: { id: "s7" } }), false)
    assert.equal(stateOf({ roomId: "s8", online: false, lazySession: { id: "s7" }, draft: "x" }), "S5")
  })
  test("offline browser or unauthenticated -> S5; deviceName and attachment counts pass through", () => {
    assert.equal(stateOf({ browserOnline: false, draft: "x" }), "S5")
    assert.equal(stateOf({ authed: false, draft: "x" }), "S5")
    const facts = composerFactsOf({ ...FACTS, pendingImages: 2, pendingFiles: 1 })
    assert.deepEqual(facts.attachments, { count: 2 })
    assert.equal(facts.deviceName, "MacBook Pro")
    assert.equal(facts.pendingFiles, 1)
    assert.equal(composerFactsOf({ ...FACTS, deviceMode: false }).deviceOnline, undefined)
  })
})

/* ---------------- composerViewOf (placeholder, reason, status row) ---------------- */

const OK = { kind: "ok" }
const view = (patch) => composerViewOf({ state: "S0", blockedBy: null, link: OK, device: { name: "MacBook Pro", online: true }, loaded: true, busy: false, ...patch })

describe("composerViewOf: four short placeholders + status row reasons (D14)", () => {
  test("default: Continue asking… · device · branch", () => {
    const v = view({ branch: "main" })
    assert.equal(v.placeholder, "Continue asking…")
    assert.deepEqual(v.status, { device: "MacBook Pro", branch: "main" })
  })
  test("disconnected: Queue when ready + Server disconnected · messages will be queued", () => {
    const v = view({ link: { kind: "reconnecting" }, branch: "main" })
    assert.equal(v.placeholder, "Queue when ready")
    assert.equal(v.status.note, "Server disconnected · messages will be queued")
    assert.equal(v.status.tone, "warn")
    assert.equal(v.status.live, false)
    assert.equal(v.status.device, "MacBook Pro")
  })
  test("device offline: <device> disconnected · will send when online (omits duplicate device/branch)", () => {
    const v = view({ device: { name: "ThinkPad", online: false }, branch: "main" })
    assert.equal(v.placeholder, "Queue when ready")
    assert.equal(v.status.note, "ThinkPad disconnected · will send when online")
    assert.equal(v.status.device, undefined)
    assert.equal(v.status.branch, undefined)
  })
  test("unloaded: Load when sending + <device> · Not loaded; will load when you send the first message", () => {
    const v = view({ loaded: false })
    assert.equal(v.placeholder, "Load when sending")
    assert.equal(v.status.note, "MacBook Pro · Not loaded; will load when you send the first message")
    assert.equal(v.status.tone, "default")
  })
  test("blocked by approval: Input disabled + Answer the question above first; S7 revoked shows revoked reason", () => {
    const v = view({ state: "S3", blockedBy: "approval", busy: true, branch: "main" })
    assert.equal(v.placeholder, "Input disabled")
    assert.equal(v.status.note, "Answer the question above first")
    assert.equal(v.status.delivery, undefined)
    assert.equal(v.status.running, undefined)
    assert.equal(v.status.branch, "main", "keeps device · branch")
    assert.equal(view({ state: "S7", blockReason: "revoked" }).status.note, "This device has been revoked · Re-pair it in Settings")
  })
  test("shows delivery picker while running (auto / steer -> steer, follow_up -> follow_up)", () => {
    assert.equal(view({ busy: true, sendMode: "auto" }).status.delivery, "steer")
    assert.equal(view({ busy: true, sendMode: "follow_up" }).status.delivery, "follow_up")
    assert.equal(view({}).status.delivery, undefined)
    assert.equal(deliveryOf("steer"), "steer")
  })
  test("context percent shown only when trusted; overLimit in red; extra passed through; slowAck shows Sending…", () => {
    assert.deepEqual(view({ context: contextReadout({ tokens: 150000, contextWindow: 200000 }) }).status.context, { percent: 75, trusted: true })
    assert.equal(view({ context: contextReadout({ tokens: 61800 }) }).status.context, undefined)
    assert.equal(view({ overLimit: true }).status.note, PI_OVERLIMIT_NOTE)
    assert.equal(view({ overLimit: true }).status.tone, "error")
    assert.deepEqual(view({ extra: [" lint ok ", "", "tests 12/12"] }).status.extra, ["lint ok", "tests 12/12"])
    assert.equal(view({ state: "S2", slowAck: true }).status.note, "Sending…")
  })
})

/* ---------------- Model menu (G12 costNoteOf, thinking levels) ---------------- */

describe("models: get_available_models / thinking levels -> menu", () => {
  test("model-menu fixture preserves reply order, marks unconfigured & current, spec and cost note", async () => {
    const { relay } = await load("model-menu")
    const rows = modelRowsOf(await relay.runCommand("get_available_models"), relay)
    assert.deepEqual(rows.map((r) => r.name), ["Claude Sonnet 4.5", "Claude Opus 4.1", "GPT-5", "Gemini 2.5 Pro", "DeepSeek V3.1", "Qwen3 Coder"])
    assert.deepEqual(rows.filter((r) => r.current).map((r) => r.key), ["anthropic/claude-sonnet-4-5"])
    assert.deepEqual(rows.filter((r) => r.unconfigured).map((r) => r.key), ["qwen/qwen3-coder"])
    assert.deepEqual(rows.map((r) => r.spec), ["200k · Image sending supported", "200k · Image sending supported", "400k · Image sending supported", "1M · Image sending supported", "128k", "262k"])
    assert.equal(rows.find((r) => r.modelId === "gemini-2.5-pro").costNote, "Input over 200k is priced at Double per unit")
    assert.equal(rows.filter((r) => r.costNote).length, 1, "models without tiers have no cost note")
    const segments = thinkingSegmentsOf(await relay.runCommand("get_available_thinking_levels"))
    assert.deepEqual(segments.map((s) => s.label), ["Off", "Minimal", "Low", "Medium", "High"])
    assert.equal(modelPillName(relay), "Sonnet 4.5")
  })
  test("explainer card: title, context window, cost note, provider/modelId; omits cost when absent", () => {
    const row = { key: "google/gemini-2.5-pro", provider: "google", modelId: "gemini-2.5-pro", name: "Gemini 2.5 Pro", spec: "1M", costNote: "Input over 200k is priced at Double per unit" }
    assert.deepEqual(modelExplainerOf(row, 1000000), { title: "Gemini 2.5 Pro", tagline: [], context: "Context window 1M", cost: ["Input over 200k is priced at Double per unit"], version: ["google/gemini-2.5-pro"] })
    assert.equal(modelExplainerOf({ ...row, costNote: undefined }, null).cost, undefined)
    assert.equal(modelContextWindowOf({ models: [{ provider: "google", id: "gemini-2.5-pro", contextWindow: 1000000 }] }, "google/gemini-2.5-pro"), 1000000)
  })
  test("F-R3: configured models come first, unconfigured follow (preserving reply order in each)", () => {
    const models = [{ provider: "x", id: "u1" }, { provider: "s", id: "a" }, { provider: "x", id: "u2" }, { provider: "s", id: "b" }]
    const rows = modelRowsOf({ models, available: [models[1], models[3]] }, { modelMeta: { provider: "s", modelId: "b" } })
    assert.deepEqual(rows.map((r) => [r.key, !!r.unconfigured, !!r.current]), [["s/a", false, false], ["s/b", false, true], ["x/u1", true, false], ["x/u2", true, false]])
  })
  test("single table / malformed entries / name-matched current model / unknown thinking level passthrough", () => {
    const rows = modelRowsOf({ available: [{ provider: "a", id: "m1", name: "M1" }, { provider: 3 }, { provider: "a" }] }, { model: "M1" })
    assert.deepEqual(rows.map((r) => [r.key, !!r.current, !!r.unconfigured]), [["a/m1", true, false]])
    assert.equal(thinkingLevelZh("ultra"), "ultra")
    assert.equal(contextWindowLabel(1048576), "1.05M")
    assert.equal(modelPillName({ model: "" }), null)
  })
})

/* ---------------- Slash menu ---------------- */

describe("slashMenu: Common / Built-in / Local resources", () => {
  test("built-in list matches chat/slashCommands.ts COMMANDS (19 entries)", async () => {
    const { COMMANDS } = await import("../ui/src/chat/slashCommands.ts")
    assert.equal(COMMANDS.length, 19)
    assert.deepEqual(SLASH_BUILTINS_COPY, COMMANDS.map(({ key, name, desc }) => ({ key, name, desc })))
    assert.deepEqual(SLASH_BUILTINS_COPY.map((r) => r.key), ["model", "thinking", "name", "compact", "regenerate", "session", "copy", "settings", "system", "follow", "new", "resume", "fork", "clone", "tree", "stats", "usage", "tools", "commands"])
  })

  test("slash-menu fixture omits Common without local counts; formats resource rows; overrides /commands desc", async () => {
    const { relay } = await load("slash-menu")
    const resources = parseResourceCommands(await relay.runCommand("get_commands"))
    const groups = slashBrowseGroupsOf(slashBuiltinRows(SLASH_BUILTINS_COPY), resources, [])
    assert.deepEqual(groups.map((g) => g.title), ["Built-in", "Local resources"])
    assert.equal(groups[0].rows.length, 19)
    assert.equal(groups[0].rows.find((r) => r.key === "commands").desc, PI_SLASH_DESC_OVERRIDE.commands)
    assert.deepEqual(groups[1].rows.map((r) => `${r.name} ${r.desc}`), [
      "/review-pr Execute · Templates · Review changes against the team checklist",
      "/release-notes Execute · Skills · Draft release notes from commit history",
    ])
    assert.equal(slashResourceOf(resources, "resource:review-pr").name, "review-pr")
    assert.equal(slashResourceOf(resources, "compact"), null)
  })
  test("with counts, Common group leads and deduplicates from Built-in", () => {
    const groups = slashBrowseGroupsOf(slashBuiltinRows(SLASH_BUILTINS_COPY), [], ["/compact", "/model", "/fork"])
    assert.deepEqual(groups.map((g) => [g.title, g.rows.length]), [["Common", 3], ["Built-in", 16]])
    assert.deepEqual(groups[0].rows.map((r) => r.name), ["/compact", "/model", "/fork"])
    assert.equal(slashResourceRow({ name: "x", description: "", source: "weird", executable: false }).desc, "Not executable · weird")
  })
})

/* ---------------- Tray / queue panel (fixture) ---------------- */

describe("tray and queue panel: lane c fixture", () => {
  test("queue-panel: Tasks 2/4 -> Queued 2 -> Terminal 1; two panel sections", async () => {
    const { relay } = await load("queue-panel")
    const tray = trayItemsOf({
      taskList: relay.taskList,
      remoteQueue: relay.remoteQueue.items,
      localQueue: relay.queue,
      outbox: relay.outbox,
      terminals: relay.terminalItems,
      changes: changesOfSession(relay.transcript.items),
      linkOk: true,
      deviceOnline: true,
    })
    assert.deepEqual(tray.map((t) => t.label), ["Tasks 2/4", "Queued 2", "Terminal 1"])
    const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, relay.outbox, true, true)
    assert.deepEqual(sections.map((s) => s.title), ["Sent from web", "Queued in terminal · Read-only"])
  })
  test("offline with outbox: first section 'Pending on this page · waiting to reconnect', pill 'Queued N · Reconnecting'", async () => {
    const { fx } = await load("queue-panel")
    const relay = liveRelayOf({ ...fx, outbox: [{ cid: "c-1", text: "Leave shell.css untouched", status: "queued" }, { cid: "c-2", text: "Add tests", status: "failed" }] })
    const sections = queueSectionsOf(relay.remoteQueue.items, relay.queue, relay.outbox, false, true)
    assert.equal(sections[0].title, "Pending on this page · waiting to reconnect")
    assert.deepEqual(sections[0].items.map((i) => i.status), ["queued", "failed"])
    const tray = trayItemsOf({ remoteQueue: relay.remoteQueue.items, localQueue: relay.queue, outbox: relay.outbox, linkOk: false, deviceOnline: true })
    assert.equal(tray.find((t) => t.kind === "queue").label, "Queued 3 · Review 1 · Reconnecting")
  })
  test("approval-waiting: S3 + blockedBy approval -> Input disabled, Answer the question above first, stop button", async () => {
    const { fx, relay } = await load("approval-waiting")
    assert.equal(relay.composer.state, "S3")
    const block = composerBlockOf(relay.composer.state, "approval")
    assert.equal(block.button.variant, "stop")
    assert.equal(block.readOnly, true)
    const v = composerViewOf({
      state: relay.composer.state,
      blockedBy: "approval",
      link: linkView(relay, fx.now),
      device: { name: relay.selectedDevice.name, online: relay.selectedDevice.online },
      loaded: true,
      busy: relay.busy,
      sendMode: relay.sendMode,
    })
    assert.equal(v.placeholder, "Input disabled")
    assert.equal(v.status.note, "Answer the question above first")
    assert.equal(v.status.tone, "warn")
  })
})

describe("composerViewOf: status row device segment shows platform label (This Mac / This PC / This Linux)", () => {
  test("thisDeviceLabelOf handles normalized and legacy platform names; unknown/missing returns null", () => {
    assert.equal(thisDeviceLabelOf("macos"), "This Mac")
    assert.equal(thisDeviceLabelOf("darwin"), "This Mac")
    assert.equal(thisDeviceLabelOf("windows"), "This PC")
    assert.equal(thisDeviceLabelOf("win32"), "This PC")
    assert.equal(thisDeviceLabelOf("linux"), "This Linux")
    assert.equal(thisDeviceLabelOf(" Darwin "), "This Mac")
    assert.equal(thisDeviceLabelOf("freebsd"), null)
    assert.equal(thisDeviceLabelOf(""), null)
    assert.equal(thisDeviceLabelOf(null), null)
    assert.equal(thisDeviceLabelOf(undefined), null)
  })
  test("known platform renders fixed English label instead of device name", () => {
    assert.deepEqual(view({ device: { name: "UI Test Mac B", online: true, platform: "darwin" }, branch: "main" }).status, { device: "This Mac", branch: "main" })
    assert.equal(view({ device: { name: "Desktop PC", online: true, platform: "windows" } }).status.device, "This PC")
    assert.equal(view({ device: { name: "dev-box", online: true, platform: "linux" } }).status.device, "This Linux")
  })
  test("unknown or missing platform falls back to concrete device name", () => {
    assert.equal(view({ device: { name: "MacBook Pro", online: true, platform: "freebsd" } }).status.device, "MacBook Pro")
    assert.equal(view({ branch: "main" }).status.device, "MacBook Pro")
  })
})

/* ---------------- Dialog data parsers ---------------- */

describe("dialogsData: dialog family (G03-G18)", () => {
  test("usageStatsOf parses dialog-usage fixture (48 = 8 + 20 + 20); missing field returns null", async () => {
    const { relay } = await load("dialog-usage")
    assert.deepEqual(usageStatsOf(await relay.runCommand("get_session_stats")), { userMessages: 8, assistantMessages: 20, toolCalls: 20, toolResults: 20, totalMessages: 48 })
    assert.equal(usageStatsOf({ userMessages: 1 }), null)
    assert.equal(usageStatsOf(null), null)
  })
  test("sessionStateRowsOf maps get_state to key/value rows; non-object returns empty runtime", () => {
    const rows = Object.fromEntries(sessionStateRowsOf({ sessionName: "a", model: { name: "Claude Sonnet 4.5" }, messageCount: 1200, isStreaming: true, hasUI: false, mode: "rpc" }))
    assert.equal(rows["Model"], "Claude Sonnet 4.5")
    assert.equal(rows["Message count"], (1200).toLocaleString("en-US"))
    assert.equal(rows["Runtime"], "Generating output")
    assert.equal(rows["mode · hasUI"], "rpc · Without UI")
    assert.equal(Object.fromEntries(sessionStateRowsOf(null))["Runtime"], "")
  })
  test("systemPromptViewOf handles full, truncated (uses chars), unsupported, and null", () => {
    assert.equal(systemPromptChars(systemPromptViewOf({ prompt: "abcd" })), 4)
    const cut = systemPromptViewOf({ prompt: "abc", truncated: true, chars: 9000 })
    assert.equal(systemPromptChars(cut), 9000)
    assert.deepEqual(systemPromptViewOf({ supported: false }), { kind: "reason", text: "Reading system prompts is not supported in the current session" })
    assert.deepEqual(systemPromptViewOf(null), { kind: "reason", text: "No system prompt returned" })
  })
  test("toolRowsOf merges full list and enabled list; null full list marks fallback", () => {
    const v = toolRowsOf({ tools: ["read", "extra"] }, { tools: [{ name: "read", description: "Read  a   file" }, "bash"] })
    assert.deepEqual(v.rows, [{ name: "read", description: "Read a file" }, { name: "bash" }, { name: "extra" }])
    assert.deepEqual(v.enabled, ["read", "extra"])
    assert.equal(v.fallback, false)
    assert.equal(toolRowsOf({ tools: ["read"] }, null).fallback, true)
    assert.equal(sameToolSet(["a", "b"], ["b", "a"]), true)
    assert.equal(sameToolSet(["a"], ["a", "b"]), false)
  })
  test("fork / export / tree / settings / inspect helpers", () => {
    assert.deepEqual(forkMessagesOf({ messages: [{ entryId: "e1", text: "a\n  b" }, { text: "no id" }] }), [{ id: "e1", text: "a b" }])
    assert.deepEqual(exportViewOf({ text: "x", truncated: true, chars: 10, bytes: 3 }), { text: "x", truncated: true, chars: 10, bytes: 3 })
    assert.equal(bytesLabel(512 * 1024), "512 KB")
    assert.deepEqual(treeDataOf({ tree: [], leafId: 7 }), { tree: [], leafId: "7" })
    assert.equal(treeJumpNotice({ summary: true }, true), "Summarized the branch you left and jumped to the selected node")
    assert.equal(treeJumpNotice({ noop: true }, false), "Jumped to the selected node")
    assert.deepEqual(settingsOf({ settings: { a: 1 } }), { a: 1 })
    assert.equal(jsonTextOf({ s: "x".repeat(200_001) }).clipped, true)
    assert.equal(INSPECT_PAGES.length, 9)
    assert.equal(INSPECT_PAGES.some(page => page.command === "get_provider_auth"), false)
  })
})

/* ---------------- New session, settings, display options, command palette ---------------- */

describe("new session: preselected device & folder (M-04), recent folders, starting text", () => {
  test("new-session fixture picks MacBook Pro + dotfiles (idle allowlist dir)", async () => {
    const { relay } = await load("new-session")
    const pick = newSessionDefaultsOf({ devices: relay.devices, rooms: relay.rooms, sessionsByDevice: relay.sessionsByDevice, selectedDeviceId: relay.selectedDeviceId })
    assert.deepEqual(pick, { deviceId: "d-mbp", folder: "/Users/dev/code/dotfiles" })
    const mbp = relay.devices.find((d) => d.id === "d-mbp")
    assert.deepEqual(recentFoldersOf(relay.sessionsByDevice["d-mbp"], mbp.projects), ["/Users/dev/code/pi-remote", "/Users/dev/code/notes-app"])
    assert.deepEqual(sessionCountsOf(relay.sessionsByDevice, relay.devices), { "d-mbp": 13, "d-studio": 3, "d-win": 1 })
  })
  test("offline selected device falls back to most recent online device and allowed folder", async () => {
    const { relay } = await load("new-session")
    const pick = newSessionDefaultsOf({ devices: relay.devices, rooms: relay.rooms, sessionsByDevice: relay.sessionsByDevice, selectedDeviceId: "d-win" })
    assert.notEqual(pick.deviceId, "d-win")
    const studio = relay.devices.find((d) => d.id === "d-studio")
    assert.equal(folderForDevice(studio, "/Users/dev/code/pi-remote"), "/Users/dev/work/billing-service")
    assert.equal(folderForDevice(studio, "/Users/dev/work/infra"), "/Users/dev/work/infra")
    assert.equal(startingText("MacBook Pro", MOCK_NOW - 12_400, MOCK_NOW), "Starting pi on MacBook Pro… 12s")
    assert.equal(startingText("MacBook Pro", MOCK_NOW, MOCK_NOW), "Starting pi on MacBook Pro…")
    assert.equal(offlineReasonOf("ThinkPad"), "ThinkPad not connected · Go online to create a session")
  })
})

describe("settings / display options: pref read/write rules", () => {
  test("reads theme/density/grouping from new prefs; sound/dialogRemote/sendNow from legacy; delivery from sendMode", () => {
    const p = settingsPrefsOf(DEFAULT_PI_PREFS, { completionSound: true, dialogRemoteAnswer: true, queueSend: "steer" }, "follow_up")
    assert.deepEqual(p, {
      ui: "cursor",
      theme: "system",
      fontSize: "standard",
      density: "balanced",
      busyDelivery: "follow_up",
      sendNow: "after_tool",
      dialogRemote: true,
      // No stored value in either store -> the ask_user default is ON
      // (fix wave 2026-10-30, ruling D); the approval gate stays OFF.
      askUser: true,
      approvalGate: false,
      approvalGateTier: "high-risk",
      sound: true,
      grouping: "device",
    })
    assert.equal(settingsPrefsOf(DEFAULT_PI_PREFS, {}, "auto").busyDelivery, "steer")
    // G1/G2 switches mirror dialogRemote: legacy key wins when present, else new pref.
    const g = settingsPrefsOf({ ...DEFAULT_PI_PREFS, askUserEnabled: false, approvalGateTier: "list" }, { askUserEnabled: true, approvalGateEnabled: true }, "auto")
    assert.equal(g.askUser, true, "legacy askUserEnabled overrides new pref")
    assert.equal(g.approvalGate, true)
    assert.equal(g.approvalGateTier, "list", "missing legacy tier falls back to new pref")
  })
  test("writes sound/dialogRemote/askUser/approvalGate to both stores; sendNow legacy-only; dead keys write nothing", () => {
    assert.deepEqual(settingsWritesOf({ sound: true }), [
      { kind: "pref", key: "completionSound", value: true },
      { kind: "legacy", patch: { completionSound: true } },
    ])
    assert.deepEqual(settingsWritesOf({ sendNow: "after_tool" }), [{ kind: "legacy", patch: { queueSend: "steer" } }])
    assert.deepEqual(settingsWritesOf({ busyDelivery: "follow_up" }), [
      { kind: "pref", key: "delivery", value: "follow_up" },
      { kind: "sendMode", value: "follow_up" },
    ])
    // The deviceFilter pref was removed: a patch carrying the dead key writes nothing.
    assert.deepEqual(settingsWritesOf({ deviceFilter: "all" }), [])
    assert.deepEqual(settingsWritesOf({ fontSize: "large" }), [])
    assert.deepEqual(settingsWritesOf({ dialogRemote: false }).map((w) => w.kind), ["pref", "legacy"])
    assert.deepEqual(settingsWritesOf({ askUser: true }), [
      { kind: "pref", key: "askUserEnabled", value: true },
      { kind: "legacy", patch: { askUserEnabled: true } },
    ])
    assert.deepEqual(settingsWritesOf({ approvalGate: true, approvalGateTier: "list" }), [
      { kind: "pref", key: "approvalGateEnabled", value: true },
      { kind: "legacy", patch: { approvalGateEnabled: true } },
      { kind: "pref", key: "approvalGateTier", value: "list" },
      { kind: "legacy", patch: { approvalGateTier: "list" } },
    ])
  })
})

describe("command palette: command list, recent sessions, offline reasons", () => {
  test("command-palette fixture lists r-s1 (current), r-s2, r-s3, r-s4 grouped as device/folder with real attention markers", async () => {
    const { relay } = await load("command-palette")
    const attention = attentionItemsOf({
      currentRoomId: relay.roomId,
      rooms: relay.rooms,
      dialogs: relay.dialogs,
      uiPrompt: relay.uiPrompt,
      turnEnd: relay.turnEnd,
      roomTurnEnds: relay.roomTurnEnds,
      selectedDevice: relay.selectedDevice,
    })
    const sessions = paletteSessionsOf({ devices: relay.devices, rooms: relay.rooms, sessionsByDevice: relay.sessionsByDevice, attention, currentRoomId: relay.roomId })
    const top = sessions.slice(0, PALETTE_RECENT)
    assert.deepEqual(top.map((s) => s.id), ["r-s1", "r-s2", "r-s3", "r-s4"])
    assert.deepEqual(top.map((s) => s.group), ["MacBook Pro/pi-remote", "MacBook Pro/pi-remote", "MacBook Pro/pi-remote", "MacBook Pro/pi-remote"])
    assert.deepEqual(top.map((s) => s.marker), ["idle", "running", "idle", "unread"])
    assert.equal(sessions.length, 17)
    assert.deepEqual(PI_PALETTE_COMMANDS.map((c) => c.key), ["new", "sidebar", "pane", "compact", "regenerate", "tree", "usage", "inspect", "settings"])
  })
  test("offline reasons cover server down, no session, unloaded session, and device offline", () => {
    const ok = { authed: true, browserOnline: true, roomId: "r", online: true, loaded: true, deviceName: "MacBook Pro" }
    assert.equal(paletteOfflineReasonOf(ok), null)
    assert.equal(paletteOfflineReasonOf({ ...ok, browserOnline: false }), "Server not connected · Session commands temporarily unavailable")
    assert.equal(paletteOfflineReasonOf({ ...ok, roomId: "" }), "Select a session first · Session commands must be used within a session")
    assert.equal(paletteOfflineReasonOf({ ...ok, loaded: false }), "Session not loaded · Session commands are available after sending the first message")
    assert.equal(paletteOfflineReasonOf({ ...ok, online: false }), "MacBook Pro not connected · Session commands temporarily unavailable")
  })
})

/* ---------------- Source contracts ---------------- */

describe("lane c container source contracts", () => {
  const C_CONTAINERS = ["ComposerContainer", "NewSessionContainer", "CommandPaletteContainer", "DialogsContainer", "DisplayOptionsContainer"]
  test("lane c containers no longer reference PiStub or dev gallery mocks", () => {
    for (const name of C_CONTAINERS) {
      const src = read(`ui/src/pi/containers/${name}.tsx`)
      assert.ok(!/PiStub|from "\.\/stub"/.test(code(src)), `${name} still uses stub`)
      assert.ok(!/pi\/dev\/|MOCK_/.test(src), `${name} imports dev gallery`)
    }
    for (const file of ["models", "slashMenu", "slashBuiltins", "composerView", "dialogsData", "newSession", "settingsView", "palette"]) {
      assert.ok(!/pi\/dev\/|MOCK_/.test(read(`ui/src/pi/model/${file}.ts`)), file)
    }
    assert.ok(!/pi\/dev\/|MOCK_/.test(read("ui/src/pi/containers/cShared.ts")), "cShared")
  })
  test("12 dialogs render PiDialog with matching dev screens", () => {
    const names = ["Regenerate", "Compact", "Fork", "Clone", "Tree", "Export", "HostSettings", "SystemPrompt", "Tools", "SessionState", "Inspect", "HostDiag"]
    const dev = fs.readdirSync(path.join(ROOT, "ui/src/pi/dev/screens/c/_dialogs")).filter((f) => !f.startsWith("_"))
    assert.equal(dev.length, names.length)
    for (const n of names) {
      const src = code(read(`ui/src/components/pi/composer/Pi${n}Dialog.tsx`))
      assert.match(src, /<PiDialog\b/, n)
      assert.ok(!/return null\s*}\s*$/.test(src.trim()), `${n} is still a stub`)
    }
  })
  test("useRelay and fixture composer both go through composerFactsOf", () => {
    assert.match(code(read("ui/src/relay/useRelay.ts")), /composerFactsOf\(\{/)
    assert.match(code(read("ui/src/pi/dev/fixtures/derive.ts")), /composerFactsOf\(\{/)
  })
  test("sound / dialogRemote switches also persist to legacy key", () => {
    assert.match(code(read("ui/src/pi/containers/cShared.ts")), /saveLegacyStyle\(w\.patch\)/)
  })
})

describe("legacy pi_remote_style key (model/legacyStyle.ts)", () => {
  test("reads defaults on empty/bad JSON and merges writes without clobbering unrelated fields", async () => {
    const { LEGACY_STYLE_DEFAULTS, LEGACY_STYLE_KEY, legacyStyleOf, legacyStyleWrite } = await import("../ui/src/pi/model/legacyStyle.ts")
    assert.equal(LEGACY_STYLE_KEY, "pi_remote_style")
    assert.deepEqual({ ...LEGACY_STYLE_DEFAULTS }, { completionSound: false, dialogRemoteAnswer: true, queueSend: "interrupt" })
    for (const raw of [null, "{", "[]", JSON.stringify({ completionSound: "yes", dialogRemoteAnswer: 1, queueSend: "later" })]) {
      assert.deepEqual(legacyStyleOf(raw), { ...LEGACY_STYLE_DEFAULTS }, String(raw))
    }
    const full = JSON.stringify({ completionSound: true, dialogRemoteAnswer: false, queueSend: "steer", theme: "forest", chrome: "current" })
    assert.deepEqual(legacyStyleOf(full), { completionSound: true, dialogRemoteAnswer: false, queueSend: "steer" })
    const merged = legacyStyleWrite(full, { completionSound: false, queueSend: "interrupt" })
    assert.deepEqual(legacyStyleOf(merged), { completionSound: false, dialogRemoteAnswer: false, queueSend: "interrupt" })
    assert.equal(JSON.parse(merged).theme, "forest", "preserves unrelated fields")
    assert.equal(JSON.parse(merged).chrome, "current")
    assert.equal(legacyStyleOf(legacyStyleWrite(null, { completionSound: true })).completionSound, true)
  })
  test("G1/G2 switches share the legacy key without clobbering the original three fields", async () => {
    const { ASK_GATE_DEFAULTS, askGatePrefsOf, legacyStyleOf, legacyStyleWrite } = await import("../ui/src/pi/model/legacyStyle.ts")
    assert.deepEqual({ ...ASK_GATE_DEFAULTS }, { askUserEnabled: true, approvalGateEnabled: false, approvalGateTier: "high-risk" })
    for (const raw of [null, "{", "[]", JSON.stringify({ askUserEnabled: "yes", approvalGateTier: "bogus" })]) {
      assert.deepEqual(askGatePrefsOf(raw), { ...ASK_GATE_DEFAULTS }, String(raw))
    }
    const full = JSON.stringify({ completionSound: true, askUserEnabled: true, approvalGateEnabled: true, approvalGateTier: "all-non-readonly" })
    assert.deepEqual(askGatePrefsOf(full), { askUserEnabled: true, approvalGateEnabled: true, approvalGateTier: "all-non-readonly" })
    const merged = legacyStyleWrite(full, { approvalGateTier: "list" })
    assert.deepEqual(askGatePrefsOf(merged), { askUserEnabled: true, approvalGateEnabled: true, approvalGateTier: "list" })
    assert.equal(legacyStyleOf(merged).completionSound, true, "writing G1/G2 preserves original three fields")
    assert.deepEqual(askGatePrefsOf(legacyStyleWrite(merged, { completionSound: false })), { askUserEnabled: true, approvalGateEnabled: true, approvalGateTier: "list" }, "writing original three preserves G1/G2")
  })
})
/* ---------------- P5 round 2 ---------------- */
const coded = (code, message = code) => Object.assign(new Error(message), { code })

describe("host diagnostics (P5-R1-1; Settings > Devices > Diagnostics)", () => {
  test("c/settings fixture renders 4 sections, redacts token in logTail, and formats copy allowlist", async () => {
    const { relay } = await load("settings")
    const data = await relay.runDeviceCommand("d-mbp", "get_host_diag")
    const view = hostDiagViewOf({ unavailable: null, phase: "ready", data })
    assert.equal(view.kind, "ready")
    assert.equal(view.refreshing, false)
    assert.equal(view.note, null)
    const s = hostDiagSectionsOf(view.diag)
    assert.deepEqual(s.version, [
      ["Pi", "1.3.0"],
      ["Node", "v22.18.0"],
      ["Extensions", "4.0.0"],
      ["Platform", "darwin · arm64"],
    ])
    assert.deepEqual(
      s.attach.map(([k]) => k),
      ["Status", "Device ID", "Popup capture"],
    )
    assert.equal(s.attach[0][1], "Connected")
    assert.equal(s.attach[1][1], "d-mbp")
    assert.equal(s.attach[2][1], "Normal (popup content visible) · Captured 12 · Open 0")
    assert.doesNotMatch(formatHostDiag(view.diag), /expires/i)
    const legacy = hostDiagSectionsOf({ ...view.diag, attach: { ...view.diag.attach, expiresAt: MOCK_NOW + 60000 } })
    assert.equal(legacy.attach[1][0], "Expires")
    assert.match(legacy.attach[1][1], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, "old hosts still report local timestamps")
    assert.equal(s.errors.length, 1)
    assert.equal(s.errors[0].code, "timeout")
    assert.equal(s.errors[0].iso, new Date(MOCK_NOW - 40 * 60_000).toISOString())
    assert.match(s.logTail, /token=\[redacted\]/)
    assert.doesNotMatch(s.logTail, /fixture-local-token/)
    const copy = formatHostDiag(view.diag)
    assert.match(copy, /^Pi-Remote host diagnostics/)
    assert.match(copy, /Pi: 1\.3\.0/)
    assert.doesNotMatch(copy, /fixture-local-token/)
  })

  test("four states: offline / loading / unsupported / error", async () => {
    const { relay } = await load("settings")
    const device = (id) => relay.devices.find((d) => d.id === id) ?? null
    const ok = { authed: true, browserOnline: true }
    const off = hostDiagUnavailableOf({ ...ok, device: device("d-win") })
    assert.equal(off, "ThinkPad not connected: open the attach window on this computer first, then read diagnostics.")
    assert.deepEqual(hostDiagViewOf({ unavailable: off, phase: "idle" }), { kind: "offline", text: off })
    assert.equal(hostDiagUnavailableOf({ ...ok, authed: false, device: device("d-mbp") }), "Server not connected: connect before reading host diagnostics.")
    assert.equal(hostDiagUnavailableOf({ ...ok, browserOnline: false, device: device("d-mbp") }), "Server not connected: connect before reading host diagnostics.")
    assert.equal(hostDiagUnavailableOf({ ...ok, device: null }), "This device is no longer in the roster (it may have been revoked).")
    assert.equal(hostDiagUnavailableOf({ ...ok, device: device("d-mbp") }), null)
    assert.equal(hostDiagUnavailableOf({ ...ok, device: device("d-studio") }), null)
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "loading" }), { kind: "loading" })
    const studio = await relay.runDeviceCommand("d-studio", "get_host_diag").then(
      () => null,
      (e) => e,
    )
    assert.equal(studio?.code, "unknown_command")
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "error", error: studio }), { kind: "unsupported", text: "The current Pi extension doesn't have the get_host_diag command yet; update the extension and try again." })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "error", error: coded("unsupported", "get_host_diag is not supported in this mode.") }), {
      kind: "unsupported",
      text: "get_host_diag is not supported in this mode.",
    })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "ready", data: {} }), { kind: "unsupported", text: HOST_DIAG_EMPTY_TEXT })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "ready", data: undefined }), { kind: "unsupported", text: HOST_DIAG_EMPTY_TEXT })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "error", error: coded("timeout") }), { kind: "error", text: "No response from this device: please try again", code: "timeout" })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "error", error: coded("device_offline") }), { kind: "offline", text: "Device not connected: open the attach window on your computer first." })
  })

  test("refresh keeps last good result while loading or on transient error; unsupported and offline win", () => {
    const last = normalizeHostDiag({ piVersion: "1.3.0" })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "loading", last }), { kind: "ready", diag: last, refreshing: true, note: null })
    assert.deepEqual(hostDiagViewOf({ unavailable: null, phase: "error", error: coded("timeout"), last }), {
      kind: "ready",
      diag: last,
      refreshing: false,
      note: "Refresh failed: No response from this device: please try again; showing the results from the last successful read below.",
    })
    assert.equal(hostDiagViewOf({ unavailable: null, phase: "error", error: coded("unknown_command"), last }).kind, "unsupported", "unsupported beats stale result")
    assert.equal(hostDiagViewOf({ unavailable: "x", phase: "ready", data: { piVersion: "1" }, last }).kind, "offline")
  })

  test("missing fields display 'Not provided' without fabricating values", () => {
    const s = hostDiagSectionsOf(normalizeHostDiag({ arch: "arm64", attach: { active: false } }))
    assert.deepEqual(s.version, [
      ["Pi", "Not provided"],
      ["Node", "Not provided"],
      ["Extensions", "Not provided"],
      ["Platform", "Not provided · arm64"],
    ])
    assert.deepEqual(s.attach, [
      ["Status", "Not connected"],
      ["Device ID", "Not provided"],
      ["Popup capture", "Not provided"],
    ])
    assert.deepEqual(s.errors, [])
    assert.equal(s.logTail, "(empty)")
  })

  test("single implementation lives in pi/model/hostDiag.ts without dev mocks", () => {
    const model = read("ui/src/pi/model/hostDiag.ts")
    for (const name of ["normalizeHostDiag", "redactSecrets", "formatHostDiag", "hostDiagErrorText", "formatDiagTimestamp"]) {
      assert.match(model, new RegExp(`export function ${name}\\b`), name)
    }
    assert.ok(!/pi\/dev\/|MOCK_/.test(model))
  })

  test("wiring: DevicesPage opens hostDiag dialog with deviceId and container runs get_host_diag", () => {
    for (const file of ["ui/src/pi/settings/SettingsPage.tsx", "ui/src/pi/settings/mobile/MobileSettingsPage.tsx"]) {
      assert.match(code(read(file)), /openHostDiag: \(deviceId\) => openPiDialog\(p, \{ id: PI_UI_IDS\.hostDiag, arg: deviceId \}\)/, file)
    }
    for (const file of ["ui/src/pi/settings/pages/DevicesPage.tsx", "ui/src/pi/settings/mobile/pages/DevicesPage.tsx"]) {
      assert.match(code(read(file)), /act\.openHostDiag\(device\.id\)/, file)
    }
    assert.match(code(read("ui/src/pi/containers/SettingsRoute.tsx")), /<HostDiagContainer \{\.\.\.p\} \/>/)
    const container = code(read("ui/src/pi/containers/HostDiagContainer.tsx"))
    assert.match(container, /run\(deviceId, "get_host_diag"\)/)
    assert.match(container, /useHostDiag\(relay\.runDeviceCommand, unavailable \? null : deviceId\)/, "skips command when offline")
    assert.match(code(read("ui/src/pi/containers/DialogsContainer.tsx")), /<HostDiagContainer \{\.\.\.props\} \/>/)
    assert.match(code(read("ui/src/pi/containers/types.ts")), /hostDiag: "c:host-diag"/)
  })
})

describe("prompt history up/down (P5-R1-2; K04)", () => {
  const key = (direction, value, at = value.length, end = at) => ({ direction, value, selectionStart: at, selectionEnd: end })
  async function history() {
    const { relay } = await load("conversation")
    const items = relay.transcript.items
    const users = items.filter((i) => i.kind === "user").map((i) => i.text.trim())
    return { items, newest: users[users.length - 1], older: users[users.length - 2] }
  }

  test("conversation fixture: up cycles newest -> older, down returns to empty draft then releases", async () => {
    const { items, newest, older } = await history()
    assert.equal(newest, "On mobile, the input box jumps when the keyboard dismisses. Can you check the logic in useMobileViewport?")
    let step = promptRecallStep(PROMPT_RECALL_IDLE, items, key("older", "", 0))
    assert.equal(step.text, newest)
    assert.deepEqual(step.state, { index: 0, savedDraft: "", shown: newest })
    step = promptRecallStep(step.state, items, key("older", newest))
    assert.equal(step.text, older, "single-line recall intercepts regardless of caret position")
    step = promptRecallStep(step.state, items, key("newer", older, 0))
    assert.equal(step.text, newest)
    step = promptRecallStep(step.state, items, key("newer", newest))
    assert.equal(step.text, "")
    assert.deepEqual(step.state, PROMPT_RECALL_IDLE)
    assert.equal(promptRecallStep(step.state, items, key("newer", "", 0)), null, "down does not intercept when idle")
  })

  test("with draft: up intercepts only at offset 0 and restores original draft on return", async () => {
    const { items, newest } = await history()
    assert.equal(promptRecallStep(PROMPT_RECALL_IDLE, items, key("older", "draft")), null)
    const step = promptRecallStep(PROMPT_RECALL_IDLE, items, key("older", "draft", 0))
    assert.equal(step.text, newest)
    assert.equal(step.state.savedDraft, "draft")
    const back = promptRecallStep(step.state, items, key("newer", newest))
    assert.equal(back.text, "draft")
    assert.deepEqual(back.state, PROMPT_RECALL_IDLE)
  })

  test("multiline: up intercepts only at start, down only at end; stops at oldest", () => {
    const items = [
      { kind: "user", text: "line 1\nline 2" },
      { kind: "assistant", text: "ok" },
      { kind: "user", text: "latest" },
    ]
    const multi = "line 1\nline 2"
    let step = promptRecallStep(PROMPT_RECALL_IDLE, items, key("older", "", 0))
    step = promptRecallStep(step.state, items, key("older", "latest"))
    assert.equal(step.text, multi)
    const s = step.state
    assert.equal(promptRecallStep(s, items, key("older", multi, 4)), null, "mid-text up moves caret")
    assert.equal(promptRecallStep(s, items, key("older", multi, 0)), null, "already at oldest")
    assert.equal(promptRecallStep(s, items, key("newer", multi, 2)), null, "mid-text down moves caret")
    assert.equal(promptRecallStep(s, items, key("newer", multi)).text, "latest")
  })

  test("exits recall when draft changes; history key ignores assistant updates; empty history ignores up", async () => {
    const { items, newest } = await history()
    const s = promptRecallStep(PROMPT_RECALL_IDLE, items, key("older", "", 0)).state
    assert.deepEqual(promptRecallAfterDraft(s, newest), s)
    assert.deepEqual(promptRecallAfterDraft(s, `${newest}!`), PROMPT_RECALL_IDLE)
    assert.deepEqual(promptRecallAfterDraft(PROMPT_RECALL_IDLE, "anything"), PROMPT_RECALL_IDLE)
    const withReply = [...items, { kind: "assistant", text: "streaming update" }]
    assert.equal(promptHistoryKey(withReply), promptHistoryKey(items), "assistant streaming does not change history key")
    assert.notEqual(promptHistoryKey([...items, { kind: "user", text: "new message" }]), promptHistoryKey(items))
    assert.equal(promptRecallStep(PROMPT_RECALL_IDLE, [], key("older", "", 0)), null)
  })

  test("wiring: ComposerContainer passes onHistoryKey on desktop only after slash/@ assist and IME guard", () => {
    const container = code(read("ui/src/pi/containers/ComposerContainer.tsx"))
    assert.match(container, /onHistoryKey=\{phone \? undefined : recallPrompt\}/)
    assert.match(container, /promptRecallStep\(recall\.current, items, key\)/)
    assert.match(container, /\}, \[historyKey, roomId\]\)/, "resets recall when room or history changes")
    assert.match(code(read("ui/src/components/pi/composer/PiComposerDock.tsx")), /onHistoryKey=\{onHistoryKey\}/)
    const part = code(read("ui/src/components/pi/composer/PiFollowUpComposer.tsx"))
    const at = part.indexOf('(event.key === "ArrowUp" || event.key === "ArrowDown") && plain && !phone && onHistoryKey && !disabled && !blocked')
    assert.ok(at > 0, "desktop-only, unmodified, editable")
    assert.ok(part.indexOf("if (assist.onKeyDown(event)) return") < at, "slash/@ assist runs first")
    assert.ok(part.indexOf("event.nativeEvent.isComposing || event.keyCode === 229") < at, "skips during IME composition")
  })
})
