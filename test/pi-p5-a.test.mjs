// View models for P5 lane a (shell & list, PLAN 5.3): boot, sessionInfo, sessionMenu, highlightMatch, sidebar data source (G2 offline device attention),
// G3 (relay/devices.ts roomRow messageCount/time fallback). Pure Node test: models import only .ts with extensions, loaded directly by node --test.
// Exercises real functions against live fixture states (ui/src/pi/dev/fixtures/live/*.ts) matching replica screens.
import test from "node:test"
import assert from "node:assert/strict"
import { attentionItemsOf } from "../ui/src/relay/attention.ts"
import { attributeSessionsAcrossDevices, mergeDeviceSessions, parseRooms } from "../ui/src/relay/devices.ts"
import { paletteSessionsOf } from "../ui/src/pi/model/palette.ts"
import { searchSessions } from "../ui/src/shell/searchModel.ts"
import { bootViewOf, listLoadingOf, relayHostOf, connectingText } from "../ui/src/pi/model/boot.ts"
import { cacheHitOf, gitBranchOf, gitBranchText, sessionModelLine } from "../ui/src/pi/model/sessionInfo.ts"
import { sessionMenuOf, sessionMenuCountText, sessionMenuCrossDeviceOf, sessionMenuSubtitleOf, sessionDeleteRouteOf, PI_MENU_REASON } from "../ui/src/pi/model/sessionMenu.ts"
import { highlightMatch, highlightPartOf } from "../ui/src/pi/model/highlightMatch.ts"
import { sidebarSessionsOf, attentionWithOfflineDevices, otherAttentionCount, sessionCountsOf } from "../ui/src/pi/model/sidebarSource.ts"
import { sidebarGroups } from "../ui/src/pi/model/sidebarGroups.ts"
import { liveRelayOf } from "../ui/src/pi/dev/fixtures/derive.ts"
import { MOCK_NOW } from "../ui/src/pi/dev/fixtures/types.ts"

const LIVE_DIR = new URL("../ui/src/pi/dev/fixtures/live/", import.meta.url)
const M = 60_000
async function load(id) {
  const mod = await import(new URL(`${id}.ts`, LIVE_DIR).href)
  return liveRelayOf(mod.default)
}
function bootOf(r) {
  const sessions = sidebarSessionsOf(r.devices ?? [], r.rooms ?? [], r.sessionsByDevice ?? {})
  return {
    token: r.token ?? "",
    authed: r.authed ?? false,
    everConnected: r.everConnected ?? false,
    deviceMode: r.deviceMode ?? false,
    devices: r.devices ?? [],
    rooms: r.rooms ?? [],
    sessionsLoading: r.sessionsLoading ?? false,
    sessionCount: sessions.length,
    canManageDevices: r.canManageDevices ?? false,
    roomId: r.roomId ?? "",
  }
}
/** Container attention rule: attentionItemsOf (same inputs as shell/Sidebar.tsx) + G2 */
function attentionOf(r) {
  const items = attentionItemsOf({
    currentRoomId: r.roomId ?? "",
    rooms: r.rooms ?? [],
    dialogs: r.dialogs ?? [],
    uiPrompt: r.uiPrompt ?? null,
    turnEnd: r.turnEnd ?? null,
    roomTurnEnds: r.roomTurnEnds ?? [],
    selectedDevice: r.selectedDevice ?? null,
  })
  return attentionWithOfflineDevices(items, r.devices ?? [])
}

/* ---------------- boot ---------------- */

test("bootViewOf: initial connect / no devices / all offline / ready (matches legacy firstDataReady)", async () => {
  assert.deepEqual(bootViewOf(bootOf(await load("boot-loading"))), { kind: "connecting" })
  assert.deepEqual(bootViewOf(bootOf(await load("no-devices"))), { kind: "no-devices", pairing: true })
  assert.deepEqual(bootViewOf(bootOf(await load("session-list"))), { kind: "ready" })
  // Reconnecting after having connected never reverts to initial connect: list and stream retain last state
  assert.deepEqual(bootViewOf(bootOf(await load("reconnecting"))), { kind: "ready" })
  // No token means login page, not initial connect
  assert.deepEqual(bootViewOf(bootOf(await load("login"))), { kind: "ready" })
  const base = bootOf(await load("session-list"))
  assert.deepEqual(bootViewOf({ ...base, roomId: "", devices: base.devices.map((d) => ({ ...d, online: false })) }), { kind: "all-offline", count: 3 })
  assert.deepEqual(bootViewOf({ ...bootOf(await load("no-devices")), canManageDevices: false }), { kind: "no-devices", pairing: false }, "relay without device tokens: hide pairing")
})

test("listLoadingOf: draws skeleton only on initial connect or loading with zero rows", async () => {
  assert.equal(listLoadingOf(bootOf(await load("boot-loading"))), true)
  const list = bootOf(await load("session-list"))
  assert.equal(listLoadingOf(list), false)
  assert.equal(listLoadingOf({ ...list, sessionsLoading: true }), false, "rows already exist: do not flash skeleton on refresh")
  assert.equal(listLoadingOf({ ...list, sessionsLoading: true, sessionCount: 0 }), true)
})

test("relayHostOf / connectingText: matches useRelay wsUrl rules", () => {
  assert.equal(relayHostOf(undefined, { host: "relay.example.com", protocol: "https:" }), "relay.example.com")
  assert.equal(relayHostOf("wss://relay.example.com:7002/", { host: "x", protocol: "https:" }), "relay.example.com:7002")
  assert.equal(relayHostOf(undefined, { host: "", protocol: "file:" }), "127.0.0.1:7002")
  assert.equal(connectingText("relay.example.com"), "Connecting to relay.example.com…")
  assert.equal(connectingText(""), "Connecting…")
})

/* ---------------- Sidebar data source (G2) & G3 ---------------- */

test("G2: adds one device-offline item per unselected offline device using attention.ts ordering; never duplicates selected device", async () => {
  const list = await load("session-list")
  const items = attentionOf(list)
  // Replica attention group has 4 rows: waiting r-s3 (G1, unavailable), error r-s6, device-offline ThinkPad, done r-s4
  assert.deepEqual(items.map((x) => `${x.kind}:${x.key}`), ["error:turn:r-s6:12", "device-offline:device:d-win", "done:turn:r-s4:7"])
  const thinkpad = items[1]
  assert.equal(thinkpad.title, "ThinkPad")
  assert.equal(thinkpad.roomId, "", "unselected device has no room association")
  assert.equal(thinkpad.detail, "Device is disconnected; reopen attach on the computer to resume")
  // Selected device is offline: attention.ts already emitted it, so do not duplicate
  const offline = await load("device-offline")
  const keys = attentionOf(offline).map((x) => x.key)
  assert.equal(keys.filter((k) => k === "device:d-win").length, 1)
  // All online: add nothing
  assert.deepEqual(attentionWithOfflineDevices([], [{ id: "a", name: "A", online: true }]), [])
  // Unregistered device has no identity: add nothing
  assert.deepEqual(attentionWithOfflineDevices([], [{ id: "Unregistered device", name: "Unregistered device", online: false }]), [])
})

test("G2: sidebarGroups attentionRows includes ThinkPad (device icon, trailing Not connected)", async () => {
  const r = await load("session-list")
  const model = sidebarGroups(sidebarSessionsOf(r.devices, r.rooms, r.sessionsByDevice), r.devices, attentionOf(r))
  assert.deepEqual(model.attentionRows.map((x) => `${x.id}:${x.marker}`), ["r-s6:error", "device:d-win:idle", "r-s4:unread"])
  assert.equal(model.attentionRows[1].trailingText, "Not connected")
  assert.equal(model.attentionRows[1].platform, "win32")
})

test("mobile back-button badge count: excludes current session and current device offline item (3 in background-alerts)", async () => {
  const r = await load("background-alerts")
  assert.equal(otherAttentionCount(attentionOf(r), r.roomId, "d-mbp"), 3)
  const off = await load("device-offline")
  // r-s8 is on ThinkPad: ThinkPad's own offline entry is excluded; leaves r-s6 error and r-s4 done
  assert.equal(otherAttentionCount(attentionOf(off), off.roomId, "d-win"), 2)
})

test("sidebarSessionsOf: runs mergeDeviceSessions per device with deviceId attached; computes per-device counts", async () => {
  const r = await load("session-list")
  const sessions = sidebarSessionsOf(r.devices, r.rooms, r.sessionsByDevice)
  assert.equal(sessions.length, 17)
  assert.deepEqual(sessionCountsOf(sessions), { "d-mbp": 13, "d-studio": 3, "d-win": 1 })
  assert.ok(sessions.every((s) => typeof s.deviceId === "string"))
  assert.equal(sessions.find((s) => s.id === "r-s8").deviceId, "d-win")
})

test("G3: room row messageCount/time falls back to matching session entry and room lastActivity (whichever is newer); 0 when absent", async () => {
  const r = await load("session-list")
  const rows = mergeDeviceSessions(r.devices[0], r.rooms, r.sessionsByDevice["d-mbp"])
  const s1 = rows.find((x) => x.id === "r-s1")
  assert.equal(s1.openable, true)
  assert.equal(s1.messageCount, 48)
  assert.equal(s1.updatedAt, MOCK_NOW - 2 * M)
  const dev = { id: "d1", accountId: "a", name: "PC", platform: "linux", online: true, projects: ["/w"], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
  const room = { id: "s1", label: null, cwd: "/w", online: true, busy: false, viewers: 1, lastActivity: 500, deviceId: "d1" }
  const sess = { id: "s1", name: "Session", firstMessage: "", path: "/s/s1.jsonl", cwd: "/w", messageCount: 7, sizeBytes: 1, updatedAt: 300, active: true, online: true }
  assert.deepEqual(mergeDeviceSessions(dev, [room], [sess]).map((x) => [x.messageCount, x.updatedAt]), [[7, 500]], "room newer: pick lastActivity")
  assert.deepEqual(mergeDeviceSessions(dev, [room], [{ ...sess, updatedAt: 900 }]).map((x) => [x.messageCount, x.updatedAt]), [[7, 900]], "session file newer: pick updatedAt")
  assert.deepEqual(mergeDeviceSessions(dev, [{ ...room, lastActivity: 0 }], []).map((x) => [x.messageCount, x.updatedAt]), [[0, 0]], "absent from list and no lastActivity on legacy relay: stays 0")
})

/* ---------------- D: same-name live-session disambiguation ---------------- */

test("D (U1 residue): two unnamed live sessions in same cwd disambiguate via room createdAt start time", () => {
  const dev = { id: "d1", accountId: "a", name: "PC", platform: "linux", online: true, projects: ["/w"], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
  const at = (h, m) => new Date(2026, 0, 5, h, m).getTime()
  const room = (id, createdAt) => ({ id, label: null, name: null, firstMessage: null, cwd: "/w/proj", online: true, busy: false, viewers: 1, lastActivity: 500, deviceId: "d1", ...(createdAt ? { createdAt } : {}) })
  const titles = (rooms) => new Map(mergeDeviceSessions(dev, rooms, []).map((x) => [x.id, x.title]))
  const two = titles([room("room-a", at(9, 30)), room("room-b", at(14, 5))])
  assert.equal(two.get("room-a"), "proj · 09:30")
  assert.equal(two.get("room-b"), "proj · 14:05")
  // Same minute: suffix includes seconds (no raw 8-char session id)
  const sameMinute = titles([room("room-a", at(9, 30)), room("room-c", at(9, 30) + 30_000)])
  assert.equal(sameMinute.get("room-a"), "proj · 09:30:00")
  assert.equal(sameMinute.get("room-c"), "proj · 09:30:30")
  // Single room: no suffix
  assert.equal(titles([room("room-a", at(9, 30))]).get("room-a"), "proj")
  // Legacy relay without createdAt: keep titles verbatim
  const legacy = titles([room("room-a"), room("room-b")])
  assert.equal(legacy.get("room-a"), "proj")
  assert.equal(legacy.get("room-b"), "proj")
  // Distinct titles (one is named): no collision, no disambiguation
  const named = titles([room("room-a", at(9, 30)), { ...room("room-b", at(14, 5)), name: "Named" }])
  assert.equal(named.get("room-a"), "proj")
  assert.equal(named.get("room-b"), "Named")
})

test("D: parseRooms exposes createdAt only when it is a valid positive number", () => {
  const [withTs] = parseRooms([{ id: "r1", createdAt: 123_456 }])
  assert.equal(withTs.createdAt, 123_456)
  const [without] = parseRooms([{ id: "r2" }])
  assert.equal("createdAt" in without, false)
  const [bad] = parseRooms([{ id: "r3", createdAt: -5 }])
  assert.equal("createdAt" in bad, false)
})

/* ---------------- Search ---------------- */

test("highlightMatch: case-insensitive, preserves original casing; returns null on empty or miss", () => {
  assert.deepEqual(highlightMatch("Fix composer jump when mobile keyboard dismisses", "keyboard"), { before: "Fix composer jump when mobile ", match: "keyboard", after: " dismisses" })
  assert.equal(highlightPartOf("After Relay restart", "relay"), "Relay")
  assert.equal(highlightPartOf("After relay restart", "  "), undefined)
  assert.equal(highlightPartOf("After relay restart", "keyboard"), undefined)
  assert.equal(highlightPartOf("a.b(c)", ".b("), ".b(", "metacharacters match literally")
})

test("session-search: title match across all devices hits r-s1 and r-s10 with highlighted \"keyboard\"", async () => {
  const r = await load("session-search")
  const sessions = sidebarSessionsOf(r.devices, r.rooms, r.sessionsByDevice)
  const hits = searchSessions(sessions, "keyboard").sort((a, b) => Number(b.online) - Number(a.online) || b.updatedAt - a.updatedAt)
  assert.deepEqual(hits.map((x) => x.id), ["r-s1", "r-s10"])
  assert.deepEqual(hits.map((x) => highlightPartOf(x.title, "keyboard")), ["keyboard", "Keyboard"])
})

/* ---------------- Session menu ---------------- */

function menuInput(r, rowId, patch = {}) {
  const sessions = sidebarSessionsOf(r.devices, r.rooms, r.sessionsByDevice)
  const row = sessions.find((x) => x.id === rowId)
  const device = r.devices.find((d) => d.id === row.deviceId)
  return {
    row: { id: row.id, openable: row.openable, path: row.path, cwd: row.cwd },
    currentRoomId: r.roomId,
    lazySessionId: r.lazySession?.id ?? null,
    authed: r.authed,
    online: r.online,
    busy: r.busy,
    deviceMode: r.deviceMode,
    deviceOnline: !!device?.online,
    onSelectedDevice: row.deviceId === r.selectedDeviceId,
    // Matches SessionMenuContainer (P9 B): running -> device (session.purge+session.files) -> same-cwd online room -> reason
    deleteRoute: sessionDeleteRouteOf(row, r.rooms, r.roomId, device, false),
    ...patch,
  }
}
const disabledKeys = (model) => Object.entries(model.items).filter(([, v]) => v.disabled).map(([k]) => k)

test("sessionMenuOf: another online session (r-s4) can be opened; rename/fork/export require opening first; running disables delete (P8 R25)", async () => {
  const r = await load("session-menu")
  const model = sessionMenuOf(menuInput(r, "r-s4"))
  assert.equal(model.current, false)
  assert.equal(model.items.open.disabled, false)
  assert.equal(model.items.delete.disabled, true)
  assert.equal(model.items.delete.reason, PI_MENU_REASON.deleteRunning)
  assert.equal(model.items["copy-id"].disabled, false)
  assert.equal(model.items["copy-cwd"].disabled, false)
  assert.deepEqual(disabledKeys(model), ["rename", "fork", "clone", "export", "tree", "compact", "delete"])
  assert.equal(model.items.rename.reason, PI_MENU_REASON.openFirst)
})

test("sessionMenuOf: current session cannot be deleted or reopened; busy disables rename/fork/clone/compact with reason", async () => {
  const r = await load("session-menu")
  const cur = sessionMenuOf(menuInput(r, "r-s1"))
  assert.equal(cur.active, true)
  assert.deepEqual(disabledKeys(cur), ["open", "delete"])
  assert.equal(cur.items.delete.reason, PI_MENU_REASON.deleteCurrent)
  const busy = sessionMenuOf(menuInput(r, "r-s1", { busy: true }))
  assert.deepEqual(disabledKeys(busy), ["open", "rename", "fork", "clone", "compact", "delete"])
  assert.equal(busy.items.fork.reason, "pi is busy; wait for this turn to finish")
  const down = sessionMenuOf(menuInput(r, "r-s1", { online: false }))
  assert.equal(down.items.tree.reason, PI_MENU_REASON.hostDown)
})

test("sessionMenuOf: unloaded sessions use file commands (online, path, selected device); other/offline devices give distinct reasons", async () => {
  const r = await load("session-menu")
  const s12 = sessionMenuOf(menuInput(r, "s12"))
  assert.equal(s12.items.open.disabled, false, "enable session")
  assert.deepEqual(disabledKeys(s12), ["clone", "tree", "compact"], "rename/fork/export use file commands; delete targets same-cwd current room r-s1")
  assert.deepEqual(menuInput(r, "s12").deleteRoute, { running: false, via: "room", roomId: "r-s1" })
  const s7 = sessionMenuOf(menuInput(r, "s7"))
  assert.equal(s7.items.rename.reason, PI_MENU_REASON.otherDevice, "Mac Studio is not the selected device")
  assert.equal(s7.items.delete.reason, PI_MENU_REASON.deleteNoRoom, "no online room in infra dir on Mac Studio")
  const s8 = sessionMenuOf(menuInput(r, "r-s8"))
  assert.equal(s8.items.open.reason, PI_MENU_REASON.deviceOffline)
  assert.equal(s8.items.rename.reason, PI_MENU_REASON.deviceOffline)
  const linkDown = sessionMenuOf(menuInput(r, "s12", { authed: false }))
  assert.equal(linkDown.items.rename.reason, PI_MENU_REASON.linkDown)
  assert.equal(sessionMenuCountText(31), "31 items")
  assert.equal(sessionMenuCountText(0), null, "omit when messageCount is 0")
})

test("sessionMenu subtitle: directory only on single device, device/directory across devices (v2.1.22 rule matching sidebar)", () => {
  // Cross-device check: row not on selected device (or no device selected) counts as cross-device
  assert.equal(sessionMenuCrossDeviceOf("dev-a", "dev-a"), false, "row on selected device = single-device context")
  assert.equal(sessionMenuCrossDeviceOf("dev-b", "dev-a"), true, "row on another device = cross-device")
  assert.equal(sessionMenuCrossDeviceOf("dev-a", null), true, "no selected device = cross-device")
  assert.equal(sessionMenuCrossDeviceOf("dev-a", undefined), true)
  // Single device: subtitle keeps "dir · N items" only
  assert.equal(
    sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: "pi-remote", messageCount: 31, crossDevice: false }),
    "pi-remote · 31 items",
  )
  // Cross-device entry (pending inbox / global search): keeps device name to identify target
  assert.equal(
    sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: "pi-remote", messageCount: 31, crossDevice: true }),
    "MacBook Pro/pi-remote · 31 items",
  )
  // Edge cases: omit count when 0; omit dir when null (device name kept cross-device); null when neither exists
  assert.equal(sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: "pi-remote", messageCount: 0, crossDevice: false }), "pi-remote")
  assert.equal(sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: null, messageCount: 31, crossDevice: false }), "31 items")
  assert.equal(sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: null, messageCount: 31, crossDevice: true }), "MacBook Pro · 31 items")
  assert.equal(sessionMenuSubtitleOf({ deviceName: "MacBook Pro", directoryName: null, messageCount: 0, crossDevice: false }), null)
})

/* ---------------- Session info ---------------- */

test("sessionInfo: cache hit 87%, model line, get_git_branch reply (G11: { branch, repoRoot, detached })", async () => {
  const r = await load("session-info")
  assert.equal(cacheHitOf(r.usage.tokens), 87)
  assert.equal(cacheHitOf({ input: 0, cacheRead: 0 }), null)
  assert.equal(cacheHitOf({ input: 10 }), null, "do not guess when cacheRead is missing")
  assert.equal(cacheHitOf(null), null)
  assert.equal(sessionModelLine(r.modelMeta, r.model, r.thinkingLevel), "Claude Sonnet 4.5 · medium")
  assert.equal(sessionModelLine({}, "", "high"), null)
  assert.deepEqual(gitBranchOf(await r.runCommand("get_git_branch")), { branch: "main", detached: false })
  assert.deepEqual(gitBranchOf({ branch: "main", repoRoot: "/Users/dev/code/pi-remote", detached: false }), { branch: "main", detached: false })
  assert.equal(gitBranchText(gitBranchOf({ branch: "3f2a9c1", repoRoot: "/r", detached: true })), "3f2a9c1 (detached)")
  assert.equal(gitBranchOf({ branch: null, repoRoot: null, detached: false }), null, "outside repo: hide branch row")
  assert.equal(gitBranchOf({ branch: null, repoRoot: null, detached: false, error: "EACCES" }), null)
  assert.equal(gitBranchOf("main"), null)
})

/* ---------------- B-1 cross-device attribution ---------------- */

const B1_FILE = "/home/x/.pi/agent/sessions/--workA--/2026-11-04T10-00-00.000Z_sess-b1.jsonl"
function b1Device(id, name) {
  return { id, accountId: "a", name, platform: "linux", online: true, projects: ["/workA"], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
}
function b1Entry(id, path, cwd = "/workA") {
  return { id, name: "DEEPSEED B1", firstMessage: "", path, cwd, messageCount: 4, sizeBytes: 10, updatedAt: 800, active: false, online: false }
}

test("B-1: session claimed by two devices keeps only the live-room device row (shadow row removed)", () => {
  const devA = b1Device("dev-a", "UI Test Host A")
  const devB = b1Device("dev-b", "UI Test Host B")
  const room = { id: "sess-b1", label: null, cwd: "/workA", online: true, busy: false, viewers: 1, lastActivity: 900, deviceId: "dev-a" }
  const sessionsByDevice = {
    "dev-a": [b1Entry("sess-b1", B1_FILE)],
    // Device B's session scan also sees the shared file, plus its own exclusive entry.
    "dev-b": [b1Entry("sess-b1", B1_FILE), b1Entry("sess-b-only", "/home/x/.pi/agent/sessions/--workB--/2026-11-04T09-00-00.000Z_sess-b-only.jsonl", "/workB")],
  }
  const rows = sidebarSessionsOf([devA, devB], [room], sessionsByDevice)
  const claimed = rows.filter((r) => r.id === "sess-b1")
  assert.equal(claimed.length, 1, "same session keeps only one row")
  assert.equal(claimed[0].deviceId, "dev-a", "belongs to device A holding the live room")
  assert.equal(claimed[0].openable, true, "retained row is the live row itself")
  assert.equal(rows.find((r) => r.id === "sess-b-only").deviceId, "dev-b", "session exclusive to B is unaffected")
  assert.equal(rows.length, 2)
})

test("B-1: live room id written as file path matches the other device's entry via embedded filename id", () => {
  const devA = b1Device("dev-a", "UI Test Host A")
  const devB = b1Device("dev-b", "UI Test Host B")
  const room = { id: B1_FILE, label: null, cwd: "/workA", online: true, busy: false, viewers: 1, lastActivity: 900, deviceId: "dev-a" }
  const rows = sidebarSessionsOf([devA, devB], [room], { "dev-a": [], "dev-b": [b1Entry("sess-b1", B1_FILE)] })
  assert.equal(rows.length, 1, "B's stored row is removed, leaving only A's live row")
  assert.equal(rows[0].deviceId, "dev-a")
  assert.equal(rows[0].openable, true)
})

test("B-1: when both devices only have stored rows, input device order deterministically picks owner", () => {
  const devA = b1Device("dev-a", "UI Test Host A")
  const devB = b1Device("dev-b", "UI Test Host B")
  const sessionsByDevice = { "dev-a": [b1Entry("sess-b1", B1_FILE)], "dev-b": [b1Entry("sess-b1", B1_FILE)] }
  const ab = sidebarSessionsOf([devA, devB], [], sessionsByDevice)
  assert.equal(ab.length, 1)
  assert.equal(ab[0].deviceId, "dev-a")
  const ba = sidebarSessionsOf([devB, devA], [], sessionsByDevice)
  assert.equal(ba.length, 1)
  assert.equal(ba[0].deviceId, "dev-b")
})

test("B-1: attributeSessionsAcrossDevices resolves only cross-device collisions; same-device and uncontested rows stay intact", () => {
  const row = (id, deviceId, extra = {}) => ({ id, title: id, cwd: "/w", online: false, busy: false, viewers: 0, messageCount: 0, updatedAt: 0, openable: false, deviceId, ...extra })
  const rows = [
    row("sess-x", "dev-b", { path: "/s/2026_x_sess-x.jsonl" }), // stored row appears first
    row("sess-x", "dev-a", { online: true, openable: true }), // live row appears later and still wins
    row("sess-y", "dev-a"),
    row("sess-y", "dev-a", { path: "/s/2026_y_sess-y.jsonl" }), // same device, same key: keep both (per-device merge owns deduplication)
    row("sess-z", "dev-b"),
  ]
  const out = attributeSessionsAcrossDevices(rows)
  assert.deepEqual(
    out.map((r) => `${r.deviceId}:${r.id}`),
    ["dev-a:sess-x", "dev-a:sess-y", "dev-a:sess-y", "dev-b:sess-z"],
  )
})

test("B-1: command palette matches sidebar — same session appears once under live device", () => {
  const devA = b1Device("dev-a", "UI Test Host A")
  const devB = b1Device("dev-b", "UI Test Host B")
  const room = { id: "sess-b1", label: null, cwd: "/workA", online: true, busy: false, viewers: 1, lastActivity: 900, deviceId: "dev-a" }
  const sessions = paletteSessionsOf({
    devices: [devA, devB],
    rooms: [room],
    sessionsByDevice: { "dev-a": [b1Entry("sess-b1", B1_FILE)], "dev-b": [b1Entry("sess-b1", B1_FILE)] },
    attention: [],
    currentRoomId: "",
  })
  const claimed = sessions.filter((s) => s.id === "sess-b1")
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].deviceId, "dev-a")
  assert.equal(claimed[0].group, "UI Test Host A/workA")
})
