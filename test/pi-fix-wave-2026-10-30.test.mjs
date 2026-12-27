// Fix wave 2026-10-30 (web UI defects F1/F3/F4/F5/F7, A3-F2/F3, inbox
// surface). Pure functions are imported from
// the .ts sources directly; tsx/css surfaces use static source guards,
// matching the established test style in this repo.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8")

const newSession = await import("../ui/src/pi/model/newSession.ts")
const folderExistence = await import("../ui/src/pi/model/folderExistence.ts")
const folderBrowser = await import("../ui/src/pi/model/folderBrowser.ts")
const modelData = await import("../ui/src/pi/settings/pages/modelData.ts")
const mobileModel = await import("../ui/src/pi/settings/mobile/model.ts")
const tray = await import("../ui/src/pi/model/tray.ts")
const inboxView = await import("../ui/src/pi/model/inboxView.ts")
const prefsModel = await import("../ui/src/pi/model/prefs.ts")
const legacyStyle = await import("../ui/src/pi/model/legacyStyle.ts")

/* ------------------------------------------------------------------ F3 -- */

const device = { id: "dev1", online: true, platform: "linux", projects: ["/root/proj"], browseRoots: ["/root"], features: [] }
const sessions = [
  { cwd: "/root/deleted", updatedAt: 200 },
  { cwd: "/root/live", updatedAt: 100 },
]

test("F3: recentFoldersOf skips folders proven missing (normalized keys)", () => {
  assert.deepEqual(newSession.recentFoldersOf(sessions, device, 5), ["/root/deleted", "/root/live"])
  assert.deepEqual(newSession.recentFoldersOf(sessions, device, 5, new Set(["/root/deleted"])), ["/root/live"])
  // The exclusion set holds raw paths; matching follows the device platform (pathKeyOf):
  // trailing slashes never count, Linux is case-sensitive, macOS / Windows are not.
  assert.deepEqual(newSession.recentFoldersOf(sessions, device, 5, new Set(["/root/deleted/"])), ["/root/live"])
  assert.deepEqual(newSession.recentFoldersOf(sessions, device, 5, new Set(["/ROOT/Deleted/"])), ["/root/deleted", "/root/live"], "Linux: another case is another folder")
  assert.deepEqual(newSession.recentFoldersOf(sessions, { ...device, platform: "macos" }, 5, new Set(["/ROOT/Deleted/"])), ["/root/live"])
})

test("F3: newSessionDefaultsOf never preselects a deleted workspace", () => {
  const input = { devices: [device], rooms: [], sessionsByDevice: { dev1: sessions }, selectedDeviceId: "dev1" }
  assert.equal(newSession.newSessionDefaultsOf(input).folder, "/root/deleted", "baseline: most recent wins")
  assert.equal(newSession.newSessionDefaultsOf(input, new Set(["/root/deleted"])).folder, "/root/live")
  assert.equal(
    newSession.newSessionDefaultsOf(input, new Set(["/root/deleted", "/root/live"])).folder,
    "/root/proj",
    "all recents gone -> first surviving project",
  )
  assert.equal(
    newSession.newSessionDefaultsOf(input, new Set(["/root/deleted", "/root/live", "/root/proj"])).folder,
    "/root",
    "projects gone too -> first surviving browse root",
  )
})

test("F3: folderForDevice and knownFoldersOf honor the exclusion set", () => {
  assert.equal(newSession.folderForDevice(device, "/root/deleted"), "/root/deleted")
  assert.equal(newSession.folderForDevice(device, "/root/deleted", new Set(["/root/deleted"])), "/root/proj")
  const known = folderBrowser.knownFoldersOf(device, sessions, new Set(["/root/deleted"]))
  assert.ok(!known.includes("/root/deleted"))
  assert.ok(known.includes("/root/live"))
})

test("F3: probeFolderExistence -- only fs_not_found proves missing; null is never cached", async () => {
  let calls = 0
  const okDirs = async () => {
    calls += 1
    return { entries: [] }
  }
  assert.equal(await folderExistence.probeFolderExistence("dev-probe", "/p/live", okDirs), "exists")
  assert.equal(await folderExistence.probeFolderExistence("dev-probe", "/p/live", okDirs), "exists")
  assert.equal(calls, 1, "verdict is cached")

  const notFound = async () => {
    const error = new Error("nope")
    error.code = "fs_not_found"
    throw error
  }
  assert.equal(await folderExistence.probeFolderExistence("dev-probe", "/p/gone", notFound), "missing")
  assert.ok(folderExistence.missingFoldersOf("dev-probe").has("/p/gone"))

  let deniedCalls = 0
  const denied = async () => {
    deniedCalls += 1
    const error = new Error("denied")
    error.code = "fs_denied"
    throw error
  }
  assert.equal(await folderExistence.probeFolderExistence("dev-probe", "/p/shy", denied), null)
  assert.equal(await folderExistence.probeFolderExistence("dev-probe", "/p/shy", denied), null)
  assert.equal(deniedCalls, 2, "inconclusive answers are re-probed, never cached")
  assert.ok(!folderExistence.missingFoldersOf("dev-probe").has("/p/shy"))
})

test("F3: the new-session page snapshots known rooms so a room switch cannot steal the first prompt", () => {
  assert.match(read("ui/src/pi/containers/NewSessionContainer.tsx"), /knownRoomIds/)
})

/* ------------------------------------------------------------------ F1 -- */

test("F1: settings pages remember their own tab across shell remounts", async () => {
  const pages = await import("../ui/src/pi/settings/rememberPage.ts")
  pages.rememberSettingsPage("privacy")
  pages.rememberMobileSettingsPage("interaction")
  assert.equal(pages.getRememberedSettingsPage(), "privacy")
  assert.equal(pages.getRememberedMobileSettingsPage(), "interaction")
  pages.rememberMobileSettingsPage("unknown")
  assert.equal(pages.getRememberedMobileSettingsPage(), "index")
  assert.equal(pages.getRememberedSettingsPage(), "privacy")
  assert.match(read("ui/src/pi/settings/SettingsPage.tsx"), /rememberSettingsPage\(next\)/)
  const mobile = read("ui/src/pi/settings/mobile/MobileSettingsPage.tsx")
  assert.match(mobile, /rememberMobileSettingsPage\(next\)/)
  assert.ok(mobile.includes('page ?? initialPage ?? getRememberedMobileSettingsPage() ?? "index"'))
})

/* ------------------------------------------------------------------ F4 -- */

test("F4: the queue tray pill carries a tooltip that says what clicking does", () => {
  const items = tray.trayItemsOf({ remoteQueue: [{ status: "pending" }, { status: "pending" }], localQueue: null, outbox: [], linkOk: true, deviceOnline: true })
  const queue = items.find((item) => item.kind === "queue")
  assert.ok(queue)
  assert.equal(queue.title, "Queued messages — click to edit, cancel, or send now")
  assert.match(read("ui/src/components/pi/composer/PiTray.tsx"), /title=\{item\.title\}/)
})

test("F4: queued bubbles render queue actions", () => {
  const parts = read("ui/src/components/pi/conversation/PiTurnParts.tsx")
  assert.match(parts, /Queued/)
  assert.match(parts, /queueSendNow/)
  assert.match(parts, /queueCancel/)
  const transcript = read("ui/src/pi/containers/TranscriptContainer.tsx")
  assert.match(transcript, /queued: true/)
  assert.match(transcript, /sharedSendNowLock/)
})

/* ------------------------------------------------------------------ F5 -- */

test("F5: no fee display remains on any usage surface", () => {
  const dialog = read("ui/src/components/pi/composer/PiUsageDialog.tsx")
  assert.doesNotMatch(dialog, /label=\{__piT\(".*(Cost|Fee)/i)
  assert.doesNotMatch(dialog, /costByModel/)
  assert.match(dialog, /Cache hit/)
  assert.doesNotMatch(read("ui/src/components/pi/composer/PiComposerMenu.tsx"), /Usage and cost|Usage & cost/i)
  const infoCard = read("ui/src/components/pi/shell/PiSessionInfoCard.tsx")
  assert.doesNotMatch(infoCard, /"cost"/)
})

/* ------------------------------------------------------------------ F7 -- */

const providerRow = (id, name, configured, keys) => ({
  id,
  name,
  state: "ready",
  endpoint: null,
  configured,
  models: keys.map((key) => ({ key, provider: id, modelId: key.split("/")[1] ?? key, label: key.split("/")[1] ?? key, thinking: null, enabled: true })),
})

test("F7: defaultModelGroupsOf groups configured providers and excludes unconfigured providers except active currentKey", () => {
  const providers = [
    providerRow("stepfun", "StepFun", true, ["stepfun/a", "stepfun/b"]),
    providerRow("openai", "OpenAI", false, ["openai/c", "openai/d"]),
  ]
  const groups = modelData.defaultModelGroupsOf(providers, "stepfun/a")
  assert.deepEqual(groups.map((group) => group.label), ["StepFun"])
  assert.deepEqual(groups[0].options.map((option) => option.value), ["stepfun/a", "stepfun/b"])

  // Passing a stored currentKey under an unconfigured provider keeps ONLY that stored option.
  const storedUnconfigured = modelData.defaultModelGroupsOf(providers, "openai/c")
  assert.deepEqual(storedUnconfigured.map((group) => group.label), ["OpenAI (currently saved · credentials not configured)", "StepFun"])
  assert.deepEqual(storedUnconfigured[0].options.map((option) => option.value), ["openai/c"])
  assert.deepEqual(storedUnconfigured[1].options.map((option) => option.value), ["stepfun/a", "stepfun/b"])

  // configured === null (unknown) must NOT be marked as unconfigured
  const unknown = modelData.defaultModelGroupsOf([providerRow("x", "XProv", null, ["x/m"])], "")
  assert.equal(unknown[0].label, "XProv")
})

test("F7: a stored current model missing from the catalog stays selectable in its own group", () => {
  const groups = modelData.defaultModelGroupsOf([providerRow("stepfun", "StepFun", true, ["stepfun/a"])], "gone/model")
  assert.equal(groups[0].options[0].value, "gone/model")
  assert.deepEqual(groups[1].options.map((option) => option.value), ["stepfun/a"])
})

test("F7: mobile modelGroupsOf groups choices under their provider rows and skips unconfigured providers", () => {
  const choices = [
    { key: "stepfun/a", provider: "stepfun", modelId: "a", label: "a" },
    { key: "openai/c", provider: "openai", modelId: "c", label: "c" },
    { key: "stepfun/b", provider: "stepfun", modelId: "b", label: "b" },
  ]
  const providers = [
    { id: "stepfun", name: "StepFun", connected: true, configured: true, models: 2, authSource: null },
    { id: "openai", name: "OpenAI", connected: false, configured: false, models: 1, authSource: null },
  ]
  const groups = mobileModel.modelGroupsOf(choices, providers)
  assert.deepEqual(groups.map((group) => group.label), ["StepFun"])
  assert.deepEqual(groups[0].options.map((option) => option.value), ["stepfun/a", "stepfun/b"])
})

test("F7: both selects render optgroup headers", () => {
  assert.match(read("ui/src/pi/settings/ui.tsx"), /<optgroup/)
  assert.match(read("ui/src/pi/settings/mobile/atoms.tsx"), /role="group" aria-label=\{group\.label\}[\s\S]*sm-dropdown-group-label/)
})

/* ------------------------------------------------------------- A3-F2/F3 -- */

test("A3-F2: viewer management is unavailable until the current identity reconnects", () => {
  const relay = read("ui/src/relay/useRelay.ts")
  assert.match(relay, /Key login was rejected by the relay service\. Unable to read the viewer roster/)
  assert.match(relay, /await dataClient\.query\("viewers\.list", \{ \.\.\.viewerScope\(\)/)
  assert.match(relay, /dataClient\.retireViewerReads\(\)/)
  assert.match(relay, /viewerGrant\.mode !== "offline"/)
  assert.match(relay, /if \(!viewerCurrent\(\)\) throw new RelayError\("offline"/)
})

test("A3-F3: waiting-for-ACK copy is honest and the devices section re-reads on identity changes", () => {
  const logic = read("ui/src/pi/settings/pages/identityLogic.ts")
  assert.doesNotMatch(logic, /just keep connected and wait/i)
  assert.match(logic, /Bring a trusted computer.*online or restore a backup/)
  const source = read("ui/src/relay/useRelay.ts")
  assert.doesNotMatch(source, /ackAskAtRef/)
  assert.equal(source.split("contentKeyRequestFrame()").length - 1, 1, "one request per authenticated connection")
  assert.doesNotMatch(read("ui/src/relay/useRelayCrypto.ts"), /contentKeyRequestFrame/, "room changes cannot restart delivery")
  assert.match(read("ui/src/pi/settings/pages/IdentitySection.tsx"), /identitySignal/)
})

/* ------------------------------------------------------ inbox (item 10) -- */

const inboxEntry = (over) => ({ key: "k1", accountId: "default", roomId: "r1", deviceId: "d1", kind: "waiting", subkind: "ask", at: 1000, ...over })

test("inbox view model: groups in waiting/error/done order, empty groups dropped", () => {
  const groups = inboxView.inboxGroupsOf([
    inboxEntry({ key: "a", kind: "done", subkind: "turn" }),
    inboxEntry({ key: "b", kind: "waiting" }),
    inboxEntry({ key: "c", kind: "waiting", subkind: "prompt" }),
  ])
  assert.deepEqual(groups.map((group) => group.kind), ["waiting", "done"])
  assert.equal(groups[0].entries.length, 2)
  assert.equal(inboxView.inboxDetailOf(inboxEntry({})), "Waiting for your response")
  assert.equal(inboxView.inboxDetailOf(inboxEntry({ kind: "done", subkind: "turn" })), "Turn completed, not yet viewed")
})

test("inbox view model: only live answerable confirm dialogs can be answered in place", () => {
  const confirm = inboxEntry({ key: "dialog:d9", subkind: "dialog", dialogKind: "confirm", answerable: true })
  assert.deepEqual(inboxView.inboxConfirmAnswerOf(confirm), { dialogId: "d9", allowLabel: "Allow", denyLabel: "Deny" })
  assert.equal(inboxView.inboxConfirmAnswerOf(inboxEntry({ key: "dialog:d9", subkind: "dialog", dialogKind: "confirm", answerable: false })), null)
  assert.equal(inboxView.inboxConfirmAnswerOf(inboxEntry({ key: "dialog:d9", subkind: "dialog", dialogKind: "select", answerable: true })), null)
  assert.equal(inboxView.inboxConfirmAnswerOf(inboxEntry({})), null, "ask entries jump into the room -- the ledger has no payload")
})

test("item 10 (cross-stream): the UI ask_user defaults agree with the device-side gate (ON), explicit OFF honored", () => {
  // useRelay re-sends ask_user_switch from these prefs on every room entry;
  // an OFF fallback here would mask the device-side default-on fix.
  assert.equal(prefsModel.DEFAULT_PI_PREFS.askUserEnabled, true)
  assert.equal(legacyStyle.ASK_GATE_DEFAULTS.askUserEnabled, true)
  assert.equal(legacyStyle.askGatePrefsOf(null).askUserEnabled, true)
  assert.equal(legacyStyle.askGatePrefsOf("{}").askUserEnabled, true)
  // A stored explicit false still wins in both stores.
  assert.equal(legacyStyle.askGatePrefsOf(JSON.stringify({ askUserEnabled: false })).askUserEnabled, false)
  assert.equal(prefsModel.migratePiPrefs(JSON.stringify({ v: 1, askUserEnabled: false })).askUserEnabled, false)
  assert.equal(prefsModel.migratePiPrefs(null).askUserEnabled, true)
  // The approval gate is untouched: still default OFF.
  assert.equal(legacyStyle.ASK_GATE_DEFAULTS.approvalGateEnabled, false)
  assert.equal(prefsModel.DEFAULT_PI_PREFS.approvalGateEnabled, false)
})

/* --------------------------------------- post-wave micro-fix: identity -- */

test("identity ready state: re-register and forget actions are offered alongside export/import", () => {
  const section = read("ui/src/pi/settings/pages/IdentitySection.tsx")
  // Re-register reuses the enable/registration handler in both states.
  assert.match(section, /phase === "not-registered" \|\| phase === "ready" \? \([\s\S]*?Register again/)
  // Forget is offered in the ready state too, gated on the bridge capability.
  assert.match(section, /phase === "not-registered" \|\| phase === "waiting-ack" \|\| phase === "ready" \? \([\s\S]*?Forget local identity/)
  // Forgetting from any state still goes through the shared confirmation
  // panel, whose copy warns that an unbacked-up ACK copy is lost.
  assert.match(section, /data-settings-identity-panel="forget"[\s\S]*?history encrypted with it can no longer be decrypted[\s\S]*?Confirm forgetting local identity/)
})

test("inbox surface: desktop and phone route the inbox view and feed the sidebar row", () => {
  assert.match(read("ui/src/pi/containers/DesktopApp.tsx"), /<InboxContainer/)
  assert.match(read("ui/src/pi/containers/PhoneApp.tsx"), /<MobileInboxPage/)
  assert.match(read("ui/src/pi/containers/CursorUnifiedSidebar.tsx"), /useSessionSidebar/)
  assert.match(read("ui/src/pi/mobile/useMobileSidebarData.ts"), /useSessionSidebar/)
  assert.match(read("ui/src/pi/hooks/useSessionSidebar.ts"), /inboxCount: inbox\.length/)
})

test("one folder menu sort preserves scope, newest spelling and the five most recent entries", () => {
  const pc = {
    platform: "windows", projects: ["C:\\Fixed", "C:\\Work\\Gone"], browseRoots: ["C:\\Work"],
  }
  const sessions = [
    "C:\\Work\\gone\\", "C:\\Workspace\\other", "C:\\WORK\\ONE", "c:/work/one/",
    "C:\\Work\\two", "C:\\Work\\three", "C:\\Work\\four", "C:\\Work\\five", "C:\\Work\\six",
  ].map((cwd, i) => ({ cwd, updatedAt: 100 - i }))
  const frozen = sessions.map(x => ({ ...x }))
  const excluded = new Set(["c:/work/gone"])
  const { recent, knownFolders } = folderBrowser.folderMenuOf(pc, sessions, excluded)
  assert.deepEqual(recent, ["C:\\WORK\\ONE", "C:\\Work\\two", "C:\\Work\\three", "C:\\Work\\four", "C:\\Work\\five"])
  assert.deepEqual(knownFolders, ["C:\\Fixed", ...recent, "C:\\Work\\six"])
  assert.deepEqual(sessions, frozen)
})

test("large project histories keep Linux case distinctions and exclude every busy folder", () => {
  const projects = Array.from({ length: 3000 }, (_, i) => "/work/" + i)
  const pc = { ...device, projects, browseRoots: ["/src"], platform: "linux" }
  const sessions = projects.map((cwd, i) => ({ cwd, updatedAt: i }))
  const rooms = projects.slice(1).map(cwd => ({ deviceId: pc.id, cwd, online: true, lastActivity: 42 }))
  assert.equal(newSession.newSessionDefaultsOf({
    selectedDeviceId: pc.id, devices: [pc], rooms, sessionsByDevice: { [pc.id]: sessions },
  }).folder, "/work/0")
  assert.deepEqual(newSession.recentFoldersOf([
    { cwd: "/src/Area", updatedAt: 5 }, { cwd: "/src/area", updatedAt: 10 }, { cwd: "/src/Area/", updatedAt: 12 },
  ], pc), ["/src/Area/", "/src/area"])
})
