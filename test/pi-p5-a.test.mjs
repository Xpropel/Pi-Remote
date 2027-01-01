// View models for P5 lane a (shell & list, PLAN 5.3): boot, sessionInfo, sessionMenu, highlightMatch, sidebar data source (G2 offline device attention),
// G3 (relay/devices.ts roomRow messageCount/time fallback). Pure Node test: models import only .ts with extensions, loaded directly by node --test.
// Exercises real functions against live fixture states (ui/src/pi/dev/fixtures/live/*.ts) matching replica screens.
import test from "node:test"
import assert from "node:assert/strict"
import { attentionItemsOf } from "../ui/src/relay/attention.ts"
import { mergeDeviceSessions, parseRooms } from "../ui/src/relay/devices.ts"
import { paletteSessionsOf } from "../ui/src/pi/model/palette.ts"
import { searchSessions } from "../ui/src/shell/searchModel.ts"
import { bootViewOf, listLoadingOf, relayHostOf, connectingText } from "../ui/src/pi/model/boot.ts"
import { cacheHitOf, gitBranchOf, gitBranchText, sessionModelLine } from "../ui/src/pi/model/sessionInfo.ts"
import { sessionMenuOf, sessionMenuCountText, sessionMenuCrossDeviceOf, sessionMenuSubtitleOf, sessionDeleteRouteOf, PI_MENU_REASON } from "../ui/src/pi/model/sessionMenu.ts"
import { highlightMatch, highlightPartOf } from "../ui/src/pi/model/highlightMatch.ts"
import { attentionTitledBySessions, sidebarRowForKey, sidebarSessionsOf, attentionWithOfflineDevices, otherAttentionCount, sessionCountsOf } from "../ui/src/pi/model/sidebarSource.ts"
import { inboxViewOf, openInboxEntry } from "../ui/src/pi/model/inboxView.ts"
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

test("highlightMatch preserves original file names around a longer lowercase expansion", () => {
  assert.deepEqual(highlightMatch("İstanbul 📑 Index.ts 🐈", "index.ts"), { before: "İstanbul 📑 ", match: "Index.ts", after: " 🐈" })
  assert.deepEqual(highlightMatch("notesİ📑", "İ"), { before: "notes", match: "İ", after: "📑" })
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
    // Device file access is independent of the current room.
    deleteRoute: sessionDeleteRouteOf(row, r.rooms, device),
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

test("sessionMenuOf: unloaded sessions use file commands (online, selected device); other/offline devices give distinct reasons", async () => {
  const r = await load("session-menu")
  const s12 = sessionMenuOf(menuInput(r, "s12"))
  assert.equal(s12.items.open.disabled, false, "enable session")
  assert.deepEqual(disabledKeys(s12), ["clone", "tree", "compact"], "rename/fork/export use file commands; delete targets the device")
  assert.deepEqual(menuInput(r, "s12").deleteRoute, { running: false, via: "device" })
  const s7 = sessionMenuOf(menuInput(r, "s7"))
  assert.equal(s7.items.rename.reason, PI_MENU_REASON.otherDevice, "Mac Studio is not the selected device")
  assert.equal(s7.items.delete.reason, PI_MENU_REASON.otherDevice, "deletion cannot follow an unselected computer")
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

/* ---------------- Independent session copies on different computers ---------------- */

const B1_FILE = "/home/x/.pi/agent/sessions/--workA--/2026-11-04T10-00-00.000Z_sess-b1.jsonl"
function b1Device(id, name) {
  return { id, accountId: "a", name, platform: "linux", online: true, projects: ["/workA"], lastAttachAt: 1, firstSeenAt: 1, windowExpiresAt: null, auth: null, paired: true }
}
function b1Entry(id, path, cwd = "/workA") {
  return { id, name: "DEEPSEED B1", firstMessage: "", path, cwd, messageCount: 4, sizeBytes: 10, updatedAt: 800, active: false, online: false }
}

test("a single live edit keeps unrelated rows, owning computer and the original authority", async () => {
  const { prepareDeviceSessions } = await import("../ui/src/relay/devices.ts")
  const device = { ...b1Device("studio", "Studio"), accessRevision: "first" }
  const files = [b1Entry("from-disk", "/workA/old.jsonl"), b1Entry("other", "/workA/other.jsonl")]
  const rooms = Array.from({ length: 250 }, (_, i) => ({
    id: "s" + i, name: "Report " + i, deviceId: device.id, online: true, cwd: "/workA", createdAt: i + 1,
  }))
  const project = prepareDeviceSessions(device, files)
  const before = project(rooms)
  const next = project([rooms[1], { ...rooms[0], name: "Renamed" }, ...rooms.slice(2)])
  assert.equal(next[0], before[1])
  assert.equal(next[1].title, "Renamed")
  assert.equal(before[0].title, "Report 0")
  assert.ok(next.slice(2).every((row, i) => row === before[i + 2]))
  assert.ok(next.every(row => row.deviceId === device.id && row.accessRevision === "first"))
  const scoped = sidebarSessionsOf([device], rooms, { studio: files }, { deviceId: device.id, rows: next })
  assert.ok(scoped.every((row, i) => row === next[i]))
  const renewed = prepareDeviceSessions({ ...device, accessRevision: "replacement" }, files)(rooms)
  assert.ok(renewed.every((row, i) => row !== before[i] && row.accessRevision === "replacement"))
  assert.ok(before.every(row => row.accessRevision === "first"))
})

test("alias ambiguity, live title collisions and replacements are recomputed for unchanged rooms", async () => {
  const { prepareDeviceSessions } = await import("../ui/src/relay/devices.ts")
  const device = b1Device("studio", "Studio")
  const file = { ...b1Entry("disk", B1_FILE), active: true, online: true, name: "From file" }
  const a = { id: "live-a", deviceId: device.id, online: true, cwd: "/workA", createdAt: 1000 }
  const b = { ...a, id: "live-b", createdAt: 2000 }
  const project = prepareDeviceSessions(device, [file])
  const [alone] = project([a])
  assert.equal(alone.title, "From file")
  const together = project([a, b])
  assert.equal(together.length, 3)
  assert.ok(together[0].title.startsWith("workA · "))
  assert.notEqual(together[0].title, together[1].title)
  assert.equal(together[0].path, undefined)
  assert.equal(alone.title, "From file")
  assert.deepEqual(project([a]), [alone])
  assert.equal(project([{ ...a, clearedAt: 3 }])[0].path, undefined)
  assert.equal(project([{ ...a, previewOnly: true }])[0].openable, false)
})

test("building a directory visits each live room a bounded number of times regardless of device count", () => {
  const devices = Array.from({ length: 40 }, (_, i) => b1Device("pc-" + i, "Host " + i))
  let reads = 0
  const rooms = devices.map((device, index) => ({
    get deviceId() { reads++; return device.id },
    id: "shared", name: "Note " + index, online: true, cwd: "/workA",
  }))
  const list = sidebarSessionsOf(devices, rooms, {})
  assert.deepEqual(list.map(r => [r.deviceId, r.title]), devices.map((d, i) => [d.id, "Note " + i]))
  assert.ok(reads <= 4 * rooms.length, `read device ID ${reads} times for ${rooms.length} rooms`)
})

test("a copied Pi ID is selectable on each computer and only the actual process is openable", () => {
  const devices = [b1Device("dev-a", "Studio"), b1Device("dev-b", "Laptop")]
  const room = { id: "sess-b1", label: null, cwd: "/workA", online: true, busy: false, viewers: 1, lastActivity: 900, deviceId: "dev-a" }
  const files = {
    "dev-a": [{ ...b1Entry("sess-b1", B1_FILE), name: "Studio report" }],
    "dev-b": [{ ...b1Entry("sess-b1", B1_FILE), name: "Laptop report" }, b1Entry("other", "/home/x/other.jsonl")],
  }
  const rows = sidebarSessionsOf(devices, [room], files)
  assert.deepEqual(rows.map(r => [r.deviceId, r.id, r.openable]), [
    ["dev-a", "sess-b1", true], ["dev-b", "sess-b1", false], ["dev-b", "other", false],
  ])
  assert.equal(sidebarRowForKey(devices, [room], files, "sess-b1"), null)
  assert.equal(sidebarRowForKey(devices, [room], files, "other").deviceId, "dev-b")
  assert.equal(sidebarRowForKey(devices, [room], files, "dev-b::sess-b1").title, "Laptop report")
  const choices = paletteSessionsOf({
    devices, rooms: [room], sessionsByDevice: files, currentRoomId: "sess-b1", currentDeviceId: "dev-b",
    attention: [{ roomId: "sess-b1", kind: "waiting", deviceId: "dev-a" }], query: "report",
  })
  assert.deepEqual(choices.map(r => [r.deviceId, r.title, r.group]), [
    ["dev-b", "Laptop report", "Laptop/workA"], ["dev-a", "Studio report", "Studio/workA"],
  ])
  assert.equal(choices[1].marker, "waiting")
  assert.notEqual(choices[0].marker, "waiting")
})

test("the device order never changes the owner of a stored copy or its keyboard shortcut", () => {
  const a = b1Device("a", "One")
  const b = b1Device("b::office", "Two")
  const files = { [a.id]: [b1Entry("same", B1_FILE)], [b.id]: [b1Entry("same", B1_FILE)] }
  for (const devices of [[a, b], [b, a]]) {
    const rows = sidebarSessionsOf(devices, [], files)
    assert.deepEqual(rows.map(r => r.deviceId), devices.map(d => d.id))
    assert.deepEqual(sidebarRowForKey(devices, [], files, "b::office::same"), rows.find(r => r.deviceId === b.id))
  }
})

test("an unloaded preview does not hide another computer's waiting dialog, title, folder or navigation", () => {
  const devices = [b1Device("a", "One"), b1Device("b", "Two")]
  const rooms = [
    { id: "same", deviceId: "b", previewOnly: true, name: "Copy", online: true, cwd: "/copy" },
    { id: "same", deviceId: "a", name: "Report", online: true, cwd: "/workA" },
  ]
  const entries = [{ key: "dialog:same:d", roomId: "same", deviceId: "a", kind: "waiting", subkind: "dialog", at: 20 }]
  const sessions = sidebarSessionsOf(devices, rooms, {})
  const snapshot = { currentRoomId: "same", rooms, selectedDevice: devices[1], dialogs: [], inbox: entries }
  const attention = attentionTitledBySessions(attentionItemsOf(snapshot), sessions)
  assert.deepEqual(attention.map(item => [item.deviceId, item.title]), [["a", "Report"]])
  assert.equal(otherAttentionCount(attention, "same", "b"), 1)
  const [section] = inboxViewOf({ entries, rooms, sessions, devices, now: 25 })
  assert.equal(section.rows[0].title, "Report")
  assert.match(section.rows[0].detail, /^workA/)
  const calls = []
  const relay = {
    rooms, sessionDirectory: { devices, sessions }, selectedDeviceId: "b", roomId: "same",
    selectDevice: id => calls.push(["device", id]),
    selectRoom: (id, expected) => calls.push(["room", id, expected.deviceId]),
    selectListedSession: row => calls.push(["file", row.id, row.deviceId]),
  }
  openInboxEntry(relay, entries[0])
  assert.deepEqual(calls, [["device", "a"], ["room", "same", "a"]])
  openInboxEntry(relay, { ...entries[0], deviceId: "third" })
  assert.equal(calls.length, 2, "stale ledger entries cannot send a user into another computer")
})
